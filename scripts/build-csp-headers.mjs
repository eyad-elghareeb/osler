#!/usr/bin/env node
/**
 * Generate the Content-Security-Policy blocks in public/_headers.
 *
 * Why generated rather than hand-written: two of the hosts the app needs are
 * per-instance (`cloud.apiUrl` for the Worker, and an optional Invidious host
 * for video), and a static header cannot know them. Hand-editing the header per
 * deployment is how a self-hosted instance ends up with a wildcard, so the
 * policy is derived from `public/osler.config.json` plus the build environment
 * and written between markers in public/_headers.
 *
 * The rule the policy follows, from the outside in:
 *   - `script-src` carries NO 'unsafe-eval'. Mermaid, the only thing that
 *     needed it, now runs in public/mermaid-frame.html behind an opaque-origin
 *     sandbox with its own scoped block (below), so the app itself has no
 *     string-to-code gadget. 'wasm-unsafe-eval' is present for exactly
 *     one consumer: the official scientific-calculator plugin compiles
 *     its same-origin emulator core (/assets/calculator/*.wasm, fetched
 *     from 'self' only — the keyword admits no remote code and no
 *     string-to-code path). The search kernel stays Worker-side.
 *   - `script-src` keeps 'unsafe-inline'. Next inlines its RSC flight payload
 *     per route, so the hashes are not build-stable and a static _headers file
 *     cannot carry them; a nonce needs a server, and this is a static export.
 *   - `connect-src`, `frame-src` and `media-src` name hosts, never `https:`.
 *   - `img-src` names hosts too, EXCEPT when the instance has not declared its
 *     content image hosts: authored question images may live on any host
 *     (richtext.ts passes absolute URLs through), so an unconfigured instance
 *     keeps `https:` for images only. Set `content.imageHosts` in
 *     osler.config.json to close that.
 *
 * Run: node scripts/build-csp-headers.mjs [--check]
 *   --check  exit non-zero when public/_headers differs from what would be
 *            written (used by the prebuild test).
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const headersPath = join(root, "public/_headers");
const configPath = join(root, "public/osler.config.json");

export const BEGIN_MARKER = "# >>> csp:generated — written by scripts/build-csp-headers.mjs, do not hand-edit";
export const END_MARKER = "# <<< csp:generated";

/** An https origin, or null. Anything else (http, a path, garbage) is dropped
 *  rather than pasted into a policy: a malformed source is silently ignored by
 *  the browser, which would leave the app broken in a way nothing reports. */
export function safeOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "wss:") return null;
    return url.origin === "null" ? null : url.origin;
  } catch {
    return null;
  }
}

/** The app's own policy, as a single header value. Pure: the tests call it. */
export function buildCspPolicy({ apiUrl = "", invidiousHost = "", imageHosts = [] } = {}) {
  const api = safeOrigin(apiUrl);
  // No configured Worker: a deployment that enables the cloud at RUNTIME (the
  // served osler.config.json is editable after deploy) would otherwise be
  // blocked by a policy baked at build time. The wildcard is the fallback for
  // exactly that state, and it is the only place a wildcard is allowed.
  const workerConnect = api ? [api, api.replace(/^https:/, "wss:")] : ["https://*.workers.dev", "wss://*.workers.dev"];
  const workerAssets = api ? [api] : ["https://*.workers.dev"];

  const declaredImages = (Array.isArray(imageHosts) ? imageHosts : []).map(safeOrigin).filter(Boolean);
  const img = ["'self'", "data:", "blob:", "https://i.ytimg.com", ...workerAssets, ...declaredImages];
  if (!declaredImages.length) img.push("https:");

  const invidious = safeOrigin(invidiousHost);
  const frame = [
    "'self'",
    "blob:",
    "https://www.youtube.com",
    "https://www.youtube-nocookie.com",
    "https://challenges.cloudflare.com",
    // Published Notion pages embedded as Library articles (official
    // Notion plugin, off by default). Embed URLs only; the student's
    // own workspace subdomain.
    "https://*.notion.site",
    // Official NumWorks simulator embed (graphing-calculator plugin,
    // off by default). Frame only: its companion embed.js is never
    // loaded in the Osler page, so script-src stays closed to it.
    "https://www.numworks.com",
    ...(invidious ? [invidious] : []),
  ];

  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://challenges.cloudflare.com https://www.youtube.com",
    "style-src 'self' 'unsafe-inline' blob:",
    `img-src ${img.join(" ")}`,
    "font-src 'self' data: blob:",
    `connect-src 'self' blob: ${[
      ...workerConnect,
      "https://generativelanguage.googleapis.com",
      "wss://generativelanguage.googleapis.com",
      "https://challenges.cloudflare.com",
      "https://0.peerjs.com",
      "wss://0.peerjs.com",
      "wss://broker.emqx.io:8084",
      // AnkiConnect on the student's own device (official Anki plugin).
      // Exactly this loopback origin+port — no other local service.
      "http://127.0.0.1:8765",
      // Google Translate plugin (off by default): the selection is sent
      // only on an explicit, confirmed menu tap.
      "https://translate.googleapis.com",
      // Voice-dictation plugin (off by default): the tinyASR speech
      // model downloads once from the project site, then is cached;
      // recognition itself is on-device.
      "https://dkaraush.github.io",
    ].join(" ")}`,
    `media-src 'self' blob: ${workerAssets.join(" ")}`,
    `frame-src ${frame.join(" ")}`,
    // The dictation engine runs its recognition worker from a Blob URL
    // (created only after install + microphone tap); no remote worker
    // script is ever loaded.
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

/** The sandboxed diagram frame's own policy: the one document allowed to eval,
 *  with no network, no storage and no way to be framed by anyone else. */
export const MERMAID_FRAME_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const EXPLAINER = `# ── Content-Security-Policy (generated; see scripts/build-csp-headers.mjs) ──
#
# Why the allowances are what they are:
#  · script-src has NO 'unsafe-eval'. 'wasm-unsafe-eval' is there for the
#    official scientific calculator's emulator core and the voice-
#    dictation plugin's tinyASR core; the keyword is not
#    origin-scoped, but it enables no eval or remote JS. The search
#    kernel runs in the Worker and the PDF reader is pdf.js. Nothing in src/ builds a function from a
#    string; several dependencies ship the Function("return this") globalThis
#    fallback (mermaid, epubjs, pdfjs-dist, jspdf, recharts, milkdown), which
#    short-circuits on self in a browser and never calls the constructor.
#    Mermaid renders inside /mermaid-frame.html, whose own block below allows
#    eval — defence in depth, and measured: the e2e renders with that allowance
#    removed too.
#  · script-src KEEPS 'unsafe-inline'. This is a static export: Next inlines its
#    RSC flight payload per route, so the hashes change with the content of a
#    page and a static _headers file cannot carry them. A nonce would need a
#    server. This is a known, deliberate limitation — not an oversight.
#  · connect-src / frame-src / media-src name hosts. The Worker origin comes
#    from cloud.apiUrl; when that is empty the policy falls back to
#    *.workers.dev so a deployment that enables the cloud at runtime still
#    works. Set cloud.apiUrl and rebuild to pin the exact host.
#  · img-src names hosts too, but keeps \`https:\` when the instance has not
#    declared content image hosts: authored question images may live anywhere
#    (richtext.ts passes absolute URLs through untouched). Set
#    content.imageHosts in osler.config.json to close it.
#  · object-src 'none', base-uri 'self', form-action 'self', frame-ancestors
#    'none' are the rest of the baseline and none of them cost a feature.
`;

export function renderGeneratedBlocks({ apiUrl, invidiousHost, imageHosts }) {
  const policy = buildCspPolicy({ apiUrl, invidiousHost, imageHosts });
  return `${BEGIN_MARKER}
${EXPLAINER}/*
  Content-Security-Policy: ${policy}

# The diagram frame is the ONE document allowed to eval, and it is an opaque
# origin with no network (connect-src 'none'), so the eval buys an attacker
# nothing it can use: no storage to read, no socket to exfiltrate over.
#
# X-Frame-Options: the /* block sends DENY, which would refuse the very frame
# this feature depends on; SAMEORIGIN still refuses every other site.
# The detaches are load-bearing: Cloudflare joins a header set by two
# matching blocks with a comma, so without them this document would ship
# the app CSP and the frame CSP as one joined value (the intersection,
# frame-ancestors 'none' included) and "DENY, SAMEORIGIN" as its
# X-Frame-Options. Detach-then-set is the only override _headers has.
/mermaid-frame.html
  ! Content-Security-Policy
  Content-Security-Policy: ${MERMAID_FRAME_POLICY}
  ! X-Frame-Options
  X-Frame-Options: SAMEORIGIN

# The frame's assets load from an opaque origin (sandbox without
# allow-same-origin), and the /* block sends Cross-Origin-Resource-Policy:
# same-origin — which the browser applies to that opaque origin and refuses with
# ERR_BLOCKED_BY_RESPONSE.NotSameOrigin, so the engine never loads and the
# preview silently renders nothing. These are public vendor files; the frame
# needs to be able to read them. Their filenames are unhashed, so the cache
# is a day fresh plus a week of stale-while-revalidate (a replaced vendor
# build at the same URL must not hide for a week), and the detach removes
# the /* default Cache-Control instead of joining with it.
/vendor/*
  ! Cross-Origin-Resource-Policy
  Cross-Origin-Resource-Policy: cross-origin
  ! Cache-Control
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800
# Drawing-editor fonts (public/excalidraw-assets, copied at build time
# from the pinned @excalidraw/excalidraw package). Same-origin only —
# font-src already allows 'self'; this block is cache policy, matching
# /vendor/*: unhashed filenames, a day fresh plus stale-while-revalidate.
# The detach removes the /* default Cache-Control instead of joining it.
/excalidraw-assets/*
  ! Cache-Control
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800
${END_MARKER}`;
}

/** Replace the marked region of an existing _headers, or append it. */
export function applyBlocks(headersText, blocks) {
  const begin = headersText.indexOf(BEGIN_MARKER);
  const end = headersText.indexOf(END_MARKER);
  if (begin !== -1 && end !== -1 && end > begin) {
    return headersText.slice(0, begin) + blocks + headersText.slice(end + END_MARKER.length);
  }
  const trimmed = headersText.replace(/\s*$/, "\n");
  return `${trimmed}\n${blocks}\n`;
}

function readConfig() {
  if (!existsSync(configPath)) return {};
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    console.error(`build-csp-headers: public/osler.config.json is not valid JSON (${error.message})`);
    process.exit(1);
  }
}

function main() {
  const config = readConfig();
  const blocks = renderGeneratedBlocks({
    apiUrl: config?.cloud?.apiUrl ?? "",
    invidiousHost: process.env.NEXT_PUBLIC_INVIDIOUS_HOST ?? "",
    imageHosts: config?.cloud?.imageHosts ?? config?.content?.imageHosts ?? [],
  });
  const before = readFileSync(headersPath, "utf8");
  const after = applyBlocks(before, blocks);
  if (process.argv.includes("--check")) {
    if (after.trim() !== before.trim()) {
      console.error("build-csp-headers: public/_headers is out of date — run `node scripts/build-csp-headers.mjs`");
      process.exit(1);
    }
    console.log("build-csp-headers: public/_headers is current");
    return;
  }
  if (after !== before) writeFileSync(headersPath, after);
  console.log("build-csp-headers: wrote the CSP blocks into public/_headers");
}

if (process.argv[1] && process.argv[1].endsWith("build-csp-headers.mjs")) main();
