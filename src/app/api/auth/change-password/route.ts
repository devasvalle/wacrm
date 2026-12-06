// ============================================================
// POST /api/auth/change-password — troca a senha do usuário
// conectado (usado pelo formulário de senha em Configurações e
// por `updateUser()` do cliente do navegador).
//
// Quando o corpo traz `current_password`, ela é conferida antes da
// troca — o formulário de senha pede a senha atual, como o
// `signInWithPassword` do Supabase fazia. Sem ela, a troca segue
// direto (o chamador já está autenticado pela sessão).
//
// Apaga todas as outras sessões do usuário — sessões antigas
// (outros navegadores / dispositivos) precisam entrar de novo.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentUser } from '@/lib/session/server';
import { MIN_PASSWORD_LENGTH, verifyPassword } from '@/lib/auth/password';
import { findUserByEmail, updateUserPassword } from '@/lib/auth/users';
import { destroyAllUserSessions } from '@/lib/auth/sessions';
import { issueSessionCookie } from '@/lib/session/cookies';

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  let body: { password?: unknown; current_password?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 });
  }

  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < MIN_PASSWORD_LENGTH) {
    return NextResponse.json(
      {
        error: `A senha precisa ter ao menos ${MIN_PASSWORD_LENGTH} caracteres.`,
      },
      { status: 400 }
    );
  }

  if (typeof body.current_password === 'string' && body.current_password) {
    const row = await findUserByEmail(user.email);
    const ok = row
      ? await verifyPassword(body.current_password, row.password_hash)
      : false;
    if (!ok) {
      return NextResponse.json(
        { error: 'Senha atual incorreta.' },
        { status: 401 }
      );
    }
  }

  try {
    await updateUserPassword(user.id, password);
    // Apaga todas as sessões (inclusive a atual) e emite uma nova
    // para o navegador que pediu a troca continuar conectado.
    await destroyAllUserSessions(user.id);
    await issueSessionCookie(user.id);
  } catch (err) {
    console.error('[POST /api/auth/change-password] db error:', err);
    return NextResponse.json(
      { error: 'Erro interno do servidor. Tente novamente.' },
      { status: 500 }
    );
  }

  return NextResponse.json({ ok: true });
}
