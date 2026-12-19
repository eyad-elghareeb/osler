// scripts/image-upload-cap.ts
import { readFileSync } from "node:fs";

// cloudflare/worker/src/image-probe.ts
var MAX_IMAGE_SIDE = 12e3;
var MAX_IMAGE_PIXELS = 4e7;
function be16(b, o) {
  return b[o] << 8 | b[o + 1];
}
function be32(b, o) {
  return (b[o] << 24 | b[o + 1] << 16 | b[o + 2] << 8 | b[o + 3]) >>> 0;
}
function le16(b, o) {
  return b[o] | b[o + 1] << 8;
}
function le24(b, o) {
  return b[o] | b[o + 1] << 8 | b[o + 2] << 16;
}
function pngSize(b) {
  if (b.length < 24) return null;
  if (b[12] !== 73 || b[13] !== 72 || b[14] !== 68 || b[15] !== 82) return null;
  return { format: "png", width: be32(b, 16), height: be32(b, 20) };
}
function gifSize(b) {
  if (b.length < 10) return null;
  return { format: "gif", width: le16(b, 6), height: le16(b, 8) };
}
function jpegSize(b) {
  let o = 2;
  while (o + 9 < b.length) {
    if (b[o] !== 255) {
      o++;
      continue;
    }
    const marker = b[o + 1];
    if (marker === 216 || marker === 1 || marker >= 208 && marker <= 215) {
      o += 2;
      continue;
    }
    const length = be16(b, o + 2);
    const isSof = marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204;
    if (isSof) {
      return { format: "jpeg", width: be16(b, o + 7), height: be16(b, o + 5) };
    }
    if (length < 2) return null;
    o += 2 + length;
  }
  return null;
}
function webpSize(b) {
  if (b.length < 30) return null;
  const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
  if (chunk === "VP8X") {
    return { format: "webp", width: le24(b, 24) + 1, height: le24(b, 27) + 1 };
  }
  if (chunk === "VP8 ") {
    return { format: "webp", width: le16(b, 26) & 16383, height: le16(b, 28) & 16383 };
  }
  if (chunk === "VP8L") {
    const bits = b[21] | b[22] << 8 | b[23] << 16 | b[24] << 24;
    return { format: "webp", width: (bits & 16383) + 1, height: (bits >> 14 & 16383) + 1 };
  }
  return null;
}
function imageDimensions(bytes) {
  if (!bytes || bytes.length < 12) return null;
  try {
    if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return pngSize(bytes);
    if (bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70) return gifSize(bytes);
    if (bytes[0] === 255 && bytes[1] === 216) return jpegSize(bytes);
    if (bytes[0] === 82 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 70) return webpSize(bytes);
  } catch {
    return null;
  }
  return null;
}
function imageTooLargeMessage(dim) {
  if (!dim) return null;
  const pixels = dim.width * dim.height;
  if (dim.width <= MAX_IMAGE_SIDE && dim.height <= MAX_IMAGE_SIDE && pixels <= MAX_IMAGE_PIXELS) return null;
  return `Image is ${dim.width}\xD7${dim.height} (${(pixels / 1e6).toFixed(1)} MP) \u2014 the limit is ${MAX_IMAGE_SIDE} px per side and ${MAX_IMAGE_PIXELS / 1e6} MP. Resize it and upload again.`;
}

// scripts/image-upload-cap.ts
var failures = [];
function check(label, ok, detail = "") {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` \u2014 ${detail}` : ""}`);
}
var pngHeader = (w, h) => {
  const b = new Uint8Array(33);
  b.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82], 0);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};
{
  const bytes = pngHeader(1e5, 1e5);
  const message = imageTooLargeMessage(imageDimensions(bytes));
  check("a 33-byte header declaring 100000\xD7100000 is refused", typeof message === "string", String(message));
  check("the refusal names the size and the limit", !!message && message.includes("100000\xD7100000") && message.includes("12000"));
}
check("a 1600\xD7900 image passes", imageTooLargeMessage(imageDimensions(pngHeader(1600, 900))) === null);
{
  const source = readFileSync("cloudflare/worker/src/index.ts", "utf8");
  const route = source.slice(source.indexOf('path === "/v1/admin/content/upload-file"'));
  const probe = route.indexOf("imageTooLargeMessage(imageDimensions(bytes))");
  const put = route.indexOf("env.CONTENT.put(");
  check("the route probes before it writes", probe !== -1 && probe < put, `probe=${probe} put=${put}`);
  check("the refusal is a 400, not a 500", /return json\(\{ error: tooLargeImage \}, 400/.test(route));
  const multipart = source.slice(source.indexOf('path.startsWith("/v1/admin/content/upload-multipart")'));
  const partProbe = multipart.indexOf("partNumber === 1");
  const uploadPart = multipart.indexOf(".uploadPart(");
  check("the multipart route probes part 1 before forwarding", partProbe !== -1 && partProbe < uploadPart, `probe=${partProbe} upload=${uploadPart}`);
}
if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log("\nAll image upload-cap checks passed.");
