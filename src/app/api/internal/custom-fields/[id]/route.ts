import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

async function fieldBelongsToAccount(id: string, accountId: string) {
  const { data } = await db
    .from('custom_fields')
    .select('id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  return !!data
}

/**
 * PATCH /api/internal/custom-fields/[id] — renomeia um campo
 * personalizado (só admin+).
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  let ctx: Awaited<ReturnType<typeof requireRole>>
  try {
    ctx = await requireRole('admin')
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    field_name?: string
  } | null
  if (!body || typeof body.field_name !== 'string' || !body.field_name.trim()) {
    return NextResponse.json({ error: 'Nome do campo obrigatório.' }, { status: 400 })
  }
  if (!(await fieldBelongsToAccount(id, ctx.accountId))) {
    return NextResponse.json({ error: 'Campo não encontrado.' }, { status: 404 })
  }

  const { error } = await db
    .from('custom_fields')
    .update({ field_name: body.field_name.trim() })
    .eq('id', id)
    .eq('account_id', ctx.accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

/**
 * DELETE /api/internal/custom-fields/[id] — apaga um campo
 * personalizado (só admin+).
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
    .from('custom_fields')
    .delete()
    .eq('id', id)
    .eq('account_id', accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
