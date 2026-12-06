// Testes do query builder MySQL — sem banco real: o pool é
// mockado e o teste confere o SQL gerado + os parâmetros.
import { describe, expect, it, vi, beforeEach } from 'vitest';

const executed: { sql: string; params: unknown[] }[] = [];
let cannedRows: Record<string, unknown>[] = [];
let cannedQueue: Record<string, unknown>[][] = [];

const COLUMNS: Record<string, string[]> = {
  contacts: ['id', 'account_id', 'name', 'phone', 'created_at'],
  contact_tags: ['id', 'contact_id', 'tag_id'],
  tags: ['id', 'name', 'color'],
  messages: ['id', 'conversation_id', 'contact_id', 'content_text'],
  broadcast_recipients: ['id', 'broadcast_id', 'contact_id', 'status'],
  broadcasts: ['id', 'account_id', 'status'],
  member_presence: ['user_id', 'account_id', 'status', 'last_seen_at'],
};

vi.mock('@/lib/db', () => ({
  getPool: () => ({
    execute: async (sql: string, params: unknown[] = []) => {
      executed.push({ sql, params });
      if (sql.includes('INFORMATION_SCHEMA')) {
        const table = params[0] as string;
        return [
          (COLUMNS[table] ?? ['id']).map((name) => ({ name })),
          [],
        ];
      }
      // Re-leitura por id após insert/update: sintetiza as linhas
      // pedidas, como um banco real faria.
      if (sql.includes('WHERE id IN (')) {
        const ids = params as unknown[];
        return [
          ids.map((id) => ({ id, name: 'Ana' })),
          [],
        ];
      }
      if (cannedQueue.length > 0) return [cannedQueue.shift()!, []];
      return [cannedRows, []];
    },
  }),
  query: async () => [],
  queryOne: async () => null,
  withTransaction: async (fn: (conn: unknown) => Promise<unknown>) => fn({}),
}));

import { db } from './query-builder';

beforeEach(() => {
  executed.length = 0;
  cannedRows = [];
  cannedQueue = [];
});

describe('query-builder (MySQL)', () => {
  it('select com filtros, ordem e limite gera SQL parametrizado', async () => {
    cannedRows = [{ id: 'c1', name: 'Ana' }];
    const { data, error } = await db
      .from('contacts')
      .select('id, name')
      .eq('account_id', 'acct-1')
      .order('created_at', { ascending: false })
      .limit(25);
    expect(error).toBeNull();
    expect(data).toEqual([{ id: 'c1', name: 'Ana' }]);
    expect(executed[0].sql).toContain('SELECT `id`, `name` FROM `contacts`');
    expect(executed[0].sql).toContain('WHERE `account_id` = ?');
    expect(executed[0].sql).toContain('ORDER BY `created_at` DESC');
    expect(executed[0].sql).toContain('LIMIT ?');
    expect(executed[0].params).toEqual(['acct-1', 25]);
  });

  it('range vira LIMIT/OFFSET (paged-query)', async () => {
    const { data } = await db
      .from('contacts')
      .select('*')
      .eq('account_id', 'a')
      .range(25, 49);
    expect(data).toEqual([]);
    expect(executed[0].sql).toContain('LIMIT ? OFFSET ?');
    expect(executed[0].params).toEqual(['a', 25, 25]);
  });

  it('ilike usa LOWER() e in vazio não casa nada', async () => {
    await db.from('contacts').select('id').ilike('name', '%ana%');
    expect(executed[0].sql).toContain('LOWER(`name`) LIKE LOWER(?)');
    await db.from('contacts').select('id').in('id', []);
    expect(executed[1].sql).toContain('FALSE');
  });

  it('or com and() aninhado (keyset pagination)', async () => {
    await db
      .from('contacts')
      .select('*')
      .eq('account_id', 'a')
      .or('created_at.lt.2026-12-06T10:00:00.000Z,and(created_at.eq.2026-12-06T10:00:00.000Z,id.lt.00000000-0000-0000-0000-000000000001)');
    const sql = executed[0].sql;
    expect(sql).toContain('`created_at` < ?');
    expect(sql).toContain(' OR ');
    expect(sql).toContain(' AND ');
    // ISO com Z vira literal DATETIME do MySQL.
    expect(executed[0].params).toContain('2026-12-06 10:00:00.000');
  });

  it('single com 0 linhas devolve PGRST116; com 1 linha, a linha', async () => {
    cannedRows = [];
    const empty = await db
      .from('contacts')
      .select('*')
      .eq('id', 'x')
      .single();
    expect(empty.data).toBeNull();
    expect(empty.error?.code).toBe('PGRST116');

    cannedRows = [{ id: 'x', name: 'Ana' }];
    const one = await db
      .from('contacts')
      .select('*')
      .eq('id', 'x')
      .single();
    expect(one.error).toBeNull();
    expect(one.data).toEqual({ id: 'x', name: 'Ana' });
  });

  it('maybeSingle com 0 linhas devolve null sem erro', async () => {
    cannedRows = [];
    const res = await db
      .from('contacts')
      .select('*')
      .eq('id', 'x')
      .maybeSingle();
    expect(res.error).toBeNull();
    expect(res.data).toBeNull();
  });

  it('count exact com head não traz linhas', async () => {
    cannedRows = [{ n: 7 }];
    const res = await db
      .from('contacts')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', 'a');
    expect(res.count).toBe(7);
    expect(res.data).toBeNull();
    expect(executed[0].sql).toContain('SELECT COUNT(*) AS n');
  });

  it('insert gera id e re-lê com select()', async () => {
    const { data, error } = await db
      .from('contacts')
      .insert({ account_id: 'a', name: 'Ana' })
      .select('id, name')
      .single();
    expect(error).toBeNull();
    const row = data as unknown as Record<string, unknown>;
    expect(row.name).toBe('Ana');
    expect(typeof row.id).toBe('string');
    const insert = executed.find((e) => e.sql.startsWith('INSERT INTO `contacts`'))!;
    expect(insert.params).toContain('a');
    expect(insert.params).toContain('Ana');
    // O id foi gerado no cliente (UUID) para a re-leitura funcionar.
    expect(insert.sql).toContain('`id`');
    expect(insert.params).toContain(row.id);
    expect(
      executed.some((e) => e.sql.includes('WHERE id IN (?)')),
    ).toBe(true);
  });

  it('upsert com onConflict gera ON DUPLICATE KEY UPDATE', async () => {
    cannedRows = [];
    await db
      .from('contact_tags')
      .upsert(
        { contact_id: 'c1', tag_id: 't1' },
        { onConflict: 'contact_id,tag_id', ignoreDuplicates: true },
      );
    expect(
      executed.some((e) => e.sql.includes('INSERT IGNORE INTO `contact_tags`')),
    ).toBe(true);
  });

  it('update com select re-lê as linhas afetadas', async () => {
    cannedQueue = [[{ id: 'c1' }]];
    const { data } = await db
      .from('contacts')
      .update({ name: 'Bia' })
      .eq('id', 'c1')
      .select('id, name');
    expect(data).toEqual([{ id: 'c1', name: 'Ana' }]);
    expect(
      executed.some((e) =>
        e.sql.includes('UPDATE `contacts` SET `name` = ?'),
      ),
    ).toBe(true);
  });

  it('delete executa com os filtros', async () => {
    await db.from('contact_tags').delete().eq('contact_id', 'c1').eq('tag_id', 't1');
    expect(executed[0].sql).toContain('DELETE FROM `contact_tags`');
    expect(executed[0].params).toEqual(['c1', 't1']);
  });

  it('relação embutida to-one (contact:contacts(*))', async () => {
    // Base: broadcast_recipients; embed: contacts via contact_id.
    const poolExec = executed;
    cannedRows = [{ id: 'r1', contact_id: 'c1', status: 'sent' }];
    // O mock devolve as mesmas linhas para o IN dos contatos; o
    // teste só confere que houve 2ª query com IN e o aninhamento.
    const { data } = await db
      .from('broadcast_recipients')
      .select('id, status, contact:contacts(*)')
      .eq('broadcast_id', 'b1');
    expect(poolExec.some((e) => e.sql.includes('FROM `contacts`'))).toBe(true);
    expect((data as Record<string, unknown>[])[0].contact).toBeDefined();
  });

  it('relação embutida to-many aninhada (*, contact_tags(tags(*)))', async () => {
    cannedRows = [{ id: 'c1', name: 'Ana' }];
    const { data } = await db
      .from('contacts')
      .select('*, contact_tags(tags(*))')
      .eq('account_id', 'a');
    const row = (data as Record<string, unknown>[])[0];
    expect(Array.isArray(row.contact_tags)).toBe(true);
  });

  it('DATETIME volta como string ISO', async () => {
    cannedRows = [{ id: 'c1', created_at: new Date('2026-12-06T10:00:00Z') }];
    const { data } = await db.from('contacts').select('id, created_at');
    expect((data as Record<string, unknown>[])[0].created_at).toBe(
      '2026-12-06T10:00:00.000Z',
    );
  });
});
