import { describe, it, expect } from "vitest";
import {
  isLocalMediaUrl,
  localMediaUrl,
  parseLocalMediaUrl,
} from "./media-url";

describe("localMediaUrl / parseLocalMediaUrl", () => {
  it("round-trips a bucket + account-scoped path", () => {
    const url = localMediaUrl(
      "chat-media",
      "account-acc-1/inbound/123-image-1.jpg",
    );
    expect(url).toBe("/api/media/chat-media/account-acc-1/inbound/123-image-1.jpg");
    expect(parseLocalMediaUrl(url)).toEqual({
      bucket: "chat-media",
      path: "account-acc-1/inbound/123-image-1.jpg",
    });
  });

  it("rejects external URLs and the Meta proxy", () => {
    expect(parseLocalMediaUrl("https://cdn.test/chat-media/account-1/x.jpg")).toBeNull();
    expect(parseLocalMediaUrl("/api/whatsapp/media/123456")).toBeNull();
    expect(isLocalMediaUrl("/api/whatsapp/media/123456")).toBe(false);
  });

  it("rejects unknown buckets", () => {
    expect(parseLocalMediaUrl("/api/media/other/account-1/x.jpg")).toBeNull();
  });

  it("rejects paths outside an account folder", () => {
    expect(parseLocalMediaUrl("/api/media/chat-media/x.jpg")).toBeNull();
    expect(parseLocalMediaUrl("/api/media/chat-media/account-1/../../etc/passwd")).toBeNull();
    expect(parseLocalMediaUrl("/api/media/chat-media/account-1//x.jpg")).toBeNull();
  });

  it("accepts every known bucket", () => {
    for (const bucket of ["flow-media", "chat-media", "avatars"] as const) {
      expect(isLocalMediaUrl(localMediaUrl(bucket, "account-1/f.png"))).toBe(true);
    }
  });
});
