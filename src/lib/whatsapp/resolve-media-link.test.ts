import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveMediaForMeta, readLocalMediaBytes } from "./resolve-media-link";
import { saveLocalFile } from "@/lib/storage/local";

// Escreve de verdade num diretório temporário via WACRM_UPLOADS_DIR.
let uploadsDir: string;
let previousUploadsDir: string | undefined;

beforeAll(() => {
  previousUploadsDir = process.env.WACRM_UPLOADS_DIR;
  uploadsDir = mkdtempSync(path.join(tmpdir(), "wacrm-resolve-test-"));
  process.env.WACRM_UPLOADS_DIR = uploadsDir;
});

afterAll(() => {
  if (previousUploadsDir === undefined) {
    delete process.env.WACRM_UPLOADS_DIR;
  } else {
    process.env.WACRM_UPLOADS_DIR = previousUploadsDir;
  }
  rmSync(uploadsDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const LOCAL_URL = "/api/media/chat-media/account-acc-1/123-photo.jpg";

describe("resolveMediaForMeta", () => {
  it("passes an external URL through as a link", async () => {
    const resolved = await resolveMediaForMeta(
      "https://cdn.example.com/photo.jpg",
      "pn-1",
      "tok",
    );
    expect(resolved).toEqual({ link: "https://cdn.example.com/photo.jpg" });
  });

  it("uploads local bytes to Meta and returns the media id", async () => {
    await saveLocalFile(
      "chat-media",
      "account-acc-1/123-photo.jpg",
      Buffer.from("fake-bytes"),
      "image/jpeg",
    );
    let capturedUrl = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        capturedUrl = url;
        return new Response(JSON.stringify({ id: "mid-123" }), { status: 200 });
      }),
    );

    const resolved = await resolveMediaForMeta(LOCAL_URL, "pn-1", "tok");

    expect(resolved).toEqual({ mediaId: "mid-123" });
    expect(capturedUrl).toContain("pn-1/media");
  });

  it("throws when the local file is gone", async () => {
    await expect(
      resolveMediaForMeta(
        "/api/media/chat-media/account-acc-1/missing.jpg",
        "pn-1",
        "tok",
      ),
    ).rejects.toThrow(/não encontrado no storage local/);
  });
});

describe("readLocalMediaBytes", () => {
  it("returns bytes for a local URL and null for an external one", async () => {
    await saveLocalFile(
      "chat-media",
      "account-acc-1/123-photo.jpg",
      Buffer.from("fake-bytes"),
      "image/jpeg",
    );
    const local = await readLocalMediaBytes(LOCAL_URL);
    expect(local?.contentType).toBe("image/jpeg");
    expect(local?.fileName).toBe("123-photo.jpg");
    expect(local?.bytes.toString()).toBe("fake-bytes");
    expect(await readLocalMediaBytes("https://cdn.example.com/x.jpg")).toBeNull();
    expect(
      await readLocalMediaBytes("/api/media/chat-media/account-acc-1/missing.jpg"),
    ).toBeNull();
  });
});
