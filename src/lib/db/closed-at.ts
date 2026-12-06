// ============================================================
// Carimbo de `closed_at` — triggers BEFORE da migration 059.
//
// No Postgres, `stamp_conversation_closed_at` (conversations) e
// `stamp_deal_closed_at` (deals) carimbavam `closed_at` na escrita:
//   - fora do estado final → `closed_at` NULL;
//   - INSERT já no estado final → `closed_at` informado, ou agora;
//   - transição para o estado final → agora;
//   - permanência no estado final → mantém o carimbo antigo.
//
// O MySQL não tem esses triggers — cada escrita de `status` chama
// um destes auxiliares com a linha atual e soma o fragmento ao
// patch. `nowIso` é injetado para o teste não depender do relógio.
// ============================================================

export type ClosedAtPatch = { closed_at: string | null };

function stampClosedAt(
  current: { status: string | null; closed_at?: string | null },
  nextStatus: string | null,
  finalStatuses: readonly string[],
  nowIso: string,
  isInsert: boolean,
): ClosedAtPatch | Record<string, never> {
  const isFinal = nextStatus !== null && finalStatuses.includes(nextStatus);
  if (!isFinal) {
    // Fora do estado final o carimbo some — inclusive ao reabrir.
    if (current.closed_at === null || current.closed_at === undefined) return {};
    return { closed_at: null };
  }
  if (isInsert) {
    return { closed_at: current.closed_at ?? nowIso };
  }
  if (current.status === nextStatus) {
    // Já estava no estado final: mantém o carimbo antigo.
    if (current.closed_at === null || current.closed_at === undefined) {
      return { closed_at: nowIso };
    }
    return {};
  }
  return { closed_at: nowIso };
}

/**
 * Conversa: estado final é `closed`. `current` é a linha antes da
 * escrita (status/closed_at atuais); `nextStatus` é o status novo.
 */
export function conversationClosedAtPatch(
  current: { status: string | null; closed_at?: string | null },
  nextStatus: string | null,
  nowIso: string,
): ClosedAtPatch | Record<string, never> {
  return stampClosedAt(current, nextStatus, ['closed'], nowIso, false);
}

/**
 * Deal: estados finais são `won` e `lost`. Trocar de `won` para
 * `lost` (ou o inverso) é transição entre finais e recarimba.
 */
export function dealClosedAtPatch(
  current: { status: string | null; closed_at?: string | null },
  nextStatus: string | null,
  nowIso: string,
): ClosedAtPatch | Record<string, never> {
  return stampClosedAt(current, nextStatus, ['won', 'lost'], nowIso, false);
}

/**
 * INSERT já no estado final — usado na criação de deals (hoje
 * sempre `open`, mas o auxiliar deixa o comportamento completo).
 */
export function insertClosedAtPatch(
  finalStatuses: readonly string[],
  status: string | null,
  closedAt: string | null | undefined,
  nowIso: string,
): ClosedAtPatch | Record<string, never> {
  return stampClosedAt(
    { status: null, closed_at: closedAt ?? null },
    status,
    finalStatuses,
    nowIso,
    true,
  );
}
