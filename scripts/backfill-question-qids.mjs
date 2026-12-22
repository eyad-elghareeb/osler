#!/usr/bin/env node
/**
 * Give every question in the bundled library a site-wide number.
 *
 * `npm run backfill:qids` — dry run, prints what it sees and what it would do.
 * `npm run backfill:qids -- --write` — writes the numbers into the packs.
 * `npm run backfill:qids -- --check` — exit 1 if any addressable item has no
 *   number (for a content gate once the corpus is stamped).
 *
 * The one rule this script is built around: it is additive. It adds a `qid`
 * field to items that lack one and touches nothing else — not the stem, not the
 * options, not the local `id`, not the order, not a key it does not know. Before
 * writing, every pack is re-checked with the new field removed: if anything
 * else moved, the script refuses to write that pack and says why.
 *
 * Numbers are never reused. The ledger beside the packs
 * (`public/osler-content/qid-ledger.json`) carries the high-water mark and the
 * retired numbers, so a second run allocates nothing, and a number whose
 * question was deleted stays retired.
 *
 * The count it reports is measured, never estimated: the packs in this
 * repository are the bundled library, and an instance's live corpus is bigger.
 * On an instance, the same pass runs against its own content directory — the
 * dry run is what tells you the real number before anything is written.
 */
import { createRequire } from "node:module";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import esbuild from "esbuild";

const CLAIM = "runs: one pass over every pack, the real number rules from src/lib/osler/qid.ts, and a dry run that reports the measured count";

const ROOT = "public/osler-content";
const LEDGER = join(ROOT, "qid-ledger.json");
/** Generated files that sit beside the packs and are not packs. */
const NOT_A_PACK = new Set(["manifest.json", "content-version.json", "qid-index.json", "qid-ledger.json"]);

const args = new Set(process.argv.slice(2));
const WRITE = args.has("--write");
const CHECK = args.has("--check");
const JSON_OUT = args.has("--json");
const NOW = new Date().toISOString();

/* ── the real rules, bundled the way the editor bundles them ─────────── */

const OUT = "out/.qid-backfill.cjs";
await esbuild.build({
  stdin: { contents: 'export * from "./src/lib/osler/qid";\n', resolveDir: ".", loader: "ts" },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: OUT,
  logLevel: "error",
});
const { collectPackItems, normalizeQid, usedQids } = createRequire(import.meta.url)(`../${OUT}`);

/* ── walk the packs ─────────────────────────────────────────────────── */

function walk(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (name.endsWith(".json") && !NOT_A_PACK.has(name)) {
      out.push(full);
    }
  }
  return out;
}

let files;
try {
  files = walk(ROOT);
} catch (error) {
  console.error(`✗ cannot read ${ROOT}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const packs = [];
for (const file of files) {
  let text;
  let data;
  try {
    text = readFileSync(file, "utf8");
    data = JSON.parse(text);
  } catch {
    continue; // not a JSON pack (a stray asset): not this script's business
  }
  const items = collectPackItems(data);
  if (!items.length) continue;
  packs.push({ file, rel: relative(ROOT, file).split(sep).join("/"), text, data, items });
}

/* ── the ledger: high-water mark plus retired numbers ───────────────── */

let ledger = { version: 1, next: 1, retired: [] };
try {
  const parsed = JSON.parse(readFileSync(LEDGER, "utf8"));
  if (parsed && typeof parsed === "object") {
    ledger = {
      version: 1,
      next: Number.isInteger(parsed.next) && parsed.next > 0 ? parsed.next : 1,
      retired: Array.isArray(parsed.retired) ? parsed.retired : [],
    };
  }
} catch {
  // No ledger yet: a fresh corpus starts at 1.
}

const retiredNumbers = ledger.retired.map((r) => normalizeQid(r?.qid)).filter(Boolean);
const everyExisting = packs.flatMap((p) => p.items.map((i) => i.qid)).concat(retiredNumbers);
let counter = Math.max(ledger.next, Number(usedQids({}, everyExisting).reduce((m, q) => Math.max(m, Number(q)), 0)) + 1);

/* ── plan ───────────────────────────────────────────────────────────── */

const plan = [];
let totalItems = 0;
let totalHave = 0;
let totalAssign = 0;

for (const pack of packs) {
  totalItems += pack.items.length;
  const missing = pack.items.filter((item) => !normalizeQid(item.qid));
  totalHave += pack.items.length - missing.length;
  totalAssign += missing.length;
  const assignments = [];
  for (const item of missing) {
    const qid = String(counter);
    counter += 1;
    assignments.push({ qid, id: item.id });
    item.item.qid = qid;
  }
  if (assignments.length || CHECK) plan.push({ pack, missing, assignments });
}

const ledgerNext = counter;
const ledgerChanged = ledgerNext !== ledger.next;

/* ── verify: additive, and nothing else moved ───────────────────────── */

/** The pack with every `qid` (and `retiredQids`) removed, so the new field is
 *  the only difference from what was on disk. */
function withoutQids(data) {
  const clone = JSON.parse(JSON.stringify(data));
  delete clone.retiredQids;
  const strip = (item) => {
    if (item && typeof item === "object") delete item.qid;
  };
  for (const item of collectPackItems(clone)) strip(item.item);
  return clone;
}

/**
 * Write the numbers in as text, not by re-serialising the pack.
 *
 * A JSON round-trip reformats the whole file — inline arrays expand, key
 * spacing moves — and the diff of a 400KB pack then buries the one line that
 * changed. "Additive" has to mean additive in the diff too, so each number is
 * inserted directly after its item's `id`, at that line's own indentation,
 * and every other byte is left alone.
 *
 * Items are located by their local `id` in document order. An id that appears
 * more than once in a pack is matched occurrence by occurrence, in the order
 * the items were collected.
 */
function insertQids(text, assignments) {
  const positions = new Map();
  const re = /"id"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let match;
  while ((match = re.exec(text))) {
    const id = match[1];
    const valueEnd = match.index + match[0].length;
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    const indent = /^[ \t]*/.exec(text.slice(lineStart, match.index))[0];
    if (!positions.has(id)) positions.set(id, []);
    positions.get(id).push({ valueEnd, indent });
  }

  const cursors = new Map();
  const inserts = [];
  for (const { id, qid } of assignments) {
    const list = positions.get(id);
    if (!list || !list.length) return { error: `item ${id} not found in the text` };
    const cursor = cursors.get(id) ?? 0;
    if (cursor >= list.length) return { error: `item ${id} appears fewer times in the text than in the parsed pack` };
    cursors.set(id, cursor + 1);
    const { valueEnd, indent } = list[cursor];
    inserts.push({ at: valueEnd, text: `,\n${indent}"qid": "${qid}"` });
  }

  inserts.sort((a, b) => b.at - a.at);
  let out = text;
  for (const insert of inserts) out = out.slice(0, insert.at) + insert.text + out.slice(insert.at);
  return { text: out };
}

const changed = [];
for (const { pack, assignments } of plan) {
  if (!assignments.length) continue;
  const inserted = insertQids(pack.text, assignments);
  if (inserted.error) {
    console.error(`✗ ${pack.rel}: ${inserted.error} — refusing to write it`);
    process.exitCode = 1;
    continue;
  }
  // The edited text must parse back to exactly the parsed pack, and that pack
  // must equal the original with the new field removed. Both halves matter:
  // the first catches a broken insertion, the second catches anything else
  // this pass might have moved.
  let reparsed;
  try {
    reparsed = JSON.parse(inserted.text);
  } catch (error) {
    console.error(`✗ ${pack.rel}: the edited text is not valid JSON (${error instanceof Error ? error.message : String(error)}) — refusing to write it`);
    process.exitCode = 1;
    continue;
  }
  if (JSON.stringify(withoutQids(reparsed)) !== JSON.stringify(withoutQids(JSON.parse(pack.text)))) {
    console.error(`✗ ${pack.rel}: this pass changed something besides qid — refusing to write it`);
    process.exitCode = 1;
    continue;
  }
  changed.push({ pack, assignments, text: inserted.text });
}

/* ── report ─────────────────────────────────────────────────────────── */

if (JSON_OUT) {
  console.log(JSON.stringify({
    dryRun: !WRITE,
    packs: packs.length,
    items: totalItems,
    withQid: totalHave,
    missing: totalAssign,
    assignedFrom: totalAssign ? plan.flatMap((p) => p.assignments.map((a) => Number(a.qid)))[0] : null,
    assignedTo: totalAssign ? plan.flatMap((p) => p.assignments.map((a) => Number(a.qid))).at(-1) : null,
    ledgerNext,
    perPack: plan.map(({ pack, assignments }) => ({ pack: pack.rel, items: pack.items.length, assign: assignments.length })),
  }, null, 2));
} else {
  const width = Math.max(...packs.map((p) => p.rel.length), 4);
  console.log(`\n${"pack".padEnd(width)}  items  have  assign`);
  for (const { pack, assignments } of plan) {
    console.log(`${pack.rel.padEnd(width)}  ${String(pack.items.length).padStart(5)}  ${String(pack.items.length - assignments.length).padStart(4)}  ${String(assignments.length).padStart(6)}`);
  }
  console.log(`${"".padEnd(width)}  ${String(totalItems).padStart(5)}  ${String(totalHave).padStart(4)}  ${String(totalAssign).padStart(6)}`);
  console.log(`\nmeasured, not estimated: ${totalItems} items in ${packs.length} packs, ${totalHave} already numbered.`);
  if (totalAssign) {
    const numbers = plan.flatMap((p) => p.assignments.map((a) => Number(a.qid)));
    console.log(`next numbers: ${Math.min(...numbers)} … ${Math.max(...numbers)}`);
  } else {
    console.log("nothing to assign — the corpus is already stamped.");
  }
}

if (CHECK) {
  const unstamped = packs.filter((p) => p.items.some((i) => !normalizeQid(i.qid)));
  if (unstamped.length) {
    console.error(`\n✗ ${unstamped.length} pack(s) still have items without a number:`);
    for (const p of unstamped) console.error(`  · ${p.rel}`);
    process.exitCode = 1;
  }
}

/* ── write ──────────────────────────────────────────────────────────── */

if (WRITE && !CHECK) {
  if (!changed.length && !ledgerChanged) {
    console.log("\nnothing written — a second run is a no-op.");
  } else {
    for (const { pack, assignments, text } of changed) {
      writeFileSync(pack.file, text, "utf8");
      console.log(`wrote ${pack.rel} (+${assignments.length})`);
    }
    if (ledgerChanged) {
      writeFileSync(LEDGER, `${JSON.stringify({ version: 1, next: ledgerNext, retired: ledger.retired }, null, 2)}\n`, "utf8");
      console.log(`wrote ${LEDGER} (next ${ledgerNext})`);
    }
    console.log(`\nwrote ${changed.length} pack(s), ${changed.reduce((n, c) => n + c.assignments.length, 0)} number(s), at ${NOW}`);
  }
} else if (!JSON_OUT) {
  console.log("\ndry run — nothing written. Re-run with --write to apply.");
}

console.log(`  ${CLAIM}`);
