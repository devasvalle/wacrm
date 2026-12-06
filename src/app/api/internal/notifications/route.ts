import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/notifications — as 100 notificações mais recentes
 * da conta, com os nomes dos atores (perfis) e dos contatos
 * referenciados já resolvidos (a cópia em inglês é traduzida no
 * navegador a partir dessas referências).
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
    .from('notifications')
    .select('*')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const rows = (data ?? []) as {
    actor_user_id?: string | null
    contact_id?: string | null
  }[]
  const actorIds = [...new Set(rows.flatMap((r) => (r.actor_user_id ? [r.actor_user_id] : [])))]
  const contactIds = [...new Set(rows.flatMap((r) => (r.contact_id ? [r.contact_id] : [])))]

  const [actors, contacts] = await Promise.all([
    actorIds.length > 0
      ? db
          .from<{ user_id: string; full_name: string | null }>('profiles')
          .select('user_id, full_name')
          .eq('account_id', accountId)
          .in('user_id', actorIds)
      : Promise.resolve({ data: [] as { user_id: string; full_name: string | null }[] }),
    contactIds.length > 0
      ? db
          .from<{ id: string; name: string | null; phone: string }>('contacts')
          .select('id, name, phone')
          .eq('account_id', accountId)
          .in('id', contactIds)
      : Promise.resolve({
          data: [] as { id: string; name: string | null; phone: string }[],
        }),
  ])

  return NextResponse.json({
    notifications: rows,
    actorNames: Object.fromEntries(
      (actors.data ?? []).map((row) => [row.user_id, row.full_name?.trim() || '']),
    ),
    contactNames: Object.fromEntries(
      (contacts.data ?? []).map((row) => [
        row.id,
        row.name?.trim() || row.phone || '',
      ]),
    ),
  })
}

