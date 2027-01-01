#!/usr/bin/env node
/**
 * Copy the Excalidraw canvas fonts into public/excalidraw-assets/fonts/.
 *
 * The editor package fetches its fonts from a CDN by default; offline
 * use and the CSP both forbid that. The surface sets
 * window.EXCALIDRAW_ASSET_PATH="/excalidraw-assets/" (same-origin
 * constant) before the lazy import, and the package loads
 * fonts/<Family>/… from there. Same pattern as copy-mermaid-vendor:
 * copied from node_modules at build time, gitignored, never committed.
 *
 * Xiaolai (the CJK handwritten fallback, ~13 MB of subsets) is
 * deliberately not copied: it would dwarf every other asset for a
 * fallback most students never hit, and CJK text falls back to the
 * system font instead. Everything else together is ~450 KB.
 */
const CLAIM = "source: node_modules/@excalidraw/excalidraw/dist/prod/fonts as installed, copied to public/excalidraw-assets/fonts minus Xiaolai";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const source = join(root, "node_modules/@excalidraw/excalidraw/dist/prod/fonts");
const target = join(root, "public/excalidraw-assets/fonts");
const SKIP = new Set(["Xiaolai"]);

if (!existsSync(source)) {
  console.error(
    "excalidraw copy-assets: node_modules/@excalidraw/excalidraw/dist/prod/fonts is missing.\n" +
      "Run `npm ci` first — the drawing editor loads these fonts at runtime.",
  );
  process.exit(1);
}

rmSync(join(root, "public/excalidraw-assets"), { recursive: true, force: true });
mkdirSync(target, { recursive: true });
let files = 0;
let bytes = 0;
for (const family of readdirSync(source)) {
  if (SKIP.has(family)) continue;
  cpSync(join(source, family), join(target, family), { recursive: true });
  for (const file of readdirSync(join(target, family))) {
    files += 1;
    bytes += statSync(join(target, family, file)).size;
  }
}
if (files < 10 || bytes < 100_000) {
  console.error(`excalidraw copy-assets: copied only ${files} files / ${bytes} bytes — that is not the font set`);
  process.exit(1);
}
console.log(`excalidraw copy-assets: public/excalidraw-assets/fonts (${files} files, ${(bytes / 1024).toFixed(0)} KB, Xiaolai skipped)`);
