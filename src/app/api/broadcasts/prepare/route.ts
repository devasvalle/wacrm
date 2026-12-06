import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import {
  resolveAudienceContacts,
  type AudienceConfig,
} from '@/lib/broadcast-audience'
import {
  resolveVariables,
  type CustomValueIndex,
  type VariableMapping,
} from '@/lib/broadcast-variables'
import { normalizeKey } from '@/lib/contacts/dedupe'
import { db } from '@/lib/db/query-builder'
import { fetchAllInChunks, fetchAllPages } from '@/lib/db/paged-query'
import type { Contact } from '@/types'

interface PrepareBody {
  name: string
  template: { name: string; language?: string }
  audience: AudienceConfig
  variables?: Record<string, VariableMapping>
}

/**
 * Contatos CSV chegam como pares telefone/nome, não como linhas do
 * banco. Antes de inserir `broadcast_recipients` (cujo `contact_id`
 * referencia `contacts.id`), é preciso resolver cada número para um
 * contato real: busca os já existentes na conta e insere os que
 * faltam. A comparação usa o número normalizado — a mesma chave do
 * índice UNIQUE (account_id, phone_normalized) (migration 022).
 */
async function upsertCsvContacts(
  csvRows: { phone: string; name?: string }[],
  userId: string,
  accountId: string,
): Promise<Contact[]> {
  if (csvRows.length === 0) return []

  const uniqueByKey = new Map<string, { phone: string; name?: string }>()
  for (const row of csvRows) {
    const key = normalizeKey(row.phone)
    if (key && !uniqueByKey.has(key)) uniqueByKey.set(key, row)
  }
  const keys = [...uniqueByKey.keys()]

  const existing = await fetchAllInChunks<Contact, string>(
    keys,
    (slice, from, to) =>
      db
        .from<Contact>('contacts')
        .select('*')
        .eq('account_id', accountId)
        .in('phone_normalized', slice)
        .order('id')
        .range(from, to),
  )

  const byKey = new Map<string, Contact>()
  for (const c of existing) {
    const key = normalizeKey(c.phone ?? '')
    if (key) byKey.set(key, c)
  }

  const missing = keys
    .filter((k) => !byKey.has(k))
    .map((k) => uniqueByKey.get(k)!)
    .map((row) => ({
      user_id: userId,
      account_id: accountId,
      phone: row.phone,
      name: row.name ?? null,
    }))

  for (let i = 0; i < missing.length; i += 200) {
    const { data: inserted, error: insertErr } = await db
      .from('contacts')
      .insert(missing.slice(i, i + 200))
      .select()
    if (insertErr) throw new Error(insertErr.message)
    for (const c of (inserted ?? []) as Contact[]) {
      const key = normalizeKey(c.phone ?? '')
      if (key) byKey.set(key, c)
    }
  }

  return keys
    .map((k) => byKey.get(k))
    .filter((c): c is Contact => Boolean(c))
}

/**
 * POST /api/broadcasts/prepare — passos 1 a 4 do envio do wizard,
 * agora no servidor: resolve a audiência (inclui upsert dos contatos
 * CSV), cria o broadcast + destinatários numa transação (RPC
 * `create_broadcast_with_recipients`) com os `template_params` já
 * resolvidos por contato, e devolve os destinatários com o contato
 * embutido para o loop de envio do navegador.
 */
export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as PrepareBody | null
  if (
    !body ||
    typeof body.name !== 'string' ||
    !body.name.trim() ||
    !body.template?.name ||
    !body.audience
  ) {
    return NextResponse.json({ error: 'Dados do broadcast inválidos.' }, { status: 400 })
  }

  try {
    const contacts = await resolveAudienceContacts(
      db,
      body.audience,
      (rows) => upsertCsvContacts(rows, ctx.userId, ctx.accountId),
      ctx.accountId,
    )
    if (contacts.length === 0) {
      return NextResponse.json(
        { error: 'Nenhum contato para esta audiência.' },
        { status: 400 },
      )
    }

    // Valores personalizados ANTES do insert, para cada linha carregar
    // seus `template_params` resolvidos — é o que torna a campanha
    // retomável no servidor (issue #472).
    const customValueIndex: CustomValueIndex = new Map()
    const valueRows = await fetchAllInChunks<
      { contact_id: string; custom_field_id: string; value: string | null },
      string
    >(
      contacts.map((c) => c.id),
      (slice, from, to) =>
        db
          .from<{
            contact_id: string
            custom_field_id: string
            value: string | null
          }>('contact_custom_values')
          .select('contact_id, custom_field_id, value')
          .in('contact_id', slice)
          .order('id')
          .range(from, to),
    )
    for (const row of valueRows) {
      const bucket =
        customValueIndex.get(row.contact_id) ?? new Map<string, string>()
      bucket.set(row.custom_field_id, row.value ?? '')
      customValueIndex.set(row.contact_id, bucket)
    }

    const variables = body.variables ?? {}
    const paramsByContact = contacts.map((contact) =>
      resolveVariables(variables, contact, customValueIndex.get(contact.id)),
    )

    const { data: created, error: createErr } = await db.rpc<
      { broadcast_id: string; recipient_id: string; contact_id: string }[]
    >('create_broadcast_with_recipients', {
      p_account_id: ctx.accountId,
      p_user_id: ctx.userId,
      p_name: body.name.trim(),
      p_template_name: body.template.name,
      p_template_language: body.template.language ?? 'en_US',
      p_total_recipients: contacts.length,
      p_contact_ids: contacts.map((c) => c.id),
      p_template_params: paramsByContact,
    })
    if (createErr || !created || created.length === 0) {
      return NextResponse.json(
        { error: createErr?.message ?? 'Falha ao criar o broadcast.' },
        { status: 500 },
      )
    }

    const broadcastId = created[0].broadcast_id
    await db
      .from('broadcasts')
      .update({
        template_variables: variables,
        audience_filter: {
          type: body.audience.type,
          tagIds: body.audience.tagIds,
          customField: body.audience.customField,
          excludeTagIds: body.audience.excludeTagIds,
        },
      })
      .eq('id', broadcastId)
      .eq('account_id', ctx.accountId)

    const recipients = await fetchAllPages<{
      id: string
      contact: Contact | null
      template_params: unknown
    }>((from, to) =>
      db
        .from<{
          id: string
          contact: Contact | null
          template_params: unknown
        }>('broadcast_recipients')
        .select('*, contact:contacts(*)')
        .eq('broadcast_id', broadcastId)
        .order('id')
        .range(from, to),
    )

    return NextResponse.json({ broadcastId, recipients })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Falha ao preparar o broadcast.' },
      { status: 500 },
    )
  }
}
