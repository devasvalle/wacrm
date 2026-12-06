// ============================================================
// Sessões e tokens de redefinição de senha — server-only.
//
// O token opaco (32 bytes aleatórios) só existe em texto claro no
// cookie do navegador e no link de reset; no banco guardamos só o
// SHA-256 dele (`sessions.token_hash`,
// `password_resets.token_hash`), como já era feito com os tokens
// de convite em `src/lib/auth/invitations.ts`.
//
// Sessão: 30 dias, com renovação deslizante — cada leitura válida
// empurra `expires_at` 30 dias para frente (ver
// `getSessionUserByToken`).
// ============================================================

import { createHash, randomBytes } from 'node:crypto';

import { query, queryOne, withTransaction } from '@/lib/db';
import { SESSION_MAX_AGE_SECONDS } from './session-cookie';

export interface SessionUser {
  id: string;
  email: string;
}

const RESET_TOKEN_EXPIRY_MINUTES = 60;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

function sessionExpiry(): Date {
  return new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);
}

/**
 * Cria uma sessão para o usuário e devolve o token em texto claro
 * (para gravar no cookie assinado). O token nunca é guardado em
 * claro no banco.
 */
export async function createSession(userId: string): Promise<string> {
  const token = newToken();
  await query(
    'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
    [userId, hashToken(token), sessionExpiry()]
  );
  return token;
}

/**
 * Resolve um token de sessão ao usuário. Devolve null quando o
 * token não existe, expirou ou o usuário sumiu. Renova a validade
 * (deslizante) e atualiza `last_seen_at` a cada leitura válida.
 */
export async function getSessionUserByToken(
  token: string
): Promise<SessionUser | null> {
  const row = await queryOne<{
    session_id: string;
    user_id: string;
    email: string;
    expires_at: Date;
  }>(
    `SELECT s.id AS session_id, s.user_id, u.email, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
      LIMIT 1`,
    [hashToken(token)]
  );
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    // Sessão vencida — remove para não acumular lixo.
    await query('DELETE FROM sessions WHERE id = ?', [row.session_id]);
    return null;
  }
  // Renovação deslizante + último uso (fire-and-forget não: se
  // falhar, a sessão continua válida; o erro sobe e quem chama
  // decide — na prática as rotas de auth tratam como 500).
  await query(
    'UPDATE sessions SET expires_at = ?, last_seen_at = NOW(6) WHERE id = ?',
    [sessionExpiry(), row.session_id]
  );
  return { id: row.user_id, email: row.email };
}

/** Apaga uma sessão (logout). Silencioso quando o token não existe. */
export async function destroySessionByToken(token: string): Promise<void> {
  await query('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
}

/** Apaga todas as sessões de um usuário (ex.: após trocar a senha). */
export async function destroyAllUserSessions(userId: string): Promise<void> {
  await query('DELETE FROM sessions WHERE user_id = ?', [userId]);
}

// ------------------------------------------------------------
// Redefinição de senha
// ------------------------------------------------------------

export type ResetTokenCheck =
  | { ok: true; userId: string }
  | { ok: false; reason: 'invalid' | 'expired' | 'used' };

/**
 * Cria um token de reset para o usuário e devolve o token em texto
 * claro (para montar o link). Tokens antigos do mesmo usuário são
 * invalidados — só o link mais recente vale.
 */
export async function createPasswordResetToken(
  userId: string
): Promise<string> {
  const token = newToken();
  const expiresAt = new Date(
    Date.now() + RESET_TOKEN_EXPIRY_MINUTES * 60 * 1000
  );
  await withTransaction(async (conn) => {
    await conn.execute(
      'UPDATE password_resets SET used_at = NOW(6) WHERE user_id = ? AND used_at IS NULL',
      [userId]
    );
    await conn.execute(
      'INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
      [userId, hashToken(token), expiresAt]
    );
  });
  return token;
}

/** Confere um token de reset sem consumi-lo (para a página validar). */
export async function checkPasswordResetToken(
  token: string
): Promise<ResetTokenCheck> {
  const row = await queryOne<{
    user_id: string;
    expires_at: Date;
    used_at: Date | null;
  }>(
    'SELECT user_id, expires_at, used_at FROM password_resets WHERE token_hash = ? LIMIT 1',
    [hashToken(token)]
  );
  if (!row) return { ok: false, reason: 'invalid' };
  if (row.used_at) return { ok: false, reason: 'used' };
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    return { ok: false, reason: 'expired' };
  }
  return { ok: true, userId: row.user_id };
}

/**
 * Consome um token de reset (marca `used_at`) e devolve o userId,
 * ou null quando inválido/vencido/já usado. A marcação é atômica
 * (só marca se ainda estiver válido), então dois usos simultâneos
 * não conseguem reutilizar o mesmo link.
 */
export async function consumePasswordResetToken(
  token: string
): Promise<string | null> {
  const hash = hashToken(token);
  const result = await withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT user_id FROM password_resets
        WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW(6)
        LIMIT 1`,
      [hash]
    );
    const found = (rows as { user_id: string }[])[0];
    if (!found) return null;
    await conn.execute(
      'UPDATE password_resets SET used_at = NOW(6) WHERE token_hash = ?',
      [hash]
    );
    return found.user_id;
  });
  return result;
}
