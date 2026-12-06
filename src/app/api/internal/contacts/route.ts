import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import {
  contactSearchFilter,
  contactSearchPattern,
} from '@/lib/contacts/search-filter'
import { db } from '@/lib/db/query-builder'
import { isUniqueViolation } from '@/lib/contacts/dedupe'
import type { Contact, Tag } from '@/types'

const PAGE_SIZE = 25

/**
 * GET /api/internal/contacts?search=&page=&tagIds=a,b — a lista
 * paginada da página de contatos do dashboard, com as tags de cada
 * contato já embutidas. Com filtro de tags, usa o RPC
 * `filter_contacts_by_tags` (migration 025); sem ele, a query direta
 * com contagem exata.
 *
 * DELETE /api/internal/contacts — apaga um ou vários contatos
 * (exclusão simples e em massa da mesma página).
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
  const term = (url.searchParams.get('search') ?? '').trim()
  const page = Math.max(Number(url.searchParams.get('page') ?? 0) || 0, 0)
  const tagIds = (url.searchParams.get('tagIds') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const from = page * PAGE_SIZE
  const to = from + PAGE_SIZE - 1

  let contactRows: Contact[]
  let totalCount: number

  try {
    if (tagIds.length > 0) {
      const { data, error } = await db.rpc<
        { contact: Contact; total_count: number }[]
      >('filter_contacts_by_tags', {
        _account_id: accountId,
        p_tag_ids: tagIds,
        p_search: contactSearchPattern(term),
        p_limit: PAGE_SIZE,
        p_offset: from,
      })
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      const rows = data ?? []
      contactRows = rows.map((r) => r.contact)
      totalCount = rows.length > 0 ? Number(rows[0].total_count) : 0
    } else {
      let query = db
        .from<Contact>('contacts')
        .select('*', { count: 'exact' })
        .eq('account_id', accountId)
        .order('created_at', { ascending: false })
        .range(from, to)
      const searchFilter = contactSearchFilter(term, { includeEmail: true })
      if (searchFilter) query = query.or(searchFilter)
      const { data, count, error } = await query
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      contactRows = data ?? []
      totalCount = count ?? 0
    }

    if (contactRows.length === 0) {
      return NextResponse.json({ contacts: [], totalCount })
    }

    const contactIds = contactRows.map((c) => c.id)
    const { data: contactTags } = await db
      .from<{ contact_id: string; tag_id: string }>('contact_tags')
      .select('contact_id, tag_id')
      .in('contact_id', contactIds)
    const tagIdsInPage = [...new Set((contactTags ?? []).map((ct) => ct.tag_id))]
    const { data: tags } =
      tagIdsInPage.length > 0
        ? await db
            .from<Tag>('tags')
            .select('*')
            .eq('account_id', accountId)
            .in('id', tagIdsInPage)
        : { data: [] as Tag[] }
    const tagById = new Map((tags ?? []).map((t) => [t.id, t]))
    const tagsByContact: Record<string, Tag[]> = {}
    for (const ct of contactTags ?? []) {
      const tag = tagById.get(ct.tag_id)
      if (!tag) continue
      ;(tagsByContact[ct.contact_id] ??= []).push(tag)
    }

    return NextResponse.json({
      contacts: contactRows.map((c) => ({
        ...c,
        tags: tagsByContact[c.id] ?? [],
      })),
      totalCount,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Falha ao listar contatos.' },
      { status: 500 },
    )
  }
}

export async function DELETE(request: Request) {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as { ids?: string[] } | null
  const ids = (body?.ids ?? []).filter((id) => typeof id === 'string' && id)
  if (ids.length === 0) {
    return NextResponse.json({ error: 'Nenhum contato informado.' }, { status: 400 })
  }

  const { error } = await db
    .from('contacts')
    .delete()
    .eq('account_id', accountId)
    .in('id', ids)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

/**
 * POST /api/internal/contacts — cria um contato (o formulário de
 * contato). Telefone duplicado na conta devolve 409.
 */
export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    name?: string | null
    phone?: string
    email?: string | null
    company?: string | null
  } | null
  if (!body || typeof body.phone !== 'string' || !body.phone.trim()) {
    return NextResponse.json({ error: 'Telefone obrigatório.' }, { status: 400 })
  }

  const { data, error } = await db
    .from('contacts')
    .insert({
      user_id: ctx.userId,
      account_id: ctx.accountId,
      name: body.name ?? null,
      phone: body.phone.trim(),
      email: body.email ?? null,
      company: body.company ?? null,
    })
    .select('id')
    .single()
  if (error) {
    if (isUniqueViolation(error)) {
      return NextResponse.json(
        { error: 'duplicate', message: 'Já existe um contato com este telefone.' },
        { status: 409 },
      )
    }
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
  return NextResponse.json({ contact: data }, { status: 201 })
}
