import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { readLocalFile } from '@/lib/storage/local';
import { parseLocalMediaUrl } from '@/lib/storage/media-url';
import {
  baseMimeType,
  isInlineSafeMimeType,
  MEDIA_PROXY_CACHE_CONTROL,
  MEDIA_PROXY_CSP,
} from '@/lib/media/proxy-response-headers';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

/**
 * GET /api/media/<bucket>/<caminho> — serve um arquivo da pasta
 * local (passo 5 da adaptação MySQL; o Supabase Storage saiu).
 *
 * Nunca expõe arquivo sem checar a conta: a sessão precisa
 * existir e o caminho precisa começar com `account-<id da
 * sessão>/`. Imagens/áudios/vídeos seguros vão `inline` (o inbox
 * os exibe direto); o resto vai `attachment` com o nome do arquivo.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>;
  try {
    ctx = await getCurrentAccount();
  } catch (err) {
    return toErrorResponse(err);
  }

  const { path: segments } = await params;
  const parsed = parseLocalMediaUrl(`/api/media/${segments.join('/')}`);
  if (!parsed) {
    return NextResponse.json({ error: t('media.notFound') }, { status: 404 });
  }
  const { bucket, path: logicalPath } = parsed;
  if (!logicalPath.startsWith(`account-${ctx.accountId}/`)) {
    return NextResponse.json({ error: t('common.forbidden') }, { status: 403 });
  }

  const limit = checkRateLimit(
    `media:${ctx.userId}`,
    RATE_LIMITS.whatsappMedia,
  );
  if (!limit.success) return rateLimitResponse(limit);

  const file = await readLocalFile(bucket, logicalPath);
  if (!file) {
    return NextResponse.json({ error: t('media.notFound') }, { status: 404 });
  }

  const mimeType = baseMimeType(file.contentType) ?? 'application/octet-stream';
  const fileName = logicalPath.split('/').pop() ?? 'file';
  const disposition = isInlineSafeMimeType(mimeType)
    ? 'inline'
    : `attachment; filename="${fileName.replace(/["\\]/g, '')}"`;

  return new Response(new Uint8Array(file.bytes), {
    status: 200,
    headers: {
      'Content-Type': mimeType,
      'Content-Disposition': disposition,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': MEDIA_PROXY_CSP,
      'Cache-Control': MEDIA_PROXY_CACHE_CONTROL,
    },
  });
}
