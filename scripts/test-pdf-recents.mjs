#!/usr/bin/env node
/**
 * Where a student left off in the PDFs section: `npm run test:pdf-recents`.
 *
 * `src/lib/osler/pdf-recents.ts` keeps the shelf's short "continue reading"
 * list in local storage. Every failure here is silent in a browser: a bad entry
 * crashes the shelf render, a duplicate fills the row with one book, a refused
 * storage write throws inside an event handler, and a corrupt value loses the
 * list for good. So each of those is pinned here.
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

mkdirSync("out", { recursive: true });
runNpx([
  "esbuild", "src/lib/osler/pdf-recents.ts", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src", "--outfile=out/.pdf-recents.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const {
  readPdfRecents, recordPdfRecent, PDF_RECENTS_KEY, PDF_RECENTS_LIMIT,
} = requireBundle("../out/.pdf-recents.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

/** A stand-in for localStorage, with hooks for the failure modes. */
function fakeStorage(initial = null, opts = {}) {
  let value = initial;
  return {
    getItem(key) {
      if (opts.throwOnGet) throw new Error("denied");
      return key === PDF_RECENTS_KEY ? value : null;
    },
    setItem(key, next) {
      if (opts.throwOnSet) throw new Error("quota");
      if (key === PDF_RECENTS_KEY) value = next;
    },
    get raw() { return value; },
  };
}

const open = (file, category = "pdf", title = file, at = 1000) =>
  ({ file, category, title, at });

// --- empty and unreadable storage -------------------------------------------
eq(readPdfRecents(fakeStorage()), [], "nothing stored means nothing to continue");
eq(readPdfRecents(null), [], "a browser with no storage at all is not an error");
eq(readPdfRecents(fakeStorage("not json")), [], "a corrupt value reads as empty instead of throwing");
eq(readPdfRecents(fakeStorage('{"file":"a.pdf"}')), [], "an object instead of a list reads as empty");
eq(
  readPdfRecents(fakeStorage(JSON.stringify([{ file: "a.pdf" }, null, "x", open("b.pdf")]))).map((r) => r.file),
  ["b.pdf"],
  "entries missing a field are dropped, the rest survive",
);
eq(
  readPdfRecents(fakeStorage("[]", { throwOnGet: true })),
  [],
  "a storage that refuses reads is not an error",
);

// --- recording --------------------------------------------------------------
const first = fakeStorage();
recordPdfRecent(open("cardiology/gold.pdf", "pdf", "GOLD 2026"), first);
eq(
  JSON.parse(first.raw).map((r) => r.file),
  ["cardiology/gold.pdf"],
  "opening a document stores it",
);

const second = fakeStorage();
recordPdfRecent(open("a.pdf", "pdf", "A", 1000), second);
const afterSecond = recordPdfRecent(open("b.pdf", "pdf", "B", 2000), second);
eq(afterSecond.map((r) => r.file), ["b.pdf", "a.pdf"], "the newest document is first");

const dedupe = fakeStorage();
recordPdfRecent(open("a.pdf", "pdf", "A", 1000), dedupe);
recordPdfRecent(open("b.pdf", "pdf", "B", 2000), dedupe);
const reopened = recordPdfRecent(open("a.pdf", "pdf", "A", 3000), dedupe);
eq(reopened.map((r) => r.file), ["a.pdf", "b.pdf"], "reopening moves a document to the front");
eq(reopened.length, 2, "and never duplicates it");

// The same relative path can live in two categories, and they are two entries:
// one is the migrated copy, the other a PDF the move has not reached.
const categories = fakeStorage();
recordPdfRecent(open("gold.pdf", "pdf", "Gold (pdf)", 1000), categories);
const bothCategories = recordPdfRecent(open("gold.pdf", "library", "Gold (library)", 2000), categories);
eq(bothCategories.length, 2, "the same path in two categories is two entries, not one");

// --- the cap ----------------------------------------------------------------
const capped = fakeStorage();
for (let i = 0; i < PDF_RECENTS_LIMIT + 4; i++) {
  recordPdfRecent(open(`doc-${i}.pdf`, "pdf", `Doc ${i}`, 1000 + i), capped);
}
const capList = readPdfRecents(capped);
eq(capList.length, PDF_RECENTS_LIMIT, "the list stops at the limit");
eq(capList[0].file, `doc-${PDF_RECENTS_LIMIT + 3}.pdf`, "and keeps the newest ones");

// --- ordering on read -------------------------------------------------------
eq(
  readPdfRecents(fakeStorage(JSON.stringify([open("old.pdf", "pdf", "Old", 1000), open("new.pdf", "pdf", "New", 5000)])))
    .map((r) => r.file),
  ["new.pdf", "old.pdf"],
  "a stored list is ordered newest-first on read, not trusted as written",
);

// --- a refused write --------------------------------------------------------
const refused = fakeStorage(null, { throwOnSet: true });
const returned = recordPdfRecent(open("a.pdf", "pdf", "A", 1000), refused);
eq(returned.map((r) => r.file), ["a.pdf"], "a refused write still returns the list for this session");
eq(readPdfRecents(refused), [], "and nothing is claimed to have been stored");

if (failures.length) {
  console.error(`test:pdf-recents - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:pdf-recents - ok");
