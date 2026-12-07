// ============================================================
// Eventos do realtime via SSE (passo 7).
//
// Formato do payload que viaja no stream `GET /api/realtime/stream`
// e que o hook `useRealtime` entrega aos consumidores no mesmo
// formato que o Realtime do Supabase entregava
// (`{ eventType, new, old }`). O `type` diz qual coleção mudou;
// `new` carrega a linha (parcial ou completa — o consumidor faz
// merge/hydrate, como já fazia com o Supabase).
// ============================================================

export type RealtimeEventType = 'INSERT' | 'UPDATE' | 'DELETE';

export interface RealtimeMessagePayload {
  type: 'message';
  eventType: RealtimeEventType;
  message: Record<string, unknown>;
}

export interface RealtimeConversationPayload {
  type: 'conversation';
  eventType: RealtimeEventType;
  conversation: Record<string, unknown>;
}

export type RealtimePayload =
  RealtimeMessagePayload | RealtimeConversationPayload;

function isEventType(value: unknown): value is RealtimeEventType {
  return value === 'INSERT' || value === 'UPDATE' || value === 'DELETE';
}

/**
 * Valida um chunk `data:` do stream. Devolve null para lixo
 * (linha malformada, tipo desconhecido, linha sem `id`) em vez de
 * quebrar o consumidor — o polling de resync cobre o que se perder.
 */
export function parseRealtimePayload(raw: string): RealtimePayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  if (p.type !== 'message' && p.type !== 'conversation') return null;
  if (!isEventType(p.eventType)) return null;
  const row = p.type === 'message' ? p.message : p.conversation;
  if (!row || typeof row !== 'object') return null;
  if (typeof (row as Record<string, unknown>).id !== 'string') return null;
  return parsed as RealtimePayload;
}
