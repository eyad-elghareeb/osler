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
import { copyFileSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runNpx } from "./lib/npx.mjs";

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
runNpx([
  "esbuild", path.join(out, "media-token.ts"),
  "--bundle", "--platform=node", "--format=cjs",
  `--outfile=${bundle}`,
  "--log-level=error",
]);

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


// 7. A page that never minted. Only the pack fetch ever called
//    ensureMediaToken, so a student who landed straight on a video or an
//    article never minted one: every content URL there carried the week-long
//    guest credential, and the listener that recovers a lecture whose token
//    dies mid-playback was never installed. The first content URL with no token
//    must start one mint and install that listener, without delaying the URL.
const warmBundle = path.join(out, "media-token-warm.cjs");
copyFileSync(bundle, warmBundle);
const listeners = [];
globalThis.window = { addEventListener: (...args) => listeners.push(args) };
globalThis.document = { addEventListener: () => {}, visibilityState: "visible" };
let warmMints = 0;
globalThis.fetch = async () => {
  warmMints += 1;
  return { ok: true, status: 200, json: async () => ({ token: "media-warm", expiresAt: Date.now() + 15 * 60 * 1000 }) };
};
const warm = await import(`file://${warmBundle}`);
const coldUrl = warm.withMediaToken(`${API}/v1/content/qbank/z.json`);
check("a page that never minted still renders with the guest credential", coldUrl.includes("g=guest-credential"));
await new Promise((resolve) => setTimeout(resolve, 25));
check("a page that never minted starts exactly one mint", warmMints === 1);
check("a page that never minted installs the media error listener", listeners.some(([type]) => type === "error"));
check("after that mint the next URL carries m=", warm.withMediaToken(`${API}/v1/content/qbank/z2.json`).includes("m=media-warm"));
delete globalThis.window;
delete globalThis.document;

const failed = checks.filter((c) => !c.ok);
if (failed.length) {
  console.error(`test-media-token: ${failed.length} check(s) failed`);
  process.exit(1);
}
console.log(`test-media-token: ${checks.length} checks passed`);
// A successful mint under the stubbed window schedules its own 12-minute
// refresh timer, which would hold the Node event loop open after the checks
// are done. Exit explicitly instead of waiting it out.
process.exit(0);
