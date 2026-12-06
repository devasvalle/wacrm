import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * DELETE /api/internal/pipelines/stages/[stageId] — apaga um estágio.
 * Recusa quando ainda há deals da conta nesse estágio (o FK falharia).
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ stageId: string }> },
) {
  const { stageId } = await params

  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const { data: stage } = await db
    .from('pipeline_stages')
    .select('id, pipeline_id')
    .eq('id', stageId)
    .maybeSingle()
  if (!stage) {
    return NextResponse.json({ error: 'Estágio não encontrado.' }, { status: 404 })
  }
  const { data: pipeline } = await db
    .from('pipelines')
    .select('id')
    .eq('id', stage.pipeline_id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (!pipeline) {
    return NextResponse.json({ error: 'Estágio não encontrado.' }, { status: 404 })
  }

  const { count } = await db
    .from('deals')
    .select('id', { count: 'exact', head: true })
    .eq('stage_id', stageId)
    .eq('account_id', accountId)
  if (count && count > 0) {
    return NextResponse.json(
      { error: 'Há deals neste estágio. Mova ou apague os deals primeiro.' },
      { status: 409 },
    )
  }

  const { error } = await db
    .from('pipeline_stages')
    .delete()
    .eq('id', stageId)
    .eq('pipeline_id', stage.pipeline_id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
