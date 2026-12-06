// ============================================================
// Resolve a media URL into what Meta's send endpoint accepts
// (passo 5 da adaptação MySQL).
//
// - URL pública (link externo): vai como `link` — a Meta busca.
// - URL local (`/api/media/...`): a Meta NÃO consegue buscar (a
//   rota é autenticada e o deploy pode nem ser público), então o
//   servidor lê o arquivo do disco e sobe os bytes para a Meta
//   (`uploadMediaToMeta`), e o envio usa o `mediaId` devolvido.
//
// Lança quando o arquivo local sumiu — enviar o `link` local para
// a Meta falharia do mesmo jeito, só que com um 400 confuso.
// ============================================================

import { uploadMediaToMeta } from './meta-api';
import { readLocalFile } from '@/lib/storage/local';
import { parseLocalMediaUrl } from '@/lib/storage/media-url';

export type ResolvedMediaForMeta =
  | { link: string; mediaId?: undefined }
  | { mediaId: string; link?: undefined };

export async function resolveMediaForMeta(
  mediaUrl: string,
  phoneNumberId: string,
  accessToken: string,
): Promise<ResolvedMediaForMeta> {
  const local = parseLocalMediaUrl(mediaUrl);
  if (!local) return { link: mediaUrl };

  const file = await readLocalFile(local.bucket, local.path);
  if (!file) {
    throw new Error(
      `Arquivo de mídia não encontrado no storage local: ${local.path}`,
    );
  }
  const fileName = local.path.split('/').pop() ?? 'file';
  const { id } = await uploadMediaToMeta({
    phoneNumberId,
    accessToken,
    bytes: file.bytes,
    mimeType: file.contentType,
    fileName,
  });
  return { mediaId: id };
}

/**
 * Lê os bytes de uma URL de mídia local (para quem precisa do
 * conteúdo, não do envio — ex.: o header de template, que sobe os
 * bytes via Resumable Upload). Null quando não é URL local ou o
 * arquivo não existe.
 */
export async function readLocalMediaBytes(
  mediaUrl: string,
): Promise<{ bytes: Buffer; contentType: string; fileName: string } | null> {
  const local = parseLocalMediaUrl(mediaUrl);
  if (!local) return null;
  const file = await readLocalFile(local.bucket, local.path);
  if (!file) return null;
  return {
    bytes: file.bytes,
    contentType: file.contentType,
    fileName: local.path.split('/').pop() ?? 'file',
  };
}
