import { describe, expect, it } from "vitest";
import { MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE, imageDimensions, imageTooLargeMessage } from "../image-probe";

// Headers only — the probe must never need the pixel data, because the whole
// point is to refuse the file before anything decodes it.

function png(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.set([0, 0, 0, 13], 8);
  b.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
}

function gif(width: number, height: number): Uint8Array {
  const b = new Uint8Array(13);
  b.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  new DataView(b.buffer).setUint16(6, width, true);
  new DataView(b.buffer).setUint16(8, height, true);
  return b;
}

function jpeg(width: number, height: number): Uint8Array {
  // SOI, an APP0 to prove the walker skips non-frame segments, then SOF0.
  const b = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03]);
  const view = new DataView(b.buffer);
  view.setUint16(25, height);
  view.setUint16(27, width);
  return b;
}

function webpVp8x(width: number, height: number): Uint8Array {
  const b = new Uint8Array(30);
  b.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  b.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  b.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const w = width - 1;
  const h = height - 1;
  b[24] = w & 0xff;
  b[25] = (w >> 8) & 0xff;
  b[26] = (w >> 16) & 0xff;
  b[27] = h & 0xff;
  b[28] = (h >> 8) & 0xff;
  b[29] = (h >> 16) & 0xff;
  return b;
}

describe("reading dimensions from the header", () => {
  it("reads PNG", () => {
    expect(imageDimensions(png(800, 600))).toEqual({ format: "png", width: 800, height: 600 });
  });

  it("reads GIF", () => {
    expect(imageDimensions(gif(500, 400))).toEqual({ format: "gif", width: 500, height: 400 });
  });

  it("walks the JPEG marker chain to the frame header", () => {
    expect(imageDimensions(jpeg(4000, 3000))).toEqual({ format: "jpeg", width: 4000, height: 3000 });
  });

  it("reads WebP VP8X", () => {
    expect(imageDimensions(webpVp8x(8000, 5000))).toEqual({ format: "webp", width: 8000, height: 5000 });
  });

  it("returns null for a format it does not know", () => {
    expect(imageDimensions(new TextEncoder().encode("%PDF-1.4 not an image"))).toBeNull();
    expect(imageDimensions(new Uint8Array(3))).toBeNull();
  });
});

describe("the ceiling", () => {
  it("allows an image exactly at the pixel ceiling", () => {
    expect(MAX_IMAGE_PIXELS).toBe(40_000_000);
    expect(imageTooLargeMessage(imageDimensions(png(8000, 5000)))).toBeNull();
  });

  it("refuses one pixel past the pixel ceiling, with the numbers", () => {
    const message = imageTooLargeMessage(imageDimensions(png(8000, 5001)));
    expect(message).toContain("8000×5001");
    expect(message).toContain("40.0 MP");
    expect(message).toContain(String(MAX_IMAGE_SIDE));
  });

  it("refuses a bomb that is small on the wire", () => {
    // 33 bytes of header declaring 10,000 megapixels.
    const message = imageTooLargeMessage(imageDimensions(png(100_000, 100_000)));
    expect(message).toContain("100000×100000");
    expect(message).toContain("10000.0 MP");
  });

  it("refuses a long thin image past the side ceiling", () => {
    expect(imageTooLargeMessage(imageDimensions(png(MAX_IMAGE_SIDE + 1, 10)))).not.toBeNull();
  });

  it("leaves an unknown format alone", () => {
    expect(imageTooLargeMessage(imageDimensions(new TextEncoder().encode("%PDF-1.4 not an image")))).toBeNull();
  });
});
