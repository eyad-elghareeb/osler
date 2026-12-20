/**
 * Offline bundle round-trip agreement (client bundle.ts <-> worker import/export).
 *
 * The Studio and the worker are separate deployables with no shared build,
 * so the bundle envelope, the size caps, and the per-item limits live in two
 * places and can drift — which is exactly how a bundle exported by the Studio
 * ends up refused by the import route (or vice versa: silently truncated).
 *
 * This runs the CLIENT logic for real (compiled by esbuild) and asserts the
 * WORKER's numbers textually, because the worker's modules live under a
 * Workers pool this script cannot import.
 *
 * Usage: node scripts/audit-bundle-roundtrip.mjs   (exit 1 on failure)
 */

import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { readWorkerSources } from "./worker-sources.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT = join(ROOT, "src/components/osler/admin/content-studio/bundle.ts");
const TOOLS = join(ROOT, "cloudflare/worker/src/mcp/tools.ts");
const ROUTES = join(ROOT, "cloudflare/worker/src/index.ts");
const R2KEYS = join(ROOT, "cloudflare/worker/src/r2-keys.ts");

const failures = [];
const fail = (m) => failures.push(m);

// ── Load the client module for real ─────────────────────────────────────────
const out = await build({
  entryPoints: [CLIENT],
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  target: "es2022",
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);

// ── 1. Round-trip self-test: build -> JSON -> parse ─────────────────────────
const sources = [
  { id: "11111111-1111-4111-8111-111111111111", contentType: "quiz", title: "Pack A", language: "en", targetPath: "cardio/a", publishedKey: "content-files/qbank/cardio/a/questions.json", status: "published", updatedAt: 123, body: '{"questions":[]}' },
  { id: "22222222-2222-4222-8222-222222222222", contentType: "library", title: "Pack B", language: "ar", targetPath: null, publishedKey: null, status: "draft", updatedAt: 456, body: "# hello" },
];
const bundle = mod.buildBundle(sources);
const reparsed = mod.parseBundleFile(JSON.stringify(bundle));
if (reparsed.packs.length !== 2) fail(`round-trip lost packs (got ${reparsed.packs.length})`);
for (const [i, p] of reparsed.packs.entries()) {
  for (const k of ["id", "contentType", "title", "language", "body"]) {
    if (p[k] !== sources[i][k]) fail(`round-trip pack ${i} field ${k} changed (${JSON.stringify(p[k])})`);
  }
  if (p.updatedAt !== sources[i].updatedAt) fail(`round-trip pack ${i} lost its updatedAt token`);
}

// ── 2. Every parse error code fires ─────────────────────────────────────────
const cases = [
  ["notBundle", "definitely not json{{{"],
  ["notBundle", JSON.stringify({ format: "something-else", version: 1, packs: [] })],
  ["badVersion", JSON.stringify({ format: "osler-content-bundle", version: 999, packs: [] })],
  ["empty", JSON.stringify({ format: "osler-content-bundle", version: 1, packs: [] })],
  ["brokenEntry", JSON.stringify({ format: "osler-content-bundle", version: 1, packs: [42] })],
  ["noBody", JSON.stringify({ format: "osler-content-bundle", version: 1, packs: [{ id: "x", title: "T" }] })],
  ["tooLarge", JSON.stringify({ format: "osler-content-bundle", version: 1, packs: [{ id: "x", title: "T", body: "y".repeat(mod.BUNDLE_MAX_BODY_BYTES + 1) }] })],
  ["tooManyAssets", JSON.stringify({ format: "osler-content-bundle", version: 1, packs: [{ id: "x", title: "T", body: "b", assets: Array.from({ length: mod.BUNDLE_MAX_ASSETS + 1 }, (_, j) => ({ path: `images/${j}.png`, dataUri: "data:,x" })) }] })],
];
for (const [want, text] of cases) {
  try {
    mod.parseBundleFile(text);
    fail(`parse case ${want} did not throw`);
  } catch (e) {
    if (e?.code !== want) fail(`parse case ${want} threw code ${e?.code ?? e}`);
  }
}
// tooMany needs 201 packs — build it programmatically, not inline.
try {
  mod.parseBundleFile(JSON.stringify({ format: "osler-content-bundle", version: 1, packs: Array.from({ length: mod.BUNDLE_MAX_PACKS + 1 }, () => ({ id: "x", title: "T", body: "b" })) }));
  fail("parse case tooMany did not throw");
} catch (e) {
  if (e?.code !== "tooMany") fail(`parse case tooMany threw code ${e?.code ?? e}`);
}

// ── 3. Cap parity: client numbers must equal the worker's ───────────────────
const num = (src, re, what) => {
  const m = src.match(re);
  if (!m) {
    fail(`${what} not found`);
    return NaN;
  }
  return Number(m[1].replace(/_/g, ""));
};
const toolsSrc = readFileSync(TOOLS, "utf8");
const routesSrc = readWorkerSources(join(ROOT, "cloudflare/worker/src"));
const r2keysSrc = readFileSync(R2KEYS, "utf8");

if (mod.BUNDLE_MAX_BODY_BYTES !== 2_000_000) fail(`client body cap is ${mod.BUNDLE_MAX_BODY_BYTES}, expected 2000000`);
if (num(r2keysSrc, /MAX_DRAFT_BODY_BYTES\s*=\s*([\d_]+)/, "worker MAX_DRAFT_BODY_BYTES") !== mod.BUNDLE_MAX_BODY_BYTES) {
  fail("worker draft cap disagrees with the client body cap");
}
if (mod.BUNDLE_MAX_ASSETS !== num(r2keysSrc, /ROUNDTRIP_MAX_ASSETS\s*=\s*(\d+)/, "worker ROUNDTRIP_MAX_ASSETS")) {
  fail("client asset cap disagrees with the worker's");
}
for (const [file, src, label] of [["tools.ts", toolsSrc, "MCP import"], ["index.ts", routesSrc, "HTTP import"]]) {
  if (!/packs must be an array of 1-10/.test(src)) fail(`${label} lost the 10-per-call cap (${file})`);
}
if (!/12_000_000/.test(routesSrc)) fail("HTTP import lost the 12MB request cap");

// ── 4. Contract anchors: the fields + tokens both sides rely on ─────────────
const contractMust = [
  [/expectedUpdatedAt/, "the stale-write token vanished from the worker"],
  [/publishedKey must start with 'content-files\/'/, "the publishedKey keyspace guard moved"],
  [/No pack publishes to/, "the unknown-key refusal moved"],
  [/differs from this pack/, "the bundle-target mismatch guard moved"],
  [/At most \$\{ROUNDTRIP_MAX_ASSETS\} assets per pack/, "the asset overflow note moved"],
  [/\?slot=/, "the draft-slot read override moved"],
];
for (const [re, msg] of contractMust) {
  if (!re.test(toolsSrc) && !re.test(routesSrc)) fail(msg);
}

if (failures.length) {
  console.error("audit:bundle-roundtrip - FAILED\n");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - bundle envelope, caps, and error codes agree (client <-> worker)");
