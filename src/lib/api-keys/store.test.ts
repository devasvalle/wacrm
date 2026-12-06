import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/lib/api/v1/respond';

// A store agora lê o MySQL direto (`@/lib/db`); o teste simula
// `queryOne` e afirma o que a store faz com a linha devolvida.
const db = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  error: null as Error | null,
}));

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  queryOne: async () => {
    if (db.error) throw db.error;
    return db.row;
  },
  withTransaction: vi.fn(),
  txQuery: vi.fn(),
}));

const { findActiveKeyByHash } = await import('./store');

const activeRow = {
  id: 'key-1',
  account_id: 'acct-1',
  created_by: null,
  name: 'Key',
  // No MySQL os scopes vêm como JSON (string ou já decodificado).
  scopes: '[]',
  expires_at: null,
  revoked_at: null,
};

const activeRowParsed = {
  ...activeRow,
  scopes: [],
};

beforeEach(() => {
  db.row = null;
  db.error = null;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('findActiveKeyByHash', () => {
  it('returns the row for an active key', async () => {
    db.row = activeRow;
    await expect(findActiveKeyByHash('h')).resolves.toEqual(activeRowParsed);
  });

  it('decodes scopes when the driver already returns an array', async () => {
    db.row = { ...activeRow, scopes: ['messages:send'] };
    const row = await findActiveKeyByHash('h');
    expect(row?.scopes).toEqual(['messages:send']);
  });

  it('returns null when no key matches', async () => {
    await expect(findActiveKeyByHash('h')).resolves.toBeNull();
  });

  it('returns null for a revoked key', async () => {
    db.row = { ...activeRow, revoked_at: '2026-01-01T00:00:00Z' };
    await expect(findActiveKeyByHash('h')).resolves.toBeNull();
  });

  it('returns null for an expired key', async () => {
    db.row = { ...activeRow, expires_at: '2020-01-01T00:00:00Z' };
    await expect(findActiveKeyByHash('h')).resolves.toBeNull();
  });

  it('throws a 503 ApiError when the lookup fails', async () => {
    db.error = new Error('connection refused');
    const err = await findActiveKeyByHash('h').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(503);
    expect((err as ApiError).code).toBe('unavailable');
  });
});
