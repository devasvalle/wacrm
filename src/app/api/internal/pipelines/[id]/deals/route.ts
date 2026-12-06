import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/pipelines/[id]/deals — os deals de um pipeline,
 * com o contato e o responsável embutidos.
 */
export async function GET(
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
    .from('deals')
    .select('*, contact:contacts(*), assignee:profiles!deals_assigned_to_fkey(*)')
    .eq('pipeline_id', id)
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ deals: data ?? [] })
}
