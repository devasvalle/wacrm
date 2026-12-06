import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { CONVERSATION_SELECT } from '@/lib/inbox/conversations'

/**
 * GET /api/internal/inbox/conversations — todas as conversas da
 * conta (com o contato embutido), para a lista do inbox.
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
    .from('conversations')
    .select(CONVERSATION_SELECT)
    .eq('account_id', accountId)
    .order('last_message_at', { ascending: false })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ conversations: data ?? [] })
}
