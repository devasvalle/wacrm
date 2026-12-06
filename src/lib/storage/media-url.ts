// ============================================================
// URLs de mídia local (passo 5 da adaptação MySQL).
//
// O Storage do Supabase saiu: os arquivos vivem numa pasta local
// do servidor e são servidos por `GET /api/media/<bucket>/<caminho>`
// (rota autenticada — nunca há URL pública sem checar a conta).
//
// Este módulo é seguro para o cliente: só constrói e interpreta
// URLs, sem tocar no disco. A leitura/escrita vive em
// `@/lib/storage/local` (server-only).
// ============================================================

/** Buckets do Supabase que viraram pastas locais (mesmos nomes). */
export const STORAGE_BUCKETS = ['flow-media', 'chat-media', 'avatars'] as const;
export type StorageBucket = (typeof STORAGE_BUCKETS)[number];

export function isStorageBucket(value: string): value is StorageBucket {
  return (STORAGE_BUCKETS as readonly string[]).includes(value);
}

/**
 * Caminho lógico dentro do bucket, sempre com o primeiro segmento
 * `account-<id>` (mesma convenção das migrations 020/023) — é o
 * que o isolamento por conta confere na hora de servir/apagar.
 */
export function isAccountScopedPath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\')) return false;
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  return /^account-[^/]+$/.test(segments[0]);
}

/** URL servida pela rota autenticada para um objeto local. */
export function localMediaUrl(bucket: StorageBucket, path: string): string {
  const encoded = path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `/api/media/${bucket}/${encoded}`;
}

/**
 * Interpreta uma URL de mídia local. Devolve null para qualquer
 * outra coisa (URL externa, proxy da Meta, caminho fora do padrão)
 * — nunca confia num caminho que não passou por aqui.
 */
export function parseLocalMediaUrl(
  url: string,
): { bucket: StorageBucket; path: string } | null {
  if (!url.startsWith('/api/media/')) return null;
  const rest = url.slice('/api/media/'.length);
  const segments = rest.split('/').map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return null;
    }
  });
  if (segments.some((s) => s === null)) return null;
  const [bucket, ...pathParts] = segments as string[];
  if (!isStorageBucket(bucket)) return null;
  const path = pathParts.join('/');
  if (!isAccountScopedPath(path)) return null;
  return { bucket, path };
}

/** Atalho: esta URL aponta para um arquivo na pasta local? */
export function isLocalMediaUrl(url: string): boolean {
  return parseLocalMediaUrl(url) !== null;
}
