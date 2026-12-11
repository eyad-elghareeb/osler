#!/usr/bin/env node
/**
 * EPUB chapter list: `npm run test:epub-manifest`.
 *
 * `src/lib/osler/epub/manifest.ts` turns a book into the flat chapter list the
 * reader navigates and reports progress against. Two sources: the navigation
 * document, and the OPF spine when the book ships no usable navigation. A wrong
 * list is silent — the book still opens, but the chapter menu mislabels its
 * rows and "which chapter am I in?" answers with the neighbouring chapter, so
 * the reading position and the highlights land in the wrong place.
 *
 * The contract these assertions pin: hrefs normalise the same way on both
 * sides of a match, a label always exists (navigation label, then the filename,
 * then the href), nesting is capped, the spine fallback skips what a reader
 * cannot land on, and the active chapter resolves by href first and by the
 * closest preceding spine index otherwise.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/epub/manifest.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.epub-manifest.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { normalizeHref, prettifySectionLabel, chaptersFromNav, chaptersFromSpine, activeChapterIndex } = requireBundle("../out/.epub-manifest.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

/** A book whose spine answers `get()` for the hrefs it knows. */
const book = (spineHrefs, extraItems = []) => {
  const spineItems = [...spineHrefs, ...extraItems].map((item) => (typeof item === "string" ? { href: item } : item));
  return {
    spine: {
      spineItems,
      get: (href) => {
        const index = spineItems.findIndex((item) => item.href === href);
        return index >= 0 ? { index } : undefined;
      },
    },
  };
};

// --- hrefs -----------------------------------------------------------------
eq(normalizeHref("ch1.xhtml"), "ch1.xhtml", "a plain href is unchanged");
eq(normalizeHref("ch1.xhtml#frag"), "ch1.xhtml", "a fragment is dropped");
eq(normalizeHref("./ch1.xhtml"), "ch1.xhtml", "a leading ./ is dropped");
eq(normalizeHref("/ch1.xhtml"), "ch1.xhtml", "a leading / is dropped");
eq(normalizeHref("Text/ch1.xhtml#a#b"), "Text/ch1.xhtml", "only the fragment is dropped, not the path");
eq(normalizeHref("#frag"), "", "a fragment-only href normalises to nothing");
eq(normalizeHref(""), "", "an empty href stays empty");

// --- labels ----------------------------------------------------------------
eq(prettifySectionLabel("ch-03_body.xhtml"), "Ch 03 Body", "separators become spaces and words are capitalised");
eq(prettifySectionLabel("chapter%2001.xhtml"), "Chapter 01", "percent-encoding is decoded");
eq(prettifySectionLabel("Text/part_one.html"), "Part One", "the directory is not part of the label");
eq(prettifySectionLabel("chapter%2.xhtml"), "Chapter%2", "malformed encoding keeps the raw name instead of throwing");
eq(prettifySectionLabel("123.xhtml"), "", "a name with no letters yields no label");
eq(prettifySectionLabel(".xhtml"), "", "a bare extension yields no label");
eq(prettifySectionLabel("\u0627\u0644\u0641\u0635\u0644.xhtml"), "\u0627\u0644\u0641\u0635\u0644", "an Arabic filename is a usable label");

// --- navigation document ---------------------------------------------------
const navBook = book(["ch1.xhtml", "ch2.xhtml", "ch3.xhtml"]);
const nav = [
  { label: "Cover", href: "ch1.xhtml", subitems: [{ label: "Title page", href: "ch1.xhtml#title" }] },
  { label: "  Chapter Two  ", href: "./ch2.xhtml" },
  { label: "", href: "ch3.xhtml" },
  { label: "No href" },
];
const chapters = chaptersFromNav(navBook, nav);
eq(chapters.map((c) => c.label), ["Cover", "Title page", "Chapter Two", "Ch3"], "nav labels are trimmed and fall back to the filename");
eq(chapters.map((c) => c.depth), [0, 1, 0, 0], "subitems carry their depth");
eq(chapters.map((c) => c.index), [0, 0, 1, 2], "spine indices resolve, fragments and ./ included");
eq(chapters[2].href, "./ch2.xhtml", "the href is kept as the book wrote it");
eq(chaptersFromNav(navBook, undefined), [], "no navigation document is an empty list");
eq(chaptersFromNav(navBook, []), [], "an empty navigation document is an empty list");

// Nesting deeper than the display cap flattens onto it instead of growing.
let deep = { label: "deep", href: "ch3.xhtml" };
for (let i = 0; i < 8; i++) deep = { label: `level ${i}`, href: "ch3.xhtml", subitems: [deep] };
const deepChapters = chaptersFromNav(navBook, [deep]);
eq(Math.max(...deepChapters.map((c) => c.depth)), 4, "nesting is capped for display");
eq(deepChapters.length, 9, "every entry is still listed when nesting is capped");

// --- spine fallback --------------------------------------------------------
const spineBook = book(
  [{ href: "cover.xhtml", index: 0 }, { href: "ch1.xhtml", index: 1 }, { href: "notes.xhtml", index: 2 }],
  [{ href: "hidden.xhtml", index: 3, linear: false }, { index: 4 }, { href: "", index: 5 }],
);
const fromSpine = chaptersFromSpine(spineBook, (n) => `Section ${n}`);
eq(fromSpine.map((c) => c.href), ["cover.xhtml", "ch1.xhtml", "notes.xhtml"], "non-linear, href-less and empty-href items are skipped");
eq(fromSpine.map((c) => c.index), [0, 1, 2], "spine indices are carried through");
eq(fromSpine.map((c) => c.depth), [0, 0, 0], "spine chapters are flat");
eq(fromSpine.map((c) => c.label), ["Cover", "Ch1", "Notes"], "a readable filename is the label");

const numbered = chaptersFromSpine(book([{ href: "1.xhtml", index: 0 }, { href: "2.xhtml", index: 1 }]), (n) => `Section ${n}`);
eq(numbered.map((c) => c.label), ["Section 1", "Section 2"], "the localized label numbers the sections it kept");

const missingIndex = chaptersFromSpine(book([{ href: "a.xhtml" }]), (n) => `S${n}`);
eq(missingIndex[0].index, -1, "a spine item with no index reports -1");

// --- active chapter --------------------------------------------------------
const list = [
  { label: "One", href: "ch1.xhtml", depth: 0, index: 0 },
  { label: "Two", href: "ch2.xhtml", depth: 0, index: 2 },
  { label: "Three", href: "ch3.xhtml", depth: 0, index: 5 },
];
eq(activeChapterIndex(list, "ch2.xhtml", 2), 1, "an exact href match wins");
eq(activeChapterIndex(list, "ch2.xhtml#part", 9), 1, "the href match ignores the reader's fragment");
eq(activeChapterIndex(list, "./ch3.xhtml", 5), 2, "the href match normalises both sides");
eq(activeChapterIndex(list, "unknown.xhtml", 4), 1, "without an href match the closest preceding chapter wins");
eq(activeChapterIndex(list, "", 5), 2, "an empty href falls back to the spine index");
eq(activeChapterIndex(list, "", 1), 0, "a section between two chapters belongs to the earlier one");
eq(activeChapterIndex(list, "", 0), 0, "the first section belongs to the first chapter");
eq(activeChapterIndex(list, "", -1), -1, "nothing is active before the spine starts");
eq(activeChapterIndex([], "ch1.xhtml", 3), -1, "an empty chapter list has no active chapter");
eq(activeChapterIndex(list, "", 99), 2, "a spine index past the last chapter keeps the last chapter");

// A TOC that points two entries at one spine file: the later entry is the one
// the reader is actually inside.
const shared = [
  { label: "Part A", href: "ch1.xhtml", depth: 0, index: 0 },
  { label: "Part B", href: "ch1.xhtml", depth: 0, index: 0 },
];
eq(activeChapterIndex(shared, "", 0), 1, "the last entry at a shared spine index wins");

// Chapters whose index could not be resolved must not capture the position.
const unresolved = [
  { label: "Broken", href: "gone.xhtml", depth: 0, index: -1 },
  { label: "Real", href: "ch1.xhtml", depth: 0, index: 0 },
];
eq(activeChapterIndex(unresolved, "other.xhtml", 0), 1, "an unresolvable chapter is skipped");

if (failures.length) {
  console.error(`test:epub-manifest - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:epub-manifest - ok");
