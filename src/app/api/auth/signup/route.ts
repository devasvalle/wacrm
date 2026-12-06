// ============================================================
// POST /api/auth/signup — cadastro com e-mail + senha.
//
// PASSO 3 (adaptação MySQL): substitui `db.auth.signUp`.
// Cria usuário + conta pessoal + perfil numa transação (ver
// `src/lib/auth/users.ts`) e já entra com a sessão criada — não
// há mais confirmação por e-mail enquanto não houver provedor de
// e-mail configurado (ver `src/lib/auth/mail.ts`).
//
// E-mail duplicado → 409 com mensagem genérica, sem revelar
// detalhes do banco.
// ============================================================

import { NextResponse } from 'next/server';

import {
  createUserWithPersonalAccount,
  normalizeEmail,
} from '@/lib/auth/users';
import { MIN_PASSWORD_LENGTH } from '@/lib/auth/password';
import { issueSessionCookie } from '@/lib/session/cookies';

function isDuplicateEmailError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ER_DUP_ENTRY'
  );
}

export async function POST(request: Request) {
  let body: { fullName?: unknown; email?: unknown; password?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 });
  }

  const fullName =
    typeof body.fullName === 'string' ? body.fullName.trim() : '';
  const email =
    typeof body.email === 'string' ? normalizeEmail(body.email) : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (!fullName || !email || !password) {
    return NextResponse.json(
      { error: 'Preencha nome, e-mail e senha.' },
      { status: 400 }
    );
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return NextResponse.json(
      {
        error: `A senha precisa ter ao menos ${MIN_PASSWORD_LENGTH} caracteres.`,
      },
      { status: 400 }
    );
  }

  let created: { userId: string; accountId: string };
  try {
    created = await createUserWithPersonalAccount({
      fullName,
      email,
      password,
    });
  } catch (err) {
    if (isDuplicateEmailError(err)) {
      return NextResponse.json(
        { error: 'Já existe uma conta com este e-mail.' },
        { status: 409 }
      );
    }
    console.error('[POST /api/auth/signup] db error:', err);
    return NextResponse.json(
      { error: 'Erro interno do servidor. Tente novamente.' },
      { status: 500 }
    );
  }

  const issued = await issueSessionCookie(created.userId);
  if (!issued) {
    return NextResponse.json(
      { error: 'Autenticação não configurada no servidor (SESSION_SECRET).' },
      { status: 500 }
    );
  }

  return NextResponse.json({
    ok: true,
    user: { id: created.userId, email },
  });
}
