#!/usr/bin/env node
/**
 * Cohort identity on the client: `npm run test:cohort-identity`.
 *
 * Proven on TEST: a signed-in member of a non-default batch whose device also
 * held a default-cohort guest credential opened Q-Bank and got "Couldn't
 * refresh from the server" over demo packs. The guest credential shadowed the
 * session everywhere — content headers preferred it, the media token was
 * minted from it (unscoped), and the scoped manifest then refused the
 * default-cohort claim with `cohort_forbidden`. The bundled demo manifest
 * served instead, and a scoped 404 (nothing published for that batch yet)
 * served it silently, as if it were the batch's content.
 *
 * This bundles the real guest-credential, media-token, scope-path, content-url
 * and content modules (config/storage/articles/videos stubbed) and pins:
 *
 *   - a signed-in session is always the identity presented: a guest
 *     credential held from pre-login browsing never shadows it, covering
 *     claim or not (paid packs and attempt recording judge the reader);
 *   - a mismatched credential is never attached to a scoped URL;
 *   - the media token is minted through the page scope, from the session when
 *     the guest credential is for another batch, and a cached token for
 *     another batch is not reused;
 *   - a scoped manifest 404 is an empty, not-published tree — never the
 *     bundled demo — and a scoped failure is an error, while the unscoped
 *     bundled-by-design fallback is unchanged.
 */
const CLAIM = "runs: the real client credential, media-token, scope and manifest modules, bundled with esbuild, over cohort-mismatch identity and scoped manifest fallback cases";
import { createRequire } from "node:module";
import esbuild from "esbuild";

const API = "https://api.test";
process.env.NEXT_PUBLIC_CLOUD_API_URL = API;

const OUT = "out/.cohort-identity.cjs";
const stubs = {
  "osler-stub-local": `
    const store = new Map();
    export function readLocal(key) { return store.get(key) ?? null; }
    export function writeLocal(key, value) { store.set(key, value); return true; }
    export function removeLocal(key) { store.delete(key); }
    export function localKeysWithPrefix(prefix) {
      return [...store.keys()].filter((key) => key.startsWith(prefix));
    }
    const sessionStore = new Map();
    export function readSession(key) { return sessionStore.get(key) ?? null; }
    export function writeSession(key, value) { sessionStore.set(key, value); return true; }
    export function removeSession(key) { sessionStore.delete(key); }
  `,
  "osler-stub-config": `
    export function getConfig() { return { cloud: { enabled: true, apiUrl: "${API}" } }; }
    export async function loadConfig() { return getConfig(); }
    export function getEngineOverride() { return null; }
    export function enabledEngines() { return ["quiz", "library", "video"]; }
  `,
  "osler-stub-articles": `export function clearArticlesCache() {}`,
  "osler-stub-videos": `export function clearVideosCache() {}`,
  "osler-stub-paid": `export function notePaidResponse() {}`,
  "osler-stub-version": `
    export function currentContentVersion() { return null; }
    export function onContentVersionChange() {}
  `,
};
const stubPlugin = {
  name: "osler-stubs",
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      if (args.path === "@/lib/osler/local" || args.path === "./local") return { path: "osler-stub-local", namespace: "stub" };
      if (args.path === "./config") return { path: "osler-stub-config", namespace: "stub" };
      if (args.path === "./articles") return { path: "osler-stub-articles", namespace: "stub" };
      if (args.path === "./videos") return { path: "osler-stub-videos", namespace: "stub" };
      if (args.path === "./paid-protection") return { path: "osler-stub-paid", namespace: "stub" };
      if (args.path === "./content-version") return { path: "osler-stub-version", namespace: "stub" };
      return null;
    });
    build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
      contents: stubs[args.path],
      loader: "js",
    }));
  },
};

await esbuild.build({
  stdin: {
    contents: [
      'export * from "./src/lib/osler/guest-credential";',
      'export * from "./src/lib/osler/media-token";',
      'export * from "./src/lib/osler/scope-path";',
      'export { loadManifestTree, getManifestFallbackByFolder } from "./src/lib/osler/content";',
    ].join("\n"),
    resolveDir: ".",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: OUT,
  logLevel: "error",
  alias: { "@": "./src" },
  plugins: [stubPlugin],
});

const requireBundle = createRequire(import.meta.url);
const mod = requireBundle(`../${OUT}`);
const {
  adoptGuestCredential,
  contentRequestHeaders,
  setSessionBearerReader,
  withGuestCredential,
  ensureMediaToken,
  mediaTokenValue,
  withMediaToken,
  loadManifestTree,
  getManifestFallbackByFolder,
  clearRememberedScope,
  pageScope,
  scopedPath,
} = mod;

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const check = (condition, label) => {
  if (!condition) failures.push(label);
};

/** A token in the worker's shape. The signature is never checked client-side;
 *  the claim is only read to choose which credential to present. */
function token(cohort, semester = null, typ = "guest") {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, typ, aid: "aid", exp: Date.now() + 3600_000, coh: cohort, sem: semester }),
  ).toString("base64url");
  return `${payload}.signature`;
}

const BATCH = "test-batch-62";
const guestDefault = token("default");
const guestBatch = token(BATCH);
let sessionBearer = "session-token";
setSessionBearerReader(() => sessionBearer);
adoptGuestCredential(guestDefault, Date.now() + 3600_000);

/* ── content headers: the session is not shadowed on the member's batch ── */
globalThis.location = { pathname: `/c/${BATCH}/qbank` };
eq(contentRequestHeaders(), { authorization: "Bearer session-token" }, "scoped member page presents the session, not the default guest credential");

globalThis.location = { pathname: "/c/default/qbank" };
eq(contentRequestHeaders(), { authorization: `Bearer ${"session-token"}` }, "signed in, the session presents itself even where the guest claim covers");

globalThis.location = { pathname: "/qbank" };
eq(contentRequestHeaders(), { authorization: `Bearer ${"session-token"}` }, "signed in on an unscoped page, the session still presents itself");

globalThis.location = { pathname: `/c/${BATCH}/qbank` };
sessionBearer = null;
eq(contentRequestHeaders(), { "x-osler-guest": guestDefault }, "with no session the guest credential is still the only one to present");
sessionBearer = "session-token";

adoptGuestCredential(guestBatch, Date.now() + 3600_000);
eq(contentRequestHeaders(), { authorization: `Bearer ${"session-token"}` }, "a covering guest credential does not shadow the signed-in session");

// Keep the adopted credential itself for the expectation below: token()
// stamps exp from Date.now(), so minting a second look-alike for the
// comparison races the clock — cross a millisecond boundary between the
// two mints and the payloads differ by exactly 1ms of exp, which flaked
// this assertion. The header must present the adopted credential, not a
// freshly minted twin.
const guestSem7 = token(BATCH, "sem-7");
adoptGuestCredential(guestSem7, Date.now() + 3600_000);
globalThis.location = { pathname: `/c/${BATCH}/s/sem-8/qbank` };
eq(contentRequestHeaders(), { authorization: "Bearer session-token" }, "a guest credential for another semester does not shadow the session");
globalThis.location = { pathname: `/c/${BATCH}/s/sem-7/qbank` };
eq(contentRequestHeaders(), { authorization: `Bearer ${"session-token"}` }, "a covering semester guest credential does not shadow the session");

/* ── URL credentials: a mismatched claim is never attached ── */
adoptGuestCredential(guestDefault, Date.now() + 3600_000);
globalThis.location = { pathname: `/c/${BATCH}/qbank` };
const scopedUrl = withGuestCredential(`${API}/c/${BATCH}/v1/content/qbank/pack/questions.json?g=${guestDefault}`);
check(!scopedUrl.includes("g="), `a default guest credential is stripped from a ${BATCH} URL, got ${scopedUrl}`);
const defaultUrl = withGuestCredential(`${API}/c/default/v1/content/qbank/pack/questions.json`);
check(!defaultUrl.includes("g="), "signed in, no guest credential rides a content URL");
sessionBearer = null;
const guestUrl = withGuestCredential(`${API}/c/default/v1/content/qbank/pack/questions.json`);
check(guestUrl.includes(`g=${guestDefault}`), "signed out, a covering guest credential still rides its URL");
sessionBearer = "session-token";

/* ── media token: minted through the scope, from the session ── */
const mintCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  mintCalls.push({ url: String(url), headers: opts.headers ?? {} });
  const scope = /\/c\/([^/]+)/.exec(String(url));
  return {
    ok: true,
    status: 200,
    json: async () => ({ token: token(scope ? scope[1] : "default", null, "media"), expiresAt: Date.now() + 900_000 }),
  };
};
globalThis.location = { pathname: `/c/${BATCH}/qbank` };
const minted = await ensureMediaToken(true);
eq(mintCalls.length, 1, "one media mint");
eq(mintCalls[0].url, `${API}/c/${BATCH}/v1/media/token`, "the media mint goes through the page scope");
eq(mintCalls[0].headers, { authorization: "Bearer session-token" }, "the media mint presents the session when the guest credential is for another batch");
check(withMediaToken(`${API}/c/${BATCH}/v1/content/qbank/pack/img.png`).includes(`m=${minted}`), "the scoped media token rides the scoped URL");

globalThis.location = { pathname: "/c/default/qbank" };
eq(mediaTokenValue(), null, "a cached media token for another batch is not offered on the default page");
const defaultMediaUrl = withMediaToken(`${API}/c/default/v1/content/qbank/pack/img.png`);
check(!defaultMediaUrl.includes(`m=${minted}`), "a media token for another batch never rides a default URL");
check(!defaultMediaUrl.includes("g="), "signed in, the default page does not fall back to a guest credential");

/* ── manifest fallback: scoped 404/failure is not the bundled demo ── */
const demoItems = [{ uid: "demo-pack", title: "Demo", path: "demo/", type: "quiz", files: ["questions.json"], items: [] }];
let manifestStatus = 404;
globalThis.fetch = async (url, opts = {}) => {
  const href = String(url);
  if (href.includes("/v1/media/token")) {
    const scope = /\/c\/([^/]+)/.exec(href);
    return {
      ok: true,
      status: 200,
      json: async () => ({ token: token(scope ? scope[1] : "default", null, "media"), expiresAt: Date.now() + 900_000 }),
    };
  }
  if (href.includes("/v1/content-manifests/")) {
    return {
      ok: manifestStatus === 200,
      status: manifestStatus,
      json: async () => ({ items: [] }),
    };
  }
  if (href.startsWith("/osler-content/")) {
    return { ok: true, status: 200, json: async () => ({ items: demoItems }) };
  }
  throw new Error(`unexpected fetch ${href}`);
};

globalThis.location = { pathname: `/c/${BATCH}/qbank` };
manifestStatus = 404;
eq(await loadManifestTree("qbank"), [], "a scoped manifest 404 is an empty not-published tree, not the bundled demo");
eq(getManifestFallbackByFolder("qbank"), null, "a scoped manifest 404 records no stale fallback");

manifestStatus = 500;
let scopedFailure = null;
try {
  await loadManifestTree("library");
} catch (error) {
  scopedFailure = error;
}
check(scopedFailure?.status === 500, `a scoped manifest failure is an error with its status, got ${scopedFailure}`);

// The remembered selector keeps an unscoped internal link in scope:
// navigating from the scoped home to /qbank still fetches that batch.
globalThis.location = { pathname: "/qbank" };
eq(pageScope(), { cohortId: BATCH, semesterId: null }, "remembered scope survives an unscoped internal link");
eq(scopedPath("/v1/search?q=x"), `/c/${BATCH}/v1/search?q=x`, "API paths stay scoped after internal navigation");
clearRememberedScope();
manifestStatus = 404;
eq(await loadManifestTree("videos"), demoItems, "an unscoped manifest 404 still serves the bundled tree by design");
eq(getManifestFallbackByFolder("videos"), null, "an unscoped 404 records no stale fallback");

if (failures.length) {
  console.error(`test:cohort-identity - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:cohort-identity - ok");
console.log(`  ${CLAIM}`);
process.exit(0);
