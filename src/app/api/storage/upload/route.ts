import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import {
  buildMediaPath,
  MEDIA_MAX_BYTES,
} from '@/lib/storage/upload-media';
import { saveLocalFile, deleteLocalFile } from '@/lib/storage/local';
import { isStorageBucket, type StorageBucket } from '@/lib/storage/media-url';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('LibErrors');

/**
 * POST /api/storage/upload — upload de mídia para a pasta local
 * (passo 5 da adaptação MySQL; o Supabase Storage saiu).
 *
 * `multipart/form-data` com `bucket` (`flow-media` | `chat-media` |
 * `avatars`) e `file`. O servidor resolve a conta da sessão, monta
 * o caminho `account-<id>/...` e grava em `WACRM_UPLOADS_DIR`.
 * Devolve `{ publicUrl, path }` — a URL é a da rota autenticada
 * `/api/media/...`, nunca um caminho de disco.
 *
 * DELETE /api/storage/upload — apaga um objeto da conta da sessão
 * (`{ bucket, path }` em JSON). Best-effort para o chamador: usado
 * para GC de rascunho cancelado e troca de avatar.
 */
export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>;
  try {
    ctx = await getCurrentAccount();
  } catch (err) {
    return toErrorResponse(err);
  }

  const limit = checkRateLimit(
    `storage-upload:${ctx.userId}`,
    RATE_LIMITS.storageUpload,
  );
  if (!limit.success) return rateLimitResponse(limit);

  const form = await request.formData().catch(() => null);
  if (!form) {
    return NextResponse.json({ error: t('upload.invalidFile') }, { status: 400 });
  }
  const bucket = form.get('bucket');
  const file = form.get('file');
  if (typeof bucket !== 'string' || !isStorageBucket(bucket)) {
    return NextResponse.json({ error: t('upload.invalidBucket') }, { status: 400 });
  }
  if (!(file instanceof File)) {
    return NextResponse.json({ error: t('upload.invalidFile') }, { status: 400 });
  }
  if (file.size === 0 || file.size > MEDIA_MAX_BYTES) {
    return NextResponse.json({ error: t('upload.fileTooLarge') }, { status: 413 });
  }

  const path = buildMediaPath(ctx.accountId, file.name);
  try {
    const saved = await saveLocalFile(
      bucket as StorageBucket,
      path,
      new Uint8Array(await file.arrayBuffer()),
      file.type || 'application/octet-stream',
    );
    return NextResponse.json({ publicUrl: saved.url, path: saved.path });
  } catch (err) {
    console.error('[storage/upload] save failed:', err);
    return NextResponse.json({ error: t('upload.failed') }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>;
  try {
    ctx = await getCurrentAccount();
  } catch (err) {
    return toErrorResponse(err);
  }

  const body = (await request.json().catch(() => null)) as {
    bucket?: unknown;
    path?: unknown;
  } | null;
  if (
    !body ||
    typeof body.bucket !== 'string' ||
    !isStorageBucket(body.bucket) ||
    typeof body.path !== 'string'
  ) {
    return NextResponse.json({ error: t('upload.invalidFile') }, { status: 400 });
  }
  // Só a própria pasta da conta: `account-<id da sessão>/...`.
  // Qualquer outro caminho (outra conta, `..`, absoluto) é 403.
  if (!body.path.startsWith(`account-${ctx.accountId}/`)) {
    return NextResponse.json({ error: t('upload.forbiddenPath') }, { status: 403 });
  }

  await deleteLocalFile(body.bucket as StorageBucket, body.path);
  return NextResponse.json({ ok: true });
}
