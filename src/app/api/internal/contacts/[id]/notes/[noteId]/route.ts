import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * DELETE /api/internal/contacts/[id]/notes/[noteId] — apaga uma nota
 * do contato (o painel de detalhe). A nota precisa pertencer a um
 * contato da conta.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string; noteId: string }> },
) {
  const { id, noteId } = await params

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

  const { error } = await db
    .from('contact_notes')
    .delete()
    .eq('id', noteId)
    .eq('contact_id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
