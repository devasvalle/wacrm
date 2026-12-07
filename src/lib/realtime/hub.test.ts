import { describe, it, expect, vi } from 'vitest';
import {
  subscribeRealtime,
  publishRealtime,
  publishRealtimeMessage,
  realtimeSubscriberCount,
} from './hub';

describe('realtime hub', () => {
  it('entrega o evento a todos os assinantes da conta', () => {
    const accountId = `hub-a-${Date.now()}-${Math.random()}`;
    const a = vi.fn();
    const b = vi.fn();
    const unsubA = subscribeRealtime(accountId, a);
    subscribeRealtime(accountId, b);
    publishRealtime(accountId, {
      type: 'message',
      eventType: 'INSERT',
      message: { id: 'm1' },
    });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(a.mock.calls[0][0]).toEqual({
      type: 'message',
      eventType: 'INSERT',
      message: { id: 'm1' },
    });
    unsubA();
    publishRealtime(accountId, {
      type: 'message',
      eventType: 'INSERT',
      message: { id: 'm2' },
    });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it('isola as contas: evento de uma conta não vaza para outra', () => {
    const accountA = `hub-b1-${Date.now()}-${Math.random()}`;
    const accountB = `hub-b2-${Date.now()}-${Math.random()}`;
    const a = vi.fn();
    subscribeRealtime(accountA, a);
    publishRealtime(accountB, {
      type: 'message',
      eventType: 'INSERT',
      message: { id: 'm1' },
    });
    expect(a).not.toHaveBeenCalled();
  });

  it('remove o assinante quebrado e continua entregando aos demais', () => {
    const accountId = `hub-c-${Date.now()}-${Math.random()}`;
    const broken = vi.fn(() => {
      throw new Error('stream fechado');
    });
    const ok = vi.fn();
    subscribeRealtime(accountId, broken);
    subscribeRealtime(accountId, ok);
    publishRealtime(accountId, {
      type: 'message',
      eventType: 'INSERT',
      message: { id: 'm1' },
    });
    publishRealtime(accountId, {
      type: 'message',
      eventType: 'INSERT',
      message: { id: 'm2' },
    });
    expect(broken).toHaveBeenCalledTimes(1);
    expect(ok).toHaveBeenCalledTimes(2);
    expect(realtimeSubscriberCount(accountId)).toBe(1);
  });

  it('publishRealtimeMessage nunca lança, mesmo sem assinantes', () => {
    expect(() =>
      publishRealtimeMessage(`hub-d-${Date.now()}`, 'INSERT', { id: 'm1' })
    ).not.toThrow();
  });
});
