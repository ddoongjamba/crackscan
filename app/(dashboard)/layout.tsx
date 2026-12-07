import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { LogoutButton } from './logout-button'

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) redirect('/login')

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white border-b">
        <div className="max-w-5xl mx-auto px-4 h-14 flex items-center justify-between">
          <Link href="/jobs" className="font-bold text-lg">CrackScan</Link>
          <nav className="flex items-center gap-4 text-sm">
            <Link href="/upload" className="text-gray-600 hover:text-gray-900">업로드</Link>
            <Link href="/jobs" className="text-gray-600 hover:text-gray-900">내역</Link>
            <Link href="/billing" className="text-gray-600 hover:text-gray-900">요금제</Link>
            <LogoutButton />
          </nav>
        </div>
      </header>
      <main>{children}</main>
      <footer className="py-8 text-center text-sm text-gray-400">
        문제가 있거나 궁금한 점이 있으면{' '}
        <a href="mailto:yahjbc@gmail.com" className="underline hover:text-gray-600">yahjbc@gmail.com</a>
        으로 연락주세요.
      </footer>
    </div>
  )
}
