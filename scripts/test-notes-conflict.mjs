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
const { mergeNotesWithConflicts, isExternalNoteChange, normalizeNoteRecord, normalizeNoteFolderRecord } = createRequire(import.meta.url)(`../${OUT}`);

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

// ── the open editor: when the stored note moved underneath it ──────────────
{
  const open = { id: "n1", title: "t", body: "what I am typing", updatedAt: 1_000 };
  const newer = { id: "n1", title: "t", body: "what the other device wrote", updatedAt: 2_000 };
  check(isExternalNoteChange(open, newer) === true, "a newer stored body must count as an external change");
  check(isExternalNoteChange(open, { ...newer, body: open.body }) === false, "a newer stamp with the same text is not a change");
  check(isExternalNoteChange(open, { ...newer, updatedAt: 500 }) === false, "an older stored copy is not a change");
  check(isExternalNoteChange(open, { ...newer, id: "other" }) === false, "another note is not this note changing");
  check(isExternalNoteChange(open, { ...newer, deletedAt: 2_500 }) === false, "a deleted note is handled by the delete path, not as a text change");
  check(isExternalNoteChange(open, null) === false, "no stored copy is not a change");
  check(isExternalNoteChange(null, newer) === false, "no open note is not a change");

  // The editor's own autosave is not another device (QC flows r2: a fresh
  // note grew the conflict banner mid-sentence and autosave stopped). The
  // store stamps a fresh updatedAt on save, so storage is newer than the
  // loaded version and, while typing continues, its text differs from the
  // screen. The baseline (loaded / last own save) is the comparison point.
  const loaded = { id: "n1", title: "t", body: "", updatedAt: 1_000 };
  const ownSave = { id: "n1", title: "t", body: "first sentence", updatedAt: 2_000 };
  const stillTyping = { id: "n1", title: "t", body: "first sentence and more", updatedAt: 1_000 };
  check(isExternalNoteChange(stillTyping, ownSave, ownSave) === false,
    "the editor's own autosave plus continued typing is not an external change");
  check(isExternalNoteChange(stillTyping, ownSave, loaded) === true,
    "without the saved baseline the same state would false-positive (the r2 bug)");
  const otherDevice = { id: "n1", title: "t", body: "edited on the laptop", updatedAt: 3_000 };
  check(isExternalNoteChange(stillTyping, otherDevice, ownSave) === true,
    "a genuinely newer stored body past the baseline still counts");
  check(isExternalNoteChange(stillTyping, { ...ownSave, updatedAt: 2_500 }, ownSave) === false,
    "a newer stamp carrying the baseline text is a metadata touch, not a change");
  const sharedSrc = readFileSync("src/components/osler/notes/shared.tsx", "utf8");
  check(/baselineRef\.current = await notesStore\.save\(next\)/.test(sharedSrc),
    "the debounced autosave must move the baseline to its own saved record");
  check(/isExternalNoteChange\(open, stored, baselineRef\.current\)/.test(sharedSrc),
    "the external-change watch must compare against the baseline");
}

// ── the editor is wired to hold, not to overwrite ──────────────────────────
const shared = readFileSync("src/components/osler/notes/shared.tsx", "utf8");
check(/const \[externalChange, setExternalChange\]/.test(shared), "the draft hook must track an external change");
check(/if \(externalChange\) return;\n      if \(saveTimerRef\.current\) clearTimeout/.test(shared), "autosave must not be scheduled while a newer copy waits");
check(/const flushSave[\s\S]{0,200}if \(externalChangeRef\.current\) return false;/.test(shared), "flushing on the way out must not overwrite it either");
check(/notesStore\.subscribe\(\(\) => void check\(\)\)/.test(shared), "the hook must notice the stored note changing");
// Another TAB is the same hazard as another device, and the in-tab change
// event never reaches it: without the cross-tab ping + cache refresh the
// first tab's next autosave silently overwrote the second tab's edit
// (measured in Chromium, QC flows r3 — stored body lost "TAB2-EDIT" with
// no banner). The watch reads the cache, so the ping alone is not enough;
// the caches must re-read IndexedDB before subscribers run.
check(/NOTES_CROSS_TAB_PING_KEY/.test(storage) && /pingNotesCrossTab\(\)/.test(storage),
  "notes writes must ping other tabs");
check((storage.match(/window\.addEventListener\("storage", crossTab\)/g) ?? []).length === 2,
  "both notes and folders subscribers must listen for the cross-tab ping");
check(/refreshNotesCachesFromIdb/.test(storage) && /mergeItemArraysById\(notesCache \?\? \[\], freshNotes/.test(storage),
  "the cross-tab handler must refresh the notes cache from IndexedDB (merged, not replaced)");
// A second ping during the refresh must not be coalesced away: its write
// may postdate the in-flight IndexedDB snapshot, so the refresh loops
// until no ping arrived mid-read (review r4).
check(/notesCrossTabDirty = true/.test(storage) && /while \(notesCrossTabDirty\)/.test(storage),
  "a cross-tab ping during refresh must force one more re-read");
// Enter in the title hands over to the lazy Milkdown body editor. A fast
// create -> title -> Enter lands before it mounts; without the pending
// handover the focus query found nothing and the body text appended
// itself to the title (measured in Chromium, QC flows r4 — stored title
// held the body, body empty). The handover must buffer title edits and
// flush them into the body when the editor mounts.
check(/bodyHandoverRef/.test(shared) && /handOverToBody/.test(shared),
  "title Enter must hand over to the body editor even before it mounts");
check(/pending\.buffer \+= inserted/.test(shared),
  "keystrokes during the handover must buffer into the body, not the title");
// The handover is bound to its note (review r5): EditorView is reused
// across notes with no key, so an unbound buffer flushed through the
// latest onUpdate landed typed body text in the next note opened, and
// closing the editor first dropped it (cleanup only cleared the timer).
check(/noteId: string; baseBody: string; buffer: string/.test(shared) && /pending\.noteId === note\.id/.test(shared),
  "the pending handover must be bound to the note it started on");
check(/flushOrphanHandover/.test(shared) && /notesStore\.get\(pending\.noteId\)/.test(shared),
  "a handover orphaned by a note switch must append to its own stored note, not the open one");
check(/current\.id !== pending\.noteId/.test(shared),
  "flushing must refuse to write the buffer into a different open note");
// Review r6: "already landed" must be judged against the body the
// handover started from. endsWith(buffer) dropped the typed text when
// the old body happened to end with the same characters, and a note
// deleted inside the orphan delay got the buffer in its tombstone.
check(/stored\.body !== pending\.baseBody \+ pending\.buffer/.test(shared) && !/endsWith\(pending\.buffer\)/.test(shared),
  "the orphan flush must compare against the starting body, not endsWith");
check(/!stored\.deletedAt/.test(shared),
  "the orphan flush must not write into a deleted note's tombstone");
check(/conflictOf: mine\.id/.test(shared), "keeping the student's text must mark it as a conflicted copy");
check(/role="status"/.test(shared) && /notes\.conflict\.loadNewer/.test(shared) && /notes\.conflict\.keepMine/.test(shared), "the editor must offer both choices in a live region");
for (const surface of ["src/components/osler/notes-panel.tsx", "src/components/osler/notes-studio.tsx"]) {
  const src = readFileSync(surface, "utf8");
  check(/conflict=\{/.test(src), `${surface} must pass the conflict state to the editor`);
  check(/keepMineAsCopy/.test(src), `${surface} must offer keeping the student's text`);
}
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  for (const key of ["notes.conflict.title", "notes.conflict.body", "notes.conflict.loadNewer", "notes.conflict.keepMine"]) {
    check(readFileSync(dict, "utf8").includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

// ── flashcard counters are monotonic on both sides of the sync ─────────────
// A card reviewed on two devices produced two records; newest lastReviewed won
// the whole record, so the deck's review count dropped when the winner had the
// lower count. The rule has to be the same in the client merge and the worker
// merge, or the two ends disagree about a number the student reads.
{
  const storageSrc = readFileSync("src/lib/osler/storage.ts", "utf8");
  const workerSrc = readFileSync("cloudflare/worker/src/sync-docs.ts", "utf8");
  check(/const higher = \(a: unknown, b: unknown\): number \| undefined/.test(storageSrc), "the client merge must take the higher counter");
  check(/reviewCount: higher\(|higher\(value\.reviewCount, local\.reviewCount\)/.test(storageSrc), "the client merge must compare both review counts");
  check(/function mergeFlashcardReviews/.test(workerSrc), "the worker needs its own flashcard merge");
  check(/if \(kind === "flashcards"\) return mergeFlashcardReviews/.test(workerSrc), "the worker must route flashcards through it");
  check(/higher\(winner\.reviewCount, loser\.reviewCount\)/.test(workerSrc), "the worker must take the higher review count too");
  check(/a == null && b == null \? undefined/.test(storageSrc) && /a == null && b == null \? undefined/.test(workerSrc), "neither side may invent a counter a record did not carry");
  const workerTest = readFileSync("cloudflare/worker/src/__tests__/sync-docs.test.ts", "utf8");
  check(/never lets the counters go backwards/.test(workerTest), "the worker merge needs a test for the regression");
}

// ── a corrupt stored record cannot lock out the Notes screen ───────────────
// Measured in a real browser (QC round 4): one IndexedDB note with
// tags: { a: 1 } crashed the whole Notes screen ("e.tags is not iterable")
// on every visit, retry included, and a folder whose name was an object
// crashed it with React error #31. Records are coerced at the boundary.
{
  const bad = normalizeNoteRecord({ id: "b1", title: { en: "hi" }, body: null, tags: { a: 1 }, folderId: 7, createdAt: "x", updatedAt: "y", deletedAt: "never" });
  check(bad.title === "" && bad.body === "", "non-text title/body must read as empty, not crash the render");
  check(Array.isArray(bad.tags) && bad.tags.length === 0, "a non-array tags must read as no tags");
  check(bad.folderId === null, "a non-string folderId must read as unfiled");
  check(bad.createdAt === 0 && bad.updatedAt === 0, "non-numeric timestamps must read as epoch");
  check(bad.deletedAt === undefined, "a non-numeric tombstone must not delete a live note");

  const strTags = normalizeNoteRecord({ id: "b2", title: "T", body: "B", tags: "nope", createdAt: 1, updatedAt: 2 });
  check(strTags.tags.length === 0, "a string tags must not become one tag per character");

  const mixed = normalizeNoteRecord({ id: "b3", title: 42, body: "keep me", tags: [1, null, "ok"], createdAt: 1, updatedAt: 2, futureField: { x: 1 } });
  check(mixed.title === "42" && mixed.body === "keep me", "good text survives verbatim; a numeric title reads as its digits");
  check(mixed.tags.length === 1 && mixed.tags[0] === "ok", "only string tags survive");
  check(mixed.futureField?.x === 1, "unknown fields from a newer client ride through");

  check(normalizeNoteRecord(null) === null && normalizeNoteRecord("x") === null && normalizeNoteRecord({ title: "no id" }) === null,
    "a record without a usable id is dropped");

  const clean = note("n9", "body", 1_000, { tags: ["a"], folderId: null });
  check(normalizeNoteRecord(clean) === clean, "a clean record keeps its identity so sync does not rewrite every note");

  // The merge itself normalizes, so a corrupt incoming record cannot
  // poison the local list through sync or a backup import either.
  const { merged } = mergeNotesWithConflicts([note("n1", "mine", 1_000, { tags: [] })], [
    { id: "n2", title: "theirs", body: "text", tags: { a: 1 }, createdAt: 1, updatedAt: 2_000 },
    { id: 7, title: "no usable id", body: "x", updatedAt: 3_000 },
  ]);
  check(merged.length === 2 && merged.find((n) => n.id === "n2")?.tags.length === 0,
    "merge must normalize incoming records and drop id-less ones");

  const folder = normalizeNoteFolderRecord({ id: "f1", name: { x: 1 }, parentId: {}, createdAt: "x", updatedAt: null, deletedAt: "never" });
  check(folder.name === "" && folder.parentId === null && folder.deletedAt === undefined,
    "a corrupt folder reads as an unnamed root folder, not a crash or a deletion");
  check(normalizeNoteFolderRecord({ id: "f2", name: 123, parentId: null, createdAt: 1, updatedAt: 2 }).name === "123",
    "a numeric folder name reads as its digits");
  check(normalizeNoteFolderRecord({ name: "no id" }) === null, "a folder without a usable id is dropped");

  // The storage boundary actually calls the normalizers on read + import.
  const storageSrc = readFileSync("src/lib/osler/storage.ts", "utf8");
  check((storageSrc.match(/normalizeNoteRecord<NoteRecord>/g) ?? []).length >= 1, "IndexedDB note reads must normalize");
  check((storageSrc.match(/normalizeNoteFolderRecord<NoteFolderRecord>/g) ?? []).length >= 2, "IndexedDB folder reads and folder imports must normalize");
}

// ── an identical pull changes nothing (round 10 write amplification) ──────
// A sync pull hands back fresh objects for notes already held verbatim.
// The equal-timestamp tie-break used to replace every one, so storage saw
// every note as changed and rewrote the whole store, one awaited IndexedDB
// transaction per note (measured: 2,000 identical notes -> 2,000 identity
// changes -> 2,000 transactions). Identity must survive an identical
// arrival; an equal timestamp with any field different must still win.
{
  const local = [
    note("p1", "body one", 1_000, { tags: ["a"], folderId: null }),
    note("p2", "body two", 2_000, { tags: [], folderId: "f1" }),
  ];
  const pulled = JSON.parse(JSON.stringify(local));
  const { merged, conflicts } = mergeNotesWithConflicts(local, pulled);
  check(conflicts.length === 0, "an identical pull is not a conflict");
  check(merged.length === 2 && merged[0] === local[0] && merged[1] === local[1],
    "identical incoming notes must keep the local objects (identity = no rewrite)");

  // Key order from another client's JSON must not defeat the check.
  const reordered = [{ updatedAt: 1_000, createdAt: 1, folderId: null, tags: ["a"], body: "body one", title: "note p1", id: "p1" }];
  check(mergeNotesWithConflicts(local, reordered).merged[0] === local[0],
    "the same note in a different key order is still the same note");

  // Equal timestamp, different metadata: incoming still wins (tie-break).
  const retagged = [{ ...local[0], tags: ["b"] }];
  const afterRetag = mergeNotesWithConflicts(local, JSON.parse(JSON.stringify(retagged))).merged;
  check(afterRetag[0] !== local[0] && afterRetag[0].tags[0] === "b",
    "an equal-timestamp metadata edit must still go to the incoming copy");

  // Equal timestamp, different body: incoming wins, local text kept as copy.
  const edited = [{ ...local[0], body: "edited elsewhere" }];
  const afterEdit = mergeNotesWithConflicts(local, JSON.parse(JSON.stringify(edited)));
  check(afterEdit.merged.find((n) => n.id === "p1")?.body === "edited elsewhere",
    "an equal-timestamp body edit must still go to the incoming copy");
  check(afterEdit.conflicts.length === 1, "the losing equal-timestamp body is kept as a copy");

  // The storage half: merges persist only changed notes, in one batch,
  // and no merge path awaits one transaction per record any more.
  const storageSrc = readFileSync("src/lib/osler/storage.ts", "utf8");
  check((storageSrc.match(/persistMergedNotes\(current, merged\)/g) ?? []).length === 2,
    "both notes merge paths must persist through the changed-only batch");
  check(!/for \(const note of merged\) await idbPutNote/.test(storageSrc),
    "no notes merge may rewrite every note one transaction at a time");
  const annSrc = readFileSync("src/lib/osler/annotations-store.ts", "utf8");
  check(!/for \(const (item|tombstone) of [^)]+\) \{[^}]*await idbPut\(STORE/.test(annSrc),
    "no annotations merge may await one transaction per record");
  check(!/current\.find\(\(existing\) => existing\.id === item\.id\)/.test(annSrc),
    "annotations import must not scan current per merged record (O(n^2))");
}

// ── the bulk-delete confirm is armed for one selection only ────────────────
// Round 50: notes-studio armed confirmBulkDelete for N notes, then toggling
// the selection, select-all, a tag filter or a move changed the set without
// disarming — the next delete click deleted a set never confirmed (the
// panel already disarmed on toggle/select-all; its move did not).
{
  const studio = readFileSync("src/components/osler/notes-studio.tsx", "utf8");
  const panel = readFileSync("src/components/osler/notes-panel.tsx", "utf8");
  check(/const toggleSelect[\s\S]{0,400}setConfirmBulkDelete\(false\)/.test(studio),
    "studio: changing the selection must disarm the bulk-delete confirm");
  check(/onSelectAllVisible=\{\(\) => \{ setConfirmBulkDelete\(false\);/.test(studio),
    "studio: select-all must disarm the bulk-delete confirm");
  check(/const moveSelected[\s\S]{0,500}setConfirmBulkDelete\(false\)/.test(studio),
    "studio: moving the selection must disarm the bulk-delete confirm");
  check(/const moveSelectedNotes[\s\S]{0,600}setConfirmBulkDelete\(false\)/.test(panel),
    "panel: moving the selection must disarm the bulk-delete confirm");
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} notes conflict problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - a losing note body survives as one conflicted copy, on every device the same one");
