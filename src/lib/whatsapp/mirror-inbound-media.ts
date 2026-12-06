import { downloadMedia } from "./meta-api";
import { extensionForMime } from "@/lib/media/filename";
import { buildMediaPath, MEDIA_MAX_BYTES } from "@/lib/storage/upload-media";
import { saveLocalFile } from "@/lib/storage/local";

/**
 * Copies inbound WhatsApp media into the local `chat-media` folder so
 * it outlives Meta's retention window (issue #466).
 *
 * Meta deletes media roughly 30 days after receipt. Before this, the
 * webhook stored only a pointer — `/api/whatsapp/media/<mediaId>` — and
 * the proxy route behind it re-fetched from Meta on every single view,
 * so an attachment quietly became unviewable a month after it arrived.
 * Outbound media never had the problem: the composer uploads to
 * `chat-media` (migration 023) and stores a durable URL. This puts
 * inbound on the same footing.
 *
 * Passo 5 da adaptação MySQL: o bucket `chat-media` do Supabase
 * virou a pasta local (`WACRM_UPLOADS_DIR/chat-media`) e a URL
 * durável é a da rota autenticada `/api/media/chat-media/...`.
 *
 * Everything here is BEST EFFORT and returns `null` rather than
 * throwing. The caller is the Meta webhook, and a webhook that starts
 * failing is worse than an attachment that expires: Meta retries the
 * delivery, which re-runs contact creation, flows, automations and AI
 * replies. On any failure — oversized file, download error, disk
 * outage — the caller keeps the proxy URL, which still works for as
 * long as Meta holds the bytes.
 */

/** Bucket the composer already writes to; inbound joins it. */
export const MIRROR_BUCKET = "chat-media";

/**
 * Second path segment for mirrored inbound objects, so a folder listing
 * separates "things a customer sent us" from "things we sent".
 */
export const MIRROR_FOLDER = "inbound";

export interface MirrorInboundMediaArgs {
  /** Tenant. Drives the account-scoped path the storage expects. */
  accountId: string;
  /** Meta's media id. Makes the object path deterministic. */
  mediaId: string;
  /** Short-lived CDN URL from `getMediaUrl`. */
  downloadUrl: string;
  accessToken: string;
  /** Meta's `mime_type` for the media. */
  mimeType?: string | null;
  /** Meta's `file_size`, when it gave us one — lets us skip before downloading. */
  fileSize?: number | null;
  /** `document.filename`, when the sender's client supplied one. */
  fileName?: string | null;
  /** Meta's message timestamp (epoch SECONDS) — keeps download names distinct. */
  messageTimestamp?: string | number | null;
  /** Injected in tests. */
  download?: typeof downloadMedia;
  /** Injected in tests — defaults to the real local-disk write. */
  save?: typeof saveLocalFile;
}

/**
 * Lower-case a MIME type and drop its parameters, so `audio/ogg;
 * codecs=opus` — which is what Meta actually sends for a voice note —
 * is matched against the allow-list as plain `audio/ogg`.
 * Returns null for anything unusable.
 */
export function normalizeMimeType(value?: string | null): string | null {
  if (!value) return null;
  const base = value.split(";")[0].trim().toLowerCase();
  return base.includes("/") ? base : null;
}

/**
 * Coarse noun for a MIME type, used to build a readable download name.
 * Deliberately matches the `content_type` vocabulary in the UI rather
 * than the MIME top-level (`application/*` reads as "document").
 */
function kindForMime(mimeType: string | null): string {
  if (!mimeType) return "file";
  const [top] = mimeType.split("/");
  if (top === "image" || top === "video" || top === "audio") return top;
  if (top === "text" || top === "application") return "document";
  return "file";
}

/**
 * The object's filename inside the account folder. Pure, so the naming
 * rules can be tested without a Storage client.
 *
 * Prefixed with the media id, which makes the whole path deterministic:
 * a Meta redelivery of the same message rewrites the same object rather
 * than littering the folder with a second copy. The id is stripped back
 * off when a download name is derived, because `basenameFromUrl`
 * (`@/lib/media/filename`) drops a leading run of 10+ digits — the same
 * rule that hides `buildMediaPath`'s epoch prefix on outbound uploads.
 * So the agent saves `invoice.pdf`, not `1234567890123456-invoice.pdf`.
 *
 * Names are kept short on purpose: `buildMediaPath` caps the basename it
 * receives at 40 characters, and a 19-digit media id plus a separator
 * already spends half of that. Hence `image-<epoch>` rather than
 * `whatsapp-image-<epoch>` — the latter truncates.
 */
export function mirrorFileName(args: {
  mediaId: string;
  mimeType: string | null;
  fileName?: string | null;
  messageTimestamp?: string | number | null;
}): string {
  const { mediaId, mimeType, fileName, messageTimestamp } = args;
  const ext = extensionForMime(mimeType);

  // A document's own name is the best download name there is, so keep
  // it. Strip any directory part and its extension — `buildMediaPath`
  // re-derives the extension from whatever we hand it, and we'd rather
  // that come from the MIME type than from a sender-controlled string.
  const stem = (fileName ?? "")
    .split(/[\\/]/)
    .pop()!
    .replace(/\.[^.]+$/, "")
    .trim();
  if (stem) return `${mediaId}-${stem}.${ext}`;

  // Otherwise synthesise. The message timestamp is in the name so that
  // saving two photos out of one thread doesn't produce two files with
  // the same name — and it's Meta's timestamp, not the clock, so the
  // path stays deterministic across a redelivery.
  const kind = kindForMime(mimeType);
  const stamp = String(messageTimestamp ?? "").replace(/\D/g, "");
  return `${mediaId}-${stamp ? `${kind}-${stamp}` : kind}.${ext}`;
}

/**
 * Download the bytes from Meta and put them in the local `chat-media`
 * folder.
 *
 * @returns the durable URL (`/api/media/chat-media/...`), or `null` if
 *          the mirror was skipped or failed — in which case the caller
 *          must fall back to the proxy URL.
 */
export async function mirrorInboundMedia(
  args: MirrorInboundMediaArgs,
): Promise<string | null> {
  const {
    accountId,
    mediaId,
    downloadUrl,
    accessToken,
    mimeType,
    fileSize,
    fileName,
    messageTimestamp,
    download = downloadMedia,
    save = saveLocalFile,
  } = args;

  const normalizedMime = normalizeMimeType(mimeType);

  // Skip oversized media BEFORE spending the transfer. The local folder
  // rejects anything past the 16 MB limit anyway, and Meta allows
  // documents up to 100 MB, so this is a real case rather than a
  // defensive one.
  if (typeof fileSize === "number" && fileSize > MEDIA_MAX_BYTES) {
    console.warn(
      `[mirror-media] skipping ${mediaId}: ${fileSize} bytes exceeds the ${MEDIA_MAX_BYTES}-byte limit`,
    );
    return null;
  }

  try {
    const { buffer, contentType } = await download({ downloadUrl, accessToken });

    // Meta's `file_size` is advisory; the transfer is the truth. Check
    // again so an understated size can't push a rejected upload onto
    // the disk.
    if (buffer.byteLength > MEDIA_MAX_BYTES) {
      console.warn(
        `[mirror-media] skipping ${mediaId}: downloaded ${buffer.byteLength} bytes, over the ${MEDIA_MAX_BYTES}-byte limit`,
      );
      return null;
    }

    // Meta's metadata MIME wins over the CDN response header: it's what
    // the message row records, so mirroring it keeps `media_type` and
    // the stored object describing the same thing.
    const uploadType =
      normalizedMime ??
      normalizeMimeType(contentType) ??
      "application/octet-stream";

    const objectName = mirrorFileName({
      mediaId,
      mimeType: uploadType,
      fileName,
      messageTimestamp,
    });
    // `null` suppresses buildMediaPath's wall-clock stamp: the media id
    // already makes this path unique AND stable, and it's the stability
    // that makes a redelivery idempotent rather than duplicative.
    const path = buildMediaPath(accountId, objectName, null, MIRROR_FOLDER);

    // Rewriting the same path on redelivery: the second pass rewrites
    // byte-identical content at the same key instead of erroring or
    // orphaning a duplicate.
    const { url } = await save(MIRROR_BUCKET, path, buffer, uploadType);
    return url || null;
  } catch (error) {
    console.warn(
      `[mirror-media] could not mirror ${mediaId}:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}
