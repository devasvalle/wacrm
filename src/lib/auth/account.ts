// ============================================================
// Server-side account context — para rotas de API e server
// components. Lê o perfil + a conta do usuário em SQL direto no
// MySQL e verifica o papel quando pedido.
//
// PASSO 3 (adaptação MySQL): o cliente Supabase SSR saiu. A
// sessão vem do cookie assinado (`getCurrentUser()`), e o
// isolamento por conta passa a ser filtro `account_id` no código
// (o MySQL não tem RLS) — a disciplina continua a mesma: toda
// query abaixo é filtrada pelo `accountId` resolvido aqui.
//
// IMPORTANTE: este módulo é server-only. Ele lê cookies via
// `next/headers` (em `getCurrentUser()`). Importá-lo de um client
// component falha no build — esse é o limite esperado.
//
// Convenção de chamada
// --------------------
// Rotas de API não precisam refazer a leitura da sessão — recebem
// um contexto completo de `requireRole`:
//
//   try {
//     const ctx = await requireRole("admin");
//     // ctx.userId  — id do usuário da sessão
//     // ctx.accountId / ctx.role / ctx.account
//   } catch (err) {
//     return toErrorResponse(err); // ver toErrorResponse() abaixo
//   }
// ============================================================

import { NextResponse } from 'next/server';

import { queryOne } from '@/lib/db';
import { getCurrentUser, type SessionUser } from '@/lib/session/server';
import { hasMinRole, isAccountRole, type AccountRole } from './roles';
import { getT } from '@/lib/i18n/translate';

const t = getT('LibErrors.auth');

// ------------------------------------------------------------
// Erros
//
// Classes próprias para as rotas de API mapearem um único `catch`
// ao status HTTP certo sem espalhar strings 401/403.
// ------------------------------------------------------------

export class UnauthorizedError extends Error {
  readonly status = 401 as const;
  constructor(message = t('unauthorized')) {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends Error {
  readonly status = 403 as const;
  constructor(message = t('forbidden')) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

/**
 * Converte um dos erros tipados acima (ou qualquer outro) em
 * `NextResponse`. Rotas fazem:
 *
 *   } catch (err) {
 *     return toErrorResponse(err);
 *   }
 *
 * Erros desconhecidos viram 500 com mensagem genérica — nunca
 * vazamos `err.message` de erros não classificados, para os
 * detalhes internos do servidor não irem para a rede.
 */
export function toErrorResponse(err: unknown): NextResponse {
  if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  console.error('[toErrorResponse] uncategorized error:', err);
  return NextResponse.json({ error: t('internal') }, { status: 500 });
}

// ------------------------------------------------------------
// Contexto da conta
// ------------------------------------------------------------

export interface AccountContext {
  /** Usuário da sessão (id + e-mail). */
  user: SessionUser;
  /** Id do usuário da sessão. Sempre definido quando resolve. */
  userId: string;
  /** `account_id` do perfil do usuário. */
  accountId: string;
  /** Papel do usuário dentro da conta. */
  role: AccountRole;
  /** Metadados leves da conta — id + nome. */
  account: { id: string; name: string };
}

/**
 * Resolve usuário + conta + papel do chamador.
 *
 * Lança `UnauthorizedError` quando não há sessão.
 * Lança `ForbiddenError` quando o perfil não tem os campos da
 * conta (não deveria acontecer pós-cadastro; defesa contra
 * perfis inseridos à mão ou com bootstrap incompleto).
 *
 * Use `requireRole(min)` quando a rota também precisar de um
 * papel mínimo — é um wrapper fino sobre esta função.
 */
export async function getCurrentAccount(): Promise<AccountContext> {
  const user = await getCurrentUser();
  if (!user) {
    throw new UnauthorizedError();
  }

  let profile: {
    account_id: string | null;
    account_role: string | null;
  } | null;
  try {
    profile = await queryOne(
      'SELECT account_id, account_role FROM profiles WHERE user_id = ? LIMIT 1',
      [user.id]
    );
  } catch (err) {
    console.error('[getCurrentAccount] profile fetch error:', err);
    throw new ForbiddenError(t('loadContext'));
  }
  if (!profile || !profile.account_id || !profile.account_role) {
    // Perfil pré-migração, ou inserção manual que pulou o cadastro.
    // O usuário está autenticado, mas o app não tem como filtrar
    // as queries dele — trata como proibido.
    throw new ForbiddenError(t('notLinked'));
  }
  if (!isAccountRole(profile.account_role)) {
    // O ENUM do banco deveria tornar isso impossível, mas uma
    // migração futura que amplie o ENUM sem atualizar o TS cairia
    // aqui — melhor expor do que ampliar silenciosamente.
    throw new ForbiddenError(`Unknown account role: ${profile.account_role}`);
  }

  // Conta com lookup direto por id (sem join embutido) — mesmo
  // motivo do comentário original (issue #294): não depender de
  // inferência de relacionamento, só de uma chave primária.
  let account: { id: string; name: string } | null;
  try {
    account = await queryOne(
      'SELECT id, name FROM accounts WHERE id = ? LIMIT 1',
      [profile.account_id]
    );
  } catch (err) {
    console.error('[getCurrentAccount] account fetch error:', err);
    throw new ForbiddenError(t('loadContext'));
  }
  if (!account) {
    // account_id aponta para nenhuma conta — perfil órfão.
    // Mesmo resultado "não dá para filtrar este usuário".
    throw new ForbiddenError(t('notLinked'));
  }

  return {
    user,
    userId: user.id,
    accountId: profile.account_id,
    role: profile.account_role,
    account: { id: account.id, name: account.name },
  };
}

/**
 * Resolve o contexto da conta do chamador e exige um papel mínimo.
 *
 * Lança `UnauthorizedError` / `ForbiddenError` como documentado em
 * `getCurrentAccount`, mais `ForbiddenError("Insufficient role")`
 * quando o chamador está abaixo de `min`.
 */
export async function requireRole(min: AccountRole): Promise<AccountContext> {
  const ctx = await getCurrentAccount();
  if (!hasMinRole(ctx.role, min)) {
    throw new ForbiddenError(t('requiresRole', { min: t(`roleNames.${min}`) }));
  }
  return ctx;
}
