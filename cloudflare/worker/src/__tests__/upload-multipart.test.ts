import { describe, it, expect } from "vitest";
import {
  contentWriteKeyError,
  planParts,
  readBinaryBody,
  MULTIPART_DEFAULT_PART_BYTES,
  MULTIPART_MAX_PARTS,
  MULTIPART_MIN_PART_BYTES,
} from "../upload-multipart";

const MB = 1024 * 1024;

describe("contentWriteKeyError", () => {
  it("accepts the three writable content keyspaces", () => {
    expect(contentWriteKeyError("content-files/qbank/cardio/questions.json")).toBeNull();
    expect(contentWriteKeyError("content-staging/qbank/cardio/images/x.png")).toBeNull();
    expect(contentWriteKeyError("content-manifests/qbank/manifest.json")).toBeNull();
  });

  it("rejects keys outside the content keyspaces", () => {
    // A key that escaped the keyspaces would let an admin-tier caller write
    // anywhere in the bucket, so the prefix check is the load-bearing part.
    expect(contentWriteKeyError("admin/secrets.json")).toBe("Invalid key");
    expect(contentWriteKeyError("content-filesX/a.json")).toBe("Invalid key");
    expect(contentWriteKeyError("")).toBe("key required");
  });

  it("rejects traversal, backslash and absolute paths", () => {
    expect(contentWriteKeyError("content-files/../secrets.json")).toBe("Invalid key");
    expect(contentWriteKeyError("content-files/a/../../b.json")).toBe("Invalid key");
    expect(contentWriteKeyError("content-files\\a.json")).toBe("Invalid key");
    expect(contentWriteKeyError("/content-files/a.json")).toBe("Invalid key");
  });

  it("rejects control characters (creatable yet never cleanly servable)", () => {
    expect(contentWriteKeyError("content-files/a\u000ab.json")).toBe("Invalid key");
    expect(contentWriteKeyError("content-files/a\u007fb.json")).toBe("Invalid key");
  });

  it("rejects an over-long key", () => {
    expect(contentWriteKeyError("content-files/" + "a".repeat(1024))).toBe("key too long");
  });
});

describe("planParts", () => {
  it("accepts the file sizes this feature exists for", () => {
    // The reported failure was a 100 MB upload; every one of these had to be
    // impossible under the old base64-in-JSON path.
    for (const size of [10 * MB, 100 * MB, 500 * MB, 1024 * MB]) {
      expect(planParts(size, MULTIPART_DEFAULT_PART_BYTES)).toBeNull();
    }
  });

  it("part-counts a 100 MB file into 13 parts of 8 MB", () => {
    expect(Math.ceil((100 * MB) / MULTIPART_DEFAULT_PART_BYTES)).toBe(13);
  });

  it("rejects a part size below the protocol floor", () => {
    // R2 rejects a non-final part under 5 MB, so accepting one here would only
    // move the failure to `complete`, after the whole file was uploaded.
    expect(planParts(100 * MB, 1024)).toBe("invalid part size");
    expect(planParts(100 * MB, MULTIPART_MIN_PART_BYTES - 1)).toBe("invalid part size");
  });

  it("accepts exactly the 5 MB floor", () => {
    expect(planParts(100 * MB, MULTIPART_MIN_PART_BYTES)).toBeNull();
  });

  it("rejects an empty or nonsensical size", () => {
    expect(planParts(0, MULTIPART_DEFAULT_PART_BYTES)).toBe("empty file");
    expect(planParts(-1, MULTIPART_DEFAULT_PART_BYTES)).toBe("invalid size");
    expect(planParts(Number.NaN, MULTIPART_DEFAULT_PART_BYTES)).toBe("invalid size");
  });

  it("rejects a file needing more than the 10,000-part ceiling", () => {
    // At 8 MB parts the ceiling is ~80 GB — unreachable in practice, but it
    // should be refused up front rather than deep inside R2.
    const tooMany = (MULTIPART_MAX_PARTS + 1) * MULTIPART_DEFAULT_PART_BYTES;
    expect(planParts(tooMany, MULTIPART_DEFAULT_PART_BYTES)).toBe("too many parts");
    expect(planParts(MULTIPART_MAX_PARTS * MULTIPART_DEFAULT_PART_BYTES, MULTIPART_DEFAULT_PART_BYTES)).toBeNull();
  });

  it("rejects a non-integer part size", () => {
    // 8.5 MB is a whole number of bytes; the guard is about a fractional size,
    // which would produce part boundaries that are not byte offsets.
    expect(planParts(100 * MB, 8 * MB + 0.5)).toBe("invalid part size");
  });
});

describe("readBinaryBody", () => {
  const requestOf = (bytes: Uint8Array) =>
    new Request("https://example.test/part", { method: "PUT", body: bytes });

  it("returns the exact bytes when under the cap", async () => {
    const bytes = new Uint8Array([1, 2, 3, 250, 251, 252]);
    const out = await readBinaryBody(requestOf(bytes), 64);
    expect(Array.from(out)).toEqual([1, 2, 3, 250, 251, 252]);
  });

  it("returns an empty buffer for an absent body", async () => {
    const req = new Request("https://example.test/part", { method: "PUT" });
    expect((await readBinaryBody(req, 64)).byteLength).toBe(0);
  });

  it("rejects a body over the cap instead of buffering it", async () => {
    const bytes = new Uint8Array(1024);
    await expect(readBinaryBody(requestOf(bytes), 512)).rejects.toThrow("too large");
  });

  it("accepts a body of exactly the cap", async () => {
    const bytes = new Uint8Array(512);
    expect((await readBinaryBody(requestOf(bytes), 512)).byteLength).toBe(512);
  });
});
