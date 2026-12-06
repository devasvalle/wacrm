import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * POST /api/internal/pipelines/deals — cria um deal (o formulário de
 * deal do kanban). `user_id`/`account_id` vêm da sessão.
 */
export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    title?: string
    value?: number
    currency?: string
    contact_id?: string
    pipeline_id?: string
    stage_id?: string
    assigned_to?: string | null
    notes?: string | null
    expected_close_date?: string | null
  } | null
  if (
    !body ||
    typeof body.title !== 'string' ||
    !body.title.trim() ||
    !body.contact_id ||
    !body.pipeline_id ||
    !body.stage_id
  ) {
    return NextResponse.json(
      { error: 'Título, contato, pipeline e estágio são obrigatórios.' },
      { status: 400 },
    )
  }

  const { data: pipeline } = await db
    .from('pipelines')
    .select('id')
    .eq('id', body.pipeline_id)
    .eq('account_id', ctx.accountId)
    .maybeSingle()
  if (!pipeline) {
    return NextResponse.json({ error: 'Pipeline não encontrado.' }, { status: 404 })
  }

  const { data, error } = await db
    .from('deals')
    .insert({
      title: body.title.trim(),
      value: body.value ?? 0,
      currency: body.currency ?? 'BRL',
      contact_id: body.contact_id,
      pipeline_id: body.pipeline_id,
      stage_id: body.stage_id,
      assigned_to: body.assigned_to ?? null,
      notes: body.notes ?? null,
      expected_close_date: body.expected_close_date ?? null,
      user_id: ctx.userId,
      account_id: ctx.accountId,
      status: 'open',
    })
    .select()
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ deal: data }, { status: 201 })
}
