// ============================================================
// Usuários — server-only.
//
// O cadastro cria, numa única transação (como fazia o trigger
// `handle_new_user` do Postgres, migration 017):
//   1. `users` (e-mail + hash da senha)
//   2. `accounts` pessoal, com o usuário como dono
//   3. `profiles` ligado à conta, com papel `owner`
//
// O resgate de convite (passo posterior) move o perfil para a
// conta do convite e apaga a conta pessoal vazia — ver
// `src/app/api/invitations/[token]/redeem/route.ts`.
// ============================================================

import { randomUUID } from 'node:crypto';

import { query, queryOne, withTransaction } from '@/lib/db';
import { hashPassword } from './password';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string | null;
  email_confirmed_at: Date | null;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function findUserByEmail(email: string): Promise<UserRow | null> {
  return queryOne<UserRow>(
    'SELECT id, email, password_hash, email_confirmed_at FROM users WHERE email = ? LIMIT 1',
    [normalizeEmail(email)]
  );
}

/**
 * Cria usuário + conta pessoal + perfil numa transação. Devolve o
 * id do usuário. Lança erro de chave duplicada (ER_DUP_ENTRY) se
 * o e-mail já existir — quem chama mapeia para 409.
 *
 * Sem SMTP configurado, a confirmação de e-mail fica desativada
 * (ver `src/lib/auth/mail.ts`): o usuário já nasce confirmado e
 * pode entrar direto. Quando o provedor de e-mail for decidido,
 * voltar a exigir confirmação aqui.
 */
export async function createUserWithPersonalAccount(input: {
  fullName: string;
  email: string;
  password: string;
}): Promise<{ userId: string; accountId: string }> {
  const email = normalizeEmail(input.email);
  const passwordHash = await hashPassword(input.password);
  const fullName = input.fullName.trim();
  const userId = randomUUID();
  const accountId = randomUUID();
  const accountName = fullName || email;

  await withTransaction(async (conn) => {
    await conn.execute(
      `INSERT INTO users (id, email, password_hash, email_confirmed_at)
       VALUES (?, ?, ?, NOW(6))`,
      [userId, email, passwordHash]
    );
    await conn.execute(
      'INSERT INTO accounts (id, name, owner_user_id) VALUES (?, ?, ?)',
      [accountId, accountName, userId]
    );
    await conn.execute(
      `INSERT INTO profiles (user_id, full_name, email, account_id, account_role)
       VALUES (?, ?, ?, ?, 'owner')`,
      [userId, fullName, email, accountId]
    );
  });

  return { userId, accountId };
}

/** Troca a senha do usuário (hash novo, em scrypt). */
export async function updateUserPassword(
  userId: string,
  password: string
): Promise<void> {
  const passwordHash = await hashPassword(password);
  await query('UPDATE users SET password_hash = ? WHERE id = ?', [
    passwordHash,
    userId,
  ]);
}
