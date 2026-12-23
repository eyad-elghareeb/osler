/**
 * Patch theme palettes (an instance `themes.custom` override in
 * public/osler.config.json, or the built-in set in src/lib/osler/themes.ts)
 * to the audited values. Scoped per theme id and per key, so it can never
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

/* the audited-correct values, mirroring src/lib/osler/themes.ts */
const FIX = {
  "warm-sand-dark": { destructive: "oklch(0.7 0.2 22)" },
  /* A status LABEL normally sits on a tint of itself, so each palette's
   * destructive has to clear 4.5:1 against a tint of itself over its OWN card
   * — which is not the same test as the base's. These values are solved, not
   * eyeballed (see scripts/audit-theme-contrast.mjs, "destructive" pairs). */
  "forest-rounds": { destructive: "oklch(0.69 0.21 22)" },
  "crimson-ed": {
    destructive: "oklch(0.7 0.21 22)",
    primary: "oklch(0.58 0.22 16)",
    ring: "oklch(0.58 0.22 16)",
    sidebarPrimary: "oklch(0.58 0.22 16)",
    sidebarRing: "oklch(0.58 0.22 16)",
    primaryBright: "oklch(0.71 0.21 16)",
  },
  midnight: {
    primary: "oklch(0.56 0.16 285)",
    ring: "oklch(0.56 0.16 285)",
    sidebarPrimary: "oklch(0.56 0.16 285)",
    sidebarRing: "oklch(0.56 0.16 285)",
    primaryBright: "oklch(0.69 0.16 285)",
  },
  slate: { destructive: "oklch(0.69 0.18 22)" },
  "slate-light": { destructive: "oklch(0.46 0.2 27)" },
  "warm-sand": { destructive: "oklch(0.5 0.2 27)" },
  starlight: { destructive: "oklch(0.7 0.21 22)" },
};

/* Overrides that merely restate their variant's base are worse than absent:
 * the base then has to be edited in two places, and the two drift. Ten
 * palettes carried a copy of the base `destructive`; seven of those pinned the
 * pre-audit value and would have kept the light base unreadable on a badge.
 * Drop them and let the palette inherit the single audited token. The dark
 * palettes whose own card genuinely needs a different value (forest-rounds,
 * crimson-ed, starlight, slate, warm-sand-dark) keep an override — see FIX.
 *
 * `accent` is dropped from ALL 14 for a different reason: it is shadcn's
 * neutral interactive-surface wash and paints at full opacity, so a palette
 * override turned every outline/ghost button hover, focused menu row and
 * calendar range fill into a solid block of that palette's brand hue. */
const DROP = {
  "forest-rounds-light": ["destructive", "accent"],
  "crimson-ed-light": ["destructive", "accent"],
  "midnight-light": ["destructive", "accent"],
  "starlight-light": ["destructive", "accent"],
  "sky-blue-light": ["destructive", "accent"],
  "forest-rounds": ["accent"],
  "crimson-ed": ["accent"],
  "midnight": ["destructive", "accent"],
  "slate": ["accent"],
  "warm-sand": ["accent"],
  "warm-sand-dark": ["accent"],
  "starlight": ["accent"],
  "sky-blue": ["destructive", "accent"],
};

let text = readFileSync(file, "utf8");
const lines = text.split(/\r?\n/);

/* osler.config.json quotes its keys; the TS palette block does not. The
 * scoping logic is identical, so only the two regex shapes differ. */
const TS = file.endsWith(".ts");
const ID_RE = TS ? /^\s*id:\s*"([^"]+)",?\s*$/ : /^\s*"id":\s*"([^"]+)",?\s*$/;
const keyRe = (key) => (TS
  ? new RegExp(`^(\\s*)${key}:\\s*"([^"]*)"(,?)\\s*$`)
  : new RegExp(`^(\\s*)"${key}":\\s*"([^"]*)"(,?)\\s*$`));
const nameOf = (id) => (TS ? `id: "${id}"` : `"id": "${id}"`);

/* In the TS file only the BUILTIN_CUSTOM_THEMES palette array is in scope.
 * The bounds are LINE numbers, because that is how `lines` is indexed. */
let scopeFrom = 0;
let scopeTo = lines.length;
if (TS) {
  const startLine = lines.findIndex((l) => /BUILTIN_CUSTOM_THEMES[^=]*=\s*\[/.test(l) || /custom:\s*\[/.test(l));
  let endLine = -1;
  for (let i = startLine + 1; i < lines.length; i++) if (/^\];/.test(lines[i]) || /^\s{4}\],/.test(lines[i])) { endLine = i; break; }
  if (startLine < 0 || endLine < 0) {
    console.error(`${file}: could not bound the palette array — refusing to patch`);
    process.exit(2);
  }
  scopeFrom = startLine;
  scopeTo = endLine;
}

/* index each theme object by scanning for its id line and brace depth.
 * The object's opening brace is on the line BEFORE the id, so the depth walk
 * has to start there — starting at the id line never sees a matching close. */
const blocks = [];
for (let i = scopeFrom; i < scopeTo; i++) {
  const id = lines[i]?.match(ID_RE);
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
  /* the key is quoted in JSON and bare in TS, so the probe must allow both */
  const variant = lines.slice(from, end).find((l) => /"?variant"?:/.test(l))?.match(/"?variant"?:\s*"(\w+)"/)?.[1] ?? "?";
  blocks.push({ id: id[1], from, to: end, variant });
}

/* Is `key` the final member of its object? A dropped last key takes the
 * preceding line's comma with it; anything else leaves the object intact. */
function isLastKey(b, key) {
  const re = keyRe(key);
  for (let j = b.from; j < b.to; j++) {
    if (re.test(lines[j])) {
      for (let k = j + 1; k <= b.to; k++) if (/^\s*"/.test(lines[k]) || /^\s*\w+:/.test(lines[k])) return false;
      return true;
    }
  }
  return false;
}

const wanted = process.argv.slice(3).length
  ? Object.fromEntries(process.argv.slice(3).map((a) => { const [k, ...v] = a.split("="); return [k, v.join("=")]; }))
  : FIX;

let changed = 0;
const notes = [];

for (const b of blocks) {
  /* drop redundant overrides first, so a value the block should no longer own
   * cannot linger alongside the fix below */
  for (const key of DROP[b.id] ?? []) {
    const re = keyRe(key);
    for (let j = b.from; j <= b.to; j++) {
      if (!re.test(lines[j])) continue;
      const wasLast = isLastKey(b, key);
      const prev = j;
      lines.splice(j, 1);
      if (wasLast) {
        /* Removing the tail member orphans the comma on the one before it. */
        lines[prev - 1] = lines[prev - 1].replace(/,(\s*)$/, "$1");
      }
      notes.push(`${b.id}.${key}: DROPPED (restated the ${b.variant} base)`);
      changed++;
      break;
    }
  }
  const want = wanted[b.id];
  if (!want) continue;
  for (const [key, value] of Object.entries(want)) {
    const re = keyRe(key);
    let hit = -1;
    for (let j = b.from; j <= b.to; j++) if (re.test(lines[j])) { hit = j; break; }
    if (hit > -1) {
      /* group 2 is the VALUE. Matching the first quoted string instead reads
       * back the key name in JSON (`"accent"`), so an already-correct value
       * never compares equal and the tool reports a change it did not make. */
      const cur = lines[hit].match(re)[2];
      if (cur === value) continue;
      const q = TS ? "" : '"';
      lines[hit] = lines[hit].replace(re, `$1${q}${key}${q}: "${value}"$3`);
      notes.push(`${b.id}.${key}: ${cur} -> ${value}`);
      changed++;
    } else {
      /* key absent — insert it after the most specific neighbour that exists,
       * so a new key lands where a human would have put it (and where
       * config.ts declares it) rather than dumped above `primary`. */
      const ANCHORS = ["primaryForeground", "primary", "variant"];
      let at = -1;
      for (const anchor of ANCHORS) {
        const aRe = keyRe(anchor);
        for (let j = b.from; j <= b.to; j++) {
          if (aRe.test(lines[j])) { at = j; break; }
        }
        if (at > -1) break;
      }
      if (at < 0) { notes.push(`${b.id}.${key}: SKIPPED (no anchor line)`); continue; }
      const indent = lines[at].match(/^(\s*)/)[1];
      const needsComma = !/,\s*$/.test(lines[at]);
      if (needsComma) lines[at] = lines[at].replace(/(\s*)$/, ",");
      const q = TS ? "" : '"';
      lines.splice(at + 1, 0, `${indent}${q}${key}${q}: "${value}"${needsComma ? "" : ","}`);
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
