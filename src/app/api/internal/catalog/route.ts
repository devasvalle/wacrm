import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'

/**
 * GET /api/internal/catalog?include=tags,templates,customFields,pipelines,stages,firstContact
 *
 * Listas de referência da conta para os formulários do dashboard
 * (client components não podem consultar o banco). Cada `include`
 * devolve uma chave no JSON; nada é devolvido sem ser pedido.
 *
 * - tags: todas as tags, por nome.
 * - templates: só templates APPROVED (os únicos que o Meta deixa enviar).
 * - templatesAll: todos os templates (o thread mostra os já enviados,
 *   mesmo os que mudaram de status depois do envio).
 * - customFields: campos personalizados, por nome.
 * - pipelines / stages: pipelines e seus estágios, por posição.
 * - firstContact: o contato mais recente + seus valores de campos
 *   personalizados (prévia de personalização do broadcast).
 */
export async function GET(request: Request) {
  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  const include = new Set(
    new URL(request.url).searchParams.get('include')?.split(',') ?? [],
  )
  const out: Record<string, unknown> = {}

  if (include.has('tags')) {
    const { data, error } = await db
      .from('tags')
      .select('*')
      .eq('account_id', accountId)
      .order('name')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    out.tags = data ?? []
  }

  if (include.has('templates')) {
    const { data, error } = await db
      .from('message_templates')
      .select('*')
      .eq('account_id', accountId)
      .eq('status', 'APPROVED')
      .order('name')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    out.templates = data ?? []
  }

  if (include.has('templatesAll')) {
    const { data, error } = await db
      .from('message_templates')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    out.templatesAll = data ?? []
  }

  if (include.has('customFields')) {
    const { data, error } = await db
      .from('custom_fields')
      .select('*')
      .eq('account_id', accountId)
      .order('field_name')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    out.customFields = data ?? []
  }

  if (include.has('pipelines')) {
    const { data, error } = await db
      .from('pipelines')
      .select('*')
      .eq('account_id', accountId)
      .order('name')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    out.pipelines = data ?? []
  }

  if (include.has('stages')) {
    const { data, error } = await db
      .from('pipeline_stages')
      .select('*')
      .eq('account_id', accountId)
      .order('position')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    out.stages = data ?? []
  }

  if (include.has('firstContact')) {
    const { data: contact } = await db
      .from('contacts')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    out.firstContact = contact ?? null
    if (contact) {
      const { data: values } = await db
        .from('contact_custom_values')
        .select('custom_field_id, value')
        .eq('contact_id', contact.id)
      out.firstContactCustomValues = values ?? []
    } else {
      out.firstContactCustomValues = []
    }
  }

  return NextResponse.json(out)
}
