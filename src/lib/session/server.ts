// ============================================================
// Sessão no servidor (RSC, rotas de API, Server Actions).
//
// PASSO 3: substitui o cliente Supabase SSR. Em vez de trocar
// tokens com o Supabase, lemos o cookie de sessão assinado
// (ver `src/lib/auth/session-cookie.ts`) e resolvemos o usuário
// na tabela `sessions` do MySQL.
//
// PASSO 4: `createClient()` agora devolve o cliente de dados
// MySQL (`@/lib/db/query-builder` — `.from()` / `.rpc()` em SQL)
// mais `auth.getUser()`. O isolamento por conta NÃO vem daqui:
// quem chama filtra por `account_id` (ver `getCurrentAccount`
// em `@/lib/auth/account`).
// ============================================================

import { cookies } from 'next/headers';

import {
  SESSION_COOKIE_NAME,
  verifySessionCookie,
} from '@/lib/auth/session-cookie';
import { getSessionUserByToken, type SessionUser } from '@/lib/auth/sessions';
import { createDbClient, type DbClient } from '@/lib/db/query-builder';

export type { SessionUser };

/**
 * Usuário da sessão atual, ou null quando não há cookie válido
 * ou a sessão não existe / expirou no banco.
 */
export async function getCurrentUser(): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const raw = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const token = await verifySessionCookie(raw);
  if (!token) return null;
  return getSessionUserByToken(token);
}

export interface SessionClient extends DbClient {
  auth: {
    getUser(): Promise<{
      data: { user: SessionUser | null };
      error: null;
    }>;
  };
}

/**
 * Cliente de dados do servidor: `.from()` / `.rpc()` em MySQL
 * mais `auth.getUser()` (compatibilidade com o uso de auth do
 * antigo cliente Supabase SSR). Não há RLS — filtrar por
 * `account_id` em toda query.
 */
export function createClient(): SessionClient {
  return {
    ...createDbClient(),
    auth: {
      getUser: async (): Promise<{
        data: { user: SessionUser | null };
        error: null;
      }> => {
        const user = await getCurrentUser();
        return { data: { user }, error: null };
      },
    },
  };
}
