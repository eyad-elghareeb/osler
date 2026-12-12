/**
 * Client/worker agreement on `content-files/` folder prefixes.
 *
 * The admin dialogs mirror the worker's prefix validation (parseBackfillScope /
 * parseCopyPrefix in cloudflare/worker/src/backfill-scope.ts) so a typo gets
 * instant feedback instead of a round trip. They are separate deployables with
 * no shared build, so the rules live in two places and can drift — which is
 * exactly how a category ends up accepted by the verify dialog and refused by
 * the adopt route.
 *
 * This asserts the two agree on the things that matter: the category list, the
 * rejection rules, and the copy-conflict rules. It runs the CLIENT logic for
 * real (compiled by esbuild) and asserts the WORKER's rules textually, because
 * the worker's module is TypeScript under a Workers pool that this script
 * cannot import.
 *
 * Usage: node scripts/audit-prefix-parity.mjs   (exit 1 on failure)
 */

import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT = join(ROOT, "src/components/osler/admin/content-studio/folder-prefix.ts");
const WORKER = join(ROOT, "cloudflare/worker/src/backfill-scope.ts");

const failures = [];
const fail = (m) => failures.push(m);

// ── Load the client module for real ───────────────────────────────────────
const out = await build({
  entryPoints: [CLIENT],
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  target: "es2022",
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);

const workerSrc = readFileSync(WORKER, "utf8");
const workerCats = [...(workerSrc.match(/BACKFILL_CATEGORIES\s*=\s*\[([^\]]*)\]/) ?? [])[1]?.matchAll(/"([a-z]+)"/g) ?? []].map((m) => m[1]);

// ── The category list is the one that must never diverge ─────────────────
const clientCats = [...mod.CONTENT_CATEGORIES];
if (JSON.stringify(clientCats) !== JSON.stringify(workerCats)) {
  fail(`category lists differ — client [${clientCats}] vs worker [${workerCats}]`);
}
if (!workerCats.length) fail("could not parse BACKFILL_CATEGORIES out of the worker module");

// ── Accepted shapes ───────────────────────────────────────────────────────
const ACCEPT = [
  "content-files/qbank",
  "content-files/qbank/",
  "/content-files/qbank/cardio",
  "content-files/qbank/cardio/",
  "content-files/library/  ",
  // The pdf category: the PDF shelf's own keyspace, and the one a copy or a
  // verify is most likely to name by hand.
  "content-files/pdf",
  "content-files/pdf/cardiology/",
];
for (const raw of ACCEPT) {
  const r = mod.parseContentPrefix(raw);
  if (!r.ok) fail(`client rejected a valid prefix ${JSON.stringify(raw)}: ${r.error}`);
}

// ── Rejected shapes, with the reason the dialogs key their error message on ─
const REJECT = [
  ["", "empty"],
  ["   ", "empty"],
  ["content-staging/qbank/x", "keyspace"],
  ["content-files/nope/x", "category"],
  // A bare `content-files` normalizes to `content-files/`, which DOES pass the
  // keyspace check and then fails on the missing category — the worker returns
  // the same thing, and parity with it is the contract.
  ["content-files", "category"],
  ["content-files/qbank/../../etc", "invalid"],
  ["content-files\\qbank\\x", "invalid"],
  // Control characters are never a real folder name. They would land inside
  // written R2 keys and student-facing manifest entries, and a CR/LF in an
  // audit detail makes log lines forgeable.
  ["content-files/qbank/x\u0000y", "invalid"],
  ["content-files/qbank/x\ny", "invalid"],
  ["content-files/qbank/x\ry", "invalid"],
  ["content-files/qbank/x\u0007y", "invalid"],
  ["content-files/qbank/x\u001by", "invalid"],
  // An over-long prefix would produce R2 keys the worker rejects at PUT, so a
  // copy would fail at the very end, after every key had already been read.
  [`content-files/qbank/${"a".repeat(600)}`, "toolong"],
  [42, "invalid"],
  [null, "invalid"],
];
for (const [raw, want] of REJECT) {
  const r = mod.parseContentPrefix(raw);
  if (r.ok) fail(`client accepted an invalid prefix ${JSON.stringify(raw)}`);
  else if (r.error !== want) fail(`client rejected ${JSON.stringify(raw)} as "${r.error}", expected "${want}"`);
}

// ── Field extraction the prefill depends on ───────────────────────────────
const nested = mod.parseContentPrefix("content-files/qbank/cardio/arrhythmia");
if (!nested.ok || nested.value.category !== "qbank" || nested.value.folder !== "cardio/arrhythmia") {
  fail(`nested prefix parsed as ${JSON.stringify(nested)}`);
}
const root = mod.parseContentPrefix("content-files/videos/");
if (!root.ok || root.value.folder !== "") fail(`category root folder should be "", got ${JSON.stringify(root)}`);

// ── Copy conflicts, matching parseCopyPrefix's nesting rule ───────────────
const CONFLICT = [
  ["content-files/qbank/a/", "content-files/qbank/a/", "same"],
  ["content-files/qbank/a/", "content-files/qbank/a/b/", "nested"],
  ["content-files/qbank/a/b/", "content-files/qbank/a/", "nested"],
  ["content-files/qbank/a/", "content-files/qbank/ab/", null],
  ["content-files/qbank/a/", "content-files/library/a/", null],
];
for (const [from, to, want] of CONFLICT) {
  const got = mod.copyConflict(from, to);
  if (got !== want) fail(`copyConflict(${from}, ${to}) = ${got}, expected ${want}`);
}

// ── The worker's own rules must still say what we assume they say ─────────
const workerMust = [
  [/BACKFILL_CATEGORIES/, "worker no longer exports BACKFILL_CATEGORIES"],
  [/isBackfillCategory/, "worker no longer has isBackfillCategory — the category check moved"],
  [/from and to must not nest/, "worker lost the copy nesting guard"],
  [/from and to must differ/, "worker lost the identical-prefix guard"],
  [/Prefix must start with content-files\//, "worker lost the keyspace guard"],
  [/MAX_PREFIX_CHARS/, "worker lost the prefix length bound"],
  // The guard is a char-code loop, not a hex-escape class — see the note on
  // hasControlChars. Asserting the symbol rather than a regex literal is also
  // what lets this audit survive a rewrite of the check itself.
  [/hasControlChars/, "worker lost the control-character guard"],
];
for (const [re, msg] of workerMust) if (!re.test(workerSrc)) fail(msg);

if (failures.length) {
  console.error("audit:prefix-parity — FAILED\n");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`OK  - client prefix rules match the worker (categories: ${clientCats.join(", ")})`);
