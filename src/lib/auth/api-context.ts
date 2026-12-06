// ============================================================
// Autenticação da API pública — resolve a chave de API da
// requisição num contexto de conta.
//
// É a contraparte máquina-a-máquina de `getCurrentAccount`
// (sessão por cookie → conta). Onde o dashboard autentica um
// humano via cookie de sessão, a API pública autentica o chamador
// via `Authorization: Bearer wacrm_live_…`.
//
// PASSO 3 (adaptação MySQL): o cliente service-role do Supabase
// saiu. A busca da chave é SQL direto no MySQL (`@/lib/api-keys/
// store`); o contexto agora carrega `db` (a função de query) em
// vez do cliente Supabase. As rotas /api/v1 que usavam
// `db.from(...)` serão convertidas para SQL no passo 4.
//
// Convenção de chamada — toda rota `/api/v1` faz:
//
//   try {
//     const ctx = await requireApiKey(request, "messages:send");
//     // ctx.db        — função de query MySQL; filtrar por accountId
//     // ctx.accountId — a conta da chave; filtrar toda query por ela
//     // ctx.scopes    — escopos concedidos
//     // ctx.keyId     — para logs / o bucket de rate-limit
//   } catch (err) {
//     return toApiErrorResponse(err);   // mapeia ApiError → envelope
//   }
//
// Por que filtrar por accountId: um chamador de API não tem
// sessão de usuário, então não há `auth.uid()` para o RLS usar
// (e o MySQL nem tem RLS). A busca da chave estabelece a conta;
// daí em diante toda query DEVE ser filtrada explicitamente por
// `ctx.accountId`. A chave nunca escala além da própria conta
// porque a conta é fixada no momento da busca.
// ============================================================

import { query } from '@/lib/db';
import { db } from '@/lib/db/query-builder';
import { findActiveKeyByHash, touchLastUsed } from '@/lib/api-keys/store';
import { hashApiKey, looksLikeApiKey } from '@/lib/api-keys/keys';
import { hasScope, type ApiScope } from '@/lib/api-keys/scopes';
import { forbidden, rateLimited, unauthorized } from '@/lib/api/v1/respond';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

export interface ApiKeyContext {
  /** Discriminante — deixa a lógica compartilhada distinguir auth por chave de auth por cookie. */
  authType: 'api_key';
  /** Função de query MySQL. Sem sessão de usuário: filtrar por accountId. */
  db: typeof query;
  /** A conta a que esta chave pertence. */
  accountId: string;
  /** Id da linha da chave — para logs de auditoria e o bucket de rate-limit. */
  keyId: string;
  /** Escopos concedidos à chave. */
  scopes: string[];
  /** Quem criou a chave (null se esse usuário foi removido depois). */
  createdBy: string | null;
}

/**
 * Extrai o bearer token do cabeçalho `Authorization`.
 * Tolera a ausência do prefixo `Bearer ` (alguns clientes mandam
 * a chave pura), mas exige que o valor pareça uma das nossas chaves.
 */
function extractKey(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const value = header.replace(/^\s*bearer\s+/i, '').trim();
  return value.length > 0 ? value : null;
}

/**
 * Autentica uma requisição da API pública e (opcionalmente) exige
 * um único escopo. Lança `ApiError` (mapeado ao envelope por
 * `toApiErrorResponse`) em qualquer falha:
 *
 *   401 unauthorized — sem chave, malformada, desconhecida, revogada, vencida
 *   403 forbidden    — chave válida sem o escopo exigido
 *   429 rate_limited — orçamento por chave esgotado
 *
 * Em caso de sucesso, atualiza `last_used_at` (fire-and-forget) e
 * devolve o contexto da conta.
 */
export async function requireApiKey(
  request: Request,
  scope?: ApiScope
): Promise<ApiKeyContext> {
  const presented = extractKey(request);
  if (!presented || !looksLikeApiKey(presented)) {
    throw unauthorized();
  }

  const row = await findActiveKeyByHash(hashApiKey(presented));
  if (!row) {
    // Cobre chaves desconhecidas, revogadas e vencidas — não
    // distinguimos na rede, para uma sondagem não aprender se a
    // chave chegou a existir.
    throw unauthorized();
  }

  // Rate-limit por chave, antes da checagem de escopo, para um
  // chamador sem escopo não poder martelar o endpoint de graça.
  const limit = checkRateLimit(`apikey:${row.id}`, RATE_LIMITS.publicApi);
  if (!limit.success) {
    throw rateLimited(limit);
  }

  if (scope && !hasScope(row.scopes, scope)) {
    throw forbidden(`This API key is missing the '${scope}' scope`);
  }

  touchLastUsed(row.id);

  return {
    authType: 'api_key',
    db: query,
    accountId: row.account_id,
    keyId: row.id,
    scopes: row.scopes,
    createdBy: row.created_by,
  };
}
