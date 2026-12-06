import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * DELETE /api/internal/tags/[id] — apaga uma tag (só admin+). O
 * ON DELETE CASCADE desvincula a tag dos contatos.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  let accountId: string
  try {
    const ctx = await requireRole('admin')
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const { error } = await db
    .from('tags')
    .delete()
    .eq('id', id)
    .eq('account_id', accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
