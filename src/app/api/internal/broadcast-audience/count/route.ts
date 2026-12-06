import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { countAudience, type AudienceConfig } from '@/lib/broadcast-audience'
import { db } from '@/lib/db/query-builder'

/**
 * POST /api/internal/broadcast-audience/count — quantos contatos a
 * audiência do wizard de broadcast alcançaria. Usado pelos passos 2 e 4
 * do wizard (client components).
 */
export async function POST(request: Request) {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const audience = (await request.json().catch(() => null)) as AudienceConfig | null
  if (!audience || typeof audience.type !== 'string') {
    return NextResponse.json({ error: 'Audiência inválida.' }, { status: 400 })
  }

  try {
    const count = await countAudience(db, audience, accountId)
    return NextResponse.json({ count })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Falha ao contar audiência.' },
      { status: 500 },
    )
  }
}
