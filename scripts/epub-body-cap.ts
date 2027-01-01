/**
 * Red-first probe for the EPUB archive size cap.
 *
 * The reader streams a book's body into a Blob so epubjs can open it. Nothing
 * bounded how much a server (or a corrupted or hostile book) could hand over,
 * so a body that never ends, or one far larger than a book, grew the tab until
 * the browser killed it.
 */
import { deflateRawSync } from "node:zlib";
import { fetchEpubArchive } from "../src/lib/osler/epub/open";

const CHUNK = new Uint8Array(8_000_000);
const CHUNKS = 30; // 240 MB, past any real book
const failures: string[] = [];

globalThis.fetch = (async () =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < CHUNKS; i++) controller.enqueue(CHUNK);
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/epub+zip" } },
  )) as unknown as typeof fetch;

let threw: unknown = null;
let size = 0;
try {
  const blob = await fetchEpubArchive("https://example.test/book.epub");
  size = blob.size;
} catch (err) {
  threw = err;
}

const named = threw as { name?: string; code?: string; message?: string } | null;
if (named && named.name === "EpubOpenError") {
  console.log(`PASS: archive refused at ${(CHUNKS * CHUNK.length) / 1e6} MB (code=${named.code})`);
} else if (threw) {
  failures.push(`expected EpubOpenError, got ${String(threw)}`);
} else {
  failures.push(`assembled ${(size / 1e6).toFixed(0)} MB with no cap — a book body can exhaust the tab`);
}

if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}

// Legacy stored books: literal data-URI text must decode to ZIP bytes, and
// non-ZIP bodies must fail fast instead of hanging epubjs forever.
// A real one-entry stored ZIP: the reader now budgets the declared
// central directory before epubjs opens the book, so a 7-byte
// PK\x03\x04 stub is (correctly) refused as an unreadable archive.
function storedZip(name: string, payload: Uint8Array, declared = payload.length): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const local = new Uint8Array(30 + nameBytes.length + payload.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint32(18, payload.length, true);
  lv.setUint32(22, declared, true);
  lv.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  local.set(payload, 30 + nameBytes.length);
  const central = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint32(20, payload.length, true);
  cv.setUint32(24, declared, true);
  cv.setUint16(28, nameBytes.length, true);
  central.set(nameBytes, 46);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, local.length, true);
  const zip = new Uint8Array(local.length + central.length + eocd.length);
  zip.set(local, 0);
  zip.set(central, local.length);
  zip.set(eocd, local.length + central.length);
  return zip;
}
const zipBytes = storedZip("mimetype", new TextEncoder().encode("application/epub+zip"));
const uri = "data:application/epub+zip;base64," + Buffer.from(zipBytes).toString("base64");
globalThis.fetch = (async () => new Response(uri, {status:200})) as unknown as typeof fetch;
const decoded = new Uint8Array(await (await fetchEpubArchive("https://example.test/legacy.epub")).arrayBuffer());
if (!(decoded.length===zipBytes.length && decoded[0]===0x50)) failures.push("legacy data-URI EPUB was not decoded");
globalThis.fetch = (async () => new Response("not a book", {status:200})) as unknown as typeof fetch;
let invalid=false; try { await fetchEpubArchive("https://example.test/bad.epub"); } catch(e:any){ invalid=e?.code==="invalid"; }
if(!invalid) failures.push("non-ZIP body did not fail fast as invalid");
if(failures.length){ for(const f of failures) console.error("FAIL: "+f); process.exit(1); }
console.log("PASS: legacy data-URI decoded; invalid body fails fast");

// Stale/absent media token on the shell URL: first fetch 401s, the reader
// must mint fresh credentials and retry once instead of reporting the book
// as undownloadable (Ophthalmology Lecture Notes on TEST, 2026-12-26).
let attempts = 0;
process.env.NEXT_PUBLIC_CLOUD_API_URL = "https://example.test";
globalThis.fetch = (async (input: any) => {
  const url = String(input);
  if (url.includes("/token")) return new Response(JSON.stringify({ token: "t", credential: "c", expiresAt: Date.now() + 600000 }), { status: 200, headers: { "content-type": "application/json" } });
  attempts += 1;
  return attempts === 1
    ? new Response("unauthorized", { status: 401 })
    : new Response(zipBytes as BodyInit, { status: 200 });
}) as unknown as typeof fetch;
const retried = await fetchEpubArchive("https://example.test/stale-token.epub");
if (attempts !== 2 || retried.size !== zipBytes.length) {
  console.error(`FAIL: 401 was not retried once (attempts=${attempts})`);
  process.exit(1);
}
console.log("PASS: 401 retried once with fresh credentials");

// Declared-size bomb: a tiny archive whose directory declares a
// 2 GB entry must refuse before epubjs/JSZip inflates anything.
const bomb = storedZip("chapter.xhtml", new Uint8Array([1, 2, 3]), 2_000_000_000);
globalThis.fetch = (async () => new Response(bomb as BodyInit, { status: 200 })) as unknown as typeof fetch;
let bombRefused = false;
try { await fetchEpubArchive("https://example.test/bomb.epub"); } catch (e: any) { bombRefused = e?.code === "invalid"; }
if (!bombRefused) { console.error("FAIL: declared-size EPUB bomb was not refused"); process.exit(1); }
console.log("PASS: declared-size EPUB bomb refused before opening");

// Lying-declaration bomb: the directory declares a 10-byte chapter,
// but the deflate stream actually expands to 5 MB. Declared-shape
// budgeting alone passed this; JSZip would then inflate the whole
// 5 MB (or, scaled up, gigabytes) uncapped. The reader must verify
// the actual inflated size and refuse before epubjs opens it — and
// an honest deflate entry of the same shape must still open.
function deflateZip(name: string, payload: Uint8Array, declared: number): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const compressed = deflateRawSync(payload);
  const local = new Uint8Array(30 + nameBytes.length + compressed.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(8, 8, true); // deflate
  lv.setUint32(18, compressed.length, true);
  lv.setUint32(22, declared, true);
  lv.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  local.set(compressed, 30 + nameBytes.length);
  const central = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(10, 8, true);
  cv.setUint32(20, compressed.length, true);
  cv.setUint32(24, declared, true);
  cv.setUint16(28, nameBytes.length, true);
  central.set(nameBytes, 46);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, local.length, true);
  const zip = new Uint8Array(local.length + central.length + eocd.length);
  zip.set(local, 0);
  zip.set(central, local.length);
  zip.set(eocd, local.length + central.length);
  return zip;
}
const bigChapter = new Uint8Array(5_000_000).fill(65);
const lying = deflateZip("chapter.xhtml", bigChapter, 10);
globalThis.fetch = (async () => new Response(lying as BodyInit, { status: 200 })) as unknown as typeof fetch;
let lyingRefused = false;
try { await fetchEpubArchive("https://example.test/lying.epub"); } catch (e: any) { lyingRefused = e?.code === "invalid"; }
if (!lyingRefused) { console.error("FAIL: lying-declaration EPUB bomb was not refused"); process.exit(1); }
console.log("PASS: lying-declaration EPUB bomb refused before opening");
const honest = deflateZip("chapter.xhtml", bigChapter, bigChapter.length);
globalThis.fetch = (async () => new Response(honest as BodyInit, { status: 200 })) as unknown as typeof fetch;
const honestBlob = await fetchEpubArchive("https://example.test/honest.epub");
if (honestBlob.size !== honest.length) { console.error("FAIL: honest deflate EPUB was refused"); process.exit(1); }
console.log("PASS: honest deflate EPUB opens");
