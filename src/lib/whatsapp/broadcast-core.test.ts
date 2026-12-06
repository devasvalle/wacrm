import { describe, it, expect, vi } from 'vitest';
import type { DbClient } from '@/lib/db/query-builder';
import {
  createBroadcast,
  deliverBroadcast,
  finalizeBroadcastStatus,
  BroadcastError,
} from './broadcast-core';
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api';

// Contact resolution and token decryption are exercised elsewhere — stub
// them so these tests focus on the persistence boundary.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-access-token',
}));
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: vi.fn(async () => ({ id: 'c1' })),
}));
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: vi.fn(),
}));

// These assertions all fire in the pure validation prologue, before
// any Supabase call — a bare stub is enough.
const db = {} as DbClient;

describe('createBroadcast validation', () => {
  it('rejects a missing template_name', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: '',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an empty recipient list', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [],
      })
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('rejects more than 1000 recipients', async () => {
    const recipients = Array.from({ length: 1001 }, () => ({
      to: '+14155550123',
    }));
    await expect(
      createBroadcast(db, 'acc', 'user', { templateName: 'promo', recipients })
    ).rejects.toMatchObject({ status: 400 });
  });
});

// Build a Supabase-shaped mock that gets createBroadcast past its config +
// template lookups and into persistence. `rpcResult` is what the atomic
// create_broadcast_with_recipients RPC returns.
function makeDb(rpcResult: { data: unknown; error: unknown }) {
  const calls = {
    rpc: [] as { name: string; args: unknown }[],
    // Incremented if the OLD non-atomic path (a direct broadcasts /
    // broadcast_recipients insert) is ever reached — it must not be.
    usedDirectInsert: 0,
  };
  const database = {
    from(table: string) {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: { phone_number_id: 'pn-1', access_token: 'enc' },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'message_templates') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        };
        return chain;
      }
      if (table === 'broadcasts' || table === 'broadcast_recipients') {
        calls.usedDirectInsert++;
        return {
          insert: () => ({
            select: () => ({
              single: () =>
                Promise.resolve({ data: { id: 'orphan' }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table: ${table}`);
    },
    rpc(name: string, args: unknown) {
      calls.rpc.push({ name, args });
      return Promise.resolve(rpcResult);
    },
  } as unknown as DbClient;
  return { db: database, calls };
}

describe('createBroadcast recipient validation (#586)', () => {
  it('counts a recipient without a leading + as rejected instead of sending it abroad', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '4155551212' }, // US national → Meta would read +41 (Switzerland)
        { to: '14155550123' }, // country code but no + — indistinguishable
        { to: '+14155550123' },
      ],
    });

    expect(plan.rejected).toBe(2);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('counts recipients that resolve to an already-listed contact as duplicates', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '+14155550123', params: ['first'] },
        { to: '+1 415 555 0123', params: ['second'] },
        { to: 'invalid' },
      ],
    });

    expect(plan.rejected).toBe(1);
    expect(plan.duplicates).toBe(1);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: ['first'] },
    ]);
  });

  it('fails the whole request when no recipient carries a country code', async () => {
    const { db, calls } = makeDb({ data: [], error: null });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '4155551212' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(calls.rpc).toHaveLength(0);
  });
});

describe('createBroadcast atomicity (#370)', () => {
  it('creates parent + recipients through the atomic RPC, never a bare parent insert', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });

    expect(calls.rpc).toHaveLength(1);
    expect(calls.rpc[0].name).toBe('create_broadcast_with_recipients');
    expect(calls.usedDirectInsert).toBe(0);
    expect(plan.broadcastId).toBe('b-1');
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('sends one params array per contact, even for a single-variable template', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123', params: ['Ann'] }],
    });

    const args = calls.rpc[0].args as {
      p_contact_ids: string[];
      p_template_params: unknown;
    };
    expect(args.p_contact_ids).toEqual(['c1']);
    expect(args.p_template_params).toEqual([['Ann']]);
  });

  it('throws and leaves no orphaned parent when the atomic create fails', async () => {
    const { db, calls } = makeDb({
      data: null,
      error: { message: 'recipient insert failed' },
    });

    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toBeInstanceOf(BroadcastError);

    // The RPC was the only persistence attempt; because it runs both
    // inserts in a single transaction, its failure rolls the parent back —
    // there is no separate parent insert that could survive as an orphan.
    expect(calls.rpc).toHaveLength(1);
    expect(calls.usedDirectInsert).toBe(0);
  });
});

// ============================================================
// Terminal status (#472). Derived from the recipient rows, not from a
// counter local to one delivery pass — a resume only sends the
// leftovers, so "nothing sent this pass" must not condemn a campaign
// that already delivered hundreds.
// ============================================================

function statusDb(
  counts: Record<string, number>,
  total: number,
  writes: { update?: Record<string, unknown> },
) {
  return {
    from(table: string) {
      let status: string | null = null;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          if (col === 'status') status = val as string;
          return b;
        },
        update: (row: Record<string, unknown>) => {
          if (table === 'broadcasts') writes.update = row;
          return b;
        },
        then: (resolve: (r: { count: number; error: null }) => unknown) =>
          resolve({
            count: status === null ? total : (counts[status] ?? 0),
            error: null,
          }),
      };
      return b;
    },
  } as unknown as DbClient;
}

describe('finalizeBroadcastStatus', () => {
  it('leaves a capped pass in "sending" while recipients are still pending', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(statusDb({ pending: 25 }, 1025, writes), 'b-1');
    // No write at all — the UI keeps offering Resume.
    expect(writes.update).toBeUndefined();
  });

  it('marks a fully-failed broadcast failed', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 10 }, 10, writes),
      'b-1',
    );
    expect(writes.update?.status).toBe('failed');
  });

  it('marks a partially-failed broadcast sent', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 3 }, 10, writes),
      'b-1',
    );
    // 7 people got the message; failed_count carries the other 3.
    expect(writes.update?.status).toBe('sent');
  });

  it('does not condemn a campaign whose resume pass sent nothing new', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    // 800 delivered on the original pass, the 200-recipient resume all
    // failed. Pre-fix this wrote 'failed' off a pass-local counter.
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 200 }, 1000, writes),
      'b-1',
    );
    expect(writes.update?.status).toBe('sent');
  });
});

// ============================================================
// Delivery — per-recipient stamping bumps the parent counters
// (passo 6: the ex-trigger aggregate, migrations 003/005).
// ============================================================

function deliverDb() {
  const rpcCalls: { name: string; args: unknown }[] = [];
  const recipientUpdates: Record<string, unknown>[] = [];
  const broadcastUpdates: Record<string, unknown>[] = [];
  const recipients = [{ id: 'r-1', status: 'pending' }];
  const db = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return { data: null, error: null };
    },
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let update: Record<string, unknown> | null = null;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          filters[col] = val;
          return b;
        },
        update: (row: Record<string, unknown>) => {
          update = row;
          if (table === 'broadcast_recipients') recipientUpdates.push(row);
          if (table === 'broadcasts') broadcastUpdates.push(row);
          return b;
        },
        maybeSingle: async () => ({
          data: { status: recipients[0].status },
          error: null,
        }),
        then: (resolve: (r: { data: unknown[]; count: number; error: null }) => unknown) => {
          if (update) {
            const hit = recipients.filter(
              (r) =>
                (filters.id === undefined || r.id === filters.id) &&
                (filters.status === undefined || r.status === filters.status),
            );
            for (const r of hit) {
              r.status = String((update as Record<string, unknown>).status);
            }
            return resolve({ data: hit.map((r) => ({ id: r.id })), count: hit.length, error: null });
          }
          const hit = recipients.filter(
            (r) => filters.status === undefined || r.status === filters.status,
          );
          return resolve({ data: hit, count: hit.length, error: null });
        },
      };
      return b;
    },
  } as unknown as DbClient;
  return { db, rpcCalls, recipientUpdates, broadcastUpdates };
}

const DELIVER_PLAN = {
  broadcastId: 'b-1',
  templateName: 'promo',
  templateLanguage: 'en_US',
  phoneNumberId: 'pn-1',
  accessToken: 'tok',
  templateRow: null,
  planned: [{ recipientRowId: 'r-1', phone: '14155550123', params: [] as string[] }],
  rejected: 0,
};

describe('deliverBroadcast', () => {
  it('stamps sent and bumps the counters pending → sent', async () => {
    vi.mocked(sendTemplateMessage).mockResolvedValueOnce({
      messageId: 'wamid.1',
    } as never);
    const { db, rpcCalls, recipientUpdates, broadcastUpdates } = deliverDb();
    await deliverBroadcast(db, DELIVER_PLAN);
    expect(recipientUpdates[0]).toMatchObject({
      status: 'sent',
      whatsapp_message_id: 'wamid.1',
    });
    expect(rpcCalls).toEqual([
      {
        name: 'bump_broadcast_counts',
        args: { p_broadcast_id: 'b-1', p_old_status: 'pending', p_new_status: 'sent' },
      },
    ]);
    expect(broadcastUpdates[0]).toMatchObject({ status: 'sent' });
  });

  it('stamps failed and bumps the counters pending → failed when Meta rejects', async () => {
    vi.mocked(sendTemplateMessage).mockRejectedValueOnce(new Error('boom'));
    const { db, rpcCalls, recipientUpdates, broadcastUpdates } = deliverDb();
    await deliverBroadcast(db, DELIVER_PLAN);
    expect(recipientUpdates[0]).toMatchObject({
      status: 'failed',
      error_message: 'boom',
    });
    expect(rpcCalls).toEqual([
      {
        name: 'bump_broadcast_counts',
        args: { p_broadcast_id: 'b-1', p_old_status: 'pending', p_new_status: 'failed' },
      },
    ]);
    expect(broadcastUpdates[0]).toMatchObject({ status: 'failed' });
  });
});
