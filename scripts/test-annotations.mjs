#!/usr/bin/env node
/**
 * Reading annotations: `npm run test:annotations`.
 *
 * `src/lib/osler/annotations.ts` holds the decisions an annotation depends on
 * long after it was made, and every one of them fails quietly:
 *
 *  - where a saved annotation lands in the text as it is NOW. Content is
 *    re-published; an editor inserts a sentence above a passage and every
 *    offset below it moves. Landing on the wrong sentence looks like success.
 *  - which annotations could not be placed at all. They must be reported, not
 *    dropped: a student's note disappearing because a paragraph was reworded
 *    is the one failure this feature cannot have.
 *  - the union of two replicas, where a delete on one device must not be
 *    resurrected by the other.
 *  - how big ink is, since handwriting that does not fit the sync document is
 *    handwriting that silently stops syncing.
 *  - the flag, which must read as OFF everywhere it has not been turned on.
 *
 * The DOM half needs a browser; these decisions do not.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild",
  "src/lib/osler/annotations.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.annotations.cjs",
  "--log-level=error",
]);

runNpx([
  "esbuild",
  "src/lib/osler/annotation-tools.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.annotation-tools.cjs",
  "--log-level=error",
]);

runNpx([
  "esbuild",
  "src/lib/osler/annotation-marks.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.annotation-marks.cjs",
  "--log-level=error",
]);

runNpx([
  "esbuild",
  "src/lib/osler/pdf-text-selection.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.pdf-text-selection.cjs",
  "--log-level=error",
]);

runNpx([
  "esbuild",
  "src/lib/osler/annotation-export.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.annotation-export.cjs",
  "--log-level=error",
]);

runNpx([
  "esbuild",
  "src/lib/osler/experimental.ts",
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--alias:@=./src",
  "--outfile=out/.experimental.cjs",
  "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const A = requireBundle("../out/.annotations.cjs");
const T = requireBundle("../out/.annotation-tools.cjs");
const M = requireBundle("../out/.annotation-marks.cjs");
const S = requireBundle("../out/.pdf-text-selection.cjs");
const E = requireBundle("../out/.annotation-export.cjs");
const X = requireBundle("../out/.experimental.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => {
  if (!value) failures.push(`${label}: expected a truthy value, got ${JSON.stringify(value)}`);
};

// ── the bridge into Notes ───────────────────────────────────────────────────
const pdfHighlight = {
  id: "hl-1",
  kind: "highlight",
  source: { type: "pdf", path: "pdfs/cardio.pdf", title: "Cardiology" },
  anchor: { kind: "rects", page: 2, widthPt: 612, heightPt: 792, rects: [10, 20, 30, 12] },
  color: "#fef08a",
  createdAt: 1,
  updatedAt: 1,
  schema: 1,
};
const quotedHighlight = {
  ...pdfHighlight,
  anchor: { ...pdfHighlight.anchor, quote: "Risk factors include smoking, hypertension." },
};
const quotedDraft = A.noteDraftFrom(quotedHighlight);
ok(
  quotedDraft.body.includes("> Risk factors include smoking, hypertension."),
  "a note from a PDF highlight quotes the words that were marked",
);
ok(quotedDraft.title.startsWith("Risk factors"), "and is titled by them, like a text highlight");
ok(quotedDraft.body.includes("Cardiology, page 3"), "while still naming the page");
const pdfDraft = A.noteDraftFrom(pdfHighlight);
ok(pdfDraft.title.includes("p.3"), "a highlight with no quote is titled by its page");
ok(pdfDraft.body.includes("Cardiology, page 3"), "the note says which page the mark is on");
ok(!pdfDraft.body.includes("undefined"), "no placeholder text leaks into the note");
// The way back: the note points at the PDF, at the page the mark is on, in the
// same URL shape the app's own router builds.
eq(A.sourceLinkFor(pdfHighlight), "/pdfs/?article=pdfs%2Fcardio.pdf&page=3", "a PDF mark links to its page");
eq(A.sourceLinkFor(quotedHighlight), "/pdfs/?article=pdfs%2Fcardio.pdf&page=3", "and the link is the same with or without a quote");
ok(pdfDraft.body.includes("](/pdfs/?article=pdfs%2Fcardio.pdf&page=3)"), "the note body carries that link");
eq(
  A.sourceLinkFor({ ...pdfHighlight, source: { type: "article", path: "cardio/stemi.md" }, anchor: { kind: "text", quote: "x", start: 0, end: 1 } }),
  "/library/?article=cardio%2Fstemi.md",
  "an article mark links to the article, with no page",
);
eq(
  A.sourceLinkFor({ ...pdfHighlight, source: { type: "epub", path: "book.epub" } }),
  null,
  "a source with no section of its own gets no link",
);

// ── the identity of a source ────────────────────────────────────────────────
// One document, three names: a self-hosted URL, a cloud URL and a storage key.
// Marks have to be filed under the file, not under whichever name the reader
// happened to hold, or a deployment change loses them.
eq(A.canonicalSourcePath("/osler-content/pdf/cardio/ch3.pdf"), "cardio/ch3.pdf", "a bundled PDF path");
eq(
  A.canonicalSourcePath("https://osler.test/v1/content/pdf/cardio/ch3.pdf?x=1#p2"),
  "cardio/ch3.pdf",
  "a cloud PDF URL, without its origin, query or fragment",
);
eq(A.canonicalSourcePath("content-files/pdf/cardio/ch3.pdf"), "cardio/ch3.pdf", "a storage key");
eq(A.canonicalSourcePath("/osler-content/library/cardio/stemi.md"), "cardio/stemi.md", "a bundled article path");
eq(A.canonicalSourcePath("cardio/stemi.md"), "cardio/stemi.md", "an article path is already an identity");
eq(A.canonicalSourcePath(""), "", "no path is no identity");
// The same document under two names lands on one record, and the id moves with
// the path so the next save cannot leave a second copy behind.
const legacyRecord = {
  ...pdfHighlight,
  id: "/osler-content/pdf/pdfs/cardio.pdf#ink#2",
  source: { type: "pdf", path: "/osler-content/pdf/pdfs/cardio.pdf", title: "Cardiology" },
};
const movedRecord = A.migrateSourceIdentity(legacyRecord);
eq(movedRecord.source.path, "pdfs/cardio.pdf", "a legacy record moves onto its file's path");
eq(movedRecord.id, "pdfs/cardio.pdf#ink#2", "and its id moves with it");
eq(A.migrateSourceIdentity(movedRecord), null, "a record is migrated once, not every load");

// ── one record per stroke ───────────────────────────────────────────────────
// Ink used to be one record per page, so two devices marking the same page kept
// whichever saved last. A record per stroke is what lets the sync merge.
const pageRecord = {
  ...pdfHighlight,
  id: "pdfs/cardio.pdf#ink#3",
  kind: "ink",
  source: { type: "pdf", path: "pdfs/cardio.pdf", title: "Cardiology" },
  anchor: {
    kind: "ink",
    page: 2,
    widthPt: 612,
    heightPt: 792,
    strokes: [
      { points: [10, 20, 30, 40], pressures: [0.5, 0.5] },
      { points: [50, 60, 70, 80], pressures: [0.4, 0.4] },
    ],
  },
};
let minted = 0;
const parts = A.splitPageInkRecord(pageRecord, () => `s${(minted += 1)}`);
eq(parts.length, 2, "a page of two strokes becomes two records");
eq(parts[0].id, "pdfs/cardio.pdf#ink#3#s1", "each record is named after its stroke");
eq(parts[0].anchor.strokes.length, 1, "and holds exactly one stroke");
eq(parts[1].anchor.page, 2, "the page stays the same page");
eq(parts[1].anchor.splitFrom, 1, "and remembers where it sat in the old record");
eq(
  A.splitPageInkRecord({ ...pageRecord, anchor: { ...pageRecord.anchor, strokes: [] } }, () => "x"),
  null,
  "a record with no strokes is not split",
);
eq(A.strokeRecordId("pdfs/cardio.pdf", 3, "s1"), "pdfs/cardio.pdf#ink#3#s1", "the record id names the source, page and stroke");

// ── the backup file ─────────────────────────────────────────────────────────
// Sync only helps a device that is signed in and online; this file is what a
// student has when it is not. It has to round-trip exactly and refuse anything
// that is not one of ours, rather than importing half a file.
const backup = A.buildBackup([pdfHighlight, { ...pdfHighlight, id: "hl-2", deletedAt: 5, updatedAt: 5 }], 1234);
eq(backup.kind, "osler-annotations", "the file says what it is");
eq(backup.version, 1, "and which version");
eq(backup.items.length, 2, "it carries every record, tombstones included");
const reread = A.parseBackup(JSON.stringify(backup));
eq(reread.error, undefined, "a backup reads back without an error");
eq(reread.items.length, 2, "with every record");
eq(reread.items[1].deletedAt, 5, "a tombstone survives the round trip, so a restore cannot resurrect it");
eq(A.parseBackup("not json").error, "unreadable", "a file that is not JSON is refused");
eq(A.parseBackup(JSON.stringify({ hello: 1 })).error, "not-a-backup", "so is JSON that is not ours");
const mixed = A.parseBackup(JSON.stringify({ ...backup, items: [pdfHighlight, { id: "x" }, 7, null] }));
eq(mixed.items.length, 1, "entries that are not annotations are left out");
eq(mixed.skipped, 3, "and counted rather than silently dropped");
eq(
  A.parseBackup(JSON.stringify({ ...backup, items: [{ ...pdfHighlight, source: { type: "pdf", path: "/osler-content/pdf/pdfs/cardio.pdf" } }] })).items[0].source.path,
  "pdfs/cardio.pdf",
  "a restored record is filed under its document, not a URL",
);

// The pens are preferences, and a backup carries them beside the marks, never
// inside them: a restore of the marks and a restore of the pens are two writes
// that cannot reach each other.
const pens = {
  pen: { colour: "#8b5cf6", size: 3, opacity: 0.5, pressure: false, tilt: true, nibAngle: 0.6 },
  marker: { colour: "#f2b01e", size: 3, opacity: 0.45, pressure: false, tilt: false, nibAngle: 0.7853981633974483 },
};
const withPens = A.buildBackup([pdfHighlight], 99, pens);
eq(Object.keys(withPens.tools).length, 2, "the file carries the pens it was given");
eq(withPens.items.length, 1, "and still carries the marks, unchanged");
eq(withPens.items[0].id, pdfHighlight.id, "no mark is rewritten by a pen");
const pensBack = A.parseBackup(JSON.stringify(withPens));
eq(pensBack.tools.pen.colour, "#8b5cf6", "a pen's colour survives the round trip");
eq(pensBack.tools.pen.size, 3, "and its size");
eq(pensBack.tools.pen.pressure, false, "and a switch that was off");
eq(pensBack.tools.marker.tilt, false, "every pen, not just the first");
eq(pensBack.items.length, 1, "and the marks come back with them");
eq(A.parseBackup(JSON.stringify(backup)).tools, undefined, "a file written before the pens existed is still a backup");
const odd = A.parseBackup(JSON.stringify({ ...backup, tools: { pen: { colour: "not a colour", size: 99, opacity: -3 } } }));
eq(odd.tools.pen.colour, T.DEFAULT_TOOL_SETTINGS.pen.colour, "a colour that is not one falls back rather than landing in a stroke");
eq(odd.tools.pen.size, 3, "a size out of range is clamped to the largest there is");
eq(odd.tools.pen.opacity, 0.1, "and an opacity out of range to the faintest");
eq(Object.keys(odd.tools).length, 5, "a file that names one pen still restores a complete set");

// ── the list of a document's marks ─────────────────────────────────────────
const inkA = { id: "a", page: 10, colour: "#2f6fed" };
const inkB = { id: "b", page: 2, colour: "#1f2329" };
const hlC = { id: "c", page: 2, colour: "#f2b01e", quote: "  chest pain  " };
const hlD = { id: "d", page: 2, colour: "#f2b01e", quote: "   " };
const rows = M.markRows("cardio/ch1.pdf", [inkA, inkB], [hlC, hlD]);
eq(rows.map((r) => r.page), [2, 2, 2, 10], "pages come out in numeric order, not string order");
eq(rows.map((r) => r.kind), ["ink", "highlight", "highlight", "ink"], "the ink on a page comes before its highlights");
eq(rows[1].quote, "chest pain", "a quote is trimmed for the row");
eq(rows[2].quote, undefined, "an empty quote leaves the row with nothing to show, rather than blank spaces");
eq(rows.length, 4, "a highlight with no words is still a row: it is still a mark on the page");
eq(M.markRows("cardio/ch1.pdf", [], []).length, 0, "a document with nothing marked lists nothing");
eq(M.markRows("cardio/ch1.pdf", [inkA], []).length, 1, "ink alone still lists");
eq(rows[0].recordId, "cardio/ch1.pdf#ink#2#b", "a row carries the record the mark is stored as");
eq(rows[1].recordId, "cardio/ch1.pdf#hl#2#c", "a highlight is one record per mark, like a stroke");
eq(rows[2].recordId, "cardio/ch1.pdf#hl#2#d", "two highlights on one page keep their own records");
const noted = M.markRows("cardio/ch1.pdf", [inkA], [], { "cardio/ch1.pdf#ink#10#a": "  come back to this  " });
eq(noted[0].note, "come back to this", "a note is attached to the row it belongs to, trimmed");
eq(M.markRows("cardio/ch1.pdf", [inkA], [], { "cardio/ch1.pdf#ink#10#a": "   " })[0].note, undefined, "a blank note is no note");
eq(M.markRows("cardio/ch1.pdf", [inkA], [], { "somewhere/else.pdf#ink#10#a": "x" })[0].note, undefined, "a note filed under another document's record does not land here");
eq(A.markRecordId("cardio/ch1.pdf", "ink", 3, "s1#2"), "cardio/ch1.pdf#ink#3#s1-2", "an id with a hash in it is made safe, the same way the save path does");
eq(A.markRecordId("cardio/ch1.pdf", "highlight", 3), "cardio/ch1.pdf#hl#3", "a highlight with no mark id falls back to the older page record");
eq(A.markIdFromRecordId("cardio/ch1.pdf#hl#3#hl-17-3", "highlight"), "hl-17-3", "a highlight mark reads its own id back out of its record");
eq(A.markIdFromRecordId("cardio/ch1.pdf#hl#3", "highlight"), "page", "an older page record gives one stable name, not a new one every reload");

// ── two devices, one document ───────────────────────────────────────────────
// The merge is what a sync pull does: union of both replicas, newest
// `updatedAt` wins per record, tombstones are ordinary records. These are the
// sequences that decide whether a student loses work, so they are pinned here
// rather than left to a device to discover.
const inkOn = (id, updatedAt, extra = {}) => ({
  schema: 1,
  id,
  kind: "ink",
  source: { type: "pdf", path: "cardio/ch1.pdf" },
  anchor: { kind: "ink", page: 2, widthPt: 612, heightPt: 792, strokes: [{ points: [10, 10, 20, 20] }] },
  createdAt: 1,
  updatedAt,
  ...extra,
});
const ipad = [inkOn("cardio/ch1.pdf#ink#3#a", 10)];
const laptop = [inkOn("cardio/ch1.pdf#ink#3#b", 12)];
const both = A.mergeAnnotations(ipad, laptop);
eq(both.length, 2, "a stroke drawn on each device survives the merge, not one of them");
eq(A.liveAnnotations(both).length, 2, "and both are live");
const deleted = A.mergeAnnotations(
  [{ ...inkOn("cardio/ch1.pdf#ink#3#a", 20), deletedAt: 20 }],
  [inkOn("cardio/ch1.pdf#ink#3#a", 15, { note: "written before the delete" })],
);
eq(deleted.length, 1, "a delete and an edit of the same stroke are one record, not two");
eq(Boolean(deleted[0].deletedAt), true, "and the later delete outranks the older edit");
eq(
  A.liveAnnotations(deleted).length,
  0,
  "so the device that still had the stroke cannot resurrect it",
);
const editedAfter = A.mergeAnnotations(
  [{ ...inkOn("cardio/ch1.pdf#ink#3#a", 20), deletedAt: 20 }],
  [inkOn("cardio/ch1.pdf#ink#3#a", 30, { note: "restored by hand" })],
);
eq(
  A.liveAnnotations(editedAfter).length,
  1,
  "an edit made after a delete wins, which is the rule and worth knowing: newest write wins",
);
const mergedNote = A.mergeAnnotations(
  [inkOn("cardio/ch1.pdf#ink#3#a", 10, { note: "jaw pain" })],
  [inkOn("cardio/ch1.pdf#ink#3#a", 10)],
);
eq(mergedNote[0].note, "jaw pain", "a note written on one device is still on the stroke after a merge");
const twoColours = A.mergeAnnotations(
  [{ schema: 1, id: "cardio/ch1.pdf#hl#3#a", kind: "highlight", source: { type: "pdf", path: "cardio/ch1.pdf" }, anchor: { kind: "rects", page: 2, rects: [1, 2, 3, 4] }, color: "#2f6fed", createdAt: 1, updatedAt: 5 }],
  [{ schema: 1, id: "cardio/ch1.pdf#hl#3#b", kind: "highlight", source: { type: "pdf", path: "cardio/ch1.pdf" }, anchor: { kind: "rects", page: 2, rects: [5, 6, 7, 8] }, color: "#f2b01e", createdAt: 1, updatedAt: 6 }],
);
eq(twoColours.length, 2, "two highlight colours on one page, one from each device, both survive");
eq(twoColours.map((item) => item.color).sort().join(","), "#2f6fed,#f2b01e", "each keeps its own colour");
const legacy = A.mergeAnnotations(
  [{ schema: 1, id: "cardio/ch1.pdf#hl#3", kind: "highlight", source: { type: "pdf", path: "cardio/ch1.pdf" }, anchor: { kind: "rects", page: 2, rects: [1, 2, 3, 4] }, color: "#1f9d55", createdAt: 1, updatedAt: 1 }],
  [twoColours[0]],
);
eq(legacy.length, 2, "an older whole-page highlight record is not lost in the merge; the reader retires it once its mark is written again");

// ── the words under a highlight ─────────────────────────────────────────────
// Two lines of one paragraph, then a line on the next page's column.
const lineA = { box: { x: 0.10, y: 0.20, w: 0.60, h: 0.02 }, text: "Ischaemic heart disease is the leading cause" };
const lineB = { box: { x: 0.10, y: 0.23, w: 0.55, h: 0.02 }, text: "of death worldwide." };
const other = { box: { x: 0.10, y: 0.50, w: 0.60, h: 0.02 }, text: "A line nobody marked" };
const pageTwo = { box: { x: 0.10, y: 0.20, w: 0.60, h: 0.02 }, text: "Atypical presentations are common" };
eq(
  S.textInRects([lineA, lineB, other], [0.10, 0.195, 0.60, 0.06]),
  "Ischaemic heart disease is the leading cause of death worldwide.",
  "a highlight over two lines quotes both of them, in reading order",
);
eq(
  S.textInRects([lineA, lineB], [0.10, 0.195, 0.60, 0.03]),
  "Ischaemic heart disease is the leading cause",
  "and only the lines it actually covers",
);
eq(
  S.textInRects([lineA, lineB], [0.40, 0.195, 0.30, 0.06]),
  "Ischaemic heart disease is the leading cause of death worldwide.",
  "a highlight that starts halfway along a line still quotes the line it marks",
);
eq(
  S.textInRects([lineA, lineB, other], [0.10, 0.70, 0.60, 0.06]),
  "",
  "a mark over a blank part of the page quotes nothing rather than the nearest line",
);
eq(
  S.textInRects([pageTwo], [0.10, 0.195, 0.60, 0.06]),
  "Atypical presentations are common",
  "and the caller decides which page's spans a mark is measured against, so a second page's mark quotes its own words",
);
eq(S.textInRects([lineA], []), "", "a mark with no boxes quotes nothing");
eq(
  S.textInRects([{ box: { x: 0.1, y: 0.2, w: 0.3, h: 0.02 }, text: "   " }], [0.1, 0.19, 0.6, 0.06]),
  "",
  "a blank span is not a quote",
);

// ── marks as text ──────────────────────────────────────────────────────────
const digest = E.marksMarkdown("Cardiology chapter 1", [
  { page: 2, kind: "highlight", quote: "central chest pain", note: "exam favourite" },
  { page: 1, kind: "ink" },
  { page: 1, kind: "highlight" },
]);
eq(digest.startsWith("# Cardiology chapter 1"), true, "a digest names the document");
eq(digest.indexOf("## Page 1") < digest.indexOf("## Page 2"), true, "pages come out in order, not in the order they were marked");
eq(digest.includes("> central chest pain"), true, "a highlight quotes its words");
eq(digest.includes("  exam favourite"), true, "and carries what was written about it");
eq(digest.includes("Ink on the page."), true, "a mark with no words says what it is rather than showing an empty bullet");
eq(E.marksMarkdown("Nothing", []).includes("No marks."), true, "a document with nothing marked says so");
eq(E.digestFilename("Cardiology chapter 1", new Date("2026-12-12T10:00:00Z")), "osler-cardiology-chapter-1-2026-12-12.md", "and the file is named after the document and the day");
eq(E.digestFilename("", new Date("2026-12-12T10:00:00Z")), "osler-marks-2026-12-12.md", "with a fallback when the document has no name");

// ── the way back to a document ─────────────────────────────────────────────
const pdfSource = { type: "pdf", path: "cardio/ch1.pdf", title: "Ch1" };
const articleSource = { type: "article", path: "cardio/notes.md", title: "Notes" };
eq(A.sourceHref(pdfSource, 3), "/pdfs/?article=cardio%2Fch1.pdf&page=3", "a PDF mark opens the reader on its own page");
eq(A.sourceHref(pdfSource), "/pdfs/?article=cardio%2Fch1.pdf", "a PDF with no page opens the reader at the top");
eq(A.sourceHref(articleSource), "/library/?article=cardio%2Fnotes.md", "an article opens the library at the passage");
eq(A.sourceHref({ type: "pdf", path: "" }), null, "a source with no path has no way back");
eq(
  A.sourceLinkFor({ ...pdfHighlight, anchor: { ...pdfHighlight.anchor, page: 2 } }),
  "/pdfs/?article=pdfs%2Fcardio.pdf&page=3",
  "a mark's own link and a document's link agree, page counting included",
);

// ── fingerprint ─────────────────────────────────────────────────────────────
const body = "Ischaemic heart disease presents with chest pain. The pain radiates.";
eq(
  A.fingerprint(body),
  A.fingerprint("Ischaemic heart disease presents with chest pain.\n\n   The pain radiates.  "),
  "whitespace is not a content change"
);
ok(A.fingerprint(body) !== A.fingerprint(body + " And more."), "an added sentence changes the fingerprint");
ok(A.fingerprint("") !== "", "an empty text still has a fingerprint");
ok(A.fingerprint(body).length < 20, "the fingerprint stays short enough to ride in every record");

// ── placing a text anchor ───────────────────────────────────────────────────
const anchor = {
  kind: "text",
  quote: "The pain radiates",
  start: body.indexOf("The pain radiates"),
  end: body.indexOf("The pain radiates") + "The pain radiates".length,
};
eq(
  A.placeTextAnchor(anchor, body),
  { start: body.indexOf("The pain radiates"), end: body.indexOf("The pain radiates") + "The pain radiates".length },
  "unchanged text uses the recorded offsets"
);

const shifted = "A new opening sentence. " + body;
const placed = A.placeTextAnchor(anchor, shifted);
eq(shifted.slice(placed.start, placed.end), "The pain radiates", "a passage moved by an insert is re-found by its quote");
ok(placed.start !== anchor.start, "and it does not keep the stale offset");

// The same sentence twice: the recorded surroundings pick the right copy.
const twice = "Pain radiates to the arm. Pain radiates to the jaw.";
const ctxAnchor = {
  kind: "text",
  quote: "Pain radiates",
  start: twice.indexOf("Pain radiates"),
  end: twice.indexOf("Pain radiates") + "Pain radiates".length,
  before: "",
  after: " to the arm",
};
eq(
  A.placeTextAnchor(ctxAnchor, twice),
  { start: 0, end: 13 },
  "recorded context keeps the first copy"
);
const secondAt = twice.indexOf("Pain radiates", 1);
const secondAnchor = { ...ctxAnchor, start: secondAt, before: ". ", after: " to the jaw" };
eq(
  A.placeTextAnchor(secondAnchor, twice),
  { start: secondAt, end: secondAt + "Pain radiates".length },
  "recorded context keeps the second copy even when offsets are stale"
);
// The marked copy moves far from its old offset while another copy lands near
// it: only the recorded context can tell them apart. This is the case an
// edited article actually produces (a paragraph reordered above a passage).
const beforeEdit =
  "Notes. Pain radiates to the arm. " + "x".repeat(97) + "Notes. Pain radiates to the jaw.";
const jawStart = beforeEdit.indexOf("Pain radiates", beforeEdit.indexOf("Pain radiates") + 1);
const movedAnchor = {
  kind: "text",
  quote: "Pain radiates",
  start: jawStart,
  end: jawStart + "Pain radiates".length,
  before: "Notes. ",
  after: " to the jaw",
};
const afterEdit =
  "Notes. Pain radiates to the jaw. " + "y".repeat(100) + "Notes. Pain radiates to the arm.";
const jawNow = afterEdit.indexOf("Pain radiates");
eq(
  A.placeTextAnchor(movedAnchor, afterEdit),
  { start: jawNow, end: jawNow + "Pain radiates".length },
  "context follows the passage when the nearest copy is the wrong one"
);

// Without usable context the copy nearest the old offset wins, not the first.
const noContext = { kind: "text", quote: "Pain radiates", start: secondAt, end: secondAt + "Pain radiates".length };
eq(
  A.placeTextAnchor(noContext, twice),
  { start: secondAt, end: secondAt + "Pain radiates".length },
  "with no context the nearest copy wins"
);

eq(A.placeTextAnchor(anchor, "Nothing about the heart here."), null, "a removed passage is reported, not guessed");
eq(A.placeTextAnchor({ kind: "text", quote: "", start: 0, end: 0 }, body), null, "an empty quote places nowhere");

// ── what could not be placed ────────────────────────────────────────────────
const items = [
  { id: "a1", kind: "highlight", source: { type: "article", path: "cardio/stemi.md" }, anchor, createdAt: 1, updatedAt: 1, schema: 1 },
  { id: "a2", kind: "highlight", source: { type: "article", path: "cardio/stemi.md" }, anchor: { kind: "text", quote: "gone entirely", start: 5, end: 18 }, createdAt: 2, updatedAt: 2, schema: 1 },
  { id: "a3", kind: "ink", source: { type: "pdf", path: "cardio/ecg.pdf" }, anchor: { kind: "ink", page: 0, width: 1000, height: 1414, strokes: [{ points: [0, 0, 10, 10] }] }, createdAt: 3, updatedAt: 3, schema: 1 },
  { id: "a4", kind: "highlight", source: { type: "article", path: "cardio/stemi.md" }, anchor, createdAt: 4, updatedAt: 4, deletedAt: 4, schema: 1 },
];
const re = A.reanchorAll(items, body);
eq(re.placed.map((p) => p.id), ["a1"], "live text anchors are placed");
eq(re.stale, ["a2"], "a lost passage is reported once, by id");
ok(!re.placed.some((p) => p.id === "a3"), "ink is not placed as text");
ok(!re.placed.some((p) => p.id === "a4"), "a tombstone is not painted");

// ── merging two replicas ────────────────────────────────────────────────────
const live = { id: "m1", kind: "highlight", source: { type: "article", path: "a.md" }, anchor, note: "old words", createdAt: 1, updatedAt: 10, schema: 1 };
const newer = { ...live, note: "new words", updatedAt: 20 };
eq(A.mergeAnnotations([live], [newer]).find((m) => m.id === "m1").note, "new words", "the newer copy wins");
eq(A.mergeAnnotations([newer], [live]).find((m) => m.id === "m1").note, "new words", "whichever side it arrives from");
const tomb = { ...live, note: "", deletedAt: 30, updatedAt: 30 };
const merged = A.mergeAnnotations([live], [tomb]);
eq(merged.length, 1, "a delete and a live copy are one record");
ok(merged[0].deletedAt === 30, "the delete out-ranks the older live copy");
eq(A.liveAnnotations(merged).length, 0, "and it reads as gone");
ok(A.mergeAnnotations([], [live, { ...live, id: "m2", createdAt: 5 }]).map((m) => m.id).join(",") === "m1,m2", "the union is ordered by when it was made");
ok(A.mergeAnnotations([{ bad: true }], [live]).length === 1, "a record without an id is dropped, not merged");

// ── ink ─────────────────────────────────────────────────────────────────────
const straight = [0, 0, 10, 10, 20, 20, 30, 30, 40, 40];
eq(A.compactStroke(straight, 2), [0, 0, 40, 40], "a straight line keeps its ends only");
const corner = [0, 0, 10, 0, 20, 0, 20, 10, 20, 20];
eq(A.compactStroke(corner, 2), [0, 0, 20, 0, 20, 20], "a corner survives thinning");
eq(A.compactStroke([1, 2, 3, 4], 5), [1, 2, 3, 4], "a two-point stroke is kept whole");
eq(A.compactStroke([], 2), [], "an empty stroke stays empty");
ok(A.compactStroke(corner, 0).length >= corner.length, "zero tolerance drops nothing");
ok(A.compactStroke(straight, 2).length % 2 === 0, "thinning never leaves a dangling coordinate");

// Ink size, since a sync document is 2 MB for everything a student marked.
const ink = { id: "i1", kind: "ink", source: { type: "pdf", path: "ecg.pdf" }, anchor: { kind: "ink", page: 0, widthPt: 595, heightPt: 842, strokes: [{ points: A.compactStroke(new Array(2000).fill(0).map((_, i) => (i % 2 ? (i / 2) % 1000 : 500),), 3) }] }, createdAt: 1, updatedAt: 1, schema: 1 };
ok(A.annotationBytes(ink) > 0, "an annotation has a measurable size");
ok(A.totalBytes([ink, live]) > A.annotationBytes(ink), "totals add up");
ok(A.totalBytes([]) === 0, "an empty list is zero bytes");

// ── page space: the same ink on every device ────────────────────────────────
// An iPad at 200% zoom, a phone at 40% and a laptop rotated must all resolve a
// stored stroke to the same place on the page. This mapping is the only thing
// that decides it, so it is pinned here.
const A4 = { widthPt: 595, heightPt: 842 };
const atOrigin = { left: 0, top: 0, width: 595, height: 842 };
const centre = A.toPagePoint(297.5, 421, atOrigin, A4, 0);
ok(Math.abs(centre.x - 297.5) < 0.5 && Math.abs(centre.y - 421) < 0.5, "the centre of the viewport is the centre of the page");

const zoomedIn = { left: 100, top: 50, width: 1190, height: 1684 };
const zoomed = A.toPagePoint(100 + 595, 50 + 842, zoomedIn, A4, 0);
ok(Math.abs(zoomed.x - 297.5) < 0.5 && Math.abs(zoomed.y - 421) < 0.5, "zoom does not move the point on the page");

const rotated = A.toPagePoint(0.25 * 595, 0.5 * 842, atOrigin, A4, 90);
ok(Math.abs(rotated.x - 297.5) < 0.5 && Math.abs(rotated.y - 631.5) < 0.5, "a rotated page maps through the page's own corner");

for (const rotation of [0, 90, 180, 270]) {
  const source = { x: 123.4, y: 456.7 };
  const display = A.toDisplayPoint(source, atOrigin, A4, rotation);
  const back = A.toPagePoint(display.clientX, display.clientY, atOrigin, A4, rotation);
  ok(
    Math.abs(back.x - source.x) < 0.5 && Math.abs(back.y - source.y) < 0.5,
    `screen and page space round-trip at ${rotation} degrees`
  );
}

const samples = [
  { x: 10.25, y: 20.5, pressure: 0.4 },
  { x: 300, y: 400, pressure: 0.9 },
  { x: 594, y: 841, pressure: 1 },
];
const packed = A.encodeInkStroke(samples, A4);
eq(packed.length, samples.length * 3, "each sample costs three numbers");
const decoded = A.decodeInkStroke(packed, A4);
ok(Math.abs(decoded[1].x - 300) < 0.05 && Math.abs(decoded[1].y - 400) < 0.05, "packing keeps the point within a fraction of a point");
ok(Math.abs(decoded[1].pressure - 0.9) < 0.01, "packing keeps the pressure");
eq(A.inkStrokeBytes(packed), packed.length * 5, "a packed sample costs five bytes");
ok(
  A.encodeInkStroke([{ x: -50, y: 5000 }], A4).every((n) => n >= 0 && n <= 65535),
  "a sample outside the page is clamped, not wrapped"
);

// ── into Notes ──────────────────────────────────────────────────────────────
const withNote = { ...live, note: "Ask about the second-line drugs.", anchor: { ...anchor, quote: "The pain radiates to the jaw and arm" } };
const draft = A.noteDraftFrom(withNote, "STEMI");
eq(draft.title, "The pain radiates to the jaw and arm", "the quote is the note title");
ok(draft.body.startsWith("> The pain radiates to the jaw and arm"), "the quote stays a blockquote");
ok(draft.body.includes("Ask about the second-line drugs."), "the student's words are kept");
ok(draft.body.includes("From: [STEMI](/library/?article="), "the last line names where it came from, as a link back to it");
ok(draft.tags.includes("from-reading"), "the note is tagged so it can be found");
const longQuote = A.noteDraftFrom({ ...withNote, anchor: { ...anchor, quote: "x".repeat(120) } });
ok(longQuote.title.length <= 60, "a long quote is shortened for the title");
eq(
  A.noteDraftFrom({
    ...withNote,
    anchor: { ...anchor, quote: "" },
    source: { type: "article", path: "cardio/stemi.md" },
  }).title,
  "cardio/stemi.md",
  "without a quote the source names the note"
);
// The note a mark becomes is named after the mark, so converting twice updates
// one note instead of leaving two copies of the same words behind.
eq(A.noteIdFor("ann-7"), "note-ann-ann-7", "the note id is the mark's id");
eq(A.noteIdFor("ann-7"), A.noteIdFor("ann-7"), "the same mark always names the same note");
ok(A.noteIdFor("ann-7") !== A.noteIdFor("ann-8"), "two marks name two notes");

// ── grouping ────────────────────────────────────────────────────────────────
const groups = A.groupBySource([
  { ...live, id: "g1", source: { type: "article", path: "a.md" }, createdAt: 1, updatedAt: 1 },
  { ...live, id: "g2", source: { type: "article", path: "a.md" }, createdAt: 2, updatedAt: 2 },
  { ...live, id: "g3", source: { type: "article", path: "b.md" }, createdAt: 3, updatedAt: 9 },
  { ...live, id: "g4", source: { type: "article", path: "b.md" }, createdAt: 4, updatedAt: 4, deletedAt: 4 },
]);
eq(groups.length, 2, "two sources make two groups");
eq(groups[0].source.path, "b.md", "the most recently touched source is first");
eq(groups[0].items.length, 1, "a tombstone is not listed");
eq(groups[1].items.map((i) => i.id), ["g1", "g2"], "items stay in the order they were made");

// ── the flag ────────────────────────────────────────────────────────────────
eq(X.isExperimentalOn("annotations"), false, "with no window the experiment is off");

// ── the experiment link ─────────────────────────────────────────────────────
// A device's own list lives in localStorage; this is a stand-in for one.
const store = new Map();
const listeners = [];
globalThis.window = {
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  },
  dispatchEvent: (event) => listeners.push(event),
};

eq(X.applyExperimentFromUrl("").changed, false, "a visit without the parameter changes nothing");
eq(X.applyExperimentFromUrl("?foo=1").search, "?foo=1", "an unrelated query is left exactly as it was");
eq(X.isExperimentalOn("annotations"), false, "and the experiment stays off");
eq(X.applyExperimentFromUrl("?exp=nonsense").changed, false, "a name the build does not know turns nothing on");
eq(X.isExperimentalOn("annotations"), false, "an unknown name leaves the flag off");
const on = X.applyExperimentFromUrl("?exp=annotations");
eq(on.changed, true, "the link turns the experiment on");
eq(on.search, "", "the parameter is taken out of the address");
eq(X.isExperimentalOn("annotations"), true, "and the device now has it on");
eq(X.applyExperimentFromUrl("?exp=annotations").changed, false, "opening the same link twice does not reload twice");
const off = X.applyExperimentFromUrl("?exp=");
eq(off.changed, true, "an empty value turns the device's experiments off");
eq(X.isExperimentalOn("annotations"), false, "and the flag is off again");
eq(X.applyExperimentFromUrl("?exp=&keep=1").search, "?keep=1", "other parameters survive the cleanup");
delete globalThis.window;

eq(X.EXPERIMENTAL_FEATURES.includes("annotations"), true, "the feature is registered by name");
eq(typeof X.setExperimentalOn, "function", "the flag can be turned on deliberately");

// ── the pen's stored settings ───────────────────────────────────────────────
// A record written before the pen changed carries opacity 0.9 from the old
// default, and a stored value outranks a new default for ever: without a
// migration the reader would keep the lighter pen however the defaults change.
const oldPen = { colour: "#2f6fed", size: 2, opacity: 0.9, pressure: true, tilt: true, nibAngle: Math.PI / 4 };
eq(T.readToolSettings(JSON.stringify({ pen: oldPen })).pen.opacity, 1, "an untouched old pen comes back at full opacity");
eq(T.readToolSettings(JSON.stringify({ pen: oldPen })).pen.tilt, true, "tilt shapes the line again (v4)");
eq(T.readToolSettings(JSON.stringify({ pen: { ...oldPen, pressure: false, tilt: false }, v: 3 })).pen.pressure, true, "a v3 constant-width record gets pressure back");
eq(T.readToolSettings(JSON.stringify({ pen: { ...oldPen, pressure: false, tilt: false }, v: 3 })).mono.pressure, false, "the technical pen stays constant");
const preset = { id: "p1", tool: "pen", colour: "#e5484d", size: 3, opacity: 0.8, nibAngle: Math.PI / 3 };
const withPresets = T.serialiseToolSettings(T.DEFAULT_TOOL_SETTINGS, [preset, { ...preset, id: "p2", colour: "#30a46c" }]);
eq(T.readPenPresets(withPresets).length, 2, "extra pens survive a write and a read, unlimited");
eq(T.readPenPresets(withPresets)[0].colour, "#e5484d", "with their own colour");
eq(T.readPenPresets(JSON.stringify({ presets: [{ id: "x", tool: "nope" }, null, 7] })).length, 0, "junk presets are dropped, not crashed on");
eq(T.readPenPresets(null).length, 0, "no record, no presets");
eq(T.readToolSettings(JSON.stringify({ pen: { ...oldPen, opacity: 0.6 } })).pen.opacity, 0.6, "a pen the student dimmed itself is left alone");
const written = T.serialiseToolSettings({ ...T.DEFAULT_TOOL_SETTINGS, pen: { ...T.DEFAULT_TOOL_SETTINGS.pen, opacity: 0.9 } });
eq(T.readToolSettings(written).pen.opacity, 0.9, "and a dimmed pen survives a write and a read, so the migration runs once");
eq(T.readToolSettings(null).pen.opacity, 1, "a first visit starts at the new pen");

// ── report ──────────────────────────────────────────────────────────────────
if (failures.length) {
  console.error(`test-annotations: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-annotations: all checks passed");
