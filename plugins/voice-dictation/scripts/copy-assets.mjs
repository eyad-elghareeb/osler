#!/usr/bin/env node
/**
 * Copy the dictation runtime assets into public/assets/voice-dictation/.
 *
 * The source of truth lives in this plugin folder
 * (plugins/voice-dictation/assets/); Next only serves static files from
 * public/, so the build copies them there, gitignored, exactly like the
 * Excalidraw fonts. The engine fetches them same-origin from
 * /assets/voice-dictation/ at first use.
 */
// CLAIM: source: plugins/voice-dictation/assets/{mic-worklet.js,tinyasr.wasm,tinyasr-relaxed.wasm} copied byte-for-byte to public/assets/voice-dictation/
const CLAIM = "source: plugins/voice-dictation/assets/{mic-worklet.js,tinyasr.wasm,tinyasr-relaxed.wasm} copied byte-for-byte to public/assets/voice-dictation/";
void CLAIM;
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const source = join(root, "plugins/voice-dictation/assets");
const target = join(root, "public/assets/voice-dictation");
const FILES = ["mic-worklet.js", "tinyasr.wasm", "tinyasr-relaxed.wasm"];

mkdirSync(target, { recursive: true });
let bytes = 0;
for (const file of FILES) {
  const from = join(source, file);
  if (!existsSync(from) || statSync(from).size === 0) {
    console.error(`voice-dictation copy-assets: ${from} is missing or empty.`);
    process.exit(1);
  }
  copyFileSync(from, join(target, file));
  bytes += statSync(from).size;
}
console.log(`voice-dictation copy-assets: public/assets/voice-dictation (${FILES.length} files, ${(bytes / 1024).toFixed(0)} KB)`);
