import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/inbox/unread-count — quantas conversas da conta
 * têm ao menos uma mensagem não lida (o selo verde da sidebar; o
 * hook faz polling aqui — sem realtime no passo 4).
 */
export async function GET() {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const { count, error } = await db
    .from('conversations')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', accountId)
    .gt('unread_count', 0)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ total: count ?? 0 })
}
