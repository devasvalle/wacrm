import { db, type DbClient } from '@/lib/db/query-builder';

import { allowedPredecessors, isRecipientStatus } from '@/lib/broadcast-status';
import { bumpBroadcastCountsViaRpc } from '@/lib/db/broadcast-counts';

export const BROADCAST_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecipientStatusFailure {
  code: number;
  title: string;
  details: string | null;
}

export interface RecipientStatusEvent {
  whatsappMessageId: string;
  status: string;
  occurredAt: string;
  failure: RecipientStatusFailure | null;
}

export type RecipientStatusOutcome = 'updated' | 'skipped' | 'error';

function failureMessage(failure: RecipientStatusFailure): string {
  return (
    `[${failure.code}] ${failure.title}` +
    (failure.details ? `: ${failure.details}` : '')
  );
}

export async function applyBroadcastRecipientStatus(
  db: DbClient,
  event: RecipientStatusEvent
): Promise<RecipientStatusOutcome> {
  if (!isRecipientStatus(event.status)) return 'skipped';
  const predecessors = allowedPredecessors(event.status);
  if (predecessors.length === 0) return 'skipped';

  const update: Record<string, unknown> = { status: event.status };
  if (event.status === 'sent') update.sent_at = event.occurredAt;
  if (event.status === 'delivered') update.delivered_at = event.occurredAt;
  if (event.status === 'read') update.read_at = event.occurredAt;
  if (event.failure) update.error_message = failureMessage(event.failure);

  // O ajuste dos contadores do `broadcasts` pai precisa do status
  // antigo (o trigger Postgres via OLD/NEW). Lê-lo antes do UPDATE
  // guardado: se outro webhook avançar a linha no meio do caminho,
  // o UPDATE não casa nada e nenhum ajuste é feito.
  const { data: before } = await db
    .from('broadcast_recipients')
    .select('id, broadcast_id, status')
    .eq('whatsapp_message_id', event.whatsappMessageId)
    .in('status', predecessors);
  const beforeRows = ((before ?? []) as {
    id: string;
    broadcast_id: string;
    status: string;
  }[])
    // Fotografia: o UPDATE abaixo pode mutar estas linhas no mesmo
    // objeto (o cliente real devolve cópias, mas nada garante isso)
    // — o ajuste precisa do status ANTIGO.
    .map((r) => ({ id: r.id, broadcast_id: r.broadcast_id, status: r.status }));

  const { data, error } = await db
    .from('broadcast_recipients')
    .update(update)
    .eq('whatsapp_message_id', event.whatsappMessageId)
    .in('status', predecessors)
    .select('id');

  if (error) {
    console.error('Error updating broadcast recipient status:', error);
    return 'error';
  }
  const updated = (data ?? []) as { id: string }[];
  if (updated.length === 0) return 'skipped';
  const updatedIds = new Set(updated.map((r) => r.id));
  for (const row of beforeRows) {
    if (!updatedIds.has(row.id)) continue;
    // Best-effort: o contador nunca trava o webhook.
    await bumpBroadcastCountsViaRpc(db, row.broadcast_id, row.status, event.status);
  }
  return 'updated';
}

interface LatestBroadcastRecipient {
  id: string;
  broadcast_id: string;
  status: string;
  sent_at: string | null;
}

export function isReplyAttributable(
  recipient: { id: string; status: string; sent_at: string | null },
  now: Date
): boolean {
  if (!isRecipientStatus(recipient.status)) return false;
  if (!allowedPredecessors('replied').includes(recipient.status)) return false;
  if (!recipient.sent_at) return false;
  const sentAt = Date.parse(recipient.sent_at);
  if (Number.isNaN(sentAt)) return false;
  return now.getTime() - sentAt <= BROADCAST_REPLY_WINDOW_MS;
}

export async function flagBroadcastReply(
  db: DbClient,
  accountId: string,
  contactId: string,
  now: Date = new Date()
): Promise<RecipientStatusOutcome> {
  const { data: rows, error } = await db
    .from('broadcast_recipients')
    .select('id, broadcast_id, status, sent_at, broadcasts!inner(account_id)')
    .eq('contact_id', contactId)
    .eq('broadcasts.account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(1);

  if (error) {
    console.error('Error fetching latest broadcast recipient:', error);
    return 'error';
  }
  const latest = (rows?.[0] ?? null) as LatestBroadcastRecipient | null;
  if (!latest || !isReplyAttributable(latest, now)) return 'skipped';
  // Fotografia do status antigo (ver applyBroadcastRecipientStatus).
  const oldStatus = latest.status;
  const broadcastId = latest.broadcast_id;

  const { data: updated, error: updateError } = await db
    .from('broadcast_recipients')
    .update({ status: 'replied', replied_at: now.toISOString() })
    .eq('id', latest.id)
    .in('status', allowedPredecessors('replied'))
    .select('id');

  if (updateError) {
    console.error('Error marking broadcast recipient replied:', updateError);
    return 'error';
  }
  if (!updated || updated.length === 0) return 'skipped';
  // O `replied_count` (e os degraus abaixo dele) avança aqui — o
  // ajuste que o trigger fazia ao ver a transição para 'replied'.
  await bumpBroadcastCountsViaRpc(db, broadcastId, oldStatus, 'replied');
  return 'updated';
}
