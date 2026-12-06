import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * POST /api/internal/tags — cria uma tag (só admin+, como o RLS de
 * `tags` fazia). A listagem vem do catálogo (`include=tags`).
 */
export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof requireRole>>
  try {
    ctx = await requireRole('admin')
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    name?: string
    color?: string
  } | null
  if (!body || typeof body.name !== 'string' || !body.name.trim()) {
    return NextResponse.json({ error: 'Nome da tag obrigatório.' }, { status: 400 })
  }

  const { data, error } = await db
    .from('tags')
    .insert({
      user_id: ctx.userId,
      account_id: ctx.accountId,
      name: body.name.trim(),
      color: body.color ?? '#3b82f6',
    })
    .select()
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ tag: data }, { status: 201 })
}
