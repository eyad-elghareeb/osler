import { describe, expect, it } from "vitest";
import { assertImageCeiling, imageCeilingRefusal } from "../image-probe";
import { completePartsError } from "../upload-multipart";

// Round 7 (uploads): the pixel ceiling probed only part 1 of a multipart
// upload, and complete allowed a part list that omitted part 1 — so the
// assembled file's real header (in part 2, never probed) could declare
// gigapixels and sail through staging into publish. The same fail-open
// shape sat in every head-only probe: a JPEG/AVIF whose dimension header
// sits past the buffered head (APP-segment padding) read as "unknown
// format" and was allowed, instead of "recognised image, dimensions
// unverifiable".

const MB = 1024 * 1024;

/** JPEG whose SOF (20000×20000, past the ceiling) sits behind APP1 padding,
 *  so a head-only probe of the first bytes cannot see the dimensions. */
function paddedJpeg(paddingSegments: number): Uint8Array {
  const parts: number[] = [0xff, 0xd8];
  for (let i = 0; i < paddingSegments; i++) {
    // APP1, length 0x0100 (includes the two length bytes).
    parts.push(0xff, 0xe1, 0x01, 0x00, ...new Array(254).fill(0));
  }
  // SOF0: length 17, precision 8, height, width, 3 components.
  parts.push(0xff, 0xc0, 0x00, 0x11, 0x08, 0x4e, 0x20, 0x4e, 0x20, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1);
  return new Uint8Array(parts);
}

describe("multipart complete must assemble from the probed first part", () => {
  it("refuses a completion that omits part 1", () => {
    // Part 1 was the benign header the probe saw; part 2 alone is the
    // assembled file, and its header was never probed.
    expect(completePartsError(
      [{ partNumber: 2, etag: "b" }],
      [{ partNumber: 1, sizeBytes: 8 * MB }, { partNumber: 2, sizeBytes: MB }],
    )).toBe("first part is required");
    expect(completePartsError(
      [{ partNumber: 2, etag: "b" }, { partNumber: 3, etag: "c" }],
      [{ partNumber: 2, sizeBytes: 8 * MB }, { partNumber: 3, sizeBytes: MB }],
    )).toBe("first part is required");
  });

  it("still accepts gaps after part 1", () => {
    expect(completePartsError(
      [{ partNumber: 1, etag: "a" }, { partNumber: 100, etag: "b" }],
      [{ partNumber: 1, sizeBytes: 8 * MB }, { partNumber: 100, sizeBytes: MB }],
    )).toBeNull();
  });
});

describe("a recognised image whose dimensions cannot be verified is refused", () => {
  it("refuses a JPEG head that ends before the frame header", () => {
    const whole = paddedJpeg(8);
    // The whole file is refused for its real dimensions…
    expect(imageCeilingRefusal(whole)).toMatch(/20000×20000/);
    // …and the head alone (what the asset/backfill/multipart doors hold)
    // must not read as "not an image".
    const head = whole.subarray(0, 1024);
    expect(imageCeilingRefusal(head)).toMatch(/could not be verified/);
    expect(() => assertImageCeiling(head)).toThrow(/could not be verified/);
  });

  it("refuses truncated recognised headers", () => {
    const pngSigOnly = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    expect(imageCeilingRefusal(pngSigOnly)).toMatch(/could not be verified/);
    const gifSigOnly = new TextEncoder().encode("GIF89a");
    expect(imageCeilingRefusal(gifSigOnly)).toMatch(/could not be verified/);
    const webpSigOnly = new Uint8Array(16);
    webpSigOnly.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    webpSigOnly.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    expect(imageCeilingRefusal(webpSigOnly)).toMatch(/could not be verified/);
  });

  it("still leaves non-images alone", () => {
    expect(imageCeilingRefusal(new TextEncoder().encode("%PDF-1.4 not an image"))).toBeNull();
    // RIFF is a container, not an image: a WAV must pass.
    const wav = new Uint8Array(44);
    wav.set([0x52, 0x49, 0x46, 0x46], 0);
    wav.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    wav.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
    expect(imageCeilingRefusal(wav)).toBeNull();
    // Text that merely starts with the BMP magic is not a BMP.
    expect(imageCeilingRefusal(new TextEncoder().encode("BM this is a plain text note, not a bitmap at all"))).toBeNull();
    expect(imageCeilingRefusal(new TextEncoder().encode("GIFTS and other words that are not a GIF header"))).toBeNull();
  });
});
