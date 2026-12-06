import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/whatsapp-status — o `status` armazenado do
 * `whatsapp_config` da conta (sem validar contra a Meta — só o
 * banner "WhatsApp conectado" do inbox precisa disso).
 */
export async function GET() {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const { data } = await db
    .from('whatsapp_config')
    .select('status')
    .eq('account_id', accountId)
    .maybeSingle()
  return NextResponse.json({ connected: data?.status === 'connected' })
}
