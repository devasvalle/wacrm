// ============================================================
// Notificação de conversa atribuída — trigger
// `notify_conversation_assigned` (migrations 027 / 055).
//
// No Postgres, o trigger AFTER INSERT OR UPDATE OF
// assigned_agent_id em `conversations` inseria uma linha em
// `notifications` para o agente. O MySQL não tem o trigger —
// quem atribui chama `notifyConversationAssigned` depois de
// gravar, com o usuário que fez a atribuição (o `auth.uid()` do
// original).
//
// Regras (idênticas à versão final, 055):
//   - sem agente (NULL) → nada;
//   - auto-atribuição (ator = agente) → nada;
//   - agente fora da conta → nada;
//   - falha ao notificar nunca trava a atribuição (o trigger
//     engolia a exceção com WARNING); aqui devolve false e registra.
// ============================================================

import type { DbClient } from '@/lib/db/query-builder';

export interface ConversationAssignment {
  accountId: string;
  conversationId: string;
  contactId: string | null;
  assigneeUserId: string | null;
  /** Quem fez a atribuição (o `auth.uid()` do trigger). */
  actorUserId: string | null;
}

/**
 * Cria a notificação `conversation_assigned` para o agente.
 * Devolve true quando inseriu, false quando pulou (ou falhou).
 * Título e corpo mantêm o texto original em inglês, igual ao
 * que o trigger gravava.
 */
export async function notifyConversationAssigned(
  db: DbClient,
  assignment: ConversationAssignment,
): Promise<boolean> {
  const { accountId, conversationId, contactId, assigneeUserId, actorUserId } =
    assignment;
  if (!assigneeUserId) return false;
  if (actorUserId !== null && actorUserId === assigneeUserId) return false;

  try {
    // Só notifica membro da conta (a checagem que a 055 somou).
    const { data: member, error: memberErr } = await db
      .from('profiles')
      .select('user_id')
      .eq('user_id', assigneeUserId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (memberErr || !member) return false;

    const { data: contact } = await db
      .from('contacts')
      .select('name, phone')
      .eq('id', contactId ?? '')
      .maybeSingle();
    const contactRow = (contact ?? null) as {
      name?: string | null;
      phone?: string | null;
    } | null;
    const contactName =
      contactRow?.name && contactRow.name.trim() !== ''
        ? contactRow.name
        : (contactRow?.phone ?? null);

    let actorName: string | null = null;
    if (actorUserId !== null) {
      const { data: actor } = await db
        .from('profiles')
        .select('full_name')
        .eq('user_id', actorUserId)
        .maybeSingle();
      actorName = ((actor ?? null) as { full_name?: string | null } | null)
        ?.full_name ?? null;
    }

    const { error } = await db.from('notifications').insert({
      account_id: accountId,
      user_id: assigneeUserId,
      type: 'conversation_assigned',
      conversation_id: conversationId,
      contact_id: contactId,
      actor_user_id: actorUserId,
      title: 'New conversation assigned',
      body: `${actorName ?? 'Someone'} assigned you a conversation with ${contactName ?? 'a contact'}`,
    });
    if (error) {
      console.warn(
        `[notify-assigned] failed to create assignment notification for conversation ${conversationId}: ${error.message}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    console.warn(
      `[notify-assigned] failed to create assignment notification for conversation ${conversationId}:`,
      err,
    );
    return false;
  }
}
