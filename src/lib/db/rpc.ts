// ============================================================
// RPCs reescritos em TypeScript no lugar das funções Postgres
// (SECURITY DEFINER) do Supabase.
//
// PASSO 4 da adaptação MySQL (o passo 6 original previa isso,
// mas sem ele nada do passo 4 funciona: o código chama
// `db.rpc('nome', params)` e precisa da mesma semântica).
//
// PASSO 6 (06/12/2026): o restante das funções com comportamento
// vivo foi reescrito aqui ou em módulos próprios e registrado no
// dispatch abaixo — ver `MYSQL-ADAPTATION.md`, seção do passo 6,
// com a reconciliação completa das 57 entradas da lista de
// PENDÊNCIAS (40 funções distintas, contando as redefinições).
//
// Cada função Postgres virou uma função TS neste arquivo, com as
// MESMAS validações e códigos de erro da migration original
// (42501 = sem permissão, 22023 = dado inválido — o mapeamento
// para HTTP vive nas rotas, como antes, via `RpcError.code`).
//
// Diferença estrutural: no Postgres o chamador vinha de
// `auth.uid()` dentro da função. Aqui não há `auth.uid()` — quem
// chama passa o contexto explicitamente no parâmetro `_caller`
// (`{ userId, accountId, role }`, resolvido por `requireRole` /
// `getCurrentAccount` na rota). Nada neste arquivo lê cookie ou
// sessão: o chamador já autenticou.
//
// `db.rpc(nome, params)` (ver `query-builder.ts`) despacha para
// `callRpc` abaixo. Funções que devolvem escalar (boolean, UUID,
// inteiro) devolvem `data` com o escalar, como o PostgREST.
//
// PASSO 7 (07/12/2026): `match_ai_knowledge_semantic` implementado —
// o embedding vive como JSON em `ai_knowledge_chunks.embedding` e a
// similaridade de cosseno é calculada em TypeScript
// (`src/lib/ai/similarity.ts`). Sem pgvector no MySQL 8, não há
// índice de vetor; a base de conhecimento de uma loja tem poucos
// chunks, então o scan por conta é barato.
// ============================================================

import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db/query-builder';

import {
  getPool,
  query,
  queryOne,
  withTransaction,
  type DbConnection,
} from '@/lib/db';
import { bumpBroadcastCounts, recomputeBroadcastCounts } from './broadcast-counts';
import {
  parseVector,
  topKByCosineSimilarity,
} from '../ai/similarity';
import {
  mergeDuplicateContacts,
  mergeDuplicateConversations,
} from './merge-duplicates';
import { normalizeParam } from './query-builder';
import type { DbError, DbResult } from './query-builder';

/** Erro de RPC com o SQLSTATE da migration original. */
export class RpcError extends Error {
  readonly code: string;
  constructor(code: '42501' | '22023' | string, message: string) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

/** Contexto do chamador — substitui o `auth.uid()` do Postgres. */
export interface RpcCaller {
  userId: string;
  accountId: string;
  role: string;
}

type Row = Record<string, unknown>;

/** DATETIME lido pelo mysql2 como Date local → ISO em UTC. */
export function dateToIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return new Date(
      value.getTime() - value.getTimezoneOffset() * 60000,
    ).toISOString();
  }
  return String(value);
}

function toIsoRows(rows: Row[]): Row[] {
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (row[key] instanceof Date) row[key] = dateToIso(row[key]);
    }
  }
  return rows;
}

function num(value: unknown): number {
  return Number(value ?? 0);
}

function bool(value: unknown): boolean {
  return value === 1 || value === true || value === '1';
}

/** OkPacket do mysql2 — linhas afetadas de INSERT/UPDATE/DELETE. */
async function executeUpdate(
  sql: string,
  params: unknown[] = [],
): Promise<number> {
  const [res] = await getPool().execute(sql, params.map(normalizeParam) as never[]);
  return (res as { affectedRows?: number }).affectedRows ?? 0;
}

async function txExecuteUpdate(
  conn: DbConnection,
  sql: string,
  params: unknown[] = [],
): Promise<number> {
  const [res] = await conn.execute(sql, params.map(normalizeParam) as never[]);
  return (res as { affectedRows?: number }).affectedRows ?? 0;
}

function callerOf(params: Record<string, unknown>): RpcCaller {
  const c = params._caller as RpcCaller | undefined;
  if (!c || !c.userId || !c.accountId) {
    throw new RpcError('42501', 'Unauthorized');
  }
  return c;
}

// ------------------------------------------------------------
// Membros da conta — migrations 018 / 047
// ------------------------------------------------------------

interface ProfileMini {
  account_id: string | null;
  account_role: string | null;
  full_name: string | null;
  email: string | null;
}

async function lockProfiles(
  conn: DbConnection,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) return;
  await conn.execute(
    `SELECT user_id FROM profiles WHERE user_id IN (${userIds.map(() => '?').join(', ')}) ORDER BY user_id FOR UPDATE`,
    userIds as never[],
  );
}

export async function setMemberRole(params: Record<string, unknown>): Promise<void> {
  const caller = callerOf(params);
  const targetUserId = String(params.p_user_id ?? '');
  const newRole = String(params.p_new_role ?? '');
  await withTransaction(async (conn) => {
    await lockProfiles(conn, [caller.userId, targetUserId]);
    if (!['owner', 'admin'].includes(caller.role)) {
      throw new RpcError('42501', 'This action requires the admin role or higher');
    }
    if (targetUserId === caller.userId) {
      throw new RpcError('22023', 'Cannot change your own role');
    }
    const [target] = await conn.execute(
      'SELECT account_id, account_role FROM profiles WHERE user_id = ?',
      [targetUserId],
    );
    const t = (target as ProfileMini[])[0];
    if (!t || !t.account_id) {
      throw new RpcError('22023', 'Target user not found');
    }
    if (t.account_id !== caller.accountId) {
      throw new RpcError('42501', 'Target user is not a member of your account');
    }
    if (t.account_role === 'owner') {
      throw new RpcError('22023', 'Use transfer_account_ownership to demote an owner');
    }
    if (newRole === 'owner') {
      throw new RpcError('22023', 'Use transfer_account_ownership to promote to owner');
    }
    await conn.execute(
      'UPDATE profiles SET account_role = ? WHERE user_id = ?',
      [newRole, targetUserId],
    );
  });
}

export async function removeAccountMember(
  params: Record<string, unknown>,
): Promise<string> {
  const caller = callerOf(params);
  const targetUserId = String(params.p_user_id ?? '');
  return withTransaction(async (conn) => {
    await lockProfiles(conn, [caller.userId, targetUserId]);
    if (!['owner', 'admin'].includes(caller.role)) {
      throw new RpcError('42501', 'This action requires the admin role or higher');
    }
    if (targetUserId === caller.userId) {
      throw new RpcError(
        '22023',
        'Cannot remove yourself; transfer ownership or leave the account instead',
      );
    }
    const [target] = await conn.execute(
      'SELECT account_id, account_role, full_name, email FROM profiles WHERE user_id = ?',
      [targetUserId],
    );
    const t = (target as ProfileMini[])[0];
    if (!t || !t.account_id) {
      throw new RpcError('22023', 'Target user not found');
    }
    if (t.account_id !== caller.accountId) {
      throw new RpcError('42501', 'Target user is not a member of your account');
    }
    if (t.account_role === 'owner') {
      throw new RpcError(
        '22023',
        'Cannot remove the account owner; transfer ownership first',
      );
    }
    const newAccountId = randomUUID();
    const name =
      (t.full_name && t.full_name.trim() !== '' ? t.full_name : null) ??
      t.email ??
      'My account';
    await conn.execute(
      'INSERT INTO accounts (id, name, owner_user_id) VALUES (?, ?, ?)',
      [newAccountId, name, targetUserId],
    );
    await conn.execute(
      "UPDATE profiles SET account_id = ?, account_role = 'owner' WHERE user_id = ?",
      [newAccountId, targetUserId],
    );
    return newAccountId;
  });
}

export async function transferAccountOwnership(
  params: Record<string, unknown>,
): Promise<void> {
  const caller = callerOf(params);
  const newOwnerId = String(params.p_new_owner_user_id ?? '');
  await withTransaction(async (conn) => {
    await lockProfiles(conn, [caller.userId, newOwnerId]);
    if (caller.role !== 'owner') {
      throw new RpcError('42501', 'Only the account owner can transfer ownership');
    }
    if (newOwnerId === caller.userId) {
      throw new RpcError('22023', 'You are already the owner');
    }
    const [target] = await conn.execute(
      'SELECT account_id, account_role FROM profiles WHERE user_id = ?',
      [newOwnerId],
    );
    const t = (target as ProfileMini[])[0];
    if (!t || !t.account_id) {
      throw new RpcError('22023', 'Target user not found');
    }
    if (t.account_id !== caller.accountId) {
      throw new RpcError('42501', 'Target user is not a member of your account');
    }
    await conn.execute(
      "UPDATE profiles SET account_role = 'admin' WHERE user_id = ?",
      [caller.userId],
    );
    await conn.execute(
      "UPDATE profiles SET account_role = 'owner' WHERE user_id = ?",
      [newOwnerId],
    );
    await conn.execute(
      'UPDATE accounts SET owner_user_id = ? WHERE id = ?',
      [newOwnerId, caller.accountId],
    );
  });
}

// ------------------------------------------------------------
// Presença — migration 024
// ------------------------------------------------------------

export async function touchPresence(params: Record<string, unknown>): Promise<void> {
  const caller = callerOf(params);
  const status = String(params.p_status ?? 'online');
  if (status !== 'online' && status !== 'away') {
    throw new RpcError('22023', `Invalid presence status: ${status}`);
  }
  await executeUpdate(
    `INSERT INTO member_presence (user_id, account_id, status, last_seen_at)
     VALUES (?, ?, ?, NOW(6))
     ON DUPLICATE KEY UPDATE status = VALUES(status), last_seen_at = NOW(6), account_id = VALUES(account_id)`,
    [caller.userId, caller.accountId, status],
  );
}

// ------------------------------------------------------------
// Contatos por tags — migration 025
// ------------------------------------------------------------

export async function filterContactsByTags(
  params: Record<string, unknown>,
): Promise<{ contact: Row; total_count: number }[]> {
  const accountId = String(params._account_id ?? '');
  if (!accountId) throw new RpcError('42501', 'Unauthorized');
  const tagIds = (params.p_tag_ids as unknown[] | undefined) ?? [];
  const search =
    typeof params.p_search === 'string' && params.p_search.length > 0
      ? params.p_search
      : null;
  const limit = Math.max(Number(params.p_limit ?? 25) || 25, 0);
  const offset = Math.max(Number(params.p_offset ?? 0) || 0, 0);
  if (tagIds.length === 0) return [];

  const inList = tagIds.map(() => '?').join(', ');
  const searchSql = search
    ? `AND (c.name LIKE CONCAT('%', ?, '%') OR c.phone LIKE CONCAT('%', ?, '%') OR c.email LIKE CONCAT('%', ?, '%'))`
    : '';
  const searchParams = search ? [search, search, search] : [];
  const rows = await query<Row>(
    `SELECT c.*, t.total_count FROM (
       SELECT c2.id, COUNT(*) OVER() AS total_count
       FROM contacts c2
       JOIN contact_tags ct ON ct.contact_id = c2.id
       WHERE ct.tag_id IN (${inList})
         AND c2.account_id = ?
         ${searchSql}
       GROUP BY c2.id, c2.created_at
       ORDER BY c2.created_at DESC, c2.id
       LIMIT ? OFFSET ?
     ) t
     JOIN contacts c ON c.id = t.id
     ORDER BY c.created_at DESC, c.id`,
    [...tagIds.map(normalizeParam), accountId, ...searchParams, limit, offset],
  );
  toIsoRows(rows);
  return rows.map((r) => {
    const { total_count, ...contact } = r;
    return { contact, total_count: num(total_count) };
  });
}

// ------------------------------------------------------------
// IA — migrations 029 / 053 (slot) e 030 / 053 (FTS)
// ------------------------------------------------------------

export async function claimAiReplySlot(
  params: Record<string, unknown>,
): Promise<boolean> {
  const affected = await executeUpdate(
    `UPDATE conversations SET ai_reply_count = ai_reply_count + 1
     WHERE id = ? AND ai_reply_count < ? AND NOT ai_autoreply_disabled AND assigned_agent_id IS NULL`,
    [params.conversation_id, params.max_replies],
  );
  return affected > 0;
}

export async function matchAiKnowledgeFts(
  params: Record<string, unknown>,
): Promise<{ id: string; content: string; rank: number }[]> {
  const accountId = String(params.p_account_id ?? '');
  const k = Math.max(Number(params.p_match_count ?? 5) || 0, 0);
  const rawQuery = String(params.p_query ?? '');
  const terms = [
    ...new Set(
      rawQuery
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length > 0),
    ),
  ].slice(0, 20);
  if (terms.length === 0 || k === 0) return [];
  // Termos de 1 letra casam com tudo em LIKE; só entram se não houver
  // termo maior (mesma ideia do tsquery: sem termo, sem resultado).
  const usable = terms.filter((t) => t.length >= 2);
  const finalTerms = usable.length > 0 ? usable : terms;
  const like = (t: string) => `%${t.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const rankSql = finalTerms
    .map(() => `(CASE WHEN content LIKE ? ESCAPE '\\\\' THEN 1 ELSE 0 END)`)
    .join(' + ');
  const whereSql = finalTerms
    .map(() => `content LIKE ? ESCAPE '\\\\'`)
    .join(' OR ');
  const rows = await query<Row>(
    `SELECT id, content, (${rankSql}) AS rank
     FROM ai_knowledge_chunks
     WHERE account_id = ? AND (${whereSql})
     ORDER BY rank DESC, id
     LIMIT ?`,
    [
      ...finalTerms.map((t) => like(t)),
      accountId,
      ...finalTerms.map((t) => like(t)),
      k,
    ],
  );
  return rows.map((r) => ({
    id: String(r.id),
    content: String(r.content),
    rank: num(r.rank),
  }));
}

/**
 * Busca semântica (migrations 030 / 032) — o equivalente MySQL do
 * `match_ai_knowledge_semantic` do Postgres.
 *
 * O Postgres usava pgvector (`embedding <=> query` com índice HNSW).
 * Aqui o embedding vive como JSON e a similaridade de cosseno é
 * calculada em TypeScript: carrega os chunks da conta que têm
 * embedding e ordena em memória. `distance` é `1 - similaridade`,
 * igual ao `<=>` (0 = idêntico). Chunks sem embedding ficam fora —
 * o chamador (`retrieveKnowledge`) completa com o FTS.
 */
export async function matchAiKnowledgeSemantic(
  params: Record<string, unknown>,
): Promise<{ id: string; content: string; distance: number }[]> {
  const accountId = String(params.p_account_id ?? '');
  const k = Math.max(Number(params.p_match_count ?? 5) || 0, 0);
  const queryEmbedding = parseVector(params.p_query_embedding);
  if (!accountId || k === 0 || !queryEmbedding) return [];
  const rows = await query<Row>(
    `SELECT id, content, embedding FROM ai_knowledge_chunks
     WHERE account_id = ? AND embedding IS NOT NULL`,
    [accountId],
  );
  return topKByCosineSimilarity(
    queryEmbedding,
    rows as { id: unknown; content: unknown; embedding: unknown }[],
    k,
  ).map(({ row, distance }) => ({
    id: String(row.id),
    content: String(row.content),
    distance,
  }));
}

// ------------------------------------------------------------
// Contadores — migrations 007 / 012
// ------------------------------------------------------------

export async function incrementAutomationExecutionCount(
  params: Record<string, unknown>,
): Promise<void> {
  await executeUpdate(
    'UPDATE automations SET execution_count = execution_count + 1, last_executed_at = NOW(6) WHERE id = ?',
    [params.p_automation_id],
  );
}

export async function incrementFlowExecutionCount(
  params: Record<string, unknown>,
): Promise<void> {
  await executeUpdate(
    'UPDATE flows SET execution_count = execution_count + 1, last_executed_at = NOW(6) WHERE id = ?',
    [params.p_flow_id],
  );
}

// ------------------------------------------------------------
// Webhooks — migration 028
// ------------------------------------------------------------

export async function recordWebhookFailure(
  params: Record<string, unknown>,
): Promise<void> {
  await executeUpdate(
    `UPDATE webhook_endpoints
     SET failure_count = failure_count + 1,
         is_active = CASE WHEN failure_count + 1 >= ? THEN FALSE ELSE is_active END
     WHERE id = ?`,
    [params.max_failures, params.endpoint_id],
  );
}

// ------------------------------------------------------------
// Conversa — migration 037 (+ last_inbound_at, ex-trigger 059)
// ------------------------------------------------------------

export async function bumpConversationOnInbound(
  params: Record<string, unknown>,
): Promise<void> {
  await executeUpdate(
    `UPDATE conversations
     SET unread_count = COALESCE(unread_count, 0) + 1,
         last_message_text = ?,
         last_message_at = NOW(6),
         last_inbound_at = NOW(6),
         updated_at = NOW(6)
     WHERE id = ?`,
    [params.p_last_message_text, params.p_conversation_id],
  );
}

// ------------------------------------------------------------
// Broadcast — migrations 037 / 049 / 058
// ------------------------------------------------------------

export async function createBroadcastWithRecipients(
  params: Record<string, unknown>,
): Promise<{ broadcast_id: string; recipient_id: string; contact_id: string }[]> {
  const contactIds = (params.p_contact_ids as unknown[] | undefined) ?? [];
  const templateParams = params.p_template_params as unknown;
  if (!Array.isArray(templateParams)) {
    throw new RpcError(
      '22023',
      'p_template_params must be a JSON array with one params array per contact',
    );
  }
  if (templateParams.length !== contactIds.length) {
    throw new RpcError(
      '22023',
      `p_template_params has ${templateParams.length} entries but p_contact_ids has ${contactIds.length}`,
    );
  }
  for (const entry of templateParams) {
    if (!Array.isArray(entry)) {
      throw new RpcError('22023', 'every p_template_params entry must be a JSON array');
    }
  }
  return withTransaction(async (conn) => {
    const broadcastId = randomUUID();
    await conn.execute(
      `INSERT INTO broadcasts (id, account_id, user_id, name, template_name, template_language, status, total_recipients)
       VALUES (?, ?, ?, ?, ?, ?, 'sending', ?)`,
      [
        broadcastId,
        params.p_account_id,
        params.p_user_id,
        params.p_name,
        params.p_template_name,
        params.p_template_language,
        params.p_total_recipients,
      ] as never[],
    );
    const created: { broadcast_id: string; recipient_id: string; contact_id: string }[] = [];
    for (let i = 0; i < contactIds.length; i++) {
      const recipientId = randomUUID();
      await conn.execute(
        `INSERT INTO broadcast_recipients (id, broadcast_id, contact_id, status, template_params)
         VALUES (?, ?, ?, 'pending', ?)`,
        [
          recipientId,
          broadcastId,
          contactIds[i],
          JSON.stringify(templateParams[i]),
        ] as never[],
      );
      created.push({
        broadcast_id: broadcastId,
        recipient_id: recipientId,
        contact_id: String(contactIds[i]),
      });
    }
    return created;
  });
}

export async function acquireBroadcastDeliveryLease(
  params: Record<string, unknown>,
): Promise<string | null> {
  const affected = await executeUpdate(
    `UPDATE broadcasts SET delivery_lease_until = DATE_ADD(NOW(6), INTERVAL 5 MINUTE)
     WHERE id = ?
       AND (delivery_lease_until IS NULL OR delivery_lease_until < NOW(6))
       AND (delivery_locked_at IS NULL OR delivery_locked_at < DATE_SUB(NOW(6), INTERVAL 30 MINUTE))`,
    [params.p_broadcast_id],
  );
  if (affected === 0) return null;
  const row = await queryOne<{ delivery_lease_until: unknown }>(
    'SELECT delivery_lease_until FROM broadcasts WHERE id = ? LIMIT 1',
    [params.p_broadcast_id],
  );
  return dateToIso(row?.delivery_lease_until ?? null);
}

export async function renewBroadcastDeliveryLease(
  params: Record<string, unknown>,
): Promise<string | null> {
  const affected = await executeUpdate(
    `UPDATE broadcasts SET delivery_lease_until = DATE_ADD(NOW(6), INTERVAL 5 MINUTE)
     WHERE id = ? AND delivery_lease_until = ?`,
    [params.p_broadcast_id, params.p_held],
  );
  if (affected === 0) return null;
  const row = await queryOne<{ delivery_lease_until: unknown }>(
    'SELECT delivery_lease_until FROM broadcasts WHERE id = ? LIMIT 1',
    [params.p_broadcast_id],
  );
  return dateToIso(row?.delivery_lease_until ?? null);
}

export async function broadcastDeliveryInFlight(
  params: Record<string, unknown>,
): Promise<boolean> {
  const row = await queryOne<{ v: unknown }>(
    `SELECT (delivery_locked_at > DATE_SUB(NOW(6), INTERVAL 30 MINUTE)
             OR delivery_lease_until > NOW(6)) AS v
     FROM broadcasts WHERE id = ? LIMIT 1`,
    [params.p_broadcast_id],
  );
  return bool(row?.v ?? false);
}

// ------------------------------------------------------------
// Flows — migration 058 (replace_flow_graph / timed-out runs)
// ------------------------------------------------------------

/**
 * Troca os nós de um flow e cancela os runs ativos parados num nó
 * que deixou de existir — o miolo comum de `replace_flow_nodes`
 * (052) e `replace_flow_graph` (058). Devolve quantos runs foram
 * cancelados. Roda dentro da transação do chamador.
 */
async function replaceFlowNodesTx(
  conn: DbConnection,
  caller: RpcCaller,
  flowId: string,
  nodes: Record<string, unknown>[],
): Promise<number> {
  const [flowRows] = await conn.execute(
    'SELECT account_id FROM flows WHERE id = ? FOR UPDATE',
    [flowId],
  );
  const f = (flowRows as { account_id: string }[])[0];
  if (!f || f.account_id !== caller.accountId) {
    throw new RpcError('42501', 'Flow not found');
  }
  await conn.execute('DELETE FROM flow_nodes WHERE flow_id = ?', [flowId]);
  for (const n of nodes) {
    await conn.execute(
      `INSERT INTO flow_nodes (flow_id, node_key, node_type, config, position_x, position_y)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        flowId,
        n.node_key,
        n.node_type,
        JSON.stringify(n.config ?? {}),
        Number(n.position_x ?? 0) || 0,
        Number(n.position_y ?? 0) || 0,
      ] as never[],
    );
  }
  const nodeKeys = nodes.map((n) => n.node_key);
  return nodeKeys.length > 0
    ? await txExecuteUpdate(
        conn,
        `UPDATE flow_runs SET status = 'cancelled', ended_at = NOW(6), end_reason = 'current_node_removed'
         WHERE flow_id = ? AND status = 'active' AND current_node_key NOT IN (${nodeKeys.map(() => '?').join(', ')})`,
        [flowId, ...nodeKeys],
      )
    : await txExecuteUpdate(
        conn,
        `UPDATE flow_runs SET status = 'cancelled', ended_at = NOW(6), end_reason = 'current_node_removed'
         WHERE flow_id = ? AND status = 'active'`,
        [flowId],
      );
}

export async function replaceFlowGraph(
  params: Record<string, unknown>,
): Promise<number> {
  const caller = callerOf(params);
  const flowId = String(params.p_flow_id ?? '');
  const nodes = params.p_nodes as unknown;
  const flow = params.p_flow as Record<string, unknown> | undefined;
  if (!flow || typeof flow !== 'object' || Array.isArray(flow)) {
    throw new RpcError('22023', 'p_flow must be a JSON object');
  }
  if (!Array.isArray(nodes)) {
    throw new RpcError('22023', 'p_nodes must be a JSON array');
  }
  return withTransaction(async (conn) => {
    const cancelled = await replaceFlowNodesTx(
      conn,
      caller,
      flowId,
      nodes as Record<string, unknown>[],
    );
    const patch: Record<string, unknown> = {};
    for (const key of [
      'name',
      'description',
      'trigger_type',
      'trigger_config',
      'entry_node_id',
      'fallback_policy',
    ]) {
      if (key in flow) patch[key] = flow[key];
    }
    if (Object.keys(patch).length > 0) {
      const sets = Object.keys(patch).map((k) => `\`${k}\` = ?`);
      const values = Object.keys(patch).map((k) =>
        typeof patch[k] === 'object' && patch[k] !== null
          ? JSON.stringify(patch[k])
          : patch[k],
      );
      await conn.execute(
        `UPDATE flows SET ${sets.join(', ')}, updated_at = NOW(6) WHERE id = ?`,
        [...values, flowId] as never[],
      );
    }
    return cancelled;
  });
}

/**
 * `replace_flow_nodes` (052) — mesma troca de nós de
 * `replace_flow_graph`, sem o patch dos campos do flow. A 058
 * ampliou a função com o `p_flow`; nenhum chamador usa a forma
 * antiga, mas ela fica registrada para compatibilidade.
 */
export async function replaceFlowNodes(
  params: Record<string, unknown>,
): Promise<number> {
  const caller = callerOf(params);
  const flowId = String(params.p_flow_id ?? '');
  const nodes = params.p_nodes as unknown;
  if (!Array.isArray(nodes)) {
    throw new RpcError('22023', 'p_nodes must be a JSON array');
  }
  return withTransaction(async (conn) =>
    replaceFlowNodesTx(conn, caller, flowId, nodes as Record<string, unknown>[]),
  );
}

export async function listTimedOutFlowRuns(
  params: Record<string, unknown>,
): Promise<{ id: string; last_advanced_at: string | null; fallback_policy: unknown }[]> {
  const limit = Math.max(Number(params.p_limit ?? 0) || 0, 0);
  const nowRaw = params.p_now;
  const now = nowRaw instanceof Date ? nowRaw : new Date(String(nowRaw ?? ''));
  const rows = await query<Row>(
    `SELECT r.id, r.last_advanced_at, f.fallback_policy
     FROM flow_runs r
     LEFT JOIN flows f ON f.id = r.flow_id
     WHERE r.status = 'active'
     ORDER BY r.last_advanced_at, r.id`,
  );
  const out: { id: string; last_advanced_at: string | null; fallback_policy: unknown }[] = [];
  for (const row of rows) {
    const policy = (row.fallback_policy ?? {}) as Record<string, unknown>;
    const hoursRaw = Number(policy.on_timeout_hours);
    const hours =
      Number.isFinite(hoursRaw) && hoursRaw > 0 ? Math.min(hoursRaw, 87600) : 24;
    const lastAdvanced = row.last_advanced_at as Date | string | null;
    const lastMs =
      lastAdvanced instanceof Date
        ? lastAdvanced.getTime()
        : lastAdvanced
          ? Date.parse(String(lastAdvanced))
          : NaN;
    if (Number.isNaN(lastMs)) continue;
    if (lastMs <= now.getTime() - hours * 3600_000) {
      out.push({
        id: String(row.id),
        last_advanced_at: dateToIso(row.last_advanced_at),
        fallback_policy: policy,
      });
    }
    if (out.length >= limit) break;
  }
  return out;
}

// ------------------------------------------------------------
// Dashboard — migration 059 (dashboard_overview)
//
// Reescrito em TS + SQL porque a função original usa `auth.uid()`,
// `generate_series`, `percentile_cont` e `jsonb` — sem equivalente
// direto no MySQL. A forma do retorno é a mesma (`DashboardOverview`
// de `src/lib/dashboard/overview.ts`); os limites de janela usam
// o fuso do navegador (`p_tz`) e os DATETIMEs são lidos como UTC.
//
// Medianas são calculadas em TS (ordenar + meio); as séries são
// montadas em TS a partir de leituras agregadas por dia/hora.
// ------------------------------------------------------------

function tzOffsetMs(timeZone: string, at: Date): number {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = Object.fromEntries(
      dtf.formatToParts(at).map((p) => [p.type, p.value]),
    );
    const asUTC = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second),
    );
    return asUTC - at.getTime();
  } catch {
    return 0;
  }
}

/** Meia-noite local (no fuso pedido) como instante UTC. */
function zonedStartOfDay(timeZone: string, at: Date): Date {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const [y, m, d] = dtf.format(at).split('-').map(Number);
  const noonUTC = Date.UTC(y, m - 1, d, 12, 0, 0);
  const offset = tzOffsetMs(timeZone, new Date(noonUTC));
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0) - offset);
}

/** Converte um instante UTC para os componentes no fuso pedido. */
function zonedParts(
  timeZone: string,
  at: Date,
): { y: number; m: number; d: number; h: number; mi: number } {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = Object.fromEntries(
    dtf.formatToParts(at).map((p) => [p.type, p.value]),
  );
  return {
    y: Number(parts.year),
    m: Number(parts.month),
    d: Number(parts.day),
    h: Number(parts.hour) % 24,
    mi: Number(parts.minute),
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmtBucketKey(p: { y: number; m: number; d: number; h: number; mi: number }): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}

function toMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? null : ms;
}

export async function dashboardOverview(
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const accountId = String(params._account_id ?? '');
  if (!accountId) throw new RpcError('42501', 'caller is not a member of an account');
  const days = Number(params.p_days);
  if (![1, 7, 30, 90].includes(days)) {
    throw new RpcError('22023', 'p_days must be one of 1, 7, 30, 90');
  }
  let timeZone = 'UTC';
  const requestedTz = typeof params.p_tz === 'string' ? params.p_tz : null;
  if (requestedTz) {
    try {
      Intl.DateTimeFormat('en-US', { timeZone: requestedTz });
      timeZone = requestedTz;
    } catch {
      timeZone = 'UTC';
    }
  }

  const now = new Date();
  const start = new Date(
    zonedStartOfDay(timeZone, now).getTime() - (days - 1) * 86400_000,
  );
  const prevStart = new Date(start.getTime() - days * 86400_000);
  const prevEnd = new Date(now.getTime() - days * 86400_000);
  const unit = days === 1 ? 'hour' : 'day';
  const fmt = (d: Date) => dateToIso(d);

  const accountRow = await queryOne<{ reply_target_minutes: unknown }>(
    'SELECT reply_target_minutes FROM accounts WHERE id = ? LIMIT 1',
    [accountId],
  );
  const target = num(accountRow?.reply_target_minutes ?? 5) || 5;

  // ---- attention ----
  const awaitingRows = await query<Row>(
    `SELECT c.id, c.contact_id, c.assigned_agent_id, c.last_message_text, c.last_inbound_at,
            (c.ai_autoreply_disabled AND c.ai_handoff_summary IS NOT NULL) AS handed_off,
            COALESCE((
              SELECT MIN(m.created_at) FROM messages m
              WHERE m.conversation_id = c.id AND m.sender_type = 'customer'
                AND m.created_at > COALESCE(c.last_reply_at, '1970-01-01 00:00:00')
            ), c.last_inbound_at) AS waiting_since
     FROM conversations c
     WHERE c.account_id = ? AND c.status <> 'closed' AND c.last_inbound_at IS NOT NULL
       AND (c.last_reply_at IS NULL OR c.last_reply_at < c.last_inbound_at)`,
    [accountId],
  );
  const awaiting = awaitingRows.map((r) => ({
    id: String(r.id),
    contactId: (r.contact_id as string | null) ?? null,
    assignedAgentId: (r.assigned_agent_id as string | null) ?? null,
    lastMessageText: (r.last_message_text as string | null) ?? null,
    lastInboundAt: toMs(r.last_inbound_at),
    handedOff: bool(r.handed_off),
    waitingSince: toMs(r.waiting_since),
  }));
  const failedRows = await query<Row>(
    `SELECT m.id, m.conversation_id, m.content_text, m.error_code, m.error_title, m.created_at,
            ct.name AS contact_name, ct.phone AS contact_phone
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     LEFT JOIN contacts ct ON ct.id = c.contact_id
     WHERE c.account_id = ? AND m.sender_type <> 'customer' AND m.status = 'failed'
       AND m.created_at >= DATE_SUB(NOW(6), INTERVAL 24 HOUR)
     ORDER BY m.created_at DESC LIMIT 10`,
    [accountId],
  );
  const failedMessages = toIsoRows(failedRows).map((f) => ({
    id: String(f.id),
    conversationId: String(f.conversation_id),
    contactName: (f.contact_name as string | null) ?? null,
    contactPhone: (f.contact_phone as string | null) ?? null,
    preview: f.content_text ? String(f.content_text).slice(0, 120) : null,
    errorCode: f.error_code === null ? null : num(f.error_code),
    errorTitle: (f.error_title as string | null) ?? null,
    at: String(f.created_at),
  }));
  const unassignedRow = await queryOne<{ n: unknown }>(
    `SELECT COUNT(*) AS n FROM conversations
     WHERE account_id = ? AND status = 'open' AND assigned_agent_id IS NULL`,
    [accountId],
  );
  const queueContacts = new Map<string, { name: string | null; phone: string | null; avatar: string | null }>();
  const queueIds = awaiting
    .slice()
    .sort((a, b) => (a.waitingSince ?? 0) - (b.waitingSince ?? 0))
    .slice(0, 6)
    .map((a) => a.contactId)
    .filter((id): id is string => id !== null);
  if (queueIds.length > 0) {
    const contacts = await query<Row>(
      `SELECT id, name, phone, avatar_url FROM contacts WHERE id IN (${queueIds.map(() => '?').join(', ')})`,
      queueIds,
    );
    for (const c of contacts) {
      queueContacts.set(String(c.id), {
        name: (c.name as string | null) ?? null,
        phone: (c.phone as string | null) ?? null,
        avatar: (c.avatar_url as string | null) ?? null,
      });
    }
  }
  const queue = awaiting
    .slice()
    .sort((a, b) => (a.waitingSince ?? 0) - (b.waitingSince ?? 0))
    .slice(0, 6)
    .map((a) => ({
      conversationId: a.id,
      contactName: a.contactId ? (queueContacts.get(a.contactId)?.name ?? null) : null,
      contactPhone: a.contactId ? (queueContacts.get(a.contactId)?.phone ?? null) : null,
      avatarUrl: a.contactId ? (queueContacts.get(a.contactId)?.avatar ?? null) : null,
      preview: a.lastMessageText ? a.lastMessageText.slice(0, 120) : null,
      waitingSince: a.waitingSince ? new Date(a.waitingSince).toISOString() : null,
      windowClosesAt:
        a.lastInboundAt != null
          ? new Date(a.lastInboundAt + 24 * 3600_000).toISOString()
          : null,
      assignedAgentId: a.assignedAgentId,
      handedOff: a.handedOff,
    }));
  const attention = {
    waiting: awaiting.length,
    oldestWaitingSince:
      awaiting.length > 0
        ? new Date(Math.min(...awaiting.map((a) => a.waitingSince ?? Infinity))).toISOString()
        : null,
    waitingOverTarget: awaiting.filter(
      (a) => a.waitingSince != null && a.waitingSince < now.getTime() - target * 60_000,
    ).length,
    unassigned: num(unassignedRow?.n),
    windowsClosing: awaiting.filter(
      (a) =>
        a.lastInboundAt != null &&
        a.lastInboundAt > now.getTime() - 24 * 3600_000 &&
        a.lastInboundAt <= now.getTime() - 22 * 3600_000,
    ).length,
    failed: failedMessages.length,
    failedMessages,
    queue,
  };

  // ---- replies (medianas de 1ª resposta) ----
  const msgRows = await query<Row>(
    `SELECT m.id, m.conversation_id, m.sender_type, m.ai_generated, m.status, m.created_at, m.sender_id
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.account_id = ? AND m.created_at >= DATE_SUB(?, INTERVAL 1 DAY)
     ORDER BY m.conversation_id, m.created_at, m.id`,
    [accountId, fmt(new Date(prevStart.getTime()))],
  );
  interface Turn {
    kind: 'human' | 'ai';
    askedAt: number;
    replyAgent: string | null;
    minutes: number;
  }
  const turns: Turn[] = [];
  const byConv = new Map<string, Row[]>();
  for (const m of msgRows) {
    const list = byConv.get(String(m.conversation_id)) ?? [];
    list.push(m);
    byConv.set(String(m.conversation_id), list);
  }
  for (const [, msgs] of byConv) {
    for (const kind of ['human', 'ai'] as const) {
      const stream = msgs.filter((m) => {
        if (m.sender_type === 'customer') return true;
        if (kind === 'human') return m.sender_type === 'agent' && m.status !== 'failed';
        return bool(m.ai_generated) && m.status !== 'failed';
      });
      for (let i = 0; i < stream.length; i++) {
        const s = stream[i];
        if (s.sender_type !== 'customer') continue;
        const prev = stream[i - 1];
        if (prev && prev.sender_type === 'customer') continue;
        const askedAt = toMs(s.created_at);
        if (askedAt === null || askedAt < prevStart.getTime()) continue;
        const reply = stream.slice(i + 1).find((m) => {
          if (kind === 'human') return m.sender_type === 'agent';
          return bool(m.ai_generated);
        });
        if (!reply) continue;
        const replyAt = toMs(reply.created_at);
        if (replyAt === null) continue;
        turns.push({
          kind,
          askedAt,
          replyAgent: (reply.sender_id as string | null) ?? null,
          minutes: (replyAt - askedAt) / 60000,
        });
      }
    }
  }
  const humanTurns = turns.filter((t) => t.kind === 'human');
  const members = await query<Row>(
    'SELECT user_id, full_name, avatar_url, account_role FROM profiles WHERE account_id = ?',
    [accountId],
  );
  const presenceRows = await query<Row>(
    'SELECT user_id, status, last_seen_at FROM member_presence WHERE account_id = ?',
    [accountId],
  );
  const presence = new Map(
    presenceRows.map((p) => [String(p.user_id), p]),
  );
  const team = await Promise.all(
    members.map(async (mb) => {
      const userId = String(mb.user_id);
      const openRow = await queryOne<{ n: unknown }>(
        `SELECT COUNT(*) AS n FROM conversations
         WHERE account_id = ? AND status <> 'closed' AND assigned_agent_id = ?`,
        [accountId, userId],
      );
      const mine = humanTurns.filter(
        (t) => t.replyAgent === userId && t.askedAt >= start.getTime(),
      );
      const p = presence.get(userId);
      return {
        userId,
        name: (mb.full_name as string | null) ?? null,
        avatarUrl: (mb.avatar_url as string | null) ?? null,
        role: (mb.account_role as string | null) ?? null,
        presence: p ? (String(p.status) as 'online' | 'away') : null,
        lastSeenAt: p ? dateToIso(p.last_seen_at) : null,
        open: num(openRow?.n),
        replies: mine.length,
        medianMinutes: median(mine.map((t) => t.minutes)),
      };
    }),
  );
  team.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
  const aiRepliesRow = await queryOne<{ n: unknown }>(
    `SELECT COUNT(*) AS n FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.account_id = ? AND m.ai_generated AND m.created_at >= ?`,
    [accountId, fmt(start)],
  );
  const replies = {
    medianHuman: median(
      humanTurns.filter((t) => t.askedAt >= start.getTime()).map((t) => t.minutes),
    ),
    medianHumanPrevious: median(
      humanTurns
        .filter((t) => t.askedAt >= prevStart.getTime() && t.askedAt < prevEnd.getTime())
        .map((t) => t.minutes),
    ),
    team,
    ai: {
      replies: num(aiRepliesRow?.n),
      medianMinutes: median(
        turns.filter((t) => t.kind === 'ai' && t.askedAt >= start.getTime()).map((t) => t.minutes),
      ),
    },
  };

  // ---- volume ----
  const volMsgs = await query<Row>(
    `SELECT m.sender_type, m.created_at FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.account_id = ? AND m.created_at >= ?`,
    [accountId, fmt(start)],
  );
  const volConvs = await query<Row>(
    'SELECT created_at FROM conversations WHERE account_id = ? AND created_at >= ?',
    [accountId, fmt(start)],
  );
  const volResolved = await query<Row>(
    "SELECT closed_at FROM conversations WHERE account_id = ? AND status = 'closed' AND closed_at >= ?",
    [accountId, fmt(start)],
  );
  const volWon = await query<Row>(
    "SELECT closed_at FROM deals WHERE account_id = ? AND status = 'won' AND closed_at >= ?",
    [accountId, fmt(start)],
  );
  const buckets: { key: string; t: string }[] = [];
  if (unit === 'hour') {
    const dayStart = zonedStartOfDay(timeZone, now);
    for (let h = 0; h < 24; h++) {
      const bucketDate = new Date(dayStart.getTime() + h * 3600_000);
      buckets.push({
        key: fmtBucketKey(zonedParts(timeZone, bucketDate)).slice(0, 13),
        t: fmtBucketKey(zonedParts(timeZone, bucketDate)).slice(0, 13),
      });
    }
  } else {
    for (let d = 0; d < days; d++) {
      const bucketDate = new Date(start.getTime() + d * 86400_000);
      const p = zonedParts(timeZone, bucketDate);
      buckets.push({ key: `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`, t: `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}T00:00` });
    }
  }
  const bucketKey = (value: unknown): string | null => {
    const ms = toMs(value);
    if (ms === null) return null;
    const p = zonedParts(timeZone, new Date(ms));
    if (unit === 'hour') return fmtBucketKey(p).slice(0, 13);
    return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
  };
  const countBy = (rows: Row[], field: string) => {
    const map = new Map<string, number>();
    for (const r of rows) {
      const k = bucketKey(r[field]);
      if (k) map.set(k, (map.get(k) ?? 0) + 1);
    }
    return map;
  };
  const incomingBy = countBy(volMsgs.filter((m) => m.sender_type === 'customer'), 'created_at');
  const outgoingBy = countBy(volMsgs.filter((m) => m.sender_type !== 'customer'), 'created_at');
  const convBy = countBy(volConvs, 'created_at');
  const resolvedBy = countBy(volResolved, 'closed_at');
  const wonBy = countBy(volWon, 'closed_at');
  const series = buckets.map((b) => ({
    t: b.t,
    incoming: incomingBy.get(b.key) ?? 0,
    outgoing: outgoingBy.get(b.key) ?? 0,
    newConversations: convBy.get(b.key) ?? 0,
    resolved: resolvedBy.get(b.key) ?? 0,
    dealsWon: wonBy.get(b.key) ?? 0,
  }));
  const hourly = Array.from({ length: 24 }, (_, h) => {
    let n = 0;
    for (const m of volMsgs) {
      if (m.sender_type !== 'customer') continue;
      const ms = toMs(m.created_at);
      if (ms === null) continue;
      if (zonedParts(timeZone, new Date(ms)).h === h) n++;
    }
    return n;
  });
  const volume = { series, hourly };

  // ---- kpis ----
  const countWhere = async (sql: string, params: unknown[]): Promise<number> => {
    const row = await queryOne<{ n: unknown }>(sql, params);
    return num(row?.n);
  };
  const kpis = {
    newConversations: await countWhere(
      'SELECT COUNT(*) AS n FROM conversations WHERE account_id = ? AND created_at >= ?',
      [accountId, fmt(start)],
    ),
    newConversationsPrevious: await countWhere(
      'SELECT COUNT(*) AS n FROM conversations WHERE account_id = ? AND created_at >= ? AND created_at < ?',
      [accountId, fmt(prevStart), fmt(prevEnd)],
    ),
    resolved: await countWhere(
      "SELECT COUNT(*) AS n FROM conversations WHERE account_id = ? AND status = 'closed' AND closed_at >= ?",
      [accountId, fmt(start)],
    ),
    resolvedPrevious: await countWhere(
      "SELECT COUNT(*) AS n FROM conversations WHERE account_id = ? AND status = 'closed' AND closed_at >= ? AND closed_at < ?",
      [accountId, fmt(prevStart), fmt(prevEnd)],
    ),
    dealsWon: await countWhere(
      "SELECT COUNT(*) AS n FROM deals WHERE account_id = ? AND status = 'won' AND closed_at >= ?",
      [accountId, fmt(start)],
    ),
    dealsWonPrevious: await countWhere(
      "SELECT COUNT(*) AS n FROM deals WHERE account_id = ? AND status = 'won' AND closed_at >= ? AND closed_at < ?",
      [accountId, fmt(prevStart), fmt(prevEnd)],
    ),
    dealsWonValue: await countWhere(
      "SELECT COALESCE(SUM(value), 0) AS n FROM deals WHERE account_id = ? AND status = 'won' AND closed_at >= ?",
      [accountId, fmt(start)],
    ),
    broadcastDelivered: await countWhere(
      "SELECT COALESCE(SUM(delivered_count), 0) AS n FROM broadcasts WHERE account_id = ? AND status IN ('sending', 'sent') AND COALESCE(scheduled_at, created_at) >= ?",
      [accountId, fmt(start)],
    ),
    broadcastRead: await countWhere(
      "SELECT COALESCE(SUM(read_count), 0) AS n FROM broadcasts WHERE account_id = ? AND status IN ('sending', 'sent') AND COALESCE(scheduled_at, created_at) >= ?",
      [accountId, fmt(start)],
    ),
    broadcastDeliveredPrevious: await countWhere(
      "SELECT COALESCE(SUM(delivered_count), 0) AS n FROM broadcasts WHERE account_id = ? AND status IN ('sending', 'sent') AND COALESCE(scheduled_at, created_at) >= ? AND COALESCE(scheduled_at, created_at) < ?",
      [accountId, fmt(prevStart), fmt(prevEnd)],
    ),
    broadcastReadPrevious: await countWhere(
      "SELECT COALESCE(SUM(read_count), 0) AS n FROM broadcasts WHERE account_id = ? AND status IN ('sending', 'sent') AND COALESCE(scheduled_at, created_at) >= ? AND COALESCE(scheduled_at, created_at) < ?",
      [accountId, fmt(prevStart), fmt(prevEnd)],
    ),
  };

  // ---- pipeline ----
  const pipelines = await query<Row>(
    'SELECT id, name FROM pipelines WHERE account_id = ? ORDER BY created_at, id',
    [accountId],
  );
  const stages = await query<Row>(
    `SELECT s.id, s.pipeline_id, s.name, s.color,
            (SELECT COUNT(*) FROM deals d WHERE d.stage_id = s.id AND d.status = 'open') AS deal_count,
            (SELECT COALESCE(SUM(d.value), 0) FROM deals d WHERE d.stage_id = s.id AND d.status = 'open') AS total_value
     FROM pipeline_stages s
     JOIN pipelines pl ON pl.id = s.pipeline_id
     WHERE pl.account_id = ?
     ORDER BY s.position, s.created_at`,
    [accountId],
  );
  const pipelineStats = await Promise.all(
    pipelines.map(async (pl) => {
      const pid = String(pl.id);
      const won = await countWhere(
        "SELECT COUNT(*) AS n FROM deals WHERE pipeline_id = ? AND status = 'won' AND closed_at >= ?",
        [pid, fmt(start)],
      );
      const lost = await countWhere(
        "SELECT COUNT(*) AS n FROM deals WHERE pipeline_id = ? AND status = 'lost' AND closed_at >= ?",
        [pid, fmt(start)],
      );
      const avgRow = await queryOne<{ v: unknown }>(
        "SELECT AVG(TIMESTAMPDIFF(SECOND, created_at, closed_at) / 86400.0) AS v FROM deals WHERE pipeline_id = ? AND status = 'won' AND closed_at >= ?",
        [pid, fmt(start)],
      );
      const idle = await countWhere(
        "SELECT COUNT(*) AS n FROM deals WHERE pipeline_id = ? AND status = 'open' AND updated_at < DATE_SUB(NOW(6), INTERVAL 7 DAY)",
        [pid],
      );
      return {
        pipelineId: pid,
        won,
        lost,
        avgDaysToWin: avgRow?.v === null ? null : num(avgRow?.v),
        idleDeals: idle,
      };
    }),
  );
  const pipeline = {
    pipelines: toIsoRows(pipelines).map((p) => ({ id: String(p.id), name: p.name })),
    stages: stages.map((s) => ({
      id: String(s.id),
      pipelineId: String(s.pipeline_id),
      name: s.name,
      color: s.color,
      dealCount: num(s.deal_count),
      totalValue: num(s.total_value),
    })),
    stats: pipelineStats,
  };

  // ---- campaigns ----
  const latestB = await queryOne<Row>(
    `SELECT id, name, status, COALESCE(scheduled_at, created_at) AS at, total_recipients,
            delivered_count, read_count, replied_count, failed_count
     FROM broadcasts
     WHERE account_id = ? AND status IN ('sending', 'sent', 'failed')
     ORDER BY COALESCE(scheduled_at, created_at) DESC LIMIT 1`,
    [accountId],
  );
  const automationRuns = await countWhere(
    'SELECT COUNT(*) AS n FROM automation_logs WHERE account_id = ? AND created_at >= ?',
    [accountId, fmt(start)],
  );
  const automationFailed = await countWhere(
    "SELECT COUNT(*) AS n FROM automation_logs WHERE account_id = ? AND created_at >= ? AND status = 'failed'",
    [accountId, fmt(start)],
  );
  const flowFailed = await countWhere(
    "SELECT COUNT(*) AS n FROM flow_runs WHERE account_id = ? AND status = 'failed' AND ended_at >= ?",
    [accountId, fmt(start)],
  );
  const topFailing = await queryOne<Row>(
    `SELECT f.id, f.name, COUNT(*) AS failed FROM flow_runs r
     JOIN flows f ON f.id = r.flow_id
     WHERE r.account_id = ? AND r.status = 'failed' AND r.ended_at >= ?
     GROUP BY f.id, f.name ORDER BY COUNT(*) DESC, f.name LIMIT 1`,
    [accountId, fmt(start)],
  );
  const templatesApproved = await countWhere(
    "SELECT COUNT(*) AS n FROM message_templates WHERE account_id = ? AND status = 'APPROVED'",
    [accountId],
  );
  const templatesRejected = await countWhere(
    "SELECT COUNT(*) AS n FROM message_templates WHERE account_id = ? AND status = 'REJECTED'",
    [accountId],
  );
  const campaigns = {
    latestBroadcast: latestB
      ? {
          id: String(latestB.id),
          name: latestB.name,
          status: latestB.status,
          at: dateToIso(latestB.at),
          recipients: num(latestB.total_recipients),
          delivered: num(latestB.delivered_count),
          read: num(latestB.read_count),
          replied: num(latestB.replied_count),
          failed: num(latestB.failed_count),
        }
      : null,
    automationRuns,
    automationFailed,
    flowFailed,
    topFailingFlow: topFailing
      ? { id: String(topFailing.id), name: topFailing.name, failed: num(topFailing.failed) }
      : null,
    templatesApproved,
    templatesRejected,
  };

  // ---- setup ----
  const exists = async (sql: string, params: unknown[]): Promise<boolean> => {
    const row = await queryOne<{ v: unknown }>(sql, params);
    return bool(row?.v ?? false);
  };
  const memberCountRow = await queryOne<{ n: unknown }>(
    'SELECT COUNT(*) AS n FROM profiles WHERE account_id = ?',
    [accountId],
  );
  const setup = {
    whatsappConnected: await exists(
      "SELECT EXISTS(SELECT 1 FROM whatsapp_config WHERE account_id = ? AND status = 'connected') AS v",
      [accountId],
    ),
    hasContacts: await exists(
      'SELECT EXISTS(SELECT 1 FROM contacts WHERE account_id = ?) AS v',
      [accountId],
    ),
    hasApprovedTemplate: await exists(
      "SELECT EXISTS(SELECT 1 FROM message_templates WHERE account_id = ? AND status = 'APPROVED') AS v",
      [accountId],
    ),
    memberCount: num(memberCountRow?.n),
    hasConversations: await exists(
      'SELECT EXISTS(SELECT 1 FROM conversations WHERE account_id = ?) AS v',
      [accountId],
    ),
  };

  return {
    generatedAt: fmt(now),
    timeZone,
    days,
    unit,
    periodStart: fmt(start),
    previousStart: fmt(prevStart),
    previousEnd: fmt(prevEnd),
    replyTargetMinutes: target,
    attention,
    replies,
    volume,
    kpis,
    pipeline,
    campaigns,
    setup,
  };
}

// ------------------------------------------------------------
// Contadores de broadcast — migrations 003 / 005 (passo 6)
//
// O trigger `broadcast_recipient_aggregate_trigger` (com os
// auxiliares `_bcast_bump` e `_bcast_cols_for_status`) virou o
// ajuste incremental de `src/lib/db/broadcast-counts.ts`. Cada
// escritor de `broadcast_recipients.status` chama
// `bump_broadcast_counts` com o status antigo e o novo; o
// `recompute_broadcast_counts` é a rede de segurança original
// (reconstrói os contadores do zero).
// ------------------------------------------------------------

export async function bumpBroadcastCountsRpc(
  params: Record<string, unknown>,
): Promise<void> {
  await bumpBroadcastCounts(
    String(params.p_broadcast_id ?? ''),
    String(params.p_old_status ?? ''),
    String(params.p_new_status ?? ''),
    Math.max(Number(params.p_times ?? 1) || 1, 1),
  );
}

export async function recomputeBroadcastCountsRpc(
  params: Record<string, unknown>,
): Promise<void> {
  const broadcastId = String(params.p_broadcast_id ?? params.bid ?? '');
  if (!broadcastId) throw new RpcError('22023', 'p_broadcast_id is required');
  await recomputeBroadcastCounts(broadcastId);
}

// ------------------------------------------------------------
// Mesclagem de duplicados — migrations 022 / 036 (passo 6)
//
// Funções de manutenção executadas uma vez na migration original.
// Portes em `src/lib/db/merge-duplicates.ts`; sem chamador no app.
// ------------------------------------------------------------

export async function mergeDuplicateContactsRpc(): Promise<number> {
  return mergeDuplicateContacts();
}

export async function mergeDuplicateConversationsRpc(): Promise<number> {
  return mergeDuplicateConversations();
}

// ------------------------------------------------------------
// Dispatch — `db.rpc(nome, params)`
// ------------------------------------------------------------

type RpcHandler = (params: Record<string, unknown>) => Promise<unknown>;

const HANDLERS: Record<string, RpcHandler> = {
  set_member_role: setMemberRole,
  remove_account_member: removeAccountMember,
  transfer_account_ownership: transferAccountOwnership,
  touch_presence: touchPresence,
  filter_contacts_by_tags: filterContactsByTags,
  claim_ai_reply_slot: claimAiReplySlot,
  match_ai_knowledge_fts: matchAiKnowledgeFts,
  match_ai_knowledge_semantic: matchAiKnowledgeSemantic,
  increment_automation_execution_count: incrementAutomationExecutionCount,
  increment_flow_execution_count: incrementFlowExecutionCount,
  record_webhook_failure: recordWebhookFailure,
  bump_conversation_on_inbound: bumpConversationOnInbound,
  create_broadcast_with_recipients: createBroadcastWithRecipients,
  acquire_broadcast_delivery_lease: acquireBroadcastDeliveryLease,
  renew_broadcast_delivery_lease: renewBroadcastDeliveryLease,
  broadcast_delivery_in_flight: broadcastDeliveryInFlight,
  replace_flow_graph: replaceFlowGraph,
  replace_flow_nodes: replaceFlowNodes,
  bump_broadcast_counts: bumpBroadcastCountsRpc,
  recompute_broadcast_counts: recomputeBroadcastCountsRpc,
  merge_duplicate_contacts: mergeDuplicateContactsRpc,
  merge_duplicate_conversations: mergeDuplicateConversationsRpc,
  list_timed_out_flow_runs: listTimedOutFlowRuns,
  dashboard_overview: dashboardOverview,
};

export async function callRpc<T = unknown>(
  fn: string,
  params: Record<string, unknown> = {},
): Promise<DbResult<T>> {
  const handler = HANDLERS[fn];
  if (!handler) {
    return {
      data: null,
      error: { message: `RPC desconhecido: ${fn}`, code: 'RPC_UNKNOWN' },
    };
  }
  try {
    const data = (await handler(params)) as T;
    return { data: data === undefined ? null : data, error: null };
  } catch (err) {
    const error: DbError =
      err instanceof RpcError
        ? { message: err.message, code: err.code }
        : err instanceof Error
          ? {
              message: err.message,
              code: (err as { code?: unknown }).code as string | undefined,
            }
          : { message: String(err) };
    return { data: null, error };
  }
}
