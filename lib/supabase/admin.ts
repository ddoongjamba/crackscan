import { createClient } from '@supabase/supabase-js'

/**
 * Service role 클라이언트 (RLS 우회) — API Route 서버 코드 전용. 절대 클라이언트 번들에 포함하지 말 것.
 *
 * lib/supabase/server.ts의 createServiceClient()는 쿠키의 사용자 세션을 함께 실어 보내므로
 * 요청이 사용자 권한(RLS)으로 실행될 수 있다. RLS 우회가 꼭 필요한 곳에서는 이 클라이언트를 쓴다.
 */
export function createAdminClient() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return createClient<any>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  )
}
