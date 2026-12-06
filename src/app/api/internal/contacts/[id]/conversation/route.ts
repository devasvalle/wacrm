import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/contacts/[id]/conversation — a conversa mais
 * recente do contato (o formulário de deal mostra o link para ela).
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

  const { data } = await db
    .from('conversations')
    .select('*')
    .eq('contact_id', id)
    .eq('account_id', accountId)
    .order('last_message_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return NextResponse.json({ conversation: data ?? null })
}
