/**
 * Red-first probe for the EPUB archive size cap.
 *
 * The reader streams a book's body into a Blob so epubjs can open it. Nothing
 * bounded how much a server (or a corrupted or hostile book) could hand over,
 * so a body that never ends, or one far larger than a book, grew the tab until
 * the browser killed it.
 */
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
