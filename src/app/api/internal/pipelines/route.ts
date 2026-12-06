import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

interface StageInput {
  name: string
  color?: string | null
  position: number
}

/**
 * POST /api/internal/pipelines — cria um pipeline com seus estágios
 * iniciais (usado tanto pelo "semear pipeline padrão" quanto pelo
 * "novo pipeline" da página de pipelines; os nomes dos estágios vêm
 * traduzidos do navegador).
 */
export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    name?: string
    stages?: StageInput[]
  } | null
  if (!body || typeof body.name !== 'string' || !body.name.trim()) {
    return NextResponse.json({ error: 'Nome do pipeline obrigatório.' }, { status: 400 })
  }

  const { data: pipeline, error } = await db
    .from('pipelines')
    .insert({
      user_id: ctx.userId,
      account_id: ctx.accountId,
      name: body.name.trim(),
    })
    .select()
    .single()
  if (error || !pipeline) {
    return NextResponse.json(
      { error: error?.message ?? 'Falha ao criar o pipeline.' },
      { status: 500 },
    )
  }

  const stages = (body.stages ?? []).filter((s) => s.name?.trim())
  if (stages.length > 0) {
    const { error: stagesErr } = await db.from('pipeline_stages').insert(
      stages.map((s) => ({
        pipeline_id: pipeline.id,
        name: s.name.trim(),
        color: s.color ?? null,
        position: s.position ?? 0,
      })),
    )
    if (stagesErr) {
      return NextResponse.json({ error: stagesErr.message }, { status: 500 })
    }
  }

  return NextResponse.json({ pipeline }, { status: 201 })
}
