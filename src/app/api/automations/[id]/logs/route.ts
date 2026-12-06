import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * GET /api/automations/[id]/logs — a automação e seus 100 logs mais
 * recentes (com o contato de cada execução), para a página de logs
 * do dashboard (client component — não pode consultar o banco).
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

  const [{ data: automation, error: autErr }, { data: logs, error: logErr }] =
    await Promise.all([
      db
        .from('automations')
        .select('*')
        .eq('id', id)
        .eq('account_id', accountId)
        .maybeSingle(),
      db
        .from('automation_logs')
        .select('*, contact:contacts(id, name, phone)')
        .eq('automation_id', id)
        .eq('account_id', accountId)
        .order('created_at', { ascending: false })
        .limit(100),
    ])
  if (autErr) return NextResponse.json({ error: autErr.message }, { status: 500 })
  if (logErr) return NextResponse.json({ error: logErr.message }, { status: 500 })
  if (!automation) {
    return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
  }
  return NextResponse.json({ automation, logs: logs ?? [] })
}
