#!/usr/bin/env node
/**
 * Copy the calculator's runtime assets (body artwork + both WASM
 * cores) from plugins/calculator/assets/ into public/assets/calculator/.
 *
 * The source artifacts live in the plugin folder (Eyad's rule: every
 * plugin-specific thing stays in its folder); Next only serves
 * same-origin static files out of public/, so the build/dev chains
 * copy them there first — same pattern as copy-excalidraw-assets and
 * copy-mermaid-vendor. The copy is gitignored, never committed, and
 * the served URLs are unchanged: /assets/calculator/body-v6.svg and
 * the content-hashed /assets/calculator/fx991es-*-<sha256-12>.wasm
 * names (test:calculator pins the hashes against the source files).
 */
const CLAIM = "source: plugins/calculator/assets as committed, copied byte-for-byte to public/assets/calculator";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const source = join(root, "plugins/calculator/assets");
const target = join(root, "public/assets/calculator");

if (!existsSync(source)) {
  console.error(
    "copy-assets (calculator): plugins/calculator/assets is missing.\n" +
      "The calculator page/widget load the body artwork and WASM cores from there.",
  );
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
let files = 0;
let bytes = 0;
for (const name of readdirSync(source)) {
  cpSync(join(source, name), join(target, name));
  files += 1;
  bytes += statSync(join(target, name)).size;
}
if (files < 3 || bytes < 100_000) {
  console.error(`copy-assets (calculator): copied only ${files} files / ${bytes} bytes — that is not the asset set`);
  process.exit(1);
}
console.log(`copy-assets (calculator): public/assets/calculator (${files} files, ${(bytes / 1024).toFixed(0)} KB)`);
