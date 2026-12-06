import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { loadActivity } from '@/lib/dashboard/queries'

/**
 * GET /api/internal/dashboard/activity?limit=50 — o feed de
 * atividade recente do dashboard (mensagens, contatos, deals,
 * broadcasts, logs de automação).
 */
export async function GET(request: Request) {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const limit = Math.max(
    Number(new URL(request.url).searchParams.get('limit') ?? 50) || 50,
    1,
  )

  try {
    const activity = await loadActivity(db, limit, accountId)
    return NextResponse.json({ activity })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Falha ao carregar a atividade.' },
      { status: 500 },
    )
  }
}
