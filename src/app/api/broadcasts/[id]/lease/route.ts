import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import {
  acquireWizardDeliveryLease,
  renewWizardDeliveryLease,
} from '@/lib/whatsapp/broadcast-delivery-lease'

/**
 * POST /api/broadcasts/[id]/lease — adquire ou renova o lease de
 * envio do wizard (só um envio por vez por broadcast). O broadcast
 * precisa pertencer à conta da sessão.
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
    action?: 'acquire' | 'renew'
    held?: string
  } | null

  const { data: broadcast } = await db
    .from('broadcasts')
    .select('id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (!broadcast) {
    return NextResponse.json({ error: 'Broadcast não encontrado.' }, { status: 404 })
  }

  const result =
    body?.action === 'renew' && body.held
      ? await renewWizardDeliveryLease(db, id, body.held)
      : await acquireWizardDeliveryLease(db, id)
  return NextResponse.json(result)
}
