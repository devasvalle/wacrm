import { describe, it, expect, vi } from 'vitest';
import type { DbClient } from '@/lib/db/query-builder';
import {
  BROADCAST_REPLY_WINDOW_MS,
  applyBroadcastRecipientStatus,
  flagBroadcastReply,
  isReplyAttributable,
} from './broadcast-recipient-webhook';

interface FakeRow {
  id: string;
  broadcast_id: string;
  status: string;
  sent_at: string | null;
  whatsapp_message_id?: string;
}

function makeDb(rows: FakeRow[], options: { failUpdate?: boolean } = {}) {
  const updates: { filters: Record<string, unknown>; allowed: string[]; patch: Record<string, unknown> }[] = [];
  const latestQuery: Record<string, unknown> = {};
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];
  const db = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return { data: null, error: null };
    },
    from(table: string) {
      expect(table).toBe('broadcast_recipients');
      return {
        select: (columns: string) => {
          latestQuery.columns = columns;
          const filters: { column: string; op: 'eq' | 'in'; value: unknown }[] = [];
          const chain = {
            eq: (column: string, value: unknown) => {
              latestQuery[column] = value;
              filters.push({ column, op: 'eq', value });
              return chain;
            },
            in: (column: string, values: unknown[]) => {
              latestQuery[column] = values;
              filters.push({ column, op: 'in', value: values });
              return chain;
            },
            order: (column: string, opts: { ascending: boolean }) => {
              latestQuery.order = [column, opts.ascending];
              return chain;
            },
            limit: (n: number) =>
              Promise.resolve({ data: rows.slice(0, n), error: null }),
            then: (resolve: (r: { data: FakeRow[]; error: null }) => unknown) => {
              const hit = rows.filter((r) =>
                filters.every((f) => {
                  const v = (r as unknown as Record<string, unknown>)[f.column];
                  return f.op === 'eq'
                    ? v === f.value
                    : (f.value as unknown[]).includes(v);
                }),
              );
              return Promise.resolve({ data: hit, error: null }).then(resolve);
            },
          };
          return chain;
        },
        update: (patch: Record<string, unknown>) => ({
          eq: (column: string, value: unknown) => ({
            in: (_status: string, allowed: string[]) => ({
              select: () => {
                updates.push({ filters: { [column]: value }, allowed, patch });
                if (options.failUpdate) {
                  return Promise.resolve({ data: null, error: { message: 'boom' } });
                }
                const matched = rows.filter(
                  (r) =>
                    (column === 'id' ? r.id : r.whatsapp_message_id) === value &&
                    allowed.includes(r.status)
                );
                for (const r of matched) r.status = String(patch.status);
                return Promise.resolve({
                  data: matched.map((r) => ({ id: r.id })),
                  error: null,
                });
              },
            }),
          }),
        }),
      };
    },
  } as unknown as DbClient;
  return { db, updates, latestQuery, rpcCalls };
}

const NOW = new Date('2026-10-16T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();

describe('applyBroadcastRecipientStatus', () => {
  const event = (status: string) => ({
    whatsappMessageId: 'wamid.1',
    status,
    occurredAt: '2026-10-16T11:00:00.000Z',
    failure: null,
  });

  it('only updates rows whose current status may precede the incoming one', async () => {
    const { db, updates, rpcCalls } = makeDb([
      { id: 'r1', broadcast_id: 'b-1', status: 'sent', sent_at: null, whatsapp_message_id: 'wamid.1' },
    ]);
    await expect(applyBroadcastRecipientStatus(db, event('read'))).resolves.toBe('updated');
    expect(updates[0].filters).toEqual({ whatsapp_message_id: 'wamid.1' });
    expect(updates[0].allowed).toEqual(['pending', 'sent', 'delivered']);
    expect(updates[0].patch).toEqual({ status: 'read', read_at: '2026-10-16T11:00:00.000Z' });
    // O ajuste incremental do trigger (003/005): sent → read sobe delivered + read.
    expect(rpcCalls).toEqual([
      {
        name: 'bump_broadcast_counts',
        args: { p_broadcast_id: 'b-1', p_old_status: 'sent', p_new_status: 'read' },
      },
    ]);
  });

  it('is a no-op when a concurrent webhook already advanced the row', async () => {
    const rows = [{ id: 'r1', broadcast_id: 'b-1', status: 'sent', sent_at: null, whatsapp_message_id: 'wamid.1' }];
    const { db, rpcCalls } = makeDb(rows);
    await applyBroadcastRecipientStatus(db, event('read'));
    await expect(applyBroadcastRecipientStatus(db, event('delivered'))).resolves.toBe('skipped');
    expect(rows[0].status).toBe('read');
    // Só a primeira transição ajustou os contadores; a segunda, pulada, não.
    expect(rpcCalls).toHaveLength(1);
  });

  it('refuses failed once the recipient was delivered', async () => {
    const rows = [{ id: 'r1', broadcast_id: 'b-1', status: 'delivered', sent_at: null, whatsapp_message_id: 'wamid.1' }];
    const { db, updates, rpcCalls } = makeDb(rows);
    await expect(
      applyBroadcastRecipientStatus(db, {
        ...event('failed'),
        failure: { code: 131049, title: 'Blocked', details: 'ecosystem' },
      })
    ).resolves.toBe('skipped');
    expect(updates[0].allowed).toEqual(['pending', 'sent']);
    expect(updates[0].patch.error_message).toBe('[131049] Blocked: ecosystem');
    expect(rows[0].status).toBe('delivered');
    expect(rpcCalls).toHaveLength(0);
  });

  it('skips unknown statuses without touching the database', async () => {
    const { db, updates } = makeDb([]);
    await expect(applyBroadcastRecipientStatus(db, event('deleted'))).resolves.toBe('skipped');
    expect(updates).toHaveLength(0);
  });

  it('reports a database error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { db, rpcCalls } = makeDb([], { failUpdate: true });
    await expect(applyBroadcastRecipientStatus(db, event('sent'))).resolves.toBe('error');
    expect(rpcCalls).toHaveLength(0);
    error.mockRestore();
  });
});

describe('isReplyAttributable', () => {
  it('accepts a sent, delivered or read row inside the reply window', () => {
    for (const status of ['sent', 'delivered', 'read']) {
      expect(isReplyAttributable({ id: 'r', status, sent_at: hoursAgo(2) }, NOW)).toBe(true);
    }
  });

  it('rejects a row already replied, failed, or never sent', () => {
    expect(isReplyAttributable({ id: 'r', status: 'replied', sent_at: hoursAgo(2) }, NOW)).toBe(false);
    expect(isReplyAttributable({ id: 'r', status: 'failed', sent_at: hoursAgo(2) }, NOW)).toBe(false);
    expect(isReplyAttributable({ id: 'r', status: 'pending', sent_at: null }, NOW)).toBe(false);
  });

  it('rejects a row sent before the reply window', () => {
    const justOutside = new Date(NOW.getTime() - BROADCAST_REPLY_WINDOW_MS - 1).toISOString();
    expect(isReplyAttributable({ id: 'r', status: 'read', sent_at: justOutside }, NOW)).toBe(false);
  });
});

describe('flagBroadcastReply', () => {
  it('looks up only the most recent recipient row for the contact in the account', async () => {
    const { db, latestQuery, rpcCalls } = makeDb([{ id: 'r1', broadcast_id: 'b-1', status: 'read', sent_at: hoursAgo(1) }]);
    await expect(flagBroadcastReply(db, 'acc-1', 'contact-1', NOW)).resolves.toBe('updated');
    expect(latestQuery).toMatchObject({
      contact_id: 'contact-1',
      'broadcasts.account_id': 'acc-1',
      order: ['created_at', false],
    });
    // read → replied sobe só o degrau replied.
    expect(rpcCalls).toEqual([
      {
        name: 'bump_broadcast_counts',
        args: { p_broadcast_id: 'b-1', p_old_status: 'read', p_new_status: 'replied' },
      },
    ]);
  });

  it('does not walk back to an older broadcast on a second inbound message', async () => {
    const rows = [
      { id: 'newest', broadcast_id: 'b-1', status: 'read', sent_at: hoursAgo(1) },
      { id: 'older', broadcast_id: 'b-1', status: 'read', sent_at: hoursAgo(30) },
    ];
    const { db } = makeDb(rows);
    await flagBroadcastReply(db, 'acc-1', 'contact-1', NOW);
    await expect(flagBroadcastReply(db, 'acc-1', 'contact-1', NOW)).resolves.toBe('skipped');
    expect(rows.map((r) => r.status)).toEqual(['replied', 'read']);
  });

  it('ignores a reply to a broadcast sent outside the window', async () => {
    const rows = [{ id: 'r1', broadcast_id: 'b-1', status: 'delivered', sent_at: hoursAgo(24 * 8) }];
    const { db, updates } = makeDb(rows);
    await expect(flagBroadcastReply(db, 'acc-1', 'contact-1', NOW)).resolves.toBe('skipped');
    expect(updates).toHaveLength(0);
  });

  it('guards the update so a concurrent reply cannot flag it twice', async () => {
    const { db, updates, rpcCalls } = makeDb([{ id: 'r1', broadcast_id: 'b-1', status: 'sent', sent_at: hoursAgo(1) }]);
    await flagBroadcastReply(db, 'acc-1', 'contact-1', NOW);
    expect(updates[0].filters).toEqual({ id: 'r1' });
    expect(updates[0].allowed).not.toContain('replied');
    expect(updates[0].patch).toEqual({ status: 'replied', replied_at: NOW.toISOString() });
    expect(rpcCalls).toEqual([
      {
        name: 'bump_broadcast_counts',
        args: { p_broadcast_id: 'b-1', p_old_status: 'sent', p_new_status: 'replied' },
      },
    ]);
  });
});
