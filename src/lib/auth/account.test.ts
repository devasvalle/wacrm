import { afterEach, describe, expect, it, vi } from 'vitest';

// getCurrentAccount resolve o contexto da conta do chamador. O
// regresso que este arquivo protege (issue #294): o carregamento
// da conta NÃO pode depender de um join embutido por FK (no
// Supabase, o `accounts!inner` do PostgREST falhava com cache de
// schema desatualizado e apagava o contexto inteiro). Ele deve ler
// o perfil e depois a conta com dois lookups diretos por id —
// agora em SQL no MySQL, em vez de `.from()` do Supabase.
//
// O teste simula a camada de banco (`@/lib/db`) e a sessão
// (`@/lib/session/server`) e afirma quais queries rodaram.

const queryOne = vi.fn();
vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  queryOne: (...args: unknown[]) => queryOne(...args),
  withTransaction: vi.fn(),
  txQuery: vi.fn(),
}));

const getCurrentUser = vi.fn();
vi.mock('@/lib/session/server', () => ({
  getCurrentUser: (...args: unknown[]) => getCurrentUser(...args),
}));

const { getCurrentAccount, UnauthorizedError, ForbiddenError } =
  await import('./account');

afterEach(() => {
  vi.clearAllMocks();
});

function mockDb(profileRow: unknown, accountRow: unknown) {
  queryOne.mockResolvedValueOnce(profileRow).mockResolvedValueOnce(accountRow);
}

describe('getCurrentAccount', () => {
  it('resolve o contexto com dois lookups diretos, sem join embutido', async () => {
    getCurrentUser.mockResolvedValue({ id: 'user-1', email: 'a@b.c' });
    mockDb(
      { account_id: 'acct-1', account_role: 'owner' },
      { id: 'acct-1', name: 'Acme' }
    );

    const ctx = await getCurrentAccount();

    expect(ctx).toMatchObject({
      userId: 'user-1',
      accountId: 'acct-1',
      role: 'owner',
      account: { id: 'acct-1', name: 'Acme' },
    });

    // Duas queries: perfil por user_id, depois conta por id.
    expect(queryOne).toHaveBeenCalledTimes(2);
    expect(queryOne.mock.calls[0][0]).toMatch(/FROM profiles/);
    expect(queryOne.mock.calls[0][0]).not.toMatch(/JOIN/i);
    expect(queryOne.mock.calls[0][1]).toEqual(['user-1']);
    expect(queryOne.mock.calls[1][0]).toMatch(/FROM accounts/);
    expect(queryOne.mock.calls[1][0]).not.toMatch(/JOIN/i);
    expect(queryOne.mock.calls[1][1]).toEqual(['acct-1']);
  });

  it('lança UnauthorizedError quando não há sessão', async () => {
    getCurrentUser.mockResolvedValue(null);
    await expect(getCurrentAccount()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(queryOne).not.toHaveBeenCalled();
  });

  it("mapeia erro de banco no perfil para 'Could not load account context'", async () => {
    getCurrentUser.mockResolvedValue({ id: 'user-1', email: 'a@b.c' });
    queryOne.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(getCurrentAccount()).rejects.toThrow(
      'Could not load account context'
    );
  });

  it("mapeia erro de banco na conta para 'Could not load account context'", async () => {
    getCurrentUser.mockResolvedValue({ id: 'user-1', email: 'a@b.c' });
    queryOne
      .mockResolvedValueOnce({ account_id: 'acct-1', account_role: 'admin' })
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const err = await getCurrentAccount().catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.message).toBe('Could not load account context');
  });

  it('rejeita perfil sem vínculo com conta', async () => {
    getCurrentUser.mockResolvedValue({ id: 'user-1', email: 'a@b.c' });
    queryOne.mockResolvedValueOnce({ account_id: null, account_role: null });
    await expect(getCurrentAccount()).rejects.toThrow(
      'Profile is not linked to an account'
    );
  });

  it('rejeita account_id que não resolve para nenhuma conta', async () => {
    getCurrentUser.mockResolvedValue({ id: 'user-1', email: 'a@b.c' });
    mockDb({ account_id: 'acct-1', account_role: 'viewer' }, null);
    await expect(getCurrentAccount()).rejects.toThrow(
      'Profile is not linked to an account'
    );
  });

  it('rejeita papel desconhecido em vez de ampliar o acesso', async () => {
    getCurrentUser.mockResolvedValue({ id: 'user-1', email: 'a@b.c' });
    queryOne.mockResolvedValueOnce({
      account_id: 'acct-1',
      account_role: 'superadmin',
    });
    await expect(getCurrentAccount()).rejects.toThrow(
      'Unknown account role: superadmin'
    );
  });
});
