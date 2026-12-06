// ============================================================
// Contadores agregados de broadcast — migrations 003 / 005.
//
// No Postgres, um trigger AFTER INSERT/UPDATE/DELETE em
// `broadcast_recipients` (`broadcast_recipient_aggregate_trigger`)
// mantinha os contadores do `broadcasts` pai, com a ajuda de dois
// auxiliares: `_bcast_cols_for_status(status)` (quais colunas um
// status alimenta) e `_bcast_bump(bid, coluna, delta)` (ajuste ±1
// com piso em zero). O MySQL não tem triggers aqui — cada escritor
// de `broadcast_recipients.status` chama `bumpBroadcastCounts`
// (via `db.rpc('bump_broadcast_counts', ...)` quando só tem o
// cliente, ou direto quando tem o pool) com o status antigo e o
// novo, e o ajuste acontece no mesmo UPDATE atômico.
//
// Modelo semântico (idêntico ao original):
//   sent_count      = destinatários com status em sent/delivered/read/replied
//   delivered_count = ... em delivered/read/replied
//   read_count      = ... em read/replied
//   replied_count   = status = 'replied'
//   failed_count    = status = 'failed'
//   pending não alimenta nenhuma coluna.
//
// `recomputeBroadcastCounts` é a rede de segurança do original
// (`recompute_broadcast_counts`): reconstrói os contadores do zero
// a partir das linhas, para o caso de alguma divergência (por
// exemplo, uma escrita concorrente entre a leitura do status antigo
// e o UPDATE guardado). Exposta como RPC de mesmo nome.
// ============================================================

import { query } from '@/lib/db';
import type { DbClient } from '@/lib/db/query-builder';

/** Colunas de contador de `broadcasts` alimentadas por um status. */
export type BroadcastCountColumn =
  | 'sent_count'
  | 'delivered_count'
  | 'read_count'
  | 'replied_count'
  | 'failed_count';

/**
 * Quais colunas um status alimenta — porte literal de
 * `_bcast_cols_for_status(s)` (005). Status desconhecido não
 * alimenta nada.
 */
export function broadcastCountColumns(status: string): BroadcastCountColumn[] {
  switch (status) {
    case 'sent':
      return ['sent_count'];
    case 'delivered':
      return ['sent_count', 'delivered_count'];
    case 'read':
      return ['sent_count', 'delivered_count', 'read_count'];
    case 'replied':
      return ['sent_count', 'delivered_count', 'read_count', 'replied_count'];
    case 'failed':
      return ['failed_count'];
    default:
      return [];
  }
}

/**
 * Ajustes líquidos de uma transição de status — o corpo do trigger
 * `broadcast_recipient_aggregate_trigger`: subtrai as colunas do
 * status antigo e soma as do novo. Transição para o mesmo status
 * (ou entre status que alimentam as mesmas colunas) não gera ajuste.
 */
export function broadcastCountDelta(
  oldStatus: string,
  newStatus: string,
): { column: BroadcastCountColumn; delta: number }[] {
  if (oldStatus === newStatus) return [];
  const counts = new Map<BroadcastCountColumn, number>();
  for (const column of broadcastCountColumns(oldStatus)) {
    counts.set(column, (counts.get(column) ?? 0) - 1);
  }
  for (const column of broadcastCountColumns(newStatus)) {
    counts.set(column, (counts.get(column) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, delta]) => delta !== 0)
    .map(([column, delta]) => ({ column, delta }));
}

/**
 * Aplica o ajuste incremental num único UPDATE atômico — porte de
 * `_bcast_bump` chamado pelo trigger. As colunas são constantes
 * internas (nunca vêm do chamador), então a interpolação é segura.
 * Sem ajuste líquido, não toca no banco. `times` aplica o mesmo
 * ajuste N vezes (lote de linhas com a mesma transição — o resume
 * marca milhares de uma vez sem N chamadas).
 */
export async function bumpBroadcastCounts(
  broadcastId: string,
  oldStatus: string,
  newStatus: string,
  times = 1,
): Promise<void> {
  const delta = broadcastCountDelta(oldStatus, newStatus);
  if (delta.length === 0 || times <= 0) return;
  const sets = delta
    .map(({ column, delta: d }) => {
      const total = d * times;
      return `\`${column}\` = GREATEST(0, \`${column}\` + ${total > 0 ? '+' : '-'}${Math.abs(total)})`;
    })
    .join(', ');
  await query(
    `UPDATE broadcasts SET ${sets}, updated_at = NOW(6) WHERE id = ?`,
    [broadcastId],
  );
}

/**
 * Reconstrói os contadores do zero a partir das linhas — porte
 * literal de `recompute_broadcast_counts(bid)` (003/005). Rede de
 * segurança para divergência; o caminho normal é o incremental.
 */
export async function recomputeBroadcastCounts(
  broadcastId: string,
): Promise<void> {
  await query(
    `UPDATE broadcasts b
     JOIN (
       SELECT
         COUNT(CASE WHEN status IN ('sent', 'delivered', 'read', 'replied') THEN 1 END) AS sent_count,
         COUNT(CASE WHEN status IN ('delivered', 'read', 'replied') THEN 1 END) AS delivered_count,
         COUNT(CASE WHEN status IN ('read', 'replied') THEN 1 END) AS read_count,
         COUNT(CASE WHEN status = 'replied' THEN 1 END) AS replied_count,
         COUNT(CASE WHEN status = 'failed' THEN 1 END) AS failed_count
       FROM broadcast_recipients
       WHERE broadcast_id = ?
     ) agg ON TRUE
     SET b.sent_count = agg.sent_count,
         b.delivered_count = agg.delivered_count,
         b.read_count = agg.read_count,
         b.replied_count = agg.replied_count,
         b.failed_count = agg.failed_count,
         b.updated_at = NOW(6)
     WHERE b.id = ?`,
    [broadcastId, broadcastId],
  );
}

/**
 * Ajuste incremental pelo cliente de dados (`db.rpc`), para os
 * escritores que só têm o `DbClient` (webhook, envio, resume).
 * Best-effort como o trigger original nunca travava a escrita que
 * o disparou: falha aqui é registrada e não derruba a entrega.
 * Devolve false quando nada foi ajustado (transição sem efeito) ou
 * quando o ajuste falhou.
 */
export async function bumpBroadcastCountsViaRpc(
  db: DbClient,
  broadcastId: string,
  oldStatus: string,
  newStatus: string,
  times = 1,
): Promise<boolean> {
  if (broadcastCountDelta(oldStatus, newStatus).length === 0) return false;
  try {
    const { error } = await db.rpc('bump_broadcast_counts', {
      p_broadcast_id: broadcastId,
      p_old_status: oldStatus,
      p_new_status: newStatus,
      ...(times > 1 ? { p_times: times } : {}),
    });
    if (error) {
      console.error('[broadcast-counts] bump failed:', error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[broadcast-counts] bump threw:', err);
    return false;
  }
}
