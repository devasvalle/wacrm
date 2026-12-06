import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * PATCH /api/internal/contacts/[id] — edita nome/telefone/e-mail/
 * empresa do contato (o painel de detalhe).
 */
export async function PATCH(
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
    name?: string | null
    phone?: string
    email?: string | null
    company?: string | null
  } | null
  if (!body || typeof body.phone !== 'string' || !body.phone.trim()) {
    return NextResponse.json({ error: 'Telefone obrigatório.' }, { status: 400 })
  }

  const { data, error } = await db
    .from('contacts')
    .update({
      name: body.name ?? null,
      phone: body.phone.trim(),
      email: body.email ?? null,
      company: body.company ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .eq('account_id', accountId)
    .select()
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'Contato não encontrado.' }, { status: 404 })
  return NextResponse.json({ contact: data })
}
