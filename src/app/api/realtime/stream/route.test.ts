import { describe, it, expect, vi, beforeEach } from 'vitest';

// Stream SSE sem navegador: autenticação simulada e leitura direta
// do ReadableStream devolvido pela rota.
const auth = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: auth.getCurrentAccount,
  toErrorResponse: () =>
    new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }),
}));

import { GET } from './route';
import { publishRealtime } from '@/lib/realtime/hub';

const ACCOUNT_ID = `sse-acct-${Date.now()}-${Math.random()}`;

beforeEach(() => {
  auth.getCurrentAccount.mockReset();
  auth.getCurrentAccount.mockResolvedValue({
    user: { id: 'u1', email: 'a@b.c' },
    userId: 'u1',
    accountId: ACCOUNT_ID,
    role: 'owner',
  });
});

describe('GET /api/realtime/stream', () => {
  it('abre o stream SSE autenticado', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/event-stream');
    await res.body?.cancel();
  });

  it('entrega o evento publicado como chunk data:', async () => {
    const res = await GET();
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    publishRealtime(ACCOUNT_ID, {
      type: 'message',
      eventType: 'INSERT',
      message: { id: 'm1', conversation_id: 'c1' },
    });
    const { value } = await reader.read();
    const text = decoder.decode(value);
    expect(text).toBe(
      'data: {"type":"message","eventType":"INSERT","message":{"id":"m1","conversation_id":"c1"}}\n\n'
    );
    await reader.cancel();
  });

  it('devolve 401 sem sessão', async () => {
    auth.getCurrentAccount.mockRejectedValue(new Error('sem sessão'));
    const res = await GET();
    expect(res.status).toBe(401);
  });
});
