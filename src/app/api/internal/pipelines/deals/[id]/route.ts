import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { dealClosedAtPatch } from '@/lib/db/closed-at'

const UPDATABLE = [
  'title',
  'value',
  'currency',
  'contact_id',
  'pipeline_id',
  'stage_id',
  'assigned_to',
  'notes',
  'expected_close_date',
  'status',
] as const

/**
 * PATCH /api/internal/pipelines/deals/[id] — atualiza um deal: mover
 * de estágio no kanban, editar no formulário ou mudar o status
 * (ganho/perdido/reaberto).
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

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 })

  const patch: Record<string, unknown> = {}
  for (const key of UPDATABLE) {
    if (key in body) patch[key] = body[key]
  }
  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: 'Nada para atualizar.' }, { status: 400 })
  }

  if (patch.status !== undefined) {
    // `stamp_deal_closed_at` (059): ganhar/perder carimba
    // `closed_at`, reabrir limpa, trocar de final recarimba.
    const { data: current, error: loadErr } = await db
      .from('deals')
      .select('status, closed_at')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (loadErr) return NextResponse.json({ error: loadErr.message }, { status: 500 })
    if (!current) return NextResponse.json({ error: 'Deal não encontrado.' }, { status: 404 })
    const currentRow = current as { status: string | null; closed_at: string | null }
    Object.assign(
      patch,
      dealClosedAtPatch(
        { status: currentRow.status, closed_at: currentRow.closed_at },
        patch.status as string | null,
        new Date().toISOString(),
      ),
    )
  }

  const { error } = await db
    .from('deals')
    .update(patch)
    .eq('id', id)
    .eq('account_id', accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

/**
 * DELETE /api/internal/pipelines/deals/[id] — apaga um deal.
 */
export async function DELETE(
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

  const { error } = await db
    .from('deals')
    .delete()
    .eq('id', id)
    .eq('account_id', accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
