// ============================================================
// POST /api/invitations/[token]/redeem
//
// Autenticada. O chamador sai da conta pessoal (criada no
// cadastro) para a conta do convite, com o papel do convite.
//
// PASSO 3 (adaptação MySQL): o RPC `redeem_invitation` do
// Postgres (migration 019, SECURITY DEFINER) virou uma transação
// MySQL com `SELECT ... FOR UPDATE` na linha do convite — mesma
// lógica, mesmas recusas, mesmos status HTTP:
//
//   - 401 — chamador não autenticado
//   - 400 — convite não encontrado / usado / vencido
//   - 409 — a conta atual do chamador já tem dados, ou ele já
//           está em outra conta compartilhada
//
// Rate-limit (por IP) igual ao do peek, mas mais apertado — um
// resgate bem-sucedido muda dados, e a trava de perda de dados
// torna inúteis as tentativas de força bruta além de poucas.
// ============================================================

import { NextResponse } from 'next/server';

import { hashInviteToken } from '@/lib/auth/invitations';
import {
  checkRateLimit,
  getClientIp,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { getCurrentUser } from '@/lib/session/server';
import { withTransaction } from '@/lib/db';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

class RedeemError extends Error {
  constructor(
    readonly status: 400 | 401 | 409,
    message: string
  ) {
    super(message);
    this.name = 'RedeemError';
  }
}

/**
 * Replica o `redeem_invitation` (migration 019) em SQL, dentro de
 * uma transação. Devolve o `account_id` ao qual o usuário entrou.
 */
async function redeemInvitation(
  tokenHash: string,
  callerId: string
): Promise<string> {
  return withTransaction(async (conn) => {
    // 1. Trava a linha do convite para dois resgates simultâneos
    //    do mesmo token não conseguirem passar juntos.
    const [invRows] = await conn.execute(
      `SELECT id, account_id, role, expires_at, accepted_at
         FROM account_invitations WHERE token_hash = ? FOR UPDATE`,
      [tokenHash]
    );
    const inv = (
      invRows as {
        id: string;
        account_id: string;
        role: string;
        expires_at: Date;
        accepted_at: Date | null;
      }[]
    )[0];
    if (!inv) {
      throw new RedeemError(400, 'Invitation not found');
    }
    if (inv.accepted_at) {
      throw new RedeemError(400, 'Invitation has already been redeemed');
    }
    if (new Date(inv.expires_at).getTime() <= Date.now()) {
      throw new RedeemError(400, 'Invitation has expired');
    }

    // 2. Conta atual do chamador + dono dela.
    const [profileRows] = await conn.execute(
      `SELECT p.account_id, a.owner_user_id
         FROM profiles p
         JOIN accounts a ON a.id = p.account_id
        WHERE p.user_id = ? LIMIT 1`,
      [callerId]
    );
    const profile = (
      profileRows as {
        account_id: string | null;
        owner_user_id: string | null;
      }[]
    )[0];
    if (!profile?.account_id) {
      // Defesa — todo usuário autenticado tem perfil pós-cadastro.
      throw new RedeemError(401, 'Caller has no profile');
    }
    const oldAccountId = profile.account_id;

    // Caso limite: o convite é para a conta onde ele já está.
    if (oldAccountId === inv.account_id) {
      throw new RedeemError(409, 'You are already a member of this account');
    }

    // Segurança: o chamador precisa ser o ÚNICO DONO da conta atual
    // (a conta pessoal recém-criada no cadastro). Qualquer outro
    // estado significa que ele já está numa conta compartilhada ou
    // é dono de uma conta com colegas — entrar em outra conta
    // abandonaria o acesso anterior. Resposta segura: outra conta.
    if (profile.owner_user_id !== callerId) {
      throw new RedeemError(
        409,
        'You are already in a shared account; sign up with a different email to join this one'
      );
    }

    // Cinto: mesmo sendo dono, recusa se a conta tiver qualquer
    // dado de domínio — entrar orfanaria contatos, negócios,
    // transmissões, automações, fluxos, modelos etc.
    const [dataRows] = await conn.execute(
      `SELECT EXISTS (
         SELECT 1 FROM contacts WHERE account_id = ?
         UNION ALL SELECT 1 FROM conversations WHERE account_id = ?
         UNION ALL SELECT 1 FROM broadcasts WHERE account_id = ?
         UNION ALL SELECT 1 FROM automations WHERE account_id = ?
         UNION ALL SELECT 1 FROM flows WHERE account_id = ?
         UNION ALL SELECT 1 FROM pipelines WHERE account_id = ?
         UNION ALL SELECT 1 FROM message_templates WHERE account_id = ?
         UNION ALL SELECT 1 FROM tags WHERE account_id = ?
         UNION ALL SELECT 1 FROM custom_fields WHERE account_id = ?
         UNION ALL SELECT 1 FROM contact_notes WHERE account_id = ?
         UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = ?
         LIMIT 1
       ) AS has_data`,
      Array(11).fill(oldAccountId)
    );
    const hasData = (dataRows as { has_data: number }[])[0]?.has_data === 1;
    if (hasData) {
      throw new RedeemError(
        409,
        'Your account already contains data; sign up with a different email to join this one'
      );
    }

    // Move o perfil primeiro, para o cascade-on-delete da conta
    // antiga não tentar apagar o perfil do usuário junto.
    await conn.execute(
      'UPDATE profiles SET account_id = ?, account_role = ? WHERE user_id = ?',
      [inv.account_id, inv.role, callerId]
    );
    await conn.execute(
      'UPDATE account_invitations SET accepted_at = NOW(6), accepted_by_user_id = ? WHERE id = ?',
      [callerId, inv.id]
    );

    // Limpa a conta pessoal órfã. Vazia pelas checagens acima —
    // pura arrumação, nenhum cascade dispara.
    await conn.execute('DELETE FROM accounts WHERE id = ?', [oldAccountId]);

    return inv.account_id;
  });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> }
) {
  const ip = getClientIp(request);
  const limit = checkRateLimit(`redeem:${ip}`, RATE_LIMITS.invitationRedeem);
  if (!limit.success) return rateLimitResponse(limit);

  const { token } = await params;
  if (!token || typeof token !== 'string') {
    return NextResponse.json(
      { error: t('invitations.missingToken') },
      { status: 400 }
    );
  }

  // O RPC checava `auth.uid()` sozinho, mas falhar rápido aqui dá
  // um 401 mais limpo sem ida ao banco no caminho comum "clicou
  // no link antes de entrar".
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json(
      { error: t('common.unauthorized') },
      { status: 401 }
    );
  }

  try {
    const accountId = await redeemInvitation(hashInviteToken(token), user.id);
    return NextResponse.json({ ok: true, accountId });
  } catch (err) {
    if (err instanceof RedeemError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error('[redeem] unexpected error:', err);
    return NextResponse.json(
      { error: t('invitations.redeemFailed') },
      { status: 500 }
    );
  }
}
