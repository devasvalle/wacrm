// ============================================================
// /api/auth/reset-password
//
// GET  ?token=... — valida o token sem consumi-lo (a página
//                   /reset-password usa para mostrar o formulário
//                   ou o estado "link expirado").
// POST { token, password } — consome o token, grava a nova senha
//                   (scrypt) e apaga todas as sessões do usuário,
//                   para sessões antigas não continuarem valendo.
// ============================================================

import { NextResponse } from 'next/server';

import {
  checkPasswordResetToken,
  consumePasswordResetToken,
  destroyAllUserSessions,
} from '@/lib/auth/sessions';
import { MIN_PASSWORD_LENGTH } from '@/lib/auth/password';
import { updateUserPassword } from '@/lib/auth/users';

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get('token') ?? '';
  if (!token) {
    return NextResponse.json({ ok: false, reason: 'invalid' }, { status: 400 });
  }
  const check = await checkPasswordResetToken(token);
  if (!check.ok) {
    const status = check.reason === 'invalid' ? 404 : 410;
    return NextResponse.json({ ok: false, reason: check.reason }, { status });
  }
  return NextResponse.json({ ok: true });
}

export async function POST(request: Request) {
  let body: { token?: unknown; password?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 });
  }

  const token = typeof body.token === 'string' ? body.token : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!token || !password) {
    return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 });
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return NextResponse.json(
      {
        error: `A senha precisa ter ao menos ${MIN_PASSWORD_LENGTH} caracteres.`,
      },
      { status: 400 }
    );
  }

  const userId = await consumePasswordResetToken(token);
  if (!userId) {
    return NextResponse.json(
      { error: 'Link inválido ou expirado. Peça um novo link.' },
      { status: 410 }
    );
  }

  try {
    await updateUserPassword(userId, password);
    await destroyAllUserSessions(userId);
  } catch (err) {
    console.error('[POST /api/auth/reset-password] db error:', err);
    return NextResponse.json(
      { error: 'Erro interno do servidor. Tente novamente.' },
      { status: 500 }
    );
  }

  return NextResponse.json({ ok: true });
}
