import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * POST /api/internal/presence/touch — registra o "batimento" de
 * presença da aba atual (substitui o RPC `touch_presence` do
 * Postgres: upsert em `member_presence` com `last_seen_at` agora).
 */
export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    status?: string
  } | null
  const status = body?.status === 'away' ? 'away' : 'online'

  const { error } = await db.from('member_presence').upsert(
    {
      user_id: ctx.userId,
      account_id: ctx.accountId,
      status,
      last_seen_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' },
  )
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
