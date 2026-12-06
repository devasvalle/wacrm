// ============================================================
// API key store — o acesso a dados do *caminho de auth* das
// chaves da API pública.
//
// PASSO 3 (adaptação MySQL): o cliente service-role do Supabase
// saiu — a busca agora é SQL direto no MySQL. Só o lado de
// leitura vive aqui, e de propósito: o chamador da API pública
// não tem sessão de usuário, então o isolamento por conta vem da
// própria chave (o hash é a credencial que estabelece a conta).
// O lado de gestão (listar / criar / revogar) roda no dashboard
// sob sessão real e será convertido no passo 4.
//
// ============================================================

import { query, queryOne } from '@/lib/db';
import { ApiError } from '@/lib/api/v1/respond';

/** Formato de uma linha de `api_keys` como o caminho de auth a consome. */
export interface ApiKeyRow {
  id: string;
  account_id: string;
  created_by: string | null;
  name: string;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
}

/**
 * Busca uma chave *ativa* pelo hash SHA-256. Devolve null quando
 * não há linha, ou quando ela está revogada ou vencida — quem
 * chama nunca precisa re-checar a validade. Os `scopes` vêm como
 * JSON no MySQL e são decodificados aqui.
 */
export async function findActiveKeyByHash(
  hash: string
): Promise<ApiKeyRow | null> {
  let data: {
    id: string;
    account_id: string;
    created_by: string | null;
    name: string;
    scopes: string | string[];
    expires_at: Date | string | null;
    revoked_at: Date | string | null;
  } | null;
  try {
    data = await queryOne(
      `SELECT id, account_id, created_by, name, scopes, expires_at, revoked_at
         FROM api_keys WHERE key_hash = ? LIMIT 1`,
      [hash]
    );
  } catch (err) {
    console.error('[api-keys/store] lookup error:', err);
    throw new ApiError(
      'unavailable',
      'API key verification is temporarily unavailable; retry shortly',
      503
    );
  }
  if (!data) return null;

  // Checagens de validade em JS (e não no SQL) para os modos de
  // falha ficarem explícitos e o índice continuar sendo uma busca
  // simples por igualdade.
  if (data.revoked_at) return null;
  if (data.expires_at && new Date(data.expires_at).getTime() <= Date.now()) {
    return null;
  }

  const scopes =
    typeof data.scopes === 'string'
      ? (JSON.parse(data.scopes) as string[])
      : data.scopes;
  return {
    id: data.id,
    account_id: data.account_id,
    created_by: data.created_by,
    name: data.name,
    scopes,
    expires_at: data.expires_at
      ? new Date(data.expires_at).toISOString()
      : null,
    revoked_at: data.revoked_at
      ? new Date(data.revoked_at).toISOString()
      : null,
  };
}

/**
 * Busca o nome da conta de uma chave resolvida, para `/api/v1/me`
 * (e futuros endpoints) ecoarem sem segunda ida ao banco na rota.
 * A chave já provou a conta.
 */
export async function getAccountName(
  accountId: string
): Promise<string | null> {
  const row = await queryOne<{ name: string }>(
    'SELECT name FROM accounts WHERE id = ? LIMIT 1',
    [accountId]
  );
  return row?.name ?? null;
}

/**
 * Atualiza `last_used_at` (best-effort). Fire-and-forget do caminho
 * de auth — uma falha aqui só atrasa a coluna "último uso"; nunca
 * pode falhar a requisição que o chamador está fazendo.
 */
export function touchLastUsed(id: string): void {
  void query('UPDATE api_keys SET last_used_at = NOW(6) WHERE id = ?', [
    id,
  ]).catch((err) => {
    console.warn('[api-keys/store] last_used_at bump failed:', err);
  });
}
