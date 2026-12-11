/**
 * Compare the theme palettes in public/osler.config.json (what the app
 * ACTUALLY renders — loadConfig merges it over DEFAULT_CONFIG) against the
 * DEFAULT_CONFIG palettes in src/lib/osler/config.ts (the fallback).
 *
 * Run: node scripts/diff-config-themes.mjs
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const cfgSrc = readFileSync(join(root, "src/lib/osler/config.ts"), "utf8");
const pub = JSON.parse(readFileSync(join(root, "public/osler.config.json"), "utf8"));

/* palettes out of DEFAULT_CONFIG.themes.custom */
const defs = new Map();
{
  const block = cfgSrc.slice(cfgSrc.indexOf("custom: ["));
  const re = /\{\s*\n\s*id:\s*"([^"]+)",[\s\S]*?variant:\s*"(dark|light)",([\s\S]*?)\n\s*\},/g;
  let m;
  while ((m = re.exec(block))) {
    const t = { id: m[1], variant: m[2] };
    for (const line of m[3].split("\n")) {
      const mm = line.match(/^\s*([a-zA-Z]+):\s*"(oklch\([^"]+\)|#[0-9a-fA-F]+)",/);
      if (mm) t[mm[1]] = mm[2];
    }
    defs.set(t.id, t);
  }
}

const live = new Map((pub.themes?.custom ?? []).map((t) => [t.id, t]));
const keys = new Set();
for (const t of [...defs.values(), ...live.values()]) for (const k of Object.keys(t)) keys.add(k);

console.log(`public/osler.config.json  : ${live.size} palettes`);
console.log(`DEFAULT_CONFIG           : ${defs.size} palettes`);
console.log(`themes.default           : ${JSON.stringify(pub.themes?.default)}`);
console.log("");

let diffs = 0;
for (const id of new Set([...defs.keys(), ...live.keys()])) {
  const d = defs.get(id);
  const l = live.get(id);
  if (!d) { console.log(`  ${id.padEnd(22)} ONLY in public config (not in DEFAULT_CONFIG)`); diffs++; continue; }
  if (!l) { console.log(`  ${id.padEnd(22)} ONLY in DEFAULT_CONFIG (not in public config)`); diffs++; continue; }
  const rows = [];
  for (const k of keys) {
    if (k === "id" || k === "name" || k === "variant") continue;
    if (d[k] !== l[k]) rows.push(`      ${k.padEnd(20)} public=${String(l[k]).padEnd(24)} default=${String(d[k])}`);
  }
  if (rows.length) {
    console.log(`  ${id.padEnd(22)} ${rows.length} value(s) differ`);
    rows.forEach((r) => console.log(r));
    diffs += rows.length;
  }
}
console.log(diffs ? `\n${diffs} difference(s)` : "\npublic config and DEFAULT_CONFIG agree on every palette value");
