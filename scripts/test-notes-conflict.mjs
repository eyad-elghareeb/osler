#!/usr/bin/env node
/**
 * Two devices, one note: the text that loses is kept, not eaten -
 * `npm run test:notes-conflict`.
 *
 * A note merges per id by updatedAt, newest wins. Right for a deleted flag,
 * wrong for text: the older body simply disappeared, and a student's own
 * writing is the thing they trust most. The merge now keeps the losing text as
 * its own note marked `conflictOf`, with an id derived from the note it
 * preserves so two devices produce the same copy rather than two.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const OUT = "out/.notes-merge.cjs";
runNpx(["esbuild", "src/lib/osler/notes-merge.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"]);
const { mergeNotesWithConflicts } = createRequire(import.meta.url)(`../${OUT}`);

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const note = (id, body, updatedAt, extra = {}) => ({ id, title: `note ${id}`, body, updatedAt, createdAt: 1, ...extra });

// ── a real conflict keeps both texts ───────────────────────────────────────
{
  const local = [note("n1", "the paragraph I wrote on the plane", 1_000)];
  const remote = [note("n1", "a different edit from the laptop", 2_000)];
  const { merged, conflicts } = mergeNotesWithConflicts(local, remote);
  const original = merged.find((n) => n.id === "n1");
  check(original?.body === "a different edit from the laptop", "the newest text must win the original note");
  check(conflicts.length === 1, "the losing text must be kept as one conflicted copy");
  const copy = conflicts[0] ?? { id: "", body: "", conflictOf: undefined };
  check(copy.body === "the paragraph I wrote on the plane", "the copy must hold the losing text verbatim");
  check(copy.conflictOf === "n1", "the copy must point at the note it preserves");
  check(copy.id === "n1::conflict::1000", "the copy id must derive from the note and its timestamp");
  check(merged.length === 2, "both notes must be in the merged list");
}

// ── the copy id is the same on every device (no duplicate copies) ──────────
{
  const a = mergeNotesWithConflicts([note("n1", "old", 1_000)], [note("n1", "new", 2_000)]);
  const b = mergeNotesWithConflicts([note("n1", "old", 1_000)], [note("n1", "new", 2_000)]);
  check(a.conflicts[0]?.id != null && a.conflicts[0].id === b.conflicts[0]?.id, "two devices must derive the same copy id");
  // Merging again (the copy now exists locally) must not multiply it.
  const again = mergeNotesWithConflicts(a.merged, [note("n1", "new", 2_000)]);
  check(again.conflicts.length === 0, "a repeat merge of the same state must not create another copy");
  check(again.merged.filter((n) => n.conflictOf === "n1").length === 1, "exactly one copy may exist per conflict");
}

// ── no conflict where there is nothing to lose ─────────────────────────────
{
  const same = mergeNotesWithConflicts([note("n2", "identical", 1_000)], [note("n2", "identical", 2_000)]);
  check(same.conflicts.length === 0, "an identical body arriving twice is not a conflict");

  const newer = mergeNotesWithConflicts([note("n3", "local is newer", 5_000)], [note("n3", "older remote", 4_000)]);
  check(newer.conflicts.length === 0, "an older incoming body loses with nothing to keep");
  check(newer.merged[0].body === "local is newer", "the newer local body must stay");

  const fresh = mergeNotesWithConflicts([], [note("n4", "brand new", 1_000)]);
  check(fresh.conflicts.length === 0 && fresh.merged.length === 1, "a note this device never had is not a conflict");

  const blank = mergeNotesWithConflicts([note("n5", "", 1_000)], [note("n5", "filled in", 2_000)]);
  check(blank.conflicts.length === 0, "an empty local body is not worth keeping as a copy");

  const deleted = mergeNotesWithConflicts([note("n6", "text", 1_000, { deletedAt: 1_500 })], [note("n6", "text", 2_000)]);
  check(deleted.conflicts.length === 0, "a tombstoned note must not be resurrected as a copy");
}

// ── both merge paths use it ────────────────────────────────────────────────
const storage = readFileSync("src/lib/osler/storage.ts", "utf8");
check(storage.includes("mergeNotesWithConflicts"), "the storage layer must use the conflict-aware merge");
check(
  (storage.match(/mergeNotesWithConflicts\(current, incoming\)/g) ?? []).length === 2,
  "both the cloud snapshot merge and the backup import must use it",
);
check(!/mergeItemArraysById\(current, incoming, \(n\) => n\.updatedAt\)/.test(storage), "no notes path may still merge by newest-wins alone");
check(/conflictOf\?: string;/.test(storage), "the note record must carry the marker the UI reads");

if (failures.length) {
  console.error(`FAIL - ${failures.length} notes conflict problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - a losing note body survives as one conflicted copy, on every device the same one");
