import { task, logger, tasks, idempotencyKeys } from '@trigger.dev/sdk/v3'
import sharp from 'sharp'
import { createClient } from '@supabase/supabase-js'
import { detectCracks } from '@/lib/ml/claude-detector'
import { annotateImage } from '@/lib/ml/image-annotator'
import exifr from 'exifr'

// 워커 내부 전용 — 제네릭 없이 사용 (RPC·동적 테이블명 호환)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const supabase = createClient<any>(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

interface ProcessImagePayload {
  jobId: string
  imageId: string
  storagePath: string
  locale: 'ko' | 'ja'
}

/**
 * 잡의 모든 이미지가 끝났으면(completed 또는 failed) PDF 생성을 트리거한다.
 * - 카운터가 아니라 이미지 상태로 판단 → 실패한 이미지가 있어도 잡이 '처리 중'에 멈추지 않음
 * - 이미지 여러 장이 동시에 끝나도 global idempotency key로 PDF는 한 번만 생성
 */
async function finishJobIfDone(jobId: string) {
  const { data: job } = await supabase
    .from('analysis_jobs' as any)
    .select('image_count')
    .eq('id', jobId)
    .single()

  const { count: doneCount } = await supabase
    .from('analysis_images' as any)
    .select('id', { count: 'exact', head: true })
    .eq('job_id', jobId)
    .in('status', ['completed', 'failed'])

  if (!job || doneCount == null || doneCount < (job as any).image_count) return

  const idempotencyKey = await idempotencyKeys.create(`generate-pdf-${jobId}`, { scope: 'global' })
  await tasks.trigger('generate-pdf', { jobId }, { idempotencyKey })
}

export const processImageTask = task({
  id: 'process-image',
  queue: { concurrencyLimit: 3 }, // Claude API RPS 제한 대응

  // 재시도(trigger.config.ts: 최대 3회)까지 모두 실패한 뒤 한 번 호출된다
  onFailure: async ({ payload, error }) => {
    const { jobId, imageId } = payload as ProcessImagePayload
    const message = error instanceof Error ? error.message : String(error)
    logger.error('Image processing failed after retries', { imageId, error: message })

    await supabase
      .from('analysis_images' as any)
      .update({ status: 'failed', error_message: message })
      .eq('id', imageId)

    await finishJobIfDone(jobId)
  },

  run: async (payload: ProcessImagePayload) => {
    const { jobId, imageId, storagePath, locale } = payload

    // 1. status → processing
    await supabase
      .from('analysis_images' as any)
      .update({ status: 'processing' })
      .eq('id', imageId)

    // 에러는 잡지 않고 그대로 던진다 → Trigger.dev가 재시도하고, 최종 실패 시 onFailure 실행
    {
      // 2. Supabase Storage 다운로드
      const { data: fileData, error: downloadError } = await supabase.storage
        .from('crack-images')
        .download(storagePath)

      if (downloadError || !fileData) {
        throw new Error(`Download failed: ${downloadError?.message}`)
      }

      const buffer = Buffer.from(await fileData.arrayBuffer())

      // 3. EXIF GPS 추출 (드론 촬영 이미지 대응, 없으면 null)
      let gps_lat: number | null = null
      let gps_lng: number | null = null
      let gps_altitude: number | null = null
      try {
        const gps = await exifr.gps(buffer)
        if (gps) {
          gps_lat = gps.latitude ?? null
          gps_lng = gps.longitude ?? null
        }
        const exif = await exifr.parse(buffer, ['GPSAltitude'])
        if (exif?.GPSAltitude != null) gps_altitude = exif.GPSAltitude
      } catch {
        // EXIF 없는 일반 사진은 무시
      }
      logger.info('GPS extracted', { imageId, gps_lat, gps_lng, gps_altitude })

      // 4. sharp 리사이즈 (max 2048px)
      const resized = await sharp(buffer)
        .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer()

      // 4. Claude Vision API 균열 검출
      const { detections } = await detectCracks(resized, locale)
      logger.info('Crack detection done', { imageId, count: detections.length })

      // 5. @napi-rs/canvas bbox 어노테이션 이미지 생성
      const annotatedBuffer = await annotateImage(resized, detections)

      // 어노테이션 이미지 Storage 저장
      const annotatedPath = storagePath.replace('/original/', '/annotated/')
      const { error: annotatedError } = await supabase.storage
        .from('crack-images')
        .upload(annotatedPath, annotatedBuffer, { contentType: 'image/jpeg', upsert: true })
      if (annotatedError) throw new Error(`Annotated upload failed: ${annotatedError.message}`)

      // 6. 결과 저장 (GPS 포함)
      const { error: saveError } = await supabase
        .from('analysis_images' as any)
        .update({
          status: 'completed',
          crack_detections: detections as any,
          gps_lat,
          gps_lng,
          gps_altitude,
        })
        .eq('id', imageId)
      if (saveError) throw new Error(`Result save failed: ${saveError.message}`)

      // 7. completed_count 원자적 증가 (화면 진행률 표시용)
      await supabase.rpc('increment_job_completed_count' as any, { p_job_id: jobId })

      // 8. 모든 이미지가 끝났으면 generate-pdf 트리거
      await finishJobIfDone(jobId)
    }
  },
})
