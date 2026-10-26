/**
 * No Worker response may set `content-encoding` itself.
 *
 * The Workers runtime treats a response that carries a `content-encoding`
 * header as *unencoded input* and applies the coding on the way out — that is
 * how the platform compresses responses to clients in the first place. So a
 * body we gzip ourselves and label `gzip` gets gzipped a second time: the
 * client decodes the outer layer, is handed raw gzip bytes, and JSON.parse
 * fails. The runtime already negotiates brotli/gzip from the request's
 * `accept-encoding`, so `json()` is the whole implementation.
 *
 * This is not theoretical. The sync routes were hand-gzipped in Oct 2026 and
 * every pull silently merged nothing: the client's `response.json().catch(() =>
 * ({}))` turned the unreadable body into an empty result, so the UI said
 * "Synced" while no device ever received another device's progress. Quota kept
 * working because the HEAD response is under the gzip threshold and stayed
 * plain — which is exactly why the bug looked like a client problem.
 *
 * Reads of a REQUEST's content-encoding are fine (the bounded decompressor
 * needs to know), as are the CORS allow/expose header lists. Only an
 * assignment onto a response header object is a failure.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = new URL("../src", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

const ASSIGN = [
  /headers\[\s*["']content-encoding["']\s*\]\s*=/i,
  /headers\.set\(\s*["']content-encoding["']/i,
  /\.append\(\s*["']content-encoding["']/i,
];

function tsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : tsFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const failures = [];
let scanned = 0;

for (const file of tsFiles(SRC)) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  scanned++;
  lines.forEach((line, i) => {
    if (ASSIGN.some((re) => re.test(line))) {
      failures.push(`${file.slice(SRC.length + 1).replace(/\\/g, "/")}:${i + 1}: ${line.trim()}`);
    }
  });
}

if (failures.length) {
  console.error("audit:response-encoding — FAILED\n");
  for (const f of failures) console.error(`  ${f}`);
  console.error(
    `${"\n"}${failures.length} response(s) set content-encoding by hand — the runtime gzips those bytes AGAIN, ` +
      "so clients receive gzip-in-gzip and cannot parse the body. Drop the header and return json().",
  );
  process.exit(1);
}

console.log(`OK  - no Worker response hand-encodes its body; the runtime owns compression (${scanned} files)`);
