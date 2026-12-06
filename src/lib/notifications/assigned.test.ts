import { describe, it, expect, vi } from 'vitest';
import type { DbClient } from '@/lib/db/query-builder';
import { notifyConversationAssigned } from './assigned';

interface Row {
  [key: string]: unknown;
}

function makeDb(tables: Record<string, Row[]>, failInsert = false) {
  const inserted: { table: string; row: Row }[] = [];
  const db = {
    from(table: string) {
      const rows = tables[table] ?? [];
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (column: string, value: unknown) => {
          chain._filters = [
            ...((chain._filters as [string, unknown][]) ?? []),
            [column, value],
          ];
          return chain;
        },
        maybeSingle: async () => {
          const filters = (chain._filters as [string, unknown][]) ?? [];
          const hit = rows.find((r) =>
            filters.every(([c, v]) => r[c] === v),
          );
          return { data: hit ?? null, error: null };
        },
        insert: async (row: Row) => {
          if (failInsert) return { error: { message: 'boom' } };
          inserted.push({ table, row });
          return { error: null };
        },
      };
      return chain;
    },
  } as unknown as DbClient;
  return { db, inserted };
}

const BASE = {
  accountId: 'acc-1',
  conversationId: 'conv-1',
  contactId: 'ct-1',
  assigneeUserId: 'agent-1',
  actorUserId: 'admin-1',
};

function tables() {
  return {
    profiles: [
      { user_id: 'agent-1', account_id: 'acc-1' },
      { user_id: 'admin-1', account_id: 'acc-1', full_name: 'Ana Admin' },
    ],
    contacts: [{ id: 'ct-1', name: 'Maria', phone: '+5511999999999' }],
  };
}

describe('notifyConversationAssigned', () => {
  it('notifica o agente com o nome do contato e de quem atribuiu', async () => {
    const { db, inserted } = makeDb(tables());
    await expect(notifyConversationAssigned(db, BASE)).resolves.toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0].table).toBe('notifications');
    expect(inserted[0].row).toMatchObject({
      account_id: 'acc-1',
      user_id: 'agent-1',
      type: 'conversation_assigned',
      conversation_id: 'conv-1',
      contact_id: 'ct-1',
      actor_user_id: 'admin-1',
      title: 'New conversation assigned',
      body: 'Ana Admin assigned you a conversation with Maria',
    });
  });

  it('usa o telefone quando o contato não tem nome', async () => {
    const t = tables();
    t.contacts = [{ id: 'ct-1', name: '', phone: '+5511999999999' }];
    const { db, inserted } = makeDb(t);
    await notifyConversationAssigned(db, BASE);
    expect(inserted[0].row.body).toBe(
      'Ana Admin assigned you a conversation with +5511999999999',
    );
  });

  it('pula auto-atribuição', async () => {
    const { db, inserted } = makeDb(tables());
    await expect(
      notifyConversationAssigned(db, { ...BASE, actorUserId: 'agent-1' }),
    ).resolves.toBe(false);
    expect(inserted).toHaveLength(0);
  });

  it('pula quando não há agente', async () => {
    const { db, inserted } = makeDb(tables());
    await expect(
      notifyConversationAssigned(db, { ...BASE, assigneeUserId: null }),
    ).resolves.toBe(false);
    expect(inserted).toHaveLength(0);
  });

  it('pula quando o agente não é membro da conta (055)', async () => {
    const t = tables();
    t.profiles = t.profiles.filter((p) => p.user_id !== 'agent-1');
    const { db, inserted } = makeDb(t);
    await expect(notifyConversationAssigned(db, BASE)).resolves.toBe(false);
    expect(inserted).toHaveLength(0);
  });

  it('não derruba a atribuição quando o insert falha', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, inserted } = makeDb(tables(), true);
    await expect(notifyConversationAssigned(db, BASE)).resolves.toBe(false);
    expect(inserted).toHaveLength(0);
    warn.mockRestore();
  });
});
