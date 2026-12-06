// ============================================================
// Storage local (passo 5 da adaptação MySQL).
//
// Substitui o Supabase Storage: os arquivos vivem numa pasta do
// servidor (`WACRM_UPLOADS_DIR`, padrão `<projeto>/uploads`) com a
// mesma organização lógica dos buckets (`flow-media`, `chat-media`,
// `avatars`) e os mesmos caminhos por conta (`account-<id>/...`).
//
// SERVER-ONLY: usa `node:fs`/`node:path`. Nunca importar de um
// client component — o navegador usa as rotas `/api/storage/upload`
// e `/api/media/...`, que conferem a conta do usuário.
//
// Segurança: todo caminho passa por `isAccountScopedPath` e é
// resolvido dentro da pasta do bucket — `..`, `\` e caminho
// absoluto fora do bucket são rejeitados antes de tocar no disco.
// O isolamento por conta NÃO vive aqui: quem serve/apaga confere
// que o caminho começa com `account-<id da sessão>/`.
// ============================================================

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  isAccountScopedPath,
  isStorageBucket,
  localMediaUrl,
  type StorageBucket,
} from './media-url';

/** Limite de 16 MB — igual ao `file_size_limit` dos buckets. */
export const LOCAL_STORAGE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Diretório raiz dos uploads. Configurável por variável de ambiente
 * (caminho absoluto, ou relativo à raiz do projeto); sem ela, cai
 * em `<projeto>/uploads` — fora do controle de versão (ver
 * `.gitignore`) e persistido no Docker por volume (ver
 * `docker-compose.yml`).
 */
export function getUploadsDir(): string {
  const configured = process.env.WACRM_UPLOADS_DIR?.trim();
  if (configured) {
    return path.isAbsolute(configured)
      ? configured
      : path.join(process.cwd(), configured);
  }
  return path.join(process.cwd(), 'uploads');
}

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  '3gp': 'video/3gpp',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  aac: 'audio/aac',
  amr: 'audio/amr',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
};

export function contentTypeForExtension(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream';
}

interface StoredMeta {
  contentType: string;
  size: number;
  uploadedAt: string;
}

function metaPath(filePath: string): string {
  return `${filePath}.meta.json`;
}

/**
 * Caminho absoluto do objeto dentro da pasta do bucket. Lança
 * `Error` para bucket inválido ou caminho fora do padrão — o
 * chamador trata como 400, nunca como 500.
 */
export function resolveLocalPath(bucket: string, logicalPath: string): string {
  if (!isStorageBucket(bucket)) {
    throw new Error(`Bucket desconhecido: ${bucket}`);
  }
  if (!isAccountScopedPath(logicalPath)) {
    throw new Error(`Caminho de mídia inválido: ${logicalPath}`);
  }
  const base = path.join(getUploadsDir(), bucket);
  const absolute = path.join(base, ...logicalPath.split('/'));
  if (absolute !== base && !absolute.startsWith(`${base}${path.sep}`)) {
    throw new Error(`Caminho de mídia fora do bucket: ${logicalPath}`);
  }
  return absolute;
}

export interface SaveLocalFileResult {
  /** Caminho lógico (`account-<id>/...`), o mesmo do bucket. */
  path: string;
  /** URL durável servida pela rota autenticada. */
  url: string;
}

/**
 * Grava os bytes no disco (reescreve se o caminho já existir — o
 * espelho de mídia inbound depende disso na redelivery da Meta) e
 * um `.meta.json` ao lado com o Content-Type real, para o servidor
 * não precisar adivinhar pela extensão na hora de servir.
 */
export async function saveLocalFile(
  bucket: StorageBucket,
  logicalPath: string,
  bytes: Uint8Array | Buffer,
  contentType: string,
): Promise<SaveLocalFileResult> {
  const filePath = resolveLocalPath(bucket, logicalPath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, bytes);
  const meta: StoredMeta = {
    contentType: contentType.split(';')[0].trim().toLowerCase() || 'application/octet-stream',
    size: bytes.byteLength,
    uploadedAt: new Date().toISOString(),
  };
  await writeFile(metaPath(filePath), JSON.stringify(meta));
  return { path: logicalPath, url: localMediaUrl(bucket, logicalPath) };
}

export interface ReadLocalFileResult {
  bytes: Buffer;
  contentType: string;
}

/** Lê um objeto; null quando não existe no disco. */
export async function readLocalFile(
  bucket: StorageBucket,
  logicalPath: string,
): Promise<ReadLocalFileResult | null> {
  let filePath: string;
  try {
    filePath = resolveLocalPath(bucket, logicalPath);
  } catch {
    return null;
  }
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch {
    return null;
  }
  let contentType = contentTypeForExtension(logicalPath);
  try {
    const meta = JSON.parse(
      await readFile(metaPath(filePath), 'utf-8'),
    ) as StoredMeta;
    if (typeof meta.contentType === 'string' && meta.contentType) {
      contentType = meta.contentType;
    }
  } catch {
    // Sem sidecar (arquivo antigo ou escrito à mão): a extensão decide.
  }
  return { bytes, contentType };
}

/** Apaga objeto + sidecar. Best-effort: nunca lança (falta = ok). */
export async function deleteLocalFile(
  bucket: StorageBucket,
  logicalPath: string,
): Promise<void> {
  let filePath: string;
  try {
    filePath = resolveLocalPath(bucket, logicalPath);
  } catch {
    return;
  }
  await rm(filePath, { force: true });
  await rm(metaPath(filePath), { force: true });
}
