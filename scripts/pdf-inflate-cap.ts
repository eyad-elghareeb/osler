/**
 * Red-first probe for the client PDF parser's decode cap.
 *
 * A 20 MB PDF may hold one FlateDecode stream that expands to gigabytes. The
 * parser used to accumulate every decoded chunk, so importing such a file grew
 * the tab until the browser killed it — on a phone, that is a dead tab and a
 * lost import. The cap makes the decode stop and the caller report the file.
 */
import { inflate, PdfStreamTooLarge } from "../src/lib/osler/pdf-import/pdf-text";
import { deflateSync } from "node:zlib";

const BOMB_BYTES = 120_000_000;
const failures: string[] = [];

const compressed = deflateSync(Buffer.alloc(BOMB_BYTES, 0x41), { level: 9 });
console.log(
  `bomb: ${(compressed.length / 1e3).toFixed(0)} kB compressed, ${(BOMB_BYTES / 1e6).toFixed(0)} MB decoded`,
);

const started = Date.now();
let decoded = 0;
let threw: unknown = null;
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
    `decode returned ${(decoded / 1e6).toFixed(0)} MB with no cap — a hostile PDF can exhaust the tab`,
  );
}

if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
