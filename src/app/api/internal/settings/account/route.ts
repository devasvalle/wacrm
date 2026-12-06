import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/settings/account — os campos da conta que as
 * telas de configurações editam (meta de resposta do inbox, moeda
 * padrão dos deals).
 *
 * PATCH — salva esses campos (só admin+, como a policy
 * `accounts_update` do Supabase fazia).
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
    .from('accounts')
    .select('id, name, default_currency, reply_target_minutes')
    .eq('id', accountId)
    .maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'Conta não encontrada.' }, { status: 404 })
  return NextResponse.json({ account: data })
}

export async function PATCH(request: Request) {
  let ctx: Awaited<ReturnType<typeof requireRole>>
  try {
    ctx = await requireRole('admin')
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    reply_target_minutes?: number
    default_currency?: string
  } | null
  if (!body) return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 })

  const patch: Record<string, unknown> = {}
  if (
    typeof body.reply_target_minutes === 'number' &&
    Number.isInteger(body.reply_target_minutes) &&
    body.reply_target_minutes >= 1 &&
    body.reply_target_minutes <= 1440
  ) {
    patch.reply_target_minutes = body.reply_target_minutes
  }
  if (typeof body.default_currency === 'string' && /^[A-Z]{3}$/.test(body.default_currency)) {
    patch.default_currency = body.default_currency
  }
  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: 'Nada para atualizar.' }, { status: 400 })
  }

  const { error } = await db
    .from('accounts')
    .update(patch)
    .eq('id', ctx.accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
