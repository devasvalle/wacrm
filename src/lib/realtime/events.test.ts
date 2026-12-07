import { describe, it, expect } from 'vitest';
import { parseRealtimePayload } from './events';

describe('parseRealtimePayload', () => {
  it('aceita payload de mensagem válido', () => {
    expect(
      parseRealtimePayload(
        JSON.stringify({
          type: 'message',
          eventType: 'INSERT',
          message: { id: 'm1', conversation_id: 'c1' },
        })
      )
    ).toEqual({
      type: 'message',
      eventType: 'INSERT',
      message: { id: 'm1', conversation_id: 'c1' },
    });
  });

  it('aceita payload de conversa válido', () => {
    expect(
      parseRealtimePayload(
        JSON.stringify({
          type: 'conversation',
          eventType: 'UPDATE',
          conversation: { id: 'c1', status: 'open' },
        })
      )
    ).toEqual({
      type: 'conversation',
      eventType: 'UPDATE',
      conversation: { id: 'c1', status: 'open' },
    });
  });

  it('rejeita lixo, tipo desconhecido e linha sem id', () => {
    expect(parseRealtimePayload('não é json')).toBeNull();
    expect(parseRealtimePayload('{}')).toBeNull();
    expect(
      parseRealtimePayload(
        JSON.stringify({ type: 'presence', eventType: 'UPDATE' })
      )
    ).toBeNull();
    expect(
      parseRealtimePayload(
        JSON.stringify({
          type: 'message',
          eventType: 'UPSERT',
          message: { id: 'm1' },
        })
      )
    ).toBeNull();
    expect(
      parseRealtimePayload(
        JSON.stringify({
          type: 'message',
          eventType: 'INSERT',
          message: { conversation_id: 'c1' },
        })
      )
    ).toBeNull();
  });
});
