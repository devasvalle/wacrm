import { describe, it, expect } from 'vitest';
import {
  broadcastCountColumns,
  broadcastCountDelta,
} from './broadcast-counts';

describe('broadcastCountColumns', () => {
  it('mapeia cada status às colunas do modelo semântico (005)', () => {
    expect(broadcastCountColumns('pending')).toEqual([]);
    expect(broadcastCountColumns('sent')).toEqual(['sent_count']);
    expect(broadcastCountColumns('delivered')).toEqual([
      'sent_count',
      'delivered_count',
    ]);
    expect(broadcastCountColumns('read')).toEqual([
      'sent_count',
      'delivered_count',
      'read_count',
    ]);
    expect(broadcastCountColumns('replied')).toEqual([
      'sent_count',
      'delivered_count',
      'read_count',
      'replied_count',
    ]);
    expect(broadcastCountColumns('failed')).toEqual(['failed_count']);
  });

  it('não alimenta nada para status desconhecido', () => {
    expect(broadcastCountColumns('deleted')).toEqual([]);
    expect(broadcastCountColumns('')).toEqual([]);
  });
});

describe('broadcastCountDelta', () => {
  it('não gera ajuste para transição ao mesmo status', () => {
    expect(broadcastCountDelta('sent', 'sent')).toEqual([]);
    expect(broadcastCountDelta('pending', 'pending')).toEqual([]);
  });

  it('sobe cada degrau cruzado no avanço (pending → read)', () => {
    expect(broadcastCountDelta('pending', 'read')).toEqual([
      { column: 'sent_count', delta: 1 },
      { column: 'delivered_count', delta: 1 },
      { column: 'read_count', delta: 1 },
    ]);
  });

  it('sobe só o degrau novo no avanço parcial (sent → delivered)', () => {
    expect(broadcastCountDelta('sent', 'delivered')).toEqual([
      { column: 'delivered_count', delta: 1 },
    ]);
  });

  it('desce e sobe ao trocar de ramo (sent → failed)', () => {
    expect(broadcastCountDelta('sent', 'failed')).toEqual([
      { column: 'sent_count', delta: -1 },
      { column: 'failed_count', delta: 1 },
    ]);
  });

  it('resposta soma o resto da escada (read → replied)', () => {
    expect(broadcastCountDelta('read', 'replied')).toEqual([
      { column: 'replied_count', delta: 1 },
    ]);
  });

  it('reenvio de falho troca failed por sent (failed → sent)', () => {
    expect(broadcastCountDelta('failed', 'sent')).toEqual([
      { column: 'failed_count', delta: -1 },
      { column: 'sent_count', delta: 1 },
    ]);
  });
});
