import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

interface RecipientUpdate {
  id: string
  status: 'sent' | 'failed'
  whatsapp_message_id?: string | null
  error_message?: string | null
}

/**
 * POST /api/broadcasts/[id]/recipients/mark — atualiza em lote o
 * status dos destinatários após cada leva de envio do wizard. O
 * broadcast precisa pertencer à conta da sessão.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    updates?: RecipientUpdate[]
  } | null
  if (!body || !Array.isArray(body.updates) || body.updates.length === 0) {
    return NextResponse.json({ error: 'Nenhuma atualização enviada.' }, { status: 400 })
  }

  const { data: broadcast } = await db
    .from('broadcasts')
    .select('id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (!broadcast) {
    return NextResponse.json({ error: 'Broadcast não encontrado.' }, { status: 404 })
  }

  for (const u of body.updates) {
    if (!u.id || (u.status !== 'sent' && u.status !== 'failed')) continue
    await db
      .from('broadcast_recipients')
      .update({
        status: u.status,
        sent_at: u.status === 'sent' ? new Date().toISOString() : null,
        whatsapp_message_id: u.whatsapp_message_id ?? null,
        error_message: u.error_message ?? null,
      })
      .eq('id', u.id)
      .eq('broadcast_id', id)
  }
  return NextResponse.json({ ok: true })
}
