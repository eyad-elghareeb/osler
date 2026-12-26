import { describe, it, expect } from "vitest";
import {
  contentWriteKeyError,
  planParts,
  readBinaryBody,
  completePartsError,
  manifestPropagationForKey,
  MAX_UPLOAD_BYTES,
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

  it("rejects shadow segments but allows a dotted name", () => {
    expect(contentWriteKeyError("content-files/qbank//a.json")).toBe("Invalid key");
    expect(contentWriteKeyError("content-files/qbank/./a.json")).toBe("Invalid key");
    expect(contentWriteKeyError("content-files/qbank/__drafts__/a.json")).toBe("Invalid key");
    expect(contentWriteKeyError("content-files/qbank/a..b.json")).toBeNull();
    expect(contentWriteKeyError("content-files/qbank/a\u202eb.json")).toBe("Invalid key");
  });

  it("measures key length in bytes, not characters", () => {
    expect(contentWriteKeyError("content-files/qbank/" + "ع".repeat(520) + ".json")).toBe("key too long");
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

describe("manifestPropagationForKey", () => {
  it("does nothing for staging keys (invisible until published)", () => {
    expect(manifestPropagationForKey("content-staging/qbank/cardio/q.json")).toEqual({ regenCategory: null, bump: false });
  });

  it("bumps without regenerating for operator-owned manifest bytes", () => {
    // Regenerating here would derive the manifest from content-files/ and
    // clobber the hand edit — the version move alone is what unpins clients
    // from the immutable cached copy.
    expect(manifestPropagationForKey("content-manifests/qbank/manifest.json")).toEqual({ regenCategory: null, bump: true });
  });

  it("regenerates (which embeds a bump) for pack and asset writes", () => {
    expect(manifestPropagationForKey("content-files/qbank/cardio/questions.json")).toEqual({ regenCategory: "qbank", bump: true });
    expect(manifestPropagationForKey("content-files/library/cardio/images/fig.png")).toEqual({ regenCategory: "library", bump: true });
  });

  it("still bumps for content-files keys outside any category", () => {
    expect(manifestPropagationForKey("content-files/stray.json")).toEqual({ regenCategory: "stray.json", bump: true });
  });

  it("does nothing for keys no writer should produce", () => {
    expect(manifestPropagationForKey("other/key.json")).toEqual({ regenCategory: null, bump: false });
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

describe("completePartsError", () => {
  const MB8 = 8 * MB;
  const staged = (sizes: number[]) => sizes.map((sizeBytes, i) => ({ partNumber: i + 1, sizeBytes }));
  const listed = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ partNumber: i + 1, etag: `etag-${i + 1}` }));

  it("accepts uniform parts and a small final part", () => {
    // The client sends 8 MB parts with a smaller tail — the only shape that
    // should ever reach complete from our own uploader.
    expect(completePartsError(listed(13), staged([...Array(12).fill(MB8), 4 * MB]))).toBeNull();
    expect(completePartsError(listed(1), staged([4 * MB]))).toBeNull();
  });

  it("accepts gapped numbering when every listed part was staged", () => {
    // R2 allows gaps; the contract only demands listed ⊆ staged.
    const parts = [{ partNumber: 1, etag: "a" }, { partNumber: 100, etag: "b" }];
    expect(completePartsError(parts, [{ partNumber: 1, sizeBytes: MB8 }, { partNumber: 100, sizeBytes: MB }])).toBeNull();
  });

  it("rejects empty, oversized and malformed payloads", () => {
    expect(completePartsError([], [])).toBe("at least one part is required");
    expect(completePartsError(listed(MULTIPART_MAX_PARTS + 1), [])).toBe("too many parts");
    expect(completePartsError([{ partNumber: 0, etag: "a" }], [{ partNumber: 0, sizeBytes: MB8 }])).toBe("invalid parts payload");
    expect(completePartsError([{ partNumber: 1.5, etag: "a" }], [])).toBe("invalid parts payload");
    expect(completePartsError([{ partNumber: 1, etag: "" }], [{ partNumber: 1, sizeBytes: MB8 }])).toBe("invalid parts payload");
    expect(completePartsError(
      [{ partNumber: 1, etag: "a" }, { partNumber: 1, etag: "b" }],
      [{ partNumber: 1, sizeBytes: MB8 }],
    )).toBe("duplicate part numbers");
  });

  it("rejects listed parts that were never staged", () => {
    // Staging and completing under different keys (or a forged part list)
    // fails here with a 400 instead of deep inside R2.
    expect(completePartsError(listed(2), staged([MB8]))).toBe("part was never staged");
  });

  it("enforces the 5 MB floor on non-final parts", () => {
    expect(completePartsError(listed(3), staged([MB8, MB, MB]))).toBe("non-final part below the 5 MB minimum");
  });

  it("enforces equal-sized non-final parts, mirroring R2", () => {
    expect(completePartsError(listed(3), staged([6 * MB, MB8, MB]))).toBe("non-final parts must be equal-sized");
  });

  it("rejects an assembled total over the ceiling", () => {
    const big = MAX_UPLOAD_BYTES;
    expect(completePartsError(
      [{ partNumber: 1, etag: "a" }, { partNumber: 2, etag: "b" }],
      [{ partNumber: 1, sizeBytes: big }, { partNumber: 2, sizeBytes: MB }],
    )).toBe("upload exceeds the size limit");
  });
});
