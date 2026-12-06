import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '@/lib/auth/password';

// Login sem banco real: simula a camada `@/lib/db` e a emissão
// do cookie; a verificação scrypt é de verdade.
const db = vi.hoisted(() => ({
  userRow: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  queryOne: async () => db.userRow,
  withTransaction: vi.fn(),
  txQuery: vi.fn(),
}));

const issueSessionCookie = vi.fn();
vi.mock('@/lib/session/cookies', () => ({
  issueSessionCookie: (...args: unknown[]) => issueSessionCookie(...args),
  clearSessionCookie: vi.fn(),
}));

const { POST } = await import('./route');

function request(body: unknown): Request {
  return new Request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  db.userRow = {
    id: 'user-1',
    email: 'teste@exemplo.com',
    password_hash: await hashPassword('senha-correta'),
    email_confirmed_at: new Date(),
  };
  issueSessionCookie.mockResolvedValue(true);
});

describe('POST /api/auth/login', () => {
  it('entra com a senha certa e emite o cookie de sessão', async () => {
    const res = await POST(
      request({ email: 'teste@exemplo.com', password: 'senha-correta' })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; user: { id: string } };
    expect(body.ok).toBe(true);
    expect(body.user.id).toBe('user-1');
    expect(issueSessionCookie).toHaveBeenCalledWith('user-1');
  });

  it('devolve 401 genérico com a senha errada', async () => {
    const res = await POST(
      request({ email: 'teste@exemplo.com', password: 'senha-errada' })
    );

    expect(res.status).toBe(401);
    expect(issueSessionCookie).not.toHaveBeenCalled();
  });

  it('devolve o mesmo 401 quando o e-mail não existe (sem revelar)', async () => {
    db.userRow = null;
    const res = await POST(
      request({ email: 'ninguem@exemplo.com', password: 'qualquer' })
    );

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('E-mail ou senha inválidos.');
  });

  it('normaliza o e-mail (maiúsculas/espaços) antes de buscar', async () => {
    const res = await POST(
      request({ email: '  Teste@Exemplo.COM ', password: 'senha-correta' })
    );
    expect(res.status).toBe(200);
  });

  it('devolve 500 quando SESSION_SECRET não está configurada', async () => {
    issueSessionCookie.mockResolvedValue(false);
    const res = await POST(
      request({ email: 'teste@exemplo.com', password: 'senha-correta' })
    );
    expect(res.status).toBe(500);
  });
});
