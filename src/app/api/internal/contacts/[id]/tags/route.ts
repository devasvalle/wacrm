import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/contacts/[id]/tags — os vínculos tag↔contato de
 * um contato, para o formulário de edição (a página de contatos).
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

  const { data: contact } = await db
    .from('contacts')
    .select('id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (!contact) {
    return NextResponse.json({ error: 'Contato não encontrado.' }, { status: 404 })
  }

  const { data, error } = await db
    .from('contact_tags')
    .select('*')
    .eq('contact_id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ tags: data ?? [] })
}
