import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  deleteLocalFile,
  getUploadsDir,
  readLocalFile,
  resolveLocalPath,
  saveLocalFile,
} from "./local";

// Os testes escrevem de verdade no disco, num diretório temporário
// fora do repo, via WACRM_UPLOADS_DIR.
let uploadsDir: string;
let previousUploadsDir: string | undefined;

beforeAll(() => {
  previousUploadsDir = process.env.WACRM_UPLOADS_DIR;
  uploadsDir = mkdtempSync(path.join(tmpdir(), "wacrm-local-test-"));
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

describe("getUploadsDir", () => {
  it("uses WACRM_UPLOADS_DIR when set", () => {
    expect(getUploadsDir()).toBe(uploadsDir);
  });
});

describe("saveLocalFile / readLocalFile", () => {
  it("round-trips bytes and keeps the declared content type", async () => {
    const bytes = Buffer.from("hello", "utf-8");
    const saved = await saveLocalFile(
      "chat-media",
      "account-acc-1/inbound/123-image-1.jpg",
      bytes,
      "image/jpeg",
    );
    expect(saved.url).toBe(
      "/api/media/chat-media/account-acc-1/inbound/123-image-1.jpg",
    );
    const read = await readLocalFile(
      "chat-media",
      "account-acc-1/inbound/123-image-1.jpg",
    );
    expect(read).not.toBeNull();
    expect(read!.bytes.equals(bytes)).toBe(true);
    expect(read!.contentType).toBe("image/jpeg");
  });

  it("rewrites the same path (idempotent redelivery)", async () => {
    const logicalPath = "account-acc-1/inbound/123-image-2.jpg";
    await saveLocalFile("chat-media", logicalPath, Buffer.from("v1"), "image/jpeg");
    await saveLocalFile("chat-media", logicalPath, Buffer.from("v2"), "image/jpeg");
    const read = await readLocalFile("chat-media", logicalPath);
    expect(read!.bytes.toString()).toBe("v2");
  });

  it("returns null for a missing file", async () => {
    expect(
      await readLocalFile("chat-media", "account-acc-1/nope.jpg"),
    ).toBeNull();
  });

  it("falls back to the extension when the sidecar is missing", async () => {
    // Escreve só o arquivo, sem o .meta.json do saveLocalFile.
    const { mkdir, writeFile } = await import("node:fs/promises");
    const filePath = path.join(uploadsDir, "chat-media", "account-acc-1", "solo.png");
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, Buffer.from("x"));
    const read = await readLocalFile("chat-media", "account-acc-1/solo.png");
    expect(read!.contentType).toBe("image/png");
  });

  it("keeps the sidecar next to the file", async () => {
    const logicalPath = "account-acc-1/inbound/meta.jpg";
    await saveLocalFile("chat-media", logicalPath, Buffer.from("x"), "image/jpeg");
    const filePath = resolveLocalPath("chat-media", logicalPath);
    expect(existsSync(`${filePath}.meta.json`)).toBe(true);
  });
});

describe("resolveLocalPath", () => {
  it("rejects traversal and non-account paths", () => {
    expect(() =>
      resolveLocalPath("chat-media", "account-acc-1/../../etc/passwd"),
    ).toThrow();
    expect(() => resolveLocalPath("chat-media", "x.jpg")).toThrow();
    expect(() => resolveLocalPath("chat-media", "/etc/passwd")).toThrow();
    expect(() => resolveLocalPath("other", "account-acc-1/x.jpg")).toThrow();
  });

  it("stays inside the bucket folder", () => {
    const resolved = resolveLocalPath("avatars", "account-acc-1/a.png");
    expect(resolved.startsWith(path.join(uploadsDir, "avatars"))).toBe(true);
  });
});

describe("deleteLocalFile", () => {
  it("removes the file and its sidecar, and tolerates a missing file", async () => {
    const logicalPath = "account-acc-1/inbound/gone.jpg";
    await saveLocalFile("chat-media", logicalPath, Buffer.from("x"), "image/jpeg");
    await deleteLocalFile("chat-media", logicalPath);
    expect(await readLocalFile("chat-media", logicalPath)).toBeNull();
    // Segunda chamada não lança.
    await deleteLocalFile("chat-media", logicalPath);
  });
});
