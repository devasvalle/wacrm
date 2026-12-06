// ============================================================
// Emissão do cookie de sessão nas rotas de API.
//
// Cria a sessão no MySQL (`sessions.ts`), assina o token com
// HMAC (`session-cookie.ts`) e grava o cookie httpOnly.
// Devolve null quando SESSION_SECRET não está configurada —
// nesse caso o login não pode funcionar e a rota deve responder
// 500 de configuração, nunca emitir sessão sem assinatura.
// ============================================================

import { cookies } from 'next/headers';

import {
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
  signSessionCookie,
} from '@/lib/auth/session-cookie';
import { createSession, destroySessionByToken } from '@/lib/auth/sessions';

/** Cria a sessão e grava o cookie. Devolve false sem segredo. */
export async function issueSessionCookie(userId: string): Promise<boolean> {
  const token = await createSession(userId);
  const signed = await signSessionCookie(token);
  if (!signed) {
    // Sessão órfã no banco sem cookie que a use — apaga.
    await destroySessionByToken(token);
    console.error(
      '[auth] SESSION_SECRET não configurada — não é possível emitir sessão. Veja .env.local.example.'
    );
    return false;
  }
  const store = await cookies();
  store.set(SESSION_COOKIE_NAME, signed, sessionCookieOptions());
  return true;
}

/** Apaga a sessão do banco e limpa o cookie (logout). */
export async function clearSessionCookie(): Promise<void> {
  const store = await cookies();
  const raw = store.get(SESSION_COOKIE_NAME)?.value;
  if (raw) {
    // O token está dentro do valor assinado (`token.hmac`).
    const token = raw.slice(0, raw.lastIndexOf('.'));
    if (token) await destroySessionByToken(token);
  }
  store.set(SESSION_COOKIE_NAME, '', {
    ...sessionCookieOptions(),
    maxAge: 0,
  });
}
