// ============================================================
// POST /api/auth/login — entrada com e-mail + senha.
//
// PASSO 3 (adaptação MySQL): substitui `db.auth.
// signInWithPassword`. Confere a senha com scrypt contra
// `users.password_hash` e emite o cookie de sessão assinado.
//
// A resposta de credencial inválida é sempre a mesma, exista a
// conta ou não — para não revelar quais e-mails estão cadastrados.
// ============================================================

import { NextResponse } from 'next/server';

import { findUserByEmail, normalizeEmail } from '@/lib/auth/users';
import { verifyPassword } from '@/lib/auth/password';
import { issueSessionCookie } from '@/lib/session/cookies';

const INVALID_CREDENTIALS = 'E-mail ou senha inválidos.';

export async function POST(request: Request) {
  let body: { email?: unknown; password?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: INVALID_CREDENTIALS }, { status: 401 });
  }

  const email =
    typeof body.email === 'string' ? normalizeEmail(body.email) : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email || !password) {
    return NextResponse.json({ error: INVALID_CREDENTIALS }, { status: 401 });
  }

  let user;
  try {
    user = await findUserByEmail(email);
  } catch (err) {
    console.error('[POST /api/auth/login] db error:', err);
    return NextResponse.json(
      { error: 'Erro interno do servidor. Tente novamente.' },
      { status: 500 }
    );
  }

  const ok = user ? await verifyPassword(password, user.password_hash) : false;
  if (!ok || !user) {
    return NextResponse.json({ error: INVALID_CREDENTIALS }, { status: 401 });
  }

  const issued = await issueSessionCookie(user.id);
  if (!issued) {
    return NextResponse.json(
      { error: 'Autenticação não configurada no servidor (SESSION_SECRET).' },
      { status: 500 }
    );
  }

  return NextResponse.json({
    ok: true,
    user: { id: user.id, email: user.email },
  });
}
