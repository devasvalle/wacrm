import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * POST /api/internal/pipelines/[id]/stages — adiciona um estágio ao
 * pipeline (o diálogo de configurações do pipeline).
 */
export async function POST(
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
    color?: string | null
    position?: number
  } | null
  if (!body || typeof body.name !== 'string' || !body.name.trim()) {
    return NextResponse.json({ error: 'Nome do estágio obrigatório.' }, { status: 400 })
  }

  const { data: pipeline } = await db
    .from('pipelines')
    .select('id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (!pipeline) {
    return NextResponse.json({ error: 'Pipeline não encontrado.' }, { status: 404 })
  }

  const { data, error } = await db
    .from('pipeline_stages')
    .insert({
      pipeline_id: id,
      name: body.name.trim(),
      color: body.color ?? null,
      position: body.position ?? 0,
    })
    .select()
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ stage: data }, { status: 201 })
}
