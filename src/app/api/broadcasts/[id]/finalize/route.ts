import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * POST /api/broadcasts/[id]/finalize — fecha o status do broadcast
 * ao fim do loop de envio do wizard ('sent' ou 'failed'). Quando há
 * lease retido, o update só acontece se o lease ainda for o atual —
 * um envio concorrente não pode fechar a campanha alheia.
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
    status?: 'sent' | 'failed'
    heldLease?: string | null
  } | null
  if (!body || (body.status !== 'sent' && body.status !== 'failed')) {
    return NextResponse.json({ error: 'Status inválido.' }, { status: 400 })
  }

  let query = db
    .from('broadcasts')
    .update({ status: body.status, delivery_lease_until: null })
    .eq('id', id)
    .eq('account_id', accountId)
  if (body.heldLease) {
    query = query.eq('delivery_lease_until', body.heldLease)
  } else {
    query = query.is('delivery_lease_until', null)
  }
  const { error } = await query
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
