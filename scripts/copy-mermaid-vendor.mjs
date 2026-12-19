#!/usr/bin/env node
/**
 * Copy the Mermaid browser bundle into public/vendor/.
 *
 * Mermaid moved out of the app bundle and into a sandboxed iframe
 * (public/mermaid-frame.html), which loads it as a plain <script>. That needs
 * the UMD build on disk under a stable URL, and the file is 5.7 MB — too big to
 * commit, so it is copied out of node_modules at build time instead.
 *
 * `prebuild` runs this (npm runs `prebuild` before `build`), and `build` calls
 * it first as well so a direct `next build` is not left without the asset.
 * public/vendor/mermaid.min.js is gitignored for that reason.
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "node_modules/mermaid/dist/mermaid.min.js");
const targetDir = join(root, "public/vendor");
const target = join(targetDir, "mermaid.min.js");

if (!existsSync(source)) {
  console.error(
    "copy-mermaid-vendor: node_modules/mermaid/dist/mermaid.min.js is missing.\n" +
      "Run `npm ci` first — the diagram frame loads this file at runtime.",
  );
  process.exit(1);
}
mkdirSync(targetDir, { recursive: true });
copyFileSync(source, target);
const bytes = statSync(target).size;
if (bytes < 1_000_000) {
  // A truncated or placeholder bundle would fail at runtime as a frame that
  // never answers, which reads as "the editor is broken" rather than a build
  // problem. Fail here instead.
  console.error(`copy-mermaid-vendor: copied file is only ${bytes} bytes — that is not the mermaid bundle`);
  process.exit(1);
}
console.log(`copy-mermaid-vendor: public/vendor/mermaid.min.js (${(bytes / 1_048_576).toFixed(1)} MB)`);
