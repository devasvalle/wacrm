import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/contacts/[id]/detail — tudo que o painel de
 * detalhe do contato mostra: o contato, tags + vínculos, notas,
 * campos personalizados + valores e deals (com o estágio).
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

  const { data: contact, error } = await db
    .from('contacts')
    .select('*')
    .eq('id', id)
    .eq('account_id', accountId)
    .single()
  if (error || !contact) {
    return NextResponse.json(
      { error: error?.message ?? 'Contato não encontrado.' },
      { status: 404 },
    )
  }

  const [tagsRes, contactTagsRes, notesRes, fieldsRes, valuesRes, dealsRes] =
    await Promise.all([
      db.from('tags').select('*').eq('account_id', accountId).order('name'),
      db.from('contact_tags').select('tag_id').eq('contact_id', id),
      db
        .from('contact_notes')
        .select('*')
        .eq('contact_id', id)
        .order('created_at', { ascending: false }),
      db
        .from('custom_fields')
        .select('*')
        .eq('account_id', accountId)
        .order('field_name'),
      db.from('contact_custom_values').select('*').eq('contact_id', id),
      db
        .from('deals')
        .select('*, stage:pipeline_stages(*)')
        .eq('contact_id', id)
        .eq('account_id', accountId)
        .order('created_at', { ascending: false }),
    ])

  return NextResponse.json({
    contact,
    tags: tagsRes.data ?? [],
    contactTagIds: (contactTagsRes.data ?? []).map((r) => r.tag_id),
    notes: notesRes.data ?? [],
    customFields: fieldsRes.data ?? [],
    customValues: valuesRes.data ?? [],
    deals: dealsRes.data ?? [],
  })
}
