import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/custom-fields — os campos personalizados da conta.
 *
 * POST — cria um campo (só admin+, como o RLS de `custom_fields`
 * fazia).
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
    .from('custom_fields')
    .select('*')
    .eq('account_id', accountId)
    .order('field_name')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ fields: data ?? [] })
}

export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof requireRole>>
  try {
    ctx = await requireRole('admin')
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    field_name?: string
    field_type?: string
  } | null
  if (!body || typeof body.field_name !== 'string' || !body.field_name.trim()) {
    return NextResponse.json({ error: 'Nome do campo obrigatório.' }, { status: 400 })
  }

  const { data, error } = await db
    .from('custom_fields')
    .insert({
      field_name: body.field_name.trim(),
      field_type: body.field_type ?? 'text',
      user_id: ctx.userId,
      account_id: ctx.accountId,
    })
    .select()
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ field: data }, { status: 201 })
}
