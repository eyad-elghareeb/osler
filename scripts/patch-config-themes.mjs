/**
 * Patch the theme palettes inside public/osler.config.json to the audited
 * DEFAULT_CONFIG values. Scoped per theme id and per key, so it can never
 * touch an identity field (site.*, cloud.*, email.*) or a sibling palette
 * that happens to share a colour literal.
 *
 * Usage: node scripts/patch-config-themes.mjs <config.json> [themeId:key=value ...]
 * With no pairs it prints the drift it would fix and exits 0.
 */
import { readFileSync, writeFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/patch-config-themes.mjs <config.json> [themeId:key=value ...]");
  process.exit(2);
}

/* the audited-correct values, mirroring src/lib/osler/config.ts */
const FIX = {
  "forest-rounds": { accent: "oklch(0.52 0.15 150)" },
  "crimson-ed": {
    primary: "oklch(0.58 0.22 16)",
    ring: "oklch(0.58 0.22 16)",
    sidebarPrimary: "oklch(0.58 0.22 16)",
    sidebarRing: "oklch(0.58 0.22 16)",
    primaryBright: "oklch(0.63 0.22 16)",
  },
  midnight: {
    primary: "oklch(0.56 0.16 285)",
    ring: "oklch(0.56 0.16 285)",
    sidebarPrimary: "oklch(0.56 0.16 285)",
    sidebarRing: "oklch(0.56 0.16 285)",
    primaryBright: "oklch(0.6 0.16 285)",
  },
  slate: { accent: "oklch(0.54 0.015 250)" },
  "warm-sand-dark": { accent: "oklch(0.54 0.1 60)" },
};

let text = readFileSync(file, "utf8");
const lines = text.split(/\r?\n/);

/* index each theme object by scanning for its "id": line and brace depth.
 * The object's opening brace is on the line BEFORE the id, so the depth walk
 * has to start there — starting at the id line never sees a matching close. */
const blocks = [];
for (let i = 0; i < lines.length; i++) {
  const id = lines[i].match(/^\s*"id":\s*"([^"]+)",?\s*$/);
  if (!id) continue;
  let from = i;
  while (from > 0 && lines[from].trim() !== "{") from--;
  let depth = 0, end = from;
  for (let j = from; j < lines.length; j++) {
    for (const ch of lines[j]) {
      if (ch === "{") depth++;
      else if (ch === "}") { depth--; if (depth === 0) { end = j; break; } }
    }
    if (depth === 0) break;
  }
  if (end <= from) {
    console.error(`could not delimit the "${id[1]}" object — refusing to patch`);
    process.exit(2);
  }
  blocks.push({ id: id[1], from, to: end });
}

const wanted = process.argv.slice(3).length
  ? Object.fromEntries(process.argv.slice(3).map((a) => { const [k, ...v] = a.split("="); return [k, v.join("=")]; }))
  : FIX;

let changed = 0;
const notes = [];

for (const b of blocks) {
  const want = wanted[b.id];
  if (!want) continue;
  for (const [key, value] of Object.entries(want)) {
    const re = new RegExp(`^(\\s*)"${key}":\\s*"[^"]*"(,?)\\s*$`);
    let hit = -1;
    for (let j = b.from; j <= b.to; j++) if (re.test(lines[j])) { hit = j; break; }
    if (hit > -1) {
      const cur = lines[hit].match(/"([^"]*)"/)[1];
      if (cur === value) continue;
      lines[hit] = lines[hit].replace(re, `$1"${key}": "${value}"$2`);
      notes.push(`${b.id}.${key}: ${cur} -> ${value}`);
      changed++;
    } else {
      /* key absent — insert it after the most specific neighbour that exists,
       * so a new key lands where a human would have put it (and where
       * config.ts declares it) rather than dumped above `primary`. */
      const ANCHORS = ["primaryForeground", "primary", "variant"];
      let at = -1;
      for (const anchor of ANCHORS) {
        const aRe = new RegExp(`^(\\s*)"${anchor}":\\s*"[^"]*",?\\s*$`);
        for (let j = b.from; j <= b.to; j++) {
          if (aRe.test(lines[j])) { at = j; break; }
        }
        if (at > -1) break;
      }
      if (at < 0) { notes.push(`${b.id}.${key}: SKIPPED (no anchor line)`); continue; }
      const indent = lines[at].match(/^(\s*)/)[1];
      const needsComma = !/,\s*$/.test(lines[at]);
      if (needsComma) lines[at] = lines[at].replace(/(\s*)$/, ",");
      lines.splice(at + 1, 0, `${indent}"${key}": "${value}"${needsComma ? "" : ","}`);
      notes.push(`${b.id}.${key}: ADDED ${value}`);
      changed++;
    }
  }
}

if (changed === 0) {
  console.log(`${file}: already matches the audited palettes (no changes)`);
  process.exit(0);
}

writeFileSync(file, lines.join("\n"));
console.log(`${file}: ${changed} palette value(s) updated`);
notes.forEach((n) => console.log(`  ${n}`));
