import { getT } from "@/lib/i18n/translate";

const t = getT("LibErrors");

/**
 * Upload de mídia para a pasta local do servidor (passo 5 da
 * adaptação MySQL — o Supabase Storage saiu).
 *
 * A convenção de caminhos é a mesma dos buckets antigos
 * (migrations 020/023): `account-<account_id>/<timestamp>-<nome>.<ext>`
 * — o primeiro segmento é o que o isolamento por conta confere, por
 * isso todo upload passa por aqui em vez de montar o caminho à mão.
 * Os buckets continuam os mesmos (`flow-media`, `chat-media`,
 * `avatars`); viraram pastas dentro de `WACRM_UPLOADS_DIR`.
 *
 * O navegador não escreve no disco: `uploadAccountMedia` envia o
 * arquivo para `POST /api/storage/upload` e o servidor resolve a
 * conta da sessão, monta o caminho e grava. A URL devolvida é a da
 * rota autenticada `/api/media/...` — o inbox a exibe direto, e na
 * hora de enviar para a Meta o servidor lê o arquivo do disco e
 * sobe os bytes para a Meta (a Meta não consegue buscar uma URL
 * autenticada).
 */

/** 16 MB — matches the `file_size_limit` on both buckets (migrations 016/020/023). */
export const MEDIA_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Per-kind upload ceilings that mirror Meta's WhatsApp Cloud API caps so
 * a file that the bucket would accept (≤16 MB) but Meta would reject is
 * caught client-side BEFORE upload — otherwise it lands in storage as an
 * orphan and the send fails with a confusing 400. Images are Meta's
 * tightest cap at 5 MB; documents are held at the 16 MB bucket limit
 * (Meta allows 100 MB, but the bucket — and shared-hosting upload UX —
 * caps lower).
 */
export const MEDIA_MAX_BYTES_BY_KIND = {
  image: 5 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  document: 16 * 1024 * 1024,
} as const;

/**
 * Build the account-scoped object path for an upload. Pure + exported so
 * it can be unit-tested without a Supabase client.
 *
 * - `basename` is stripped of its extension, lower-cased non-safe chars
 *   are collapsed to `_`, and it's capped at 40 chars (falls back to
 *   "file" when empty).
 * - The timestamp + the original name keep collisions between two
 *   concurrent uploads astronomically unlikely.
 *
 * `now = null` omits the timestamp prefix entirely. That's for callers
 * whose name is already unique AND who need the path to be *stable*
 * across repeated calls — the inbound mirror (`@/lib/whatsapp/
 * mirror-inbound-media`) keys on Meta's media id so a redelivered
 * webhook rewrites one object instead of orphaning a second copy.
 *
 * `subfolder` inserts one level below `account-<id>`. The bucket's RLS
 * write policies only match the FIRST path segment (migrations 020/023),
 * so nesting below it is free.
 */
export function buildMediaPath(
  accountId: string,
  fileName: string,
  now: number | null = Date.now(),
  subfolder?: string,
): string {
  // Only treat the trailing segment as an extension when there's a real
  // one — a bare name like "README" has no extension and falls back to
  // "bin" rather than becoming "readme".
  const hasExt = /\.[^.]+$/.test(fileName);
  const ext = hasExt ? fileName.split(".").pop()!.toLowerCase() : "bin";
  const safeBase =
    fileName
      .replace(/\.[^.]+$/, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .slice(0, 40) || "file";
  const dir = subfolder
    ? `account-${accountId}/${subfolder}`
    : `account-${accountId}`;
  const stamp = now === null ? "" : `${now}-`;
  return `${dir}/${stamp}${safeBase}.${ext}`;
}

export interface UploadAccountMediaResult {
  /** URL servida pela rota autenticada (`/api/media/...`). */
  publicUrl: string;
  /** Caminho lógico no storage (`account-<id>/...`). */
  path: string;
}

/**
 * Upload a file to an account-scoped bucket (pasta local) and return
 * its URL. Throws with a user-facing message on auth / size /
 * upload failure — callers surface it via a toast.
 */
export async function uploadAccountMedia(
  bucket: string,
  file: File,
): Promise<UploadAccountMediaResult> {
  if (file.size > MEDIA_MAX_BYTES) {
    throw new Error(t("upload.fileTooLarge"));
  }

  const form = new FormData();
  form.append("bucket", bucket);
  form.append("file", file);

  const res = await fetch("/api/storage/upload", {
    method: "POST",
    body: form,
  });
  const body = (await res.json().catch(() => null)) as {
    publicUrl?: string;
    path?: string;
    error?: string;
  } | null;
  if (!res.ok || !body?.publicUrl || !body?.path) {
    throw new Error(body?.error ?? t("upload.failed"));
  }
  return { publicUrl: body.publicUrl, path: body.path };
}

/**
 * Delete a previously-uploaded object. Used to GC media that was staged
 * (uploaded) but never sent — a cancelled draft or a failed Meta send —
 * so abandoned attachments don't accumulate in the local folder. O
 * servidor só apaga objetos sob a pasta da conta da sessão.
 *
 * Best-effort: callers fire-and-forget and swallow errors (a missed
 * delete is a storage nit, not something to surface to the user).
 */
export async function deleteAccountMedia(
  bucket: string,
  path: string,
): Promise<void> {
  const res = await fetch("/api/storage/upload", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bucket, path }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(body?.error ?? t("upload.deleteFailed"));
  }
}
