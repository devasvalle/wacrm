import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/auth/profile — o perfil do usuário conectado e
 * o resumo da conta (o AuthProvider lia `profiles` + `accounts`
 * direto do navegador; agora é o servidor quem lê).
 */
export async function GET() {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const { data: profile, error } = await db
    .from('profiles')
    .select(
      'id, full_name, email, avatar_url, role, beta_features, account_id, account_role, created_at',
    )
    .eq('user_id', ctx.userId)
    .maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!profile) return NextResponse.json({ profile: null, account: null })

  let account: { id: string; name: string; default_currency: string } | null = null
  if (profile.account_id) {
    const { data: accountRow, error: accountErr } = await db
      .from('accounts')
      .select('id, name, default_currency')
      .eq('id', profile.account_id)
      .maybeSingle()
    if (accountErr) {
      console.error('[auth/profile] fetchAccount error:', accountErr.message)
    } else if (accountRow) {
      account = {
        id: accountRow.id,
        name: accountRow.name,
        default_currency: accountRow.default_currency ?? 'USD',
      }
    }
  }

  return NextResponse.json({ profile, account })
}

/**
 * PATCH /api/internal/auth/profile — atualiza nome e avatar do
 * perfil do usuário conectado (o formulário de perfil). A troca de
 * e-mail não existe no passo 3 (sem provedor de e-mail para a
 * confirmação) e não é aceita aqui.
 */
export async function PATCH(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    full_name?: string
    avatar_url?: string | null
  } | null
  if (!body) return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 })

  const patch: Record<string, unknown> = {}
  if (typeof body.full_name === 'string' && body.full_name.trim()) {
    patch.full_name = body.full_name.trim()
  }
  if ('avatar_url' in body) {
    patch.avatar_url = body.avatar_url ?? null
  }
  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: 'Nada para atualizar.' }, { status: 400 })
  }

  const { error } = await db
    .from('profiles')
    .update(patch)
    .eq('user_id', ctx.userId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
