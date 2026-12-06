import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { loadOverview, parseOverviewRange } from '@/lib/dashboard/overview'

/**
 * GET /api/internal/dashboard/overview?days=7&tz=America/Bahia —
 * o resumo do dashboard (KPIs, atenção, volume, pipeline, campanhas).
 */
export async function GET(request: Request) {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const url = new URL(request.url)
  const days = parseOverviewRange(url.searchParams.get('range'))
  const tz = url.searchParams.get('tz') ?? 'UTC'

  try {
    const overview = await loadOverview(db, days, tz, accountId)
    return NextResponse.json(overview)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Falha ao carregar o resumo.' },
      { status: 500 },
    )
  }
}
