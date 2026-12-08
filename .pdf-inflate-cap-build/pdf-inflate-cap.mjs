// src/lib/osler/pdf-import/pdf-text.ts
var DELIM = new Set("()<>[]{}/%".split("").map((c) => c.charCodeAt(0)));
var PdfStreamTooLarge = class extends Error {
  constructor() {
    super("a compressed stream in this PDF expands past the decode limit");
    this.name = "PdfStreamTooLarge";
  }
};
var MAX_DECODED_STREAM_BYTES = 64e6;
async function inflate(data) {
  const tryFormat = async (format) => {
    const stream = new DecompressionStream(format);
    const writer = stream.writable.getWriter();
    void writer.write(data).catch(() => {
    });
    void writer.close().catch(() => {
    });
    const chunks = [];
    let total = 0;
    const reader = stream.readable.getReader();
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.length;
        if (total > MAX_DECODED_STREAM_BYTES) {
          try {
            const cancelled = reader.cancel();
            if (cancelled && typeof cancelled.then === "function") cancelled.then(void 0, () => {
            });
          } catch {
          }
          throw new PdfStreamTooLarge();
        }
      }
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };
  try {
    return await tryFormat("deflate");
  } catch (err) {
    if (err instanceof PdfStreamTooLarge) throw err;
    return tryFormat("deflate-raw");
  }
}

// scripts/pdf-inflate-cap.ts
import { deflateSync } from "node:zlib";
var BOMB_BYTES = 12e7;
var failures = [];
var compressed = deflateSync(Buffer.alloc(BOMB_BYTES, 65), { level: 9 });
console.log(
  `bomb: ${(compressed.length / 1e3).toFixed(0)} kB compressed, ${(BOMB_BYTES / 1e6).toFixed(0)} MB decoded`
);
var started = Date.now();
var decoded = 0;
var threw = null;
try {
  const out = await inflate(new Uint8Array(compressed));
  decoded = out.length;
} catch (err) {
  threw = err;
}
if (threw instanceof PdfStreamTooLarge) {
  console.log(`PASS: decode refused past the cap after ${Date.now() - started} ms`);
} else if (threw) {
  failures.push(`expected PdfStreamTooLarge, got ${String(threw)}`);
} else {
  failures.push(
    `decode returned ${(decoded / 1e6).toFixed(0)} MB with no cap \u2014 a hostile PDF can exhaust the tab`
  );
}
if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
