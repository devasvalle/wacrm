// ============================================================
// Hub de realtime em memória (passo 7).
//
// Substitui a publicação do Supabase Realtime: quem escreve
// (webhook, envio, PATCH de conversa) publica aqui e quem está com
// o stream SSE aberto (`GET /api/realtime/stream`) recebe na hora.
//
// Uma instância só: o deploy é um container único (docker-compose).
// Multi-instância precisaria de um barramento externo (ex.: Redis)
// — fora do escopo; com duas instâncias, cada navegador só veria os
// eventos da instância que o serve. Publicar nunca trava quem
// escreve: erro de um assinante só o remove da lista.
// ============================================================

import type { RealtimeEventType, RealtimePayload } from './events';

type Subscriber = (payload: RealtimePayload) => void;

const subscribers = new Map<string, Set<Subscriber>>();

/** Assina os eventos de uma conta; devolve o cancelamento. */
export function subscribeRealtime(
  accountId: string,
  send: Subscriber
): () => void {
  let set = subscribers.get(accountId);
  if (!set) {
    set = new Set();
    subscribers.set(accountId, set);
  }
  set.add(send);
  return () => {
    set.delete(send);
    if (set.size === 0) subscribers.delete(accountId);
  };
}

/** Quantos navegadores estão ouvindo esta conta (diagnóstico). */
export function realtimeSubscriberCount(accountId: string): number {
  return subscribers.get(accountId)?.size ?? 0;
}

/**
 * Entrega o payload a todos os assinantes da conta. Nunca lança:
 * um assinante quebrado (stream fechado) é removido e os demais
 * recebem normalmente.
 */
export function publishRealtime(
  accountId: string,
  payload: RealtimePayload
): void {
  const set = subscribers.get(accountId);
  if (!set) return;
  for (const send of [...set]) {
    try {
      send(payload);
    } catch {
      set.delete(send);
    }
  }
  if (set.size === 0) subscribers.delete(accountId);
}

/** Publica um evento de mensagem; nunca lança. */
export function publishRealtimeMessage(
  accountId: string,
  eventType: RealtimeEventType,
  message: Record<string, unknown>
): void {
  try {
    publishRealtime(accountId, { type: 'message', eventType, message });
  } catch {
    // Publicação é best-effort — nunca derruba quem escreve.
  }
}

/** Publica um evento de conversa; nunca lança. */
export function publishRealtimeConversation(
  accountId: string,
  eventType: RealtimeEventType,
  conversation: Record<string, unknown>
): void {
  try {
    publishRealtime(accountId, {
      type: 'conversation',
      eventType,
      conversation,
    });
  } catch {
    // Publicação é best-effort — nunca derruba quem escreve.
  }
}
