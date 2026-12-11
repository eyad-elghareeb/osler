#!/usr/bin/env node
/**
 * EPUB highlight persistence: `npm run test:epub-highlights`.
 *
 * `src/lib/osler/epub/highlights.ts` keeps a book's highlights in the synced
 * settings blob, so every payload it reads can arrive from another device and
 * is treated as untrusted. Nothing tested it, and every failure mode is quiet:
 * a bad record that reaches the rendition paints a stray box, a good record
 * that is dropped loses the user's highlight on the next sync, and a color
 * string that is not validated ends up in an inline style.
 *
 * The contract these assertions pin: invalid records are dropped rather than
 * repaired, valid ones survive a round trip, text is capped, the stored list is
 * capped, and an upsert replaces the highlight on the same range instead of
 * stacking a second one on top of it.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/epub/highlights.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.epub-highlights.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const {
  parseEpubHighlights,
  createEpubHighlight,
  upsertEpubHighlight,
  dropEpubHighlight,
  epubProgressKey,
} = requireBundle("../out/.epub-highlights.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const LIMIT = 500;
const TEXT_LIMIT = 2000;

// --- keys ------------------------------------------------------------------
eq(epubProgressKey("library/book.epub"), "epub-progress:library/book.epub", "the progress key is per book");

// --- unreadable payloads are empty, never a throw --------------------------
for (const [raw, label] of [[null, "null"], ["", "empty string"], ["{not json", "truncated JSON"], ['"a string"', "a JSON string"], ["{}", "an object"], ["[1,2,3]", "numbers"]]) {
  eq(parseEpubHighlights(raw), [], `parseEpubHighlights(${label}) is empty`);
}

// --- per-record validation -------------------------------------------------
const valid = { id: "h1", cfi: "epubcfi(/6/4!/2/2)", color: "yellow", text: "a line", createdAt: "2026-01-01T00:00:00.000Z" };
eq(parseEpubHighlights(JSON.stringify([valid])), [valid], "a valid record survives untouched");

const invalid = [
  ["no id", { ...valid, id: "" }],
  ["no cfi", { ...valid, cfi: "" }],
  ["non-string cfi", { ...valid, cfi: 42 }],
  ["no color", { ...valid, color: "" }],
  ["a colour name", { ...valid, color: "yellowish" }],
  ["a css function", { ...valid, color: "rgba(0,0,0,0.2)" }],
  ["not an object", "h1"],
  ["null", null],
];
for (const [label, record] of invalid) {
  eq(parseEpubHighlights(JSON.stringify([record])), [], `a record with ${label} is dropped`);
}

// A legacy raw hex is still accepted: those records exist in the wild.
eq(parseEpubHighlights(JSON.stringify([{ ...valid, color: "#fde047" }])).length, 1, "a legacy hex colour is accepted");
eq(parseEpubHighlights(JSON.stringify([{ ...valid, color: "#abc" }])).length, 1, "a short hex colour is accepted");

// A missing text or createdAt is repaired, not fatal: the highlight itself is
// still anchored by its cfi.
const repaired = parseEpubHighlights(JSON.stringify([{ id: "h1", cfi: "c", color: "green" }]));
eq(repaired.length, 1, "a record with no text or createdAt is kept");
eq(repaired[0].text, "", "a missing text becomes empty");
eq(typeof repaired[0].createdAt, "string", "a missing createdAt becomes a timestamp");

// Long text is clipped, and only the stored copy is clipped.
const long = "x".repeat(TEXT_LIMIT + 500);
const clipped = parseEpubHighlights(JSON.stringify([{ ...valid, text: long }]));
eq(clipped[0].text.length, TEXT_LIMIT, "stored text is clipped to the cap");
eq(clipped[0].cfi, valid.cfi, "clipping the text does not touch the anchor");

// One bad record does not take the good ones with it.
const mixed = parseEpubHighlights(JSON.stringify([valid, { ...valid, id: "" }, { ...valid, id: "h2", cfi: "c2" }]));
eq(mixed.map((item) => item.id), ["h1", "h2"], "bad records are skipped, good ones kept");

// --- caps ------------------------------------------------------------------
const many = Array.from({ length: LIMIT + 100 }, (_, i) => ({ ...valid, id: `h${i}`, cfi: `c${i}` }));
const capped = parseEpubHighlights(JSON.stringify(many));
eq(capped.length, LIMIT, "the parsed list is capped");
eq(capped[0].id, "h0", "the cap keeps the oldest highlights first");

// --- create ----------------------------------------------------------------
const created = createEpubHighlight({ cfi: "c1", text: "hello", color: "blue" });
eq(created.cfi, "c1", "create keeps the anchor");
eq(created.color, "blue", "create keeps the palette key");
eq(created.text, "hello", "create keeps the text");
eq(typeof created.id === "string" && created.id.length > 0, true, "create gives the highlight an id");
eq(created.id === createEpubHighlight({ cfi: "c2", text: "x", color: "blue" }).id, false, "two highlights never share an id");
eq(createEpubHighlight({ cfi: "c", text: long, color: "blue" }).text.length, TEXT_LIMIT, "create clips long text");

// --- upsert / drop ---------------------------------------------------------
const first = { ...created, id: "a", cfi: "same" };
const second = { ...created, id: "b", cfi: "same", text: "edited" };
const upserted = upsertEpubHighlight([first], second);
eq(upserted.length, 1, "an upsert on the same range replaces instead of stacking");
eq(upserted[0].id, "b", "the replacement wins");

const untouched = upsertEpubHighlight([first, { ...first, id: "c", cfi: "other" }], second);
eq(untouched.map((item) => item.id), ["c", "b"], "an upsert leaves other highlights alone and puts the new one last");

const overflow = upsertEpubHighlight(many.slice(0, LIMIT), { ...valid, id: "new", cfi: "new" });
eq(overflow.length, LIMIT, "an upsert keeps the list capped");
eq(overflow[overflow.length - 1].id, "new", "the newest highlight is the one kept at the cap");
eq(overflow.some((item) => item.id === "h0"), false, "the oldest highlight is the one dropped at the cap");

eq(dropEpubHighlight([first, { ...first, id: "c", cfi: "other" }], "same").map((item) => item.id), ["c"], "drop removes only the matching range");
eq(dropEpubHighlight([first], "missing").length, 1, "dropping an unknown range changes nothing");

if (failures.length) {
  console.error(`test:epub-highlights - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:epub-highlights - ok");
