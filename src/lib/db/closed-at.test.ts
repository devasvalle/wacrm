import { describe, it, expect } from 'vitest';
import {
  conversationClosedAtPatch,
  dealClosedAtPatch,
  insertClosedAtPatch,
} from './closed-at';

const NOW = '2026-12-06T12:00:00.000Z';

describe('conversationClosedAtPatch', () => {
  it('carimba ao fechar (open → closed)', () => {
    expect(
      conversationClosedAtPatch({ status: 'open', closed_at: null }, 'closed', NOW),
    ).toEqual({ closed_at: NOW });
  });

  it('limpa ao reabrir (closed → open)', () => {
    expect(
      conversationClosedAtPatch(
        { status: 'closed', closed_at: '2026-12-01T10:00:00.000Z' },
        'open',
        NOW,
      ),
    ).toEqual({ closed_at: null });
  });

  it('mantém o carimbo ao reescrever closed sobre closed', () => {
    expect(
      conversationClosedAtPatch(
        { status: 'closed', closed_at: '2026-12-01T10:00:00.000Z' },
        'closed',
        NOW,
      ),
    ).toEqual({});
  });

  it('não toca em nada ao trocar entre estados não-finais', () => {
    expect(
      conversationClosedAtPatch({ status: 'open', closed_at: null }, 'pending', NOW),
    ).toEqual({});
  });
});

describe('dealClosedAtPatch', () => {
  it('carimba ao ganhar (open → won)', () => {
    expect(dealClosedAtPatch({ status: 'open', closed_at: null }, 'won', NOW)).toEqual({
      closed_at: NOW,
    });
  });

  it('carimba ao perder (open → lost)', () => {
    expect(dealClosedAtPatch({ status: 'open', closed_at: null }, 'lost', NOW)).toEqual({
      closed_at: NOW,
    });
  });

  it('recarimba ao trocar de final (won → lost)', () => {
    expect(
      dealClosedAtPatch(
        { status: 'won', closed_at: '2026-12-01T10:00:00.000Z' },
        'lost',
        NOW,
      ),
    ).toEqual({ closed_at: NOW });
  });

  it('limpa ao reabrir (won → open)', () => {
    expect(
      dealClosedAtPatch(
        { status: 'won', closed_at: '2026-12-01T10:00:00.000Z' },
        'open',
        NOW,
      ),
    ).toEqual({ closed_at: null });
  });
});

describe('insertClosedAtPatch', () => {
  it('carimba na criação já final quando nada foi informado', () => {
    expect(insertClosedAtPatch(['won', 'lost'], 'won', null, NOW)).toEqual({
      closed_at: NOW,
    });
  });

  it('respeita o carimbo informado na criação', () => {
    expect(
      insertClosedAtPatch(['won', 'lost'], 'won', '2026-12-01T10:00:00.000Z', NOW),
    ).toEqual({ closed_at: '2026-12-01T10:00:00.000Z' });
  });

  it('não carimba criação fora do estado final', () => {
    expect(insertClosedAtPatch(['won', 'lost'], 'open', null, NOW)).toEqual({});
  });
});
