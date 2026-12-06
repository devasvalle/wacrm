import { beforeEach, describe, expect, it, vi } from 'vitest';

// Cadastro sem banco real: simula a transação (`withTransaction`)
// e captura os INSERTs; a emissão do cookie é simulada.
const db = vi.hoisted(() => ({
  executed: [] as { sql: string; params: unknown[] }[],
  failWith: null as { code: string } | null,
}));

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  withTransaction: async (fn: (conn: unknown) => Promise<unknown>) => {
    const conn = {
      execute: async (sql: string, params: unknown[]) => {
        db.executed.push({ sql, params });
        if (db.failWith) throw db.failWith;
        return [[]];
      },
    };
    return fn(conn);
  },
  txQuery: vi.fn(),
}));

const issueSessionCookie = vi.fn();
vi.mock('@/lib/session/cookies', () => ({
  issueSessionCookie: (...args: unknown[]) => issueSessionCookie(...args),
  clearSessionCookie: vi.fn(),
}));

const { POST } = await import('./route');

function request(body: unknown): Request {
  return new Request('http://localhost:3000/api/auth/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  db.executed = [];
  db.failWith = null;
  issueSessionCookie.mockResolvedValue(true);
});

describe('POST /api/auth/signup', () => {
  it('cria usuário + conta pessoal + perfil e entra direto', async () => {
    const res = await POST(
      request({
        fullName: 'Maria Silva',
        email: 'maria@exemplo.com',
        password: 'senha123',
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; user: { email: string } };
    expect(body.ok).toBe(true);
    expect(body.user.email).toBe('maria@exemplo.com');

    // Os três INSERTs do bootstrap (ex-trigger handle_new_user).
    const tables = db.executed.map((e) => e.sql);
    expect(tables.some((s) => s.includes('INSERT INTO users'))).toBe(true);
    expect(tables.some((s) => s.includes('INSERT INTO accounts'))).toBe(true);
    expect(tables.some((s) => s.includes('INSERT INTO profiles'))).toBe(true);
    // Perfil com papel owner na conta recém-criada.
    const profile = db.executed.find((e) =>
      e.sql.includes('INSERT INTO profiles')
    );
    expect(profile?.sql).toContain("'owner'");
    expect(profile?.params).toEqual([
      expect.any(String),
      'Maria Silva',
      'maria@exemplo.com',
      expect.any(String),
    ]);
    expect(issueSessionCookie).toHaveBeenCalledTimes(1);
  });

  it('rejeita senha com menos de 6 caracteres', async () => {
    const res = await POST(
      request({
        fullName: 'Maria',
        email: 'maria@exemplo.com',
        password: '123',
      })
    );
    expect(res.status).toBe(400);
    expect(db.executed).toHaveLength(0);
  });

  it('devolve 409 quando o e-mail já existe', async () => {
    db.failWith = { code: 'ER_DUP_ENTRY' };
    const res = await POST(
      request({
        fullName: 'Maria',
        email: 'maria@exemplo.com',
        password: 'senha123',
      })
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('Já existe uma conta com este e-mail.');
    expect(issueSessionCookie).not.toHaveBeenCalled();
  });
});
