/**
 * Client media token: `npm run test:media-token`.
 *
 * The module that decides what credential rides in a content URL has been
 * rewritten three times, and every rewrite changed a behaviour that only shows
 * up in a browser. This bundles it with esbuild against stubs and pins the
 * behaviours that matter, in Node, without a browser:
 *
 *   - a mint caches, and a live token is reused instead of re-minted;
 *   - a forced mint does mint (the 401 path needs it after a guest epoch bump);
 *   - a URL carries `m=`, never `g=`, once a token exists;
 *   - with no token at all it falls back to the guest credential, so a cold boot
 *     still loads;
 *   - the last 30 seconds of a token's life still put the token in the URL
 *     rather than falling back to the week-long credential.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const out = mkdtempSync(path.join(tmpdir(), "osler-media-token-"));
const API = "https://api.test";

writeFileSync(
  path.join(out, "guest-credential.js"),
  `export function resolveContentApiUrl() { return "${API}"; }
export function contentRequestHeaders() { return {}; }
export async function ensureGuestCredential() { return "guest-credential"; }
export function withGuestCredential(url) {
  if (!url.startsWith("${API}")) return url;
  const u = new URL(url);
  u.searchParams.set("g", "guest-credential");
  return u.toString();
}
`,
);

// The module imports "./guest-credential" by relative path, so the stub has to
// sit next to a copy of the source rather than be aliased.
writeFileSync(path.join(out, "media-token.ts"), readFileSync("src/lib/osler/media-token.ts"));
const bundle = path.join(out, "media-token.cjs");
execFileSync(
  "npx",
  [
    "esbuild", path.join(out, "media-token.ts"),
    "--bundle", "--platform=node", "--format=cjs",
    `--outfile=${bundle}`,
    "--log-level=error",
  ],
  { stdio: "inherit" },
);

const checks = [];
function check(name, condition) {
  checks.push({ name, ok: !!condition });
  if (!condition) console.error(`  FAIL ${name}`);
}

let mints = 0;
let tokenSerial = 0;
globalThis.fetch = async () => {
  mints++;
  tokenSerial++;
  return {
    ok: true,
    status: 200,
    json: async () => ({ token: `media-${tokenSerial}`, expiresAt: Date.now() + 15 * 60 * 1000 }),
  };
};

const mod = await import(`file://${bundle}`);
const { ensureMediaToken, withMediaToken, mediaTokenValue } = mod;

// 1. Cold: no token yet, so a URL falls back to the guest credential.
check("a URL with no token falls back to the guest credential", withMediaToken(`${API}/v1/content/qbank/x.json`).includes("g=guest-credential"));

// 2. First mint.
const first = await ensureMediaToken();
check("the first mint returns a token", first === "media-1");
check("a mint caches", mediaTokenValue() === "media-1");

// 3. A live token is reused, not re-minted.
const again = await ensureMediaToken();
check("a live token is reused", again === "media-1" && mints === 1);

// 4. A forced mint does mint — the 401 path depends on it.
const forced = await ensureMediaToken(true);
check("a forced mint mints", forced === "media-2" && mints === 2);

// 5. URLs carry m= and never g=.
const url = withMediaToken(`${API}/v1/content/qbank/x.json?v=7`);
check("a URL carries m=", url.includes("m=media-2"));
check("a URL drops g=", !url.includes("g="));
check("a URL keeps v=", url.includes("v=7"));

// 6. The last 30 seconds of a token's life still use the token, not the
//    week-long credential.
const soon = Date.now() + 10_000;
// Swap the fetch stub for one that answers with a nearly-expired token, mint,
// and check what a URL builder does with it.
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ token: "media-expiring", expiresAt: soon }) });
await ensureMediaToken(true);
const nearExpiry = withMediaToken(`${API}/v1/content/qbank/y.json`);
check("a token inside its last 30 seconds still rides in the URL", nearExpiry.includes("m=media-expiring") && !nearExpiry.includes("g="));
check("a token inside its last 30 seconds is not offered for a new mint", mediaTokenValue() === null);

const failed = checks.filter((c) => !c.ok);
if (failed.length) {
  console.error(`test-media-token: ${failed.length} check(s) failed`);
  process.exit(1);
}
console.log(`test-media-token: ${checks.length} checks passed`);
