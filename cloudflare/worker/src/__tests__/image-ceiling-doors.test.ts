import { describe, it, expect } from "vitest";
import { stageUpload } from "../mcp/uploads";
import { writeImportAssetsHttp } from "../content";
import { MAX_IMAGE_SIDE } from "../image-probe";
import type { Env } from "../env";

// One ceiling, every door. The admin editor's upload route has refused an
// image whose header declares gigapixels since image-probe.ts landed; the MCP
// staging door and the bundle-import door stored the same bytes and let every
// reader's browser try to decode them. These tests pin the refusal at both
// doors, and pin that a legal image still passes untouched (this change
// refuses the absurd; it does not resize or re-encode anything).

/** A real PNG header — enough for the probe, which reads IHDR and stops. */
function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13); // IHDR chunk length
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function dataUri(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `data:image/png;base64,${btoa(binary)}`;
}

function makeStore() {
  const stored = new Map<string, Uint8Array>();
  return {
    stored,
    put: async (key: string, bytes: Uint8Array) => void stored.set(key, bytes),
    getBytes: async (key: string) => stored.get(key) ?? null,
    remove: async (key: string) => void stored.delete(key),
    list: async (prefix: string) => ({
      objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: stored.get(key)!.length })),
    }),
  };
}

describe("the pixel ceiling on MCP staging", () => {
  it("refuses an image whose header declares more pixels than a reader can decode", async () => {
    const store = makeStore();
    await expect(
      stageUpload(store, "user-1", { filename: "bomb.png", bytes: pngBytes(100_000, 100_000) }),
    ).rejects.toThrow(/100000×100000/);
    // Refused before any bytes were written: staging is a door, not a bucket.
    expect(store.stored.size).toBe(0);
  });

  it("refuses a side past the per-side ceiling even when the area is legal", async () => {
    const store = makeStore();
    await expect(
      stageUpload(store, "user-1", { filename: "strip.png", bytes: pngBytes(MAX_IMAGE_SIDE + 1, 10) }),
    ).rejects.toThrow(new RegExp(String(MAX_IMAGE_SIDE)));
    expect(store.stored.size).toBe(0);
  });

  it("stores a legal image exactly as it arrived", async () => {
    const store = makeStore();
    const legal = pngBytes(1600, 1200);
    const staged = await stageUpload(store, "user-1", { filename: "ecg.png", bytes: legal });
    expect(staged.contentType).toBe("image/png");
    expect(store.stored.get(staged.key)).toEqual(legal);
  });

  it("does not gatekeep formats: a non-image payload passes untouched", async () => {
    const store = makeStore();
    const pdf = new TextEncoder().encode("%PDF-1.4 not an image at all");
    const staged = await stageUpload(store, "user-1", { filename: "notes.pdf", bytes: pdf });
    expect(staged.contentType).toBe("application/pdf");
    expect(store.stored.get(staged.key)).toEqual(pdf);
  });
});

describe("the pixel ceiling on the bundle-import door", () => {
  it("refuses the bomb per file and still lands the assets beside it", async () => {
    const written: string[] = [];
    const bucketEnv = {
      CONTENT: {
        put: async (key: string) => void written.push(key),
      },
    } as unknown as Env;
    const result = await writeImportAssetsHttp(bucketEnv, "content/quiz/obj1", [
      { path: "images/bomb.png", dataUri: dataUri(pngBytes(100_000, 100_000)) },
      { path: "images/ecg.png", dataUri: dataUri(pngBytes(1200, 800)) },
    ]);
    expect(result.uploaded).toBe(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].path).toBe("images/bomb.png");
    expect(result.failed[0].error).toMatch(/100000×100000/);
    expect(written).toEqual(["content/quiz/obj1/images/ecg.png"]);
  });
});
