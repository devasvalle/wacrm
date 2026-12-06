import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * GET /api/broadcasts — lista os broadcasts da conta (mais recentes
 * primeiro), para a página de broadcasts do dashboard.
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
    .from('broadcasts')
    .select('*')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ broadcasts: data ?? [] })
}

/**
 * POST /api/broadcasts — salva um broadcast como rascunho (a página
 * "novo broadcast" do dashboard). `user_id`/`account_id` vêm da
 * sessão — o navegador não os envia.
 */
export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as Record<
    string,
    unknown
  > | null
  if (!body || typeof body.name !== 'string' || !body.name.trim()) {
    return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 })
  }
  if (typeof body.template_name !== 'string' || !body.template_name) {
    return NextResponse.json(
      { error: t('common.invalidRequestBody') },
      { status: 400 },
    )
  }

  const { data, error } = await db
    .from('broadcasts')
    .insert({
      user_id: ctx.userId,
      account_id: ctx.accountId,
      name: (body.name as string).trim(),
      template_name: body.template_name,
      template_language: body.template_language ?? 'en_US',
      template_variables: body.template_variables ?? null,
      audience_filter: body.audience_filter ?? null,
      status: 'draft',
      total_recipients: 0,
      sent_count: 0,
      delivered_count: 0,
      read_count: 0,
      replied_count: 0,
      failed_count: 0,
    })
    .select()
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ broadcast: data }, { status: 201 })
}
