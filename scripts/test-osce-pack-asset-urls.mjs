/**
 * Regression test: a pack opened by ?uid= must resolve its images under that
 * pack's own folder.
 *
 * The OSCE station view builds a pack node for the deep-linked pack, and that
 * node's `path` is what resolveContentAsset() prepends to every bare image
 * filename. A node built with an empty path turned
 *   /v1/content/osce/ent/ear/01-visual-diagnosis/images/microtia.jpg
 * into
 *   /v1/content/osce/images/microtia.jpg
 * which 404s — 213 image references across 39 packs.
 *
 * Two checks:
 *   1. loadPackByUid() hands back the manifest node, and that node's path
 *      resolves a bare filename under the pack folder. This fails if the
 *      loader stops returning the node.
 *   2. osce-studio.tsx opens the deep-linked pack through loadPackByUid() and
 *      no longer synthesises a pack node with an empty path. This fails on the
 *      code that shipped the bug.
 *
 * Run: npm run test:osce-assets
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".osce-assets-build";
await esbuild.build({
  entryPoints: ["src/lib/osler/content.ts", "src/lib/osler/richtext.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  outdir: BUILD_DIR,
  logLevel: "silent",
});
const C = require(path.resolve(BUILD_DIR, "content.js"));
const R = require(path.resolve(BUILD_DIR, "richtext.js"));

const fails = [];
const log = (ok, m) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${m}`);
  if (!ok) fails.push(m);
};

/* ── Fixture: one pack under ent/ear/, served by a stubbed fetch ─────────── */

const BASE = "https://content.test";
process.env.NEXT_PUBLIC_CLOUD_API_URL = BASE;
const PACK_PATH = "ent/ear/01-visual-diagnosis/";
const PACK_UID = "osce-ent-ear-01-visual-diagnosis";
const IMAGE = "microtia.jpg";

const manifest = {
  type: "osce",
  items: [
    {
      uid: PACK_UID,
      title: "Visual diagnosis",
      type: "osce",
      path: PACK_PATH,
      files: ["stations.json"],
      items: [],
    },
  ],
};
const stationsFile = {
  stations: [
    {
      id: "s1",
      title: "A child with a small ear",
      dataPresented: { images: [{ src: IMAGE, alt: "Microtia" }] },
    },
  ],
};

const json = (body) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const requested = [];
globalThis.fetch = async (url) => {
  const u = String(url);
  requested.push(u);
  if (u.includes("/v1/content-manifests/osce/manifest.json")) return json(manifest);
  if (u.includes(`/v1/content/osce/${PACK_PATH}stations.json`)) return json(stationsFile);
  return new Response("not found", { status: 404 });
};

/* ── 1. The loader keeps the node, and the node's path reaches the URL ──── */

let pack = null;
try {
  pack = await C.loadPackByUid(PACK_UID, "osce");
} catch (err) {
  log(false, `loadPackByUid() failed: ${err?.message ?? err}`);
}
log(pack?.node?.path === PACK_PATH, `loadPackByUid returns the manifest node (path "${pack?.node?.path}")`);
log(pack?.content?.type === "osce", `the pack body still comes back (type "${pack?.content?.type}")`);

const image = pack?.content?.stations?.[0]?.dataPresented?.images?.[0];
log(image?.src === IMAGE, "the station image reference survives the load");

const resolved = R.resolveContentAsset(image?.src ?? "", "osce", pack?.node?.path ?? "");
const expected = `${BASE}/v1/content/osce/${PACK_PATH}images/${IMAGE}`;
log(resolved === expected, `image resolves under the pack folder (${resolved})`);
log(!resolved.includes("/v1/content/osce/images/"), "the pack path is not dropped from the asset URL");

// The shape that shipped: an empty pack path collapses the folder.
const broken = R.resolveContentAsset(IMAGE, "osce", "");
log(
  broken === `${BASE}/v1/content/osce/images/${IMAGE}`,
  `an empty pack path still produces the broken URL (${broken}) — this is what the studio used to pass`,
);

/* ── 2. The studio takes the path from the loader, not from a literal ───── */

const studio = fs.readFileSync("src/components/osler/osce-studio/index.tsx", "utf8");
log(/loadPackByUid\(\s*uid/.test(studio), "osce-studio opens the deep-linked pack through loadPackByUid()");
log(
  !/nodeFromPack\(\s*\{[^}]*\bpath:\s*["'`]{2}/.test(studio),
  "osce-studio does not build a pack node with an empty path",
);

/* ── 3. The browse flow: hub card -> station view ────────────────────────
 *
 * The hub paints its cards from the manifest tree (loadCategoryTree +
 * flattenTree) and selectPack() opens one of those nodes. Nothing in that
 * flow goes through loadPackByUid(), so the pack folder has to come from the
 * node the card carries. The station view used to read it from activeItem,
 * which is empty on the browse path, so every station image 404'd as
 * /v1/content/osce/images/<file>.
 */

let tree = null;
try {
  tree = await C.loadCategoryTree("osce");
} catch (err) {
  log(false, `loadCategoryTree() failed: ${err?.message ?? err}`);
}
const cards = tree ? C.flattenTree(tree).filter((n) => n.type === "osce") : [];
const card = cards.find((n) => n.uid === PACK_UID) ?? cards[0];
log(card?.uid === PACK_UID, `the hub's card list contains the pack (${card?.uid})`);
log(card?.path === PACK_PATH, `the card carries the pack folder (path "${card?.path}")`);

const browseResolved = R.resolveContentAsset(IMAGE, "osce", card?.path ?? "");
log(browseResolved === expected, `browse flow: image resolves under the pack folder (${browseResolved})`);
log(
  !browseResolved.includes("/v1/content/osce/images/"),
  "browse flow: the pack path is not dropped from the asset URL",
);

log(
  /setBrowsedPackPath\(\s*pack\.node\.path\s*\)/.test(studio),
  "selectPack() remembers the browsed pack's folder",
);
log(
  /const activePackPath = activeItem\?\.path \|\| browsedPackPath/.test(studio),
  "the station view resolves images against the browsed pack's folder too",
);
log(
  !/const activePackPath = activeItem\?\.path \?\? ""/.test(studio),
  "the station view no longer falls back to an empty folder",
);

fs.rmSync(BUILD_DIR, { recursive: true, force: true });
console.log(`\n${fails.length === 0 ? "ALL CHECKS PASSED" : `${fails.length} FAILURE(S)`}`);
process.exit(fails.length === 0 ? 0 : 1);
