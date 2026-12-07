import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getEffectiveLimit } from '@/lib/plans'
import type { Plan } from '@/lib/supabase/types'
import { tasks } from '@trigger.dev/sdk/v3'

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const { jobId } = await params
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any
  // analysis_jobs / usage에는 사용자 UPDATE 정책이 없으므로 상태·사용량 변경은 service role로 한다
  const admin = createAdminClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // 잡 + 이미지 목록 조회 (사용자 권한 — 본인 잡만 보임)
  const { data: job } = await db
    .from('analysis_jobs')
    .select('*, analysis_images(*)')
    .eq('id', jobId)
    .eq('user_id', user.id)
    .single()

  if (!job) return NextResponse.json({ error: 'Job not found' }, { status: 404 })
  if (job.status !== 'pending') {
    return NextResponse.json({ error: 'Job already started' }, { status: 409 })
  }

  const images = job.analysis_images as { id: string; storage_path: string }[]
  if (!images || images.length === 0) {
    return NextResponse.json({ error: 'No images to process' }, { status: 400 })
  }

  // ── 플랜 한도 재확인 + 사용량 차감 ─────────────────────────
  // 업로드에 실패한 잡은 사용량을 소모하지 않도록, 잡 생성 시점이 아니라 분석 시작 시점에 차감한다.
  // (잡 생성 시점의 한도 체크는 사용자에게 빨리 알려주기 위한 것이고, 실제 차단은 여기서 한다)
  const period = new Date().toISOString().slice(0, 7) // 'YYYY-MM'
  const [profileRes, usageRes] = await Promise.all([
    admin.from('profiles').select('plan, trial_ends_at').eq('id', user.id).single(),
    admin.from('usage').select('job_count').eq('user_id', user.id).eq('period', period).maybeSingle(),
  ])
  const plan: Plan = profileRes.data?.plan ?? 'free'
  const limit = getEffectiveLimit(plan, profileRes.data?.trial_ends_at ?? null)
  const used: number = usageRes.data?.job_count ?? 0
  if (used >= limit) {
    return NextResponse.json({ error: 'monthly_limit_exceeded', limit, used }, { status: 403 })
  }

  // 잡 상태 → processing (status=pending 조건으로 중복 요청 시 한 번만 성공)
  const { data: started, error: startError } = await admin
    .from('analysis_jobs')
    .update({ status: 'processing' })
    .eq('id', jobId)
    .eq('status', 'pending')
    .select('id')

  if (startError) return NextResponse.json({ error: startError.message }, { status: 500 })
  if (!started || started.length === 0) {
    return NextResponse.json({ error: 'Job already started' }, { status: 409 })
  }

  await admin.rpc('increment_usage', { p_user_id: user.id, p_period: period })

  // 이미지 1장씩 Trigger.dev task 발행 (처리 로직은 여기 없음)
  await Promise.all(
    images.map((image) =>
      tasks.trigger('process-image', {
        jobId,
        imageId: image.id,
        storagePath: image.storage_path,
        locale: job.locale ?? 'ko',
      })
    )
  )

  return NextResponse.json({ ok: true }, { status: 202 })
}
