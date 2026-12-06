import { db, type DbClient } from '@/lib/db/query-builder';
import {
  canAdvanceMessageStatus,
  furthestReachableStatus,
  isMessageStatus,
  statusesAdvanceableTo,
} from './message-status'

export interface MessageStatusFailure {
  code: number
  title: string
  details: string | null
}

export interface IncomingMessageStatus {
  wamid: string
  status: string
  failure: MessageStatusFailure | null
  statusAt: string | null
}

export interface AdvancedMessage {
  id: string
  conversation_id: string
}

interface AccountMessage extends AdvancedMessage {
  status: string
  sender_type: string
  ai_generated: boolean
}

interface PendingStatusRow {
  status: string
  error_code: number | null
  error_title: string | null
  error_details: string | null
}

export const PENDING_STATUS_TTL_MS = 24 * 60 * 60 * 1000

async function findAccountMessages(
  db: DbClient,
  accountId: string,
  wamid: string,
): Promise<AccountMessage[] | null> {
  const { data, error } = await db
    .from('messages')
    .select('id, conversation_id, status, sender_type, ai_generated, conversations!inner(account_id)')
    .eq('message_id', wamid)
    .eq('conversations.account_id', accountId)

  if (error) {
    console.error('[message-status] message lookup failed:', error.message)
    return null
  }
  return (data ?? []) as AccountMessage[]
}

async function advanceMessages(
  db: DbClient,
  rows: AccountMessage[],
  status: string,
  failure: MessageStatusFailure | null,
): Promise<AdvancedMessage[]> {
  const ids = rows
    .filter((row) => canAdvanceMessageStatus(row.status, status))
    .map((row) => row.id)
  if (ids.length === 0) return []

  const patch: Record<string, unknown> = { status }
  if (status === 'failed' && failure) {
    patch.error_code = failure.code
    patch.error_title = failure.title
    patch.error_details = failure.details
  }

  const { data, error } = await db
    .from('messages')
    .update(patch)
    .in('id', ids)
    .in('status', statusesAdvanceableTo(status))
    .select('id, conversation_id')

  if (error) {
    console.error('[message-status] status update failed:', error.message)
    return []
  }
  const advanced = (data ?? []) as AdvancedMessage[]

  // `track_conversation_message_times` (059): quando uma mensagem do
  // agente (ou gerada pela IA) vira 'failed', `last_reply_at` volta
  // para a última resposta não-falha — a falha não conta como
  // resposta. Best-effort: nunca trava o webhook.
  if (status === 'failed') {
    for (const msg of advanced) {
      const source = rows.find((row) => row.id === msg.id)
      if (!source) continue
      if (source.sender_type !== 'agent' && !source.ai_generated) continue
      await rollbackLastReplyAt(db, msg.conversation_id)
    }
  }
  return advanced
}

/** Última resposta válida da conversa, ou null quando não há nenhuma. */
async function rollbackLastReplyAt(db: DbClient, conversationId: string): Promise<void> {
  try {
    const toMs = (value: unknown): number | null => {
      if (value instanceof Date) return value.getTime()
      const ms = Date.parse(String(value ?? ''))
      return Number.isNaN(ms) ? null : ms
    }
    const times: number[] = []
    const { data } = await db
      .from('messages')
      .select('created_at')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'agent')
      .neq('status', 'failed')
    for (const row of (data ?? []) as { created_at: unknown }[]) {
      const ms = toMs(row.created_at)
      if (ms !== null) times.push(ms)
    }
    const { data: aiRows } = await db
      .from('messages')
      .select('created_at')
      .eq('conversation_id', conversationId)
      .eq('ai_generated', true)
      .neq('status', 'failed')
    for (const row of (aiRows ?? []) as { created_at: unknown }[]) {
      const ms = toMs(row.created_at)
      if (ms !== null) times.push(ms)
    }
    const lastReplyAt =
      times.length > 0 ? new Date(Math.max(...times)).toISOString() : null
    const { error } = await db
      .from('conversations')
      .update({ last_reply_at: lastReplyAt })
      .eq('id', conversationId)
    if (error) {
      console.error('[message-status] last_reply_at rollback failed:', error.message)
    }
  } catch (err) {
    console.error('[message-status] last_reply_at rollback threw:', err)
  }
}

async function storePendingStatus(
  db: DbClient,
  accountId: string,
  incoming: IncomingMessageStatus,
): Promise<void> {
  const { error } = await db.from('pending_message_statuses').upsert(
    {
      account_id: accountId,
      wamid: incoming.wamid,
      status: incoming.status,
      error_code: incoming.failure?.code ?? null,
      error_title: incoming.failure?.title ?? null,
      error_details: incoming.failure?.details ?? null,
      status_at: incoming.statusAt,
    },
    { onConflict: 'account_id,wamid,status', ignoreDuplicates: true },
  )
  if (error) {
    console.error('[message-status] parking early status failed:', error.message)
    return
  }

  const { error: pruneError } = await db
    .from('pending_message_statuses')
    .delete()
    .lt('created_at', new Date(Date.now() - PENDING_STATUS_TTL_MS).toISOString())
  if (pruneError) {
    console.error('[message-status] pruning stale early statuses failed:', pruneError.message)
  }
}

export async function applyPendingMessageStatuses(
  db: DbClient,
  accountId: string,
  wamid: string,
): Promise<AdvancedMessage[]> {
  if (!wamid) return []

  const { data: pending, error } = await db
    .from('pending_message_statuses')
    .select('status, error_code, error_title, error_details')
    .eq('account_id', accountId)
    .eq('wamid', wamid)

  if (error) {
    console.error('[message-status] early status lookup failed:', error.message)
    return []
  }
  const parked = (pending ?? []) as PendingStatusRow[]
  if (parked.length === 0) return []

  const rows = await findAccountMessages(db, accountId, wamid)
  if (!rows || rows.length === 0) return []

  const advanced: AdvancedMessage[] = []
  for (const row of rows) {
    const target = furthestReachableStatus(
      row.status,
      parked.map((p) => p.status),
    )
    if (!target) continue
    const failed = parked.find((p) => p.status === 'failed')
    const failure =
      target === 'failed' && failed && failed.error_code !== null
        ? {
            code: failed.error_code,
            title: failed.error_title ?? '',
            details: failed.error_details,
          }
        : null
    advanced.push(...(await advanceMessages(db, [row], target, failure)))
  }

  const { error: clearError } = await db
    .from('pending_message_statuses')
    .delete()
    .eq('account_id', accountId)
    .eq('wamid', wamid)
  if (clearError) {
    console.error('[message-status] clearing applied early statuses failed:', clearError.message)
  }

  return advanced
}

export async function applyMessageStatus(
  db: DbClient,
  accountId: string,
  incoming: IncomingMessageStatus,
): Promise<AdvancedMessage[]> {
  if (!isMessageStatus(incoming.status)) return []
  const rows = await findAccountMessages(db, accountId, incoming.wamid)
  if (!rows) return []
  if (rows.length > 0) {
    return advanceMessages(db, rows, incoming.status, incoming.failure)
  }

  await storePendingStatus(db, accountId, incoming)
  return applyPendingMessageStatuses(db, accountId, incoming.wamid)
}
