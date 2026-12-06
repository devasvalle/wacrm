import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * POST /api/internal/contacts/[id]/notes — adiciona uma nota ao
 * contato (o painel de detalhe).
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    note_text?: string
  } | null
  if (!body || typeof body.note_text !== 'string' || !body.note_text.trim()) {
    return NextResponse.json({ error: 'Nota vazia.' }, { status: 400 })
  }

  const { data: contact } = await db
    .from('contacts')
    .select('id')
    .eq('id', id)
    .eq('account_id', ctx.accountId)
    .maybeSingle()
  if (!contact) {
    return NextResponse.json({ error: 'Contato não encontrado.' }, { status: 404 })
  }

  const { data, error } = await db
    .from('contact_notes')
    .insert({
      contact_id: id,
      account_id: ctx.accountId,
      user_id: ctx.userId,
      note_text: body.note_text.trim(),
    })
    .select()
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ note: data }, { status: 201 })
}
