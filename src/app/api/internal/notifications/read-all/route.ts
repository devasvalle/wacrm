import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * POST /api/internal/notifications/read-all — marca todas as
 * notificações não lidas da conta como lidas.
 */
export async function POST() {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const now = new Date().toISOString()
  const { error } = await db
    .from('notifications')
    .update({ read_at: now })
    .eq('account_id', accountId)
    .is('read_at', null)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true, read_at: now })
}
