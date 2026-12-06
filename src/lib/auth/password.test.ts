import { describe, expect, it } from 'vitest';

import { hashPassword, verifyPassword } from './password';

describe('hashPassword / verifyPassword (scrypt)', () => {
  it('verifica a senha certa e rejeita a errada', async () => {
    const hash = await hashPassword('senha-secreta-123');
    expect(await verifyPassword('senha-secreta-123', hash)).toBe(true);
    expect(await verifyPassword('senha-errada', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('gera hashes diferentes para a mesma senha (salt aleatório)', async () => {
    const a = await hashPassword('mesma-senha');
    const b = await hashPassword('mesma-senha');
    expect(a).not.toBe(b);
    expect(await verifyPassword('mesma-senha', a)).toBe(true);
    expect(await verifyPassword('mesma-senha', b)).toBe(true);
  });

  it('devolve false para hash ausente ou malformado, sem lançar', async () => {
    expect(await verifyPassword('x', null)).toBe(false);
    expect(await verifyPassword('x', undefined)).toBe(false);
    expect(await verifyPassword('x', '')).toBe(false);
    expect(await verifyPassword('x', 'bcrypt$abc$def')).toBe(false);
    expect(await verifyPassword('x', 'scrypt$só-um-campo')).toBe(false);
  });
});
