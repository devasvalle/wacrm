import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

interface StageUpdate {
  id: string
  name: string
  color?: string | null
  position: number
}

/**
 * PUT /api/internal/pipelines/[id] — renomeia o pipeline e salva os
 * estágios (ordem/nomes/cores) de uma só vez — o diálogo de
 * configurações do pipeline.
 */
export async function PUT(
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
    name?: string
    stages?: StageUpdate[]
  } | null
  if (!body) return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 })

  const { data: pipeline } = await db
    .from('pipelines')
    .select('id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (!pipeline) {
    return NextResponse.json({ error: 'Pipeline não encontrado.' }, { status: 404 })
  }

  if (typeof body.name === 'string' && body.name.trim()) {
    const { error } = await db
      .from('pipelines')
      .update({ name: body.name.trim() })
      .eq('id', id)
      .eq('account_id', accountId)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  // Só atualiza estágios que ainda existem neste pipeline (o navegador
  // já filtra os removidos; estágios novos entram pela rota de criação).
  const stages = (body.stages ?? []).filter((s) => s.id)
  if (stages.length > 0) {
    const { data: existing } = await db
      .from('pipeline_stages')
      .select('id')
      .eq('pipeline_id', id)
    const existingIds = new Set((existing ?? []).map((r) => r.id as string))
    for (const s of stages) {
      if (!existingIds.has(s.id)) continue
      const { error } = await db
        .from('pipeline_stages')
        .update({ name: s.name, color: s.color ?? null, position: s.position })
        .eq('id', s.id)
        .eq('pipeline_id', id)
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    }
  }

  return NextResponse.json({ ok: true })
}

/**
 * DELETE /api/internal/pipelines/[id] — apaga o pipeline; o
 * ON DELETE CASCADE do MySQL apaga os deals e os estágios.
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
    .from('pipelines')
    .delete()
    .eq('id', id)
    .eq('account_id', accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
