#!/usr/bin/env node
/**
 * Regression test: an image-only folder must not reach the student as a pack.
 *
 * On TEST (2026-12-27) a rename had left orphan `images/` folders beside the
 * real ENT packs. The published qbank manifest listed 19 of them as leaf
 * packs with `files: []` and `questionCount: 0`; the hub rendered them, and
 * tapping one threw "No JSON data files" behind a toast blaming the
 * connection. The worker writers no longer emit such leaves, but a manifest
 * already published (or bundled) still carries them, so the client prunes
 * them on load: a leaf with no data files is not a pack, and a branch left
 * with nothing under it goes too. A branch that carries images AND real
 * packs (the library shape) stays.
 *
 * Run: npm run test:empty-pack-manifest
 *
 * CLAIM: runs: loadManifestTree and flattenTree from
 * src/lib/osler/content.ts, bundled and executed against a stubbed
 * manifest carrying image-only leaves.
 */
const CLAIM = "runs: loadManifestTree and flattenTree from src/lib/osler/content.ts, bundled and executed against a stubbed manifest carrying image-only leaves";
void CLAIM;
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".empty-pack-build";
await esbuild.build({
  entryPoints: ["src/lib/osler/content.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  outdir: BUILD_DIR,
  logLevel: "silent",
});
const C = require(path.resolve(BUILD_DIR, "content.js"));

const fails = [];
const log = (ok, m) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${m}`);
  if (!ok) fails.push(m);
};

const leaf = (path_, files, images = []) => ({
  uid: `quiz-${path_.replaceAll("/", "-")}`,
  title: path_,
  type: "quiz",
  path: path_,
  files,
  images,
  items: [],
  questionCount: files.length ? 2 : 0,
  itemCount: files.length ? 2 : 0,
});

const manifest = {
  type: "quiz",
  version: "1",
  items: [
    {
      uid: "quiz-ent",
      title: "ENT",
      type: "quiz",
      path: "ENT/",
      files: [],
      images: ["branch-fig.png"],
      items: [
        leaf("ENT/part-1/", ["passages.json"], ["fig1.png"]),
        leaf("ENT/wahba-part-1/", [], ["fig1.png"]),
      ],
    },
    {
      uid: "quiz-solo",
      title: "Solo",
      type: "quiz",
      path: "solo/",
      files: [],
      images: [],
      items: [leaf("solo/orphan/", [], ["fig1.png"])],
    },
  ],
};

process.env.NEXT_PUBLIC_CLOUD_API_URL = "https://content.test";
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes("/v1/content-manifests/qbank/manifest.json")) {
    return new Response(JSON.stringify(manifest), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
};

const tree = await C.loadManifestTree("qbank", { force: true });
const paths = [];
const walk = (nodes) => {
  for (const n of nodes) {
    paths.push(n.path);
    walk(n.items ?? []);
  }
};
walk(tree);

log(paths.includes("ENT/part-1/"), "the real pack stays");
log(!paths.includes("ENT/wahba-part-1/"), "the image-only leaf is pruned");
log(!paths.includes("solo/") && !paths.includes("solo/orphan/"), "a branch of only orphans is pruned");
const ent = tree.find((n) => n.path === "ENT/");
log(!!ent && ent.images.includes("branch-fig.png"), "a branch carrying images and packs stays intact");
log(
  C.flattenTree(tree).every((n) => (n.files ?? []).length > 0),
  "every leaf the hub can render has data files",
);

fs.rmSync(BUILD_DIR, { recursive: true, force: true });
if (fails.length) {
  console.error(`test:empty-pack-manifest FAILED (${fails.length})`);
  process.exit(1);
}
console.log("test:empty-pack-manifest ok: image-only leaves pruned, real packs and image branches kept");
