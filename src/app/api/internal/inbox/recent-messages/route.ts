import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/inbox/recent-messages?since=ISO — mensagens
 * criadas depois de `since` nas conversas da conta (o hook de
 * notificações do navegador faz polling aqui — sem realtime no
 * passo 4). Sem `since`, devolve as 50 mais recentes.
 */
export async function GET(request: Request) {
  const since = new URL(request.url).searchParams.get('since') ?? ''

  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  // `messages` não tem account_id — o escopo vem pelas conversas da conta.
  const { data: convs } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .order('last_message_at', { ascending: false })
    .limit(100)
  const ids = (convs ?? []).map((c) => c.id as string)
  if (ids.length === 0) return NextResponse.json({ messages: [] })

  let query = db
    .from('messages')
    .select('*')
    .in('conversation_id', ids)
    .order('created_at', { ascending: true })
    .limit(50)
  if (since) query = query.gt('created_at', since)

  const { data, error } = await query
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ messages: data ?? [] })
}
