// ============================================================
// POST /api/auth/forgot-password — pede o link de redefinição.
//
// PASSO 3 (adaptação MySQL): substitui
// `db.auth.resetPasswordForEmail`. Cria um token de reset
// (válido por 1h) e envia o link por e-mail (Gmail SMTP — ver
// `src/lib/auth/mail.ts`). Sem SMTP configurado, o link vai
// para o log do servidor como fallback.
//
// A resposta é sempre a mesma, exista a conta ou não — para não
// revelar quais e-mails estão cadastrados.
// ============================================================

import { NextResponse } from 'next/server';

import { findUserByEmail, normalizeEmail } from '@/lib/auth/users';
import { createPasswordResetToken } from '@/lib/auth/sessions';
import { sendAuthLink } from '@/lib/auth/mail';

export async function POST(request: Request) {
  let body: { email?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: true });
  }

  const email =
    typeof body.email === 'string' ? normalizeEmail(body.email) : '';
  if (email) {
    try {
      const user = await findUserByEmail(email);
      if (user) {
        const token = await createPasswordResetToken(user.id);
        const origin = new URL(request.url).origin;
        const url = `${origin}/auth/callback?token=${encodeURIComponent(token)}&next=${encodeURIComponent('/reset-password')}`;
        // O envio é best-effort: se o e-mail falhar, o link vai
        // para o log do servidor e a resposta continua { ok: true }.
        await sendAuthLink({ kind: 'password-reset', email, url });
      }
    } catch (err) {
      // O pedido continua parecendo bem-sucedido — vazar erro de
      // banco aqui revelaria existência de conta.
      console.error('[POST /api/auth/forgot-password] db error:', err);
    }
  }

  return NextResponse.json({ ok: true });
}
