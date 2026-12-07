import { describe, it, expect, vi, beforeEach } from 'vitest';

// matchAiKnowledgeSemantic sem banco real: o `query` do pool é
// simulado e devolve linhas fixas; a similaridade é a real.
const db = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  getPool: vi.fn(),
  query: db.query,
  queryOne: vi.fn(),
  withTransaction: vi.fn(),
  txQuery: vi.fn(),
}));

import { matchAiKnowledgeSemantic } from './rpc';

const rows = [
  { id: 'a', content: 'A', embedding: [1, 0] },
  { id: 'b', content: 'B', embedding: [0, 1] },
  { id: 'c', content: 'C', embedding: '[1,1]' },
  { id: 'd', content: 'D', embedding: null },
];

beforeEach(() => {
  db.query.mockReset();
  db.query.mockResolvedValue(rows);
});

describe('matchAiKnowledgeSemantic', () => {
  it('devolve os k mais próximos por cosseno, com distance = 1 - similaridade', async () => {
    const out = await matchAiKnowledgeSemantic({
      p_account_id: 'acct',
      p_query_embedding: '[1,0]',
      p_match_count: 2,
    });
    expect(out.map((o) => o.id)).toEqual(['a', 'c']);
    expect(out[0].distance).toBe(0);
    expect(out[1].distance).toBeCloseTo(1 - Math.SQRT1_2);
  });

  it('consulta só os chunks da conta que têm embedding', async () => {
    await matchAiKnowledgeSemantic({
      p_account_id: 'acct',
      p_query_embedding: '[1,0]',
      p_match_count: 5,
    });
    expect(db.query).toHaveBeenCalledTimes(1);
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('embedding IS NOT NULL');
    expect(params).toEqual(['acct']);
  });

  it('aceita o embedding da query como array e como literal', async () => {
    const out = await matchAiKnowledgeSemantic({
      p_account_id: 'acct',
      p_query_embedding: [0, 1],
      p_match_count: 1,
    });
    expect(out.map((o) => o.id)).toEqual(['b']);
    expect(out[0].distance).toBe(0);
  });

  it('devolve [] sem conta, sem embedding válido ou com k = 0', async () => {
    await expect(
      matchAiKnowledgeSemantic({
        p_account_id: '',
        p_query_embedding: '[1,0]',
        p_match_count: 5,
      })
    ).resolves.toEqual([]);
    await expect(
      matchAiKnowledgeSemantic({
        p_account_id: 'acct',
        p_query_embedding: 'lixo',
        p_match_count: 5,
      })
    ).resolves.toEqual([]);
    await expect(
      matchAiKnowledgeSemantic({
        p_account_id: 'acct',
        p_query_embedding: '[1,0]',
        p_match_count: 0,
      })
    ).resolves.toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });
});
