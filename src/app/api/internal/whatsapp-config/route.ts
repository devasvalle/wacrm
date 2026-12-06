import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/whatsapp-config — a linha bruta de
 * `whatsapp_config` da conta (a tela de configurações do WhatsApp
 * mostra o que está no banco; o token vem só como "existe ou não",
 * nunca o valor cifrado).
 *
 * PATCH — atualiza `mirror_inbound_media` (o interruptor da mesma
 * tela). O resto (token, ids) passa por POST /api/whatsapp/config,
 * que verifica com a Meta e cifra o token no servidor.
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
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ config: null })
  return NextResponse.json({
    config: {
      ...data,
      // Nunca devolver o token cifrado ao navegador: só dizer se existe.
      verify_token: data.verify_token ? true : null,
      access_token: data.access_token ? true : null,
    },
  })
}

export async function PATCH(request: Request) {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    mirror_inbound_media?: boolean
  } | null
  if (!body || typeof body.mirror_inbound_media !== 'boolean') {
    return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 })
  }

  const { error } = await db
    .from('whatsapp_config')
    .update({ mirror_inbound_media: body.mirror_inbound_media })
    .eq('account_id', accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
