import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { conversationClosedAtPatch } from '@/lib/db/closed-at'
import { CONVERSATION_SELECT } from '@/lib/inbox/conversations'
import { notifyConversationAssigned } from '@/lib/notifications/assigned'
import { publishRealtimeConversation } from '@/lib/realtime/hub'

/**
 * GET /api/internal/inbox/conversations/[id] — uma conversa com o
 * contato embutido, para o "hydrate" do inbox (eventos de realtime
 * chegam sem o contato).
 *
 * POST /api/internal/inbox/conversations/[id] — zera o
 * `unread_count` da conversa ao abri-la / ao ler as mensagens.
 *
 * PATCH /api/internal/inbox/conversations/[id] — muda `status` ou
 * `assigned_agent_id` da conversa (o thread).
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

  const { data, error } = await db
    .from('conversations')
    .select(CONVERSATION_SELECT)
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'Conversa não encontrada.' }, { status: 404 })
  return NextResponse.json({ conversation: data })
}

export async function POST(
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

  const { error } = await db
    .from('conversations')
    .update({ unread_count: 0 })
    .eq('id', id)
    .eq('account_id', accountId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  let accountId: string
  let userId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
    userId = ctx.userId
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    status?: string
    assigned_agent_id?: string | null
  } | null
  if (!body || (body.status === undefined && body.assigned_agent_id === undefined)) {
    return NextResponse.json({ error: 'Nada para atualizar.' }, { status: 400 })
  }

  // A linha atual é necessária para os três comportamentos que no
  // Postgres viviam em triggers (passo 6): carimbar `closed_at`
  // (059), validar o membro atribuído (055) e notificar a
  // atribuição (027/055).
  const { data: current, error: loadErr } = await db
    .from('conversations')
    .select('id, status, closed_at, assigned_agent_id, contact_id')
    .eq('id', id)
    .eq('account_id', accountId)
    .maybeSingle()
  if (loadErr) return NextResponse.json({ error: loadErr.message }, { status: 500 })
  if (!current) return NextResponse.json({ error: 'Conversa não encontrada.' }, { status: 404 })
  const currentRow = current as {
    status: string | null
    closed_at: string | null
    assigned_agent_id: string | null
    contact_id: string | null
  }

  const patch: Record<string, unknown> = {}
  if (body.status !== undefined) {
    patch.status = body.status
    // `stamp_conversation_closed_at` (059): fechar carimba,
    // reabrir limpa, reescrever fechado mantém o carimbo.
    Object.assign(
      patch,
      conversationClosedAtPatch(
        { status: currentRow.status, closed_at: currentRow.closed_at },
        body.status,
        new Date().toISOString(),
      ),
    )
  }

  let effectiveAssignee = currentRow.assigned_agent_id
  if (body.assigned_agent_id !== undefined) {
    effectiveAssignee = body.assigned_agent_id
    if (effectiveAssignee !== null) {
      // `enforce_conversation_assignee_membership` (055): o agente
      // tem que ser membro da conta. Fora dela, o trigger mantinha
      // o antigo (se ele era membro) ou anulava — nunca errava.
      const { data: member } = await db
        .from('profiles')
        .select('user_id')
        .eq('user_id', effectiveAssignee)
        .eq('account_id', accountId)
        .maybeSingle()
      if (!member) {
        let oldIsMember = false
        if (currentRow.assigned_agent_id) {
          const { data: oldMember } = await db
            .from('profiles')
            .select('user_id')
            .eq('user_id', currentRow.assigned_agent_id)
            .eq('account_id', accountId)
            .maybeSingle()
          oldIsMember = !!oldMember
        }
        effectiveAssignee = oldIsMember ? currentRow.assigned_agent_id : null
      }
    }
    patch.assigned_agent_id = effectiveAssignee
  }

  const { data, error } = await db
    .from('conversations')
    .update(patch)
    .eq('id', id)
    .eq('account_id', accountId)
    .select('id, status, assigned_agent_id')
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // `notify_conversation_assigned` (027/055): só quando o agente
  // efetivo mudou e não é nulo; auto-atribuição não notifica.
  // Best-effort — nunca derruba a atribuição.
  if (
    body.assigned_agent_id !== undefined &&
    effectiveAssignee !== null &&
    effectiveAssignee !== currentRow.assigned_agent_id
  ) {
    await notifyConversationAssigned(db, {
      accountId,
      conversationId: id,
      contactId: currentRow.contact_id,
      assigneeUserId: effectiveAssignee,
      actorUserId: userId,
    })
  }

  // Realtime (passo 7): a lista e a conversa aberta veem a mudança
  // de status/atribuição na hora.
  publishRealtimeConversation(accountId, 'UPDATE', { ...data })
  return NextResponse.json({ conversation: data })
}
