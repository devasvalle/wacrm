import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/presence — as linhas de `member_presence` da
 * conta (o hook usePresence faz polling aqui a cada ~15 s; o realtime
 * do Supabase fica para o passo 7).
 */
export async function GET() {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const { data, error } = await db
    .from('member_presence')
    .select('user_id, status, last_seen_at')
    .eq('account_id', accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ rows: data ?? [] })
}
