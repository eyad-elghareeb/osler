#!/usr/bin/env node
/**
 * Fail the build if a client chunk carries an unguarded `Function("return this")`.
 *
 * This is the grep that used to be a line in the pre-deploy runbook, moved to CI
 * because CI is the only place `next build` finishes — so it runs on every build
 * instead of on whoever remembers. See scripts/lib/chunk-eval-scan.mjs for what
 * counts as guarded and for the blind spots.
 *
 * Prints every hit with its file and a window around it, passes when all hits
 * are the globalThis fallback, and fails otherwise. No build output at all is a
 * failure too: the point is to check the shipped bytes, and silence would read
 * as a pass.
 *
 * What enforces "no eval in the client" is the browser, not this scan: page
 * scripts run under a script-src with no 'unsafe-eval' (public/_headers), so eval
 * in a chunk is refused whatever this says. This scan is the early alarm for the
 * one shape a dependency polyfill introduces — an unguarded
 * Function("return this") — and it proves that shape and no more. A bare `eval`,
 * `new Function` with a computed body, and `setTimeout("...")` all pass it.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { scanChunkText } from "./lib/chunk-eval-scan.mjs";

const ROOT = process.cwd();
const CHUNKS = join(ROOT, "out", "_next", "static", "chunks");

async function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (/\.(m?js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = await walk(CHUNKS);
if (files.length === 0) {
  console.error(
    `audit-chunk-eval: no chunks under ${relative(ROOT, CHUNKS)} — run this after a build, not instead of one.`,
  );
  process.exit(1);
}

let total = 0;
let guarded = 0;
const bare = [];

for (const file of files) {
  const text = await readFile(file, "utf8");
  const hits = scanChunkText(text, relative(ROOT, file));
  total += hits.length;
  for (const hit of hits) {
    if (hit.shape === "guarded") {
      guarded += 1;
      console.log(`guarded  ${hit.file}@${hit.index}`);
    } else {
      bare.push(hit);
      console.error(`BARE     ${hit.file}@${hit.index}`);
      console.error(`         ...${hit.window}...`);
    }
  }
}

console.log(
  `audit-chunk-eval: ${files.length} chunks, ${total} Function("return this") hit(s) — ` +
    `${guarded} guarded global-object fallback, ${bare.length} bare. ` +
    "(This checks that one shape; the browser's script-src is what refuses eval.)",
);

if (bare.length > 0) {
  console.error(
    "audit-chunk-eval: a bare Function(\"return this\") is the string-to-code gadget the app's CSP exists to deny. Find what shipped it and remove it.",
  );
  process.exit(1);
}
console.log(
  'audit-chunk-eval: ok — no unguarded Function("return this") in the shipped chunks',
);
