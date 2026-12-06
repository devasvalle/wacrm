// ============================================================
// GET /api/invitations/[token]/peek
//
// Pública — sem auth. Deixa a página /join/<token> mostrar
// "Você foi convidado para <Conta> como <Papel>" antes de o
// visitante criar conta ou entrar.
//
// PASSO 3 (adaptação MySQL): o RPC `peek_invitation` do Postgres
// (migration 019) virou SQL direto — mesma lógica, mesmo formato
// de resposta.
//
// Modelo de segurança
//   - O token vai no caminho da URL, não na query, para não
//     aparecer em campos "referer" de logs de acesso.
//   - O token em texto claro nunca cruza a fronteira do banco —
//     o hash é feito em TS primeiro e a busca é por `token_hash`.
//   - Rate-limit por IP aperta a enumeração de tokens por força
//     bruta. Com 256 bits de entropia o risco é teórico, mas o
//     rate-limit é um seguro barato.
// ============================================================

import { NextResponse } from 'next/server';

import { hashInviteToken } from '@/lib/auth/invitations';
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { queryOne } from '@/lib/db';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string }> }
) {
  // Rate-limit por IP primeiro. Devolve 429 a um enumerador em
  // série antes de sequer tocar no banco.
  const ip = getClientIp(request);
  const limit = checkRateLimit(`peek:${ip}`, RATE_LIMITS.invitationPeek);
  if (!limit.success) return rateLimitResponse(limit);

  const { token } = await params;
  if (!token || typeof token !== 'string') {
    return NextResponse.json(
      { ok: false, reason: 'not_found' },
      { status: 404 }
    );
  }

  let row: {
    account_name: string;
    role: string;
    expires_at: Date;
    accepted_at: Date | null;
  } | null;
  try {
    row = await queryOne(
      `SELECT a.name AS account_name, i.role, i.expires_at, i.accepted_at
         FROM account_invitations i
         JOIN accounts a ON a.id = i.account_id
        WHERE i.token_hash = ?
        LIMIT 1`,
      [hashInviteToken(token)]
    );
  } catch (err) {
    console.error('[peek] db error:', err);
    return NextResponse.json(
      { ok: false, reason: 'server_error' },
      { status: 500 }
    );
  }

  if (!row) {
    return NextResponse.json({ ok: false, reason: 'not_found' });
  }
  if (row.accepted_at) {
    return NextResponse.json({ ok: false, reason: 'used' });
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    return NextResponse.json({ ok: false, reason: 'expired' });
  }

  return NextResponse.json({
    ok: true,
    account_name: row.account_name,
    role: row.role,
    expires_at: new Date(row.expires_at).toISOString(),
  });
}
