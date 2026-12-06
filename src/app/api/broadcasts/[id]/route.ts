import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { isBroadcastDeliveryInFlight } from '@/lib/whatsapp/broadcast-delivery-lease'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * GET /api/broadcasts/[id] — o broadcast, seus destinatários (com o
 * contato embutido) e se há envio em andamento, para a página de
 * detalhe do dashboard.
 *
 * DELETE /api/broadcasts/[id] — apaga o broadcast; os destinatários
 * somem por CASCADE (migration 001).
 */
export async function GET(
  _request: Request,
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

  const { data: broadcast, error } = await db
    .from('broadcasts')
    .select('*')
    .eq('id', id)
    .eq('account_id', accountId)
    .single()
  if (error || !broadcast) {
    return NextResponse.json(
      { error: error?.message ?? t('common.notFound') },
      { status: 404 },
    )
  }

  const { data: recipients, error: recErr } = await db
    .from('broadcast_recipients')
    .select('*, contact:contacts(*)')
    .eq('broadcast_id', id)
    .order('created_at', { ascending: false })
    .order('id')
  if (recErr) return NextResponse.json({ error: recErr.message }, { status: 500 })

  return NextResponse.json({
    broadcast,
    recipients: recipients ?? [],
    deliveryInFlight: await isBroadcastDeliveryInFlight(db, id),
  })
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const { error } = await db
    .from('broadcasts')
    .delete()
    .eq('id', id)
    .eq('account_id', ctx.accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
