import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

interface CustomValueUpsert {
  contact_id: string
  custom_field_id: string
  value: string | null
}

/**
 * POST /api/internal/contacts/[id]/custom-values — salva os valores
 * de campos personalizados do contato (upserts + limpezas), como o
 * painel de detalhe já calculava no navegador.
 */
export async function POST(
  request: Request,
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

  const body = (await request.json().catch(() => null)) as {
    upserts?: CustomValueUpsert[]
    clearedFieldIds?: string[]
  } | null
  if (!body) {
    return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 })
  }

  const { data: contact } = await db
    .from('contacts')
    .select('id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (!contact) {
    return NextResponse.json({ error: 'Contato não encontrado.' }, { status: 404 })
  }

  const upserts = (body.upserts ?? []).filter((u) => u.contact_id === id)
  if (upserts.length > 0) {
    const { error } = await db
      .from('contact_custom_values')
      .upsert(upserts, { onConflict: 'contact_id,custom_field_id' })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  const cleared = (body.clearedFieldIds ?? []).filter(Boolean)
  if (cleared.length > 0) {
    const { error } = await db
      .from('contact_custom_values')
      .delete()
      .eq('contact_id', id)
      .in('custom_field_id', cleared)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ ok: true })
}
