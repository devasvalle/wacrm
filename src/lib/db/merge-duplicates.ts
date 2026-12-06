// ============================================================
// Mesclagem de duplicados — migrations 022 / 036.
//
// No Postgres, `merge_duplicate_contacts()` e
// `merge_duplicate_conversations()` eram funções SECURITY DEFINER
// executadas UMA VEZ dentro da própria migration (o `SELECT
// merge_...()` no fim do arquivo) para colapsar os duplicados
// existentes antes de criar o índice UNIQUE que impede novos.
// Nenhum código do app as chamava.
//
// O porte em TypeScript existe para o mesmo uso: uma importação
// legada (ou um banco que veio do Postgres) pode trazer duplicados,
// e o operador roda `db.rpc('merge_duplicate_contacts')` /
// `db.rpc('merge_duplicate_conversations')` para limpá-los antes
// de (re)criar os índices. Num banco MySQL novo e vazio não há o
// que mesclar — as duas devolvem 0.
//
// Regras (idênticas às originais):
//   - sobrevive a linha mais antiga (created_at, id); as demais
//     são "perdedoras" e somem depois de re-apontar os filhos;
//   - contatos: filhos re-apontados (conversations, notes, deals,
//     broadcast_recipients, automation_logs, pending_executions);
//     tags e custom values só migram quando o sobrevivente ainda
//     não tem aquele item (o resto é descartado); flow_runs ativos
//     do perdedor NÃO são re-apontados — o FK (ON DELETE SET NULL)
//     os solta ao apagar o contato;
//   - conversas: filhos re-apontados (messages, reactions, deals,
//     flow_runs, notifications, ai_usage_log); o sobrevivente soma
//     os unread_count e herda o resumo da última mensagem.
// ============================================================

import { txQuery, withTransaction, type DbConnection } from '@/lib/db';

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

async function repoint(
  conn: DbConnection,
  sql: string,
  params: unknown[],
): Promise<void> {
  await txQuery(conn, sql, params);
}

/**
 * Colapsa contatos duplicados do mesmo (account_id,
 * phone_normalized) — porte de `merge_duplicate_contacts()`
 * (022). Devolve quantas linhas perdedoras foram removidas.
 */
export async function mergeDuplicateContacts(): Promise<number> {
  return withTransaction(async (conn) => {
    const groups = await txQuery<{ account_id: string; ids: string }>(
      conn,
      `SELECT account_id,
              GROUP_CONCAT(id ORDER BY created_at ASC, id ASC) AS ids
       FROM contacts
       WHERE phone_normalized <> ''
       GROUP BY account_id, phone_normalized
       HAVING COUNT(*) > 1`,
    );
    let merged = 0;
    for (const group of groups) {
      const ids = group.ids.split(',');
      const survivor = ids[0];
      const losers = ids.slice(1);
      if (losers.length === 0) continue;
      const inLosers = placeholders(losers.length);

      // Re-apontamento simples (sem UNIQUE por contato nessas tabelas).
      for (const table of [
        'conversations',
        'contact_notes',
        'deals',
        'broadcast_recipients',
        'automation_logs',
        'automation_pending_executions',
      ]) {
        await repoint(
          conn,
          `UPDATE ${table} SET contact_id = ? WHERE contact_id IN (${inLosers})`,
          [survivor, ...losers],
        );
      }

      // Tags: migram só as que o sobrevivente ainda não tem.
      await repoint(
        conn,
        `UPDATE contact_tags ct SET contact_id = ?
         WHERE ct.contact_id IN (${inLosers})
           AND NOT EXISTS (
             SELECT 1 FROM contact_tags s
             WHERE s.contact_id = ? AND s.tag_id = ct.tag_id
           )`,
        [survivor, ...losers, survivor],
      );
      await repoint(
        conn,
        `DELETE FROM contact_tags WHERE contact_id IN (${inLosers})`,
        losers,
      );

      // Custom values: o valor do sobrevivente vence no conflito.
      await repoint(
        conn,
        `UPDATE contact_custom_values cv SET contact_id = ?
         WHERE cv.contact_id IN (${inLosers})
           AND NOT EXISTS (
             SELECT 1 FROM contact_custom_values s
             WHERE s.contact_id = ? AND s.custom_field_id = cv.custom_field_id
           )`,
        [survivor, ...losers, survivor],
      );
      await repoint(
        conn,
        `DELETE FROM contact_custom_values WHERE contact_id IN (${inLosers})`,
        losers,
      );

      // Flow runs: só os não-ativos (o UNIQUE parcial de runs ativos
      // por contato não existe no MySQL, mas o comportamento original
      // é preservado: o run ativo do perdedor é solto pelo FK).
      await repoint(
        conn,
        `UPDATE flow_runs SET contact_id = ?
         WHERE contact_id IN (${inLosers}) AND status <> 'active'`,
        [survivor, ...losers],
      );

      await repoint(
        conn,
        `DELETE FROM contacts WHERE id IN (${inLosers})`,
        losers,
      );
      merged += losers.length;
    }
    return merged;
  });
}

/**
 * Colapsa conversas duplicadas do mesmo (account_id, contact_id)
 * — porte de `merge_duplicate_conversations()` (036). Devolve
 * quantas linhas perdedoras foram removidas.
 */
export async function mergeDuplicateConversations(): Promise<number> {
  return withTransaction(async (conn) => {
    const groups = await txQuery<{
      ids: string;
      total_unread: number;
    }>(
      conn,
      `SELECT GROUP_CONCAT(id ORDER BY created_at ASC, id ASC) AS ids,
              COALESCE(SUM(unread_count), 0) AS total_unread
       FROM conversations
       GROUP BY account_id, contact_id
       HAVING COUNT(*) > 1`,
    );
    let merged = 0;
    for (const group of groups) {
      const ids = group.ids.split(',');
      const survivor = ids[0];
      const losers = ids.slice(1);
      if (losers.length === 0) continue;
      const inLosers = placeholders(losers.length);

      for (const table of [
        'messages',
        'message_reactions',
        'deals',
        'flow_runs',
        'notifications',
        'ai_usage_log',
      ]) {
        await repoint(
          conn,
          `UPDATE ${table} SET conversation_id = ? WHERE conversation_id IN (${inLosers})`,
          [survivor, ...losers],
        );
      }

      // O sobrevivente reflete o histórico completo: soma os
      // não-lidos e herda o resumo da última mensagem.
      const latest = await txQuery<{ content_text: string | null; created_at: unknown }>(
        conn,
        `SELECT content_text, created_at FROM messages
         WHERE conversation_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
        [survivor],
      );
      if (latest.length > 0) {
        await repoint(
          conn,
          `UPDATE conversations
           SET unread_count = ?, last_message_text = ?, last_message_at = ?, updated_at = NOW(6)
           WHERE id = ?`,
          [
            Number(group.total_unread ?? 0),
            latest[0].content_text,
            latest[0].created_at,
            survivor,
          ],
        );
      } else {
        await repoint(
          conn,
          `UPDATE conversations
           SET unread_count = ?, updated_at = NOW(6)
           WHERE id = ?`,
          [Number(group.total_unread ?? 0), survivor],
        );
      }

      await repoint(
        conn,
        `DELETE FROM conversations WHERE id IN (${inLosers})`,
        losers,
      );
      merged += losers.length;
    }
    return merged;
  });
}
