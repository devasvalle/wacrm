import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MIRROR_BUCKET,
  mirrorFileName,
  mirrorInboundMedia,
  normalizeMimeType,
} from "./mirror-inbound-media";
import { MEDIA_MAX_BYTES } from "@/lib/storage/upload-media";
import { readLocalFile } from "@/lib/storage/local";

const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const MEDIA_ID = "1234567890123456";

// Passo 5: o espelho escreve de verdade na pasta local. Os testes usam
// um diretório temporário (fora do repo) via WACRM_UPLOADS_DIR.
let uploadsDir: string;
let previousUploadsDir: string | undefined;

beforeAll(() => {
  previousUploadsDir = process.env.WACRM_UPLOADS_DIR;
  uploadsDir = mkdtempSync(path.join(tmpdir(), "wacrm-mirror-test-"));
  process.env.WACRM_UPLOADS_DIR = uploadsDir;
});

afterAll(() => {
  if (previousUploadsDir === undefined) {
    delete process.env.WACRM_UPLOADS_DIR;
  } else {
    process.env.WACRM_UPLOADS_DIR = previousUploadsDir;
  }
  rmSync(uploadsDir, { recursive: true, force: true });
});

function fakeDownload(bytes: number, contentType = "image/jpeg") {
  return vi.fn(async () => ({
    buffer: Buffer.alloc(bytes),
    contentType,
  }));
}

const BASE = {
  accountId: ACCOUNT,
  mediaId: MEDIA_ID,
  downloadUrl: "https://lookaside.fbsbx.com/whatsapp/abc",
  accessToken: "test-token",
} as const;

const MIRRORED_PATH =
  `account-${ACCOUNT}/inbound/${MEDIA_ID}-image-1754899200.jpg`;

describe("normalizeMimeType", () => {
  it("strips parameters and lower-cases", () => {
    // What Meta actually sends for a voice note.
    expect(normalizeMimeType("audio/ogg; codecs=opus")).toBe("audio/ogg");
    expect(normalizeMimeType("IMAGE/JPEG")).toBe("image/jpeg");
  });

  it("rejects values that aren't a MIME type", () => {
    expect(normalizeMimeType(null)).toBeNull();
    expect(normalizeMimeType("")).toBeNull();
    expect(normalizeMimeType("binary")).toBeNull();
  });
});

describe("mirrorFileName", () => {
  it("keeps a document's own name so the download reads sensibly", () => {
    const name = mirrorFileName({
      mediaId: MEDIA_ID,
      mimeType: "application/pdf",
      fileName: "invoice.pdf",
    });
    expect(name).toBe(`${MEDIA_ID}-invoice.pdf`);
  });

  it("re-derives the extension from the MIME, not the sender's name", () => {
    // A sender-controlled ".exe" must not survive into the object path.
    const name = mirrorFileName({
      mediaId: MEDIA_ID,
      mimeType: "application/pdf",
      fileName: "../../payload.exe",
    });
    expect(name).toBe(`${MEDIA_ID}-payload.pdf`);
  });

  it("synthesises a stamped name when there is no filename", () => {
    const name = mirrorFileName({
      mediaId: MEDIA_ID,
      mimeType: "image/jpeg",
      messageTimestamp: "1754899200",
    });
    expect(name).toBe(`${MEDIA_ID}-image-1754899200.jpg`);
  });

  it("stays under buildMediaPath's 40-char basename cap", () => {
    // A 19-digit id is the longest Meta realistically issues; if the
    // synthesised name outgrows the cap, buildMediaPath silently
    // truncates it and the timestamp stops disambiguating anything.
    const name = mirrorFileName({
      mediaId: "1234567890123456789",
      mimeType: "image/jpeg",
      messageTimestamp: "1754899200",
    });
    expect(name.replace(/\.[^.]+$/, "").length).toBeLessThanOrEqual(40);
  });

  it("falls back to a .bin extension for an unknown MIME", () => {
    const name = mirrorFileName({
      mediaId: MEDIA_ID,
      mimeType: "application/x-nonsense",
      messageTimestamp: "1754899200",
    });
    expect(name).toBe(`${MEDIA_ID}-document-1754899200.bin`);
  });
});

describe("mirrorInboundMedia", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes to the local chat-media folder and returns the durable URL", async () => {
    const download = fakeDownload(1024);

    const url = await mirrorInboundMedia({
      ...BASE,
      mimeType: "image/jpeg",
      fileSize: 1024,
      messageTimestamp: "1754899200",
      download,
    });

    expect(url).toBe(`/api/media/chat-media/${MIRRORED_PATH}`);
    const stored = await readLocalFile(MIRROR_BUCKET, MIRRORED_PATH);
    expect(stored).not.toBeNull();
    expect(stored!.bytes.byteLength).toBe(1024);
    expect(stored!.contentType).toBe("image/jpeg");
  });

  it("writes the same path on a redelivery, so a retry can't orphan a copy", async () => {
    const args = {
      ...BASE,
      mimeType: "image/jpeg" as const,
      messageTimestamp: "1754899200",
      download: fakeDownload(1024),
    };

    const first = await mirrorInboundMedia(args);
    const second = await mirrorInboundMedia(args);

    expect(first).toBe(second);
    expect(first).toBe(`/api/media/chat-media/${MIRRORED_PATH}`);
    const stored = await readLocalFile(MIRROR_BUCKET, MIRRORED_PATH);
    expect(stored!.bytes.byteLength).toBe(1024);
  });

  it("strips MIME parameters before saving", async () => {
    // A `audio/ogg; codecs=opus` sem normalizar viraria um
    // Content-Type inválido no arquivo servido.
    const url = await mirrorInboundMedia({
      ...BASE,
      mimeType: "audio/ogg; codecs=opus",
      download: fakeDownload(2048, "audio/ogg; codecs=opus"),
    });

    expect(url).toMatch(/\.ogg$/);
    const stored = await readLocalFile(
      MIRROR_BUCKET,
      `account-${ACCOUNT}/inbound/${MEDIA_ID}-audio.ogg`,
    );
    expect(stored!.contentType).toBe("audio/ogg");
  });

  it("skips oversized media without downloading it", async () => {
    const download = fakeDownload(1024);

    const url = await mirrorInboundMedia({
      ...BASE,
      mimeType: "application/pdf",
      fileSize: MEDIA_MAX_BYTES + 1,
      download,
    });

    expect(url).toBeNull();
    expect(download).not.toHaveBeenCalled();
  });

  it("skips media that turns out oversized once downloaded", async () => {
    // Meta's file_size is advisory; the transfer is the truth.
    const url = await mirrorInboundMedia({
      ...BASE,
      mimeType: "video/mp4",
      fileSize: 1024,
      download: fakeDownload(MEDIA_MAX_BYTES + 1, "video/mp4"),
    });

    expect(url).toBeNull();
    const stored = await readLocalFile(
      MIRROR_BUCKET,
      `account-${ACCOUNT}/inbound/${MEDIA_ID}-video.mp4`,
    );
    expect(stored).toBeNull();
  });

  it("returns null when the save to disk fails", async () => {
    const url = await mirrorInboundMedia({
      ...BASE,
      mimeType: "application/x-7z-compressed",
      download: fakeDownload(1024, "application/x-7z-compressed"),
      save: async () => {
        throw new Error("disk full");
      },
    });

    expect(url).toBeNull();
  });

  it("returns null instead of throwing when the download fails", async () => {
    // The caller is the Meta webhook: a throw here would surface as a
    // failed delivery and have Meta retry the whole message.
    const url = await mirrorInboundMedia({
      ...BASE,
      mimeType: "image/png",
      download: vi.fn(async () => {
        throw new Error("Media download failed: 404");
      }),
    });

    expect(url).toBeNull();
  });

  it("falls back to the download's content type when Meta gave none", async () => {
    const url = await mirrorInboundMedia({
      ...BASE,
      mimeType: null,
      messageTimestamp: "1754899200",
      download: fakeDownload(1024, "image/png"),
    });

    expect(url).toBe(
      `/api/media/chat-media/account-${ACCOUNT}/inbound/${MEDIA_ID}-image-1754899200.png`,
    );
    const stored = await readLocalFile(
      MIRROR_BUCKET,
      `account-${ACCOUNT}/inbound/${MEDIA_ID}-image-1754899200.png`,
    );
    expect(stored!.contentType).toBe("image/png");
  });
});
