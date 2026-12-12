#!/usr/bin/env node
/**
 * The PDF shelf split: `npm run test:pdf-shelf`.
 *
 * `src/lib/osler/pdfs.ts` decides which library files belong to the PDFs
 * section and which stay in the Library. Every failure mode here is silent and
 * shows up as content the student cannot find: a folder pruned because its
 * only PDF was removed, a text article leaking into the shelf, or a PDF that
 * survives into the Library tree and gets counted twice.
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

mkdirSync("out", { recursive: true });
runNpx([
  "esbuild", "src/lib/osler/pdfs.ts", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src", "--outfile=out/.pdfs.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const {
  isPdfPath, pdfArticles, textArticles, pdfOnlyTree, withoutPdfFiles, buildPdfTree, countPdfs, countPdfFolders,
  pdfShelfPath, mergeContentTrees, pdfShelfTree, sortPdfNodes, pdfLeaves, normalizePdfText, searchPdfShelf,
} = requireBundle("../out/.pdfs.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const leaf = (path, title, files) => ({ uid: path || "root", title, type: "library", path, files, items: [] });
const folder = (path, title, items, files = []) => ({ uid: path || "root", title, type: "library", path, files, items });

// --- what counts as a PDF --------------------------------------------------
eq(isPdfPath("ent/ENT E-book.pdf"), true, "a pdf path is a pdf");
eq(isPdfPath("ent/ENT E-book.PDF"), true, "the extension is case-insensitive");
eq(isPdfPath("ent/notes.md"), false, "a markdown article is not a pdf");
eq(isPdfPath("ent/guidelines.pdf.txt"), false, "a pdf name inside another extension is not a pdf");
eq(isPdfPath(null), false, "a null path is not a pdf");
eq(isPdfPath(""), false, "an empty path is not a pdf");

// --- the shelf link a studio row copies ------------------------------------
// The studio's "Open on the PDFs shelf" / "Copy shelf link" controls are built
// from this, so a null here means the PDF is in the studio with no way to reach
// it on the shelf. The category move is what broke it: the rule used to know
// only the Library prefix.
eq(pdfShelfPath("content-files/pdf/cardiology/gold.pdf"), "cardiology/gold.pdf", "a pdf-category key maps to its path inside the category");
eq(pdfShelfPath("content-files/pdf/gold.pdf"), "gold.pdf", "a pdf at the category root maps to its bare file name");
eq(pdfShelfPath("content-files/library/ent/ENT E-book.pdf"), "ent/ENT E-book.pdf", "a not-yet-moved library PDF maps to the same relative path");
eq(pdfShelfPath("content-files/pdf/cardiology/gold.pdf.meta.json"), null, "a sidecar is not a PDF to open");
eq(pdfShelfPath("content-files/qbank/pack.json"), null, "a non-PDF key gets no shelf link");
eq(pdfShelfPath("content-files/pdf/"), null, "a folder key gets no shelf link");
eq(pdfShelfPath(null), null, "a node with no key gets no shelf link");
eq(pdfShelfPath("content-files/staging/gold.pdf"), null, "a key outside the two categories gets no shelf link");

// --- the shelf on an instance where the move has not run -------------------
// The shelf reads the `pdf` category, but a deployed instance can still hold
// every PDF under `library/`. An empty pdf manifest must not mean an empty
// shelf: that would hide documents that are sitting right there.
const emptyPdfTree = [];
const legacyLibrary = [
  leaf("cardiology/", "Cardiology", ["stemi.md", "gold.pdf"]),
  leaf("ent/", "ENT", ["notes.md"]),
];
const legacyShelf = buildPdfTree(pdfShelfTree(emptyPdfTree, legacyLibrary), [
  { file: "cardiology/gold.pdf", title: "GOLD 2026", contentType: "pdf" },
]);
const legacyFiles = [];
(function walk(nodes) {
  for (const node of nodes) {
    if (node.items.length === 0) legacyFiles.push(node.uid);
    else walk(node.items);
  }
})(legacyShelf);
eq(legacyFiles, ["cardiology/gold.pdf"], "a PDF still under library/ reaches the shelf when the pdf manifest is empty");
eq(legacyShelf.length, 1, "the legacy text article is not pulled onto the shelf with it");

// After the move the same shelf is the pdf category alone — the union empties
// itself, so no flag has to record that a migration ran.
const migratedPdf = [leaf("cardiology/", "Cardiology", ["gold.pdf"])];
const migratedLibrary = [leaf("cardiology/", "Cardiology", ["stemi.md"])];
eq(
  pdfShelfTree(migratedPdf, migratedLibrary).flatMap((n) => n.files),
  ["gold.pdf"],
  "once the file has moved, the library half contributes nothing",
);

// Half migrated: the same document in both categories is one shelf entry, and
// the copy in the new category wins.
const bothSides = pdfShelfTree(
  [leaf("cardiology/", "Cardiology", ["gold.pdf"])],
  [leaf("cardiology/", "Cardiology (old)", ["gold.pdf", "nice.pdf"])],
);
eq(bothSides.length, 1, "a folder that exists in both categories merges into one node");
eq(bothSides[0].files, ["gold.pdf", "nice.pdf"], "the folder holds each file once");
eq(bothSides[0].title, "Cardiology", "the pdf category's folder title wins");

// Folders that exist on only one side survive, nested ones included.
const union = mergeContentTrees(
  [folder("cardiology/", "Cardiology", [leaf("cardiology/acute/", "Acute", ["stemi.pdf"])])],
  [folder("cardiology/", "Cardiology", [leaf("cardiology/chronic/", "Chronic", ["hf.pdf"])]), leaf("ent/", "ENT", ["book.pdf"])],
);
eq(union.length, 2, "a top-level folder from either side is kept");
eq(union[0].items.map((n) => n.path), ["cardiology/acute/", "cardiology/chronic/"], "subfolders merge under the shared parent");
eq(union[1].path, "ent/", "a folder only the library has still appears");
eq(mergeContentTrees([], []), [], "two empty trees merge to nothing");

// --- display order, including Arabic folder names ---------------------------
// The manifest arrives in storage order, so an Arabic folder used to land after
// every Latin one and its own letters sat in byte order. The shelf sorts with a
// collator instead, and an admin's explicit order still wins.
const mixedShelf = [
  leaf("قلب/", "قلب", ["a.pdf"]),
  leaf("peds/", "أطفال", ["b.pdf"]),
  leaf("ent/", "ENT", ["c.pdf"]),
  leaf("gi/", "الجهاز الهضمي", ["d.pdf"]),
  leaf("med/", "باطنة", ["e.pdf"]),
  leaf("chest/", "صدر", ["f.pdf"]),
];
eq(
  sortPdfNodes(mixedShelf, "ar").map((n) => n.title),
  ["أطفال", "الجهاز الهضمي", "باطنة", "صدر", "قلب", "ENT"],
  "in the Arabic UI an Arabic folder name comes first and sorts by its own alphabet",
);
eq(
  sortPdfNodes(mixedShelf, "en").map((n) => n.title),
  ["ENT", "أطفال", "الجهاز الهضمي", "باطنة", "صدر", "قلب"],
  "in the English UI the Latin folder leads, and the Arabic names still sort by their alphabet",
);
eq(
  sortPdfNodes(mixedShelf, "ar").map((n) => n.uid),
  sortPdfNodes(mixedShelf, "ar").map((n) => n.uid),
  "the order is stable across runs",
);

const ordered = sortPdfNodes([
  { ...leaf("b/", "باطنة", ["b.pdf"]), order: 2 },
  { ...leaf("a/", "Anatomy", ["a.pdf"]), order: 1 },
  leaf("c/", "قلب", ["c.pdf"]),
]).map((n) => n.title);
eq(ordered, ["Anatomy", "باطنة", "قلب"], "an explicit order still wins, and unordered nodes come after the ordered ones");

const nested = sortPdfNodes([
  folder("year/", "السنة", [leaf("year/b/", "قلب", ["b.pdf"]), leaf("year/a/", "أطفال", ["a.pdf"])]),
]);
eq(nested[0].items.map((n) => n.title), ["أطفال", "قلب"], "subfolders are sorted too, not only the top level");
eq(
  sortPdfNodes([leaf("x/", "Lecture 10", ["x.pdf"]), leaf("y/", "Lecture 2", ["y.pdf"])]).map((n) => n.title),
  ["Lecture 2", "Lecture 10"],
  "numbers compare by value, so Lecture 2 comes before Lecture 10",
);

// --- sort modes -------------------------------------------------------------
// The shelf offers three orders, and the one that must never break is the
// admin's: an explicit `order` is a decision, not a default to be overridden by
// a view preference.
const sortable = [
  leaf("z.pdf", "Zebra", ["z.pdf"]),
  folder("a/", "Anatomy", [leaf("a/b.pdf", "Bones", ["b.pdf"])]),
  leaf("m.pdf", "Midwifery", ["m.pdf"]),
];

eq(
  sortPdfNodes(sortable, "en", "name").map((n) => n.title),
  ["Anatomy", "Midwifery", "Zebra"],
  "by name, folders and documents interleaved",
);
eq(
  sortPdfNodes(sortable, "en", "folders").map((n) => n.title),
  ["Anatomy", "Midwifery", "Zebra"],
  "folders first, then the documents by name",
);
eq(
  sortPdfNodes([
    leaf("z.pdf", "Zebra", ["z.pdf"]),
    folder("a/", "Anatomy", [leaf("a/b.pdf", "Bones", ["b.pdf"])]),
  ], "en", "folders").map((n) => n.title),
  ["Anatomy", "Zebra"],
  "and the folder still leads when its name sorts last",
);
eq(
  sortPdfNodes(sortable, "en", "recent", new Map([["z.pdf", 0], ["m.pdf", 1]])).map((n) => n.title),
  ["Zebra", "Midwifery", "Anatomy"],
  "recent puts the opened documents first, in the order they were opened",
);
eq(
  sortPdfNodes(sortable, "en", "recent", new Map()).map((n) => n.title),
  ["Anatomy", "Midwifery", "Zebra"],
  "with nothing opened, recent falls back to name order",
);
eq(
  sortPdfNodes(
    [
      { ...leaf("z.pdf", "Zebra", ["z.pdf"]), order: 1 },
      leaf("m.pdf", "Midwifery", ["m.pdf"]),
    ],
    "en",
    "recent",
    new Map([["m.pdf", 0]]),
  ).map((n) => n.title),
  ["Zebra", "Midwifery"],
  "an explicit admin order still wins over recency",
);

// --- shelf search -----------------------------------------------------------
// The point of searching a shelf is that the student does not know which folder
// the document is in, so a hit has to carry the folder trail with it, and an
// Arabic query has to match however it is typed: with or without hamza, with or
// without harakat, and with ة or ه.
eq(normalizePdfText("أطفال"), normalizePdfText("اطفال"), "hamza is optional in a query");
eq(normalizePdfText("مستشفى"), normalizePdfText("مستشفي"), "alef maqsura matches ya");
eq(normalizePdfText("ملاحظة"), normalizePdfText("ملاحظه"), "ta marbuta matches ha");
eq(normalizePdfText("مُحَاضَرَة"), normalizePdfText("محاضرة"), "harakat are ignored");
eq(normalizePdfText("Röntgen"), normalizePdfText("rontgen"), "Latin accents fold");
eq(normalizePdfText("  GOLD  "), "gold", "case and padding are trimmed");

// Folders that hold a single PDF collapse into that PDF (the shelf's own rule),
// so the fixture keeps two documents in the folders it wants to search for.
const searchable = buildPdfTree([
  folder("cardiology/", "Cardiology", [], ["gold-2026.pdf", "nice-2023.pdf"]),
  folder("ent/", "ENT", [folder("ent/head-neck/", "Head and neck", [], ["anatomy.pdf", "exam.pdf"])]),
  folder("أطفال/", "أطفال", [], ["vaccines.pdf", "schedule.pdf"]),
], [
  { file: "cardiology/gold-2026.pdf", title: "GOLD 2026", contentType: "pdf" },
  { file: "cardiology/nice-2023.pdf", title: "NICE 2023", contentType: "pdf" },
  { file: "ent/head-neck/anatomy.pdf", title: "Anatomy of the neck", contentType: "pdf" },
  { file: "ent/head-neck/exam.pdf", title: "Neck examination", contentType: "pdf" },
  { file: "أطفال/vaccines.pdf", title: "جدول التطعيمات", contentType: "pdf" },
  { file: "أطفال/schedule.pdf", title: "Schedule", contentType: "pdf" },
]);

eq(searchPdfShelf(searchable, ""), [], "an empty query is not a search");
eq(searchPdfShelf(searchable, "   "), [], "whitespace is not a search either");
eq(
  searchPdfShelf(searchable, "neck").map((hit) => hit.node.title),
  ["Head and neck", "Anatomy of the neck", "Neck examination"],
  "a hit deep in a folder is found from the root, and the folder itself matches too",
);
eq(
  searchPdfShelf(searchable, "neck").find((hit) => hit.node.title === "Anatomy of the neck")?.trail,
  ["ENT", "Head and neck"],
  "the hit carries the trail it sits in, so the card can say where it lives",
);
eq(
  searchPdfShelf(searchable, "اطفال").map((hit) => hit.node.title),
  ["أطفال"],
  "an Arabic folder is found without typing the hamza",
);
eq(
  searchPdfShelf(searchable, "جدول").map((hit) => hit.node.title),
  ["جدول التطعيمات"],
  "and an Arabic document title is found the same way",
);
eq(searchPdfShelf(searchable, "zzz"), [], "no match is an empty list, not everything");

// --- which leaves carry a PDF ----------------------------------------------
// The shelf asks these leaves for their sidecar titles, so a leaf with only
// markdown must never be in the list: it would cost a request and answer with
// an article title the shelf cannot show.
const rawTree = [
  folder("cardiology/", "Cardiology", [], ["gold.pdf", "notes.md"]),
  folder("ent/", "ENT", [folder("ent/head-neck/", "Head and neck", [], ["anatomy.pdf"])]),
  leaf("pharm/", "Pharmacology", ["antibiotics.md"]),
  folder("empty/", "Empty", []),
];
eq(pdfLeaves(rawTree).map((n) => n.uid), ["cardiology/", "ent/head-neck/"], "only the leaves that hold a PDF are listed");
eq(pdfLeaves([]), [], "an empty tree has no leaves");

// --- article list split ----------------------------------------------------
const articles = [
  { file: "a/note.md", title: "Note", contentType: "md" },
  { file: "a/book.pdf", title: "Book", contentType: "pdf" },
  { file: "a/calc.html", title: "Calc", contentType: "html" },
];
eq(pdfArticles(articles).map((a) => a.file), ["a/book.pdf"], "only pdf entries reach the shelf");
eq(textArticles(articles).map((a) => a.file), ["a/note.md", "a/calc.html"], "everything else stays in the library");

// --- tree pruning ----------------------------------------------------------
const tree = [
  leaf("cardiology/", "Cardiology", ["stemi.md", "gold.pdf"]),
  folder("ent/", "ENT", [leaf("ent/book/", "Book", ["ENT E-book.pdf"])]),
  leaf("mixed/", "Mixed", ["a.md", "b.pdf", "c.html"]),
  // A folder whose only content is a PDF: the Library must drop the folder
  // itself, not render an empty one.
  folder("pdfs-only/", "PDFs only", [leaf("pdfs-only/", "Shelf", ["only.pdf"])]),
  // A folder that holds several PDFs is the one case that stays a folder on
  // the shelf, so it is what the count assertions below can measure.
  leaf("guidelines/", "Guidelines", ["gold.pdf", "nice.pdf"]),
];

const pdfTree = pdfOnlyTree(tree);
eq(pdfTree.map((n) => n.path), ["cardiology/", "ent/", "mixed/", "pdfs-only/", "guidelines/"], "folders holding a PDF survive");
eq(pdfTree[0].files, ["gold.pdf"], "the shelf tree keeps only the PDF file");
eq(pdfTree[1].items.map((n) => n.path), ["ent/book/"], "nested folders survive with their PDFs");
eq(pdfTree[2].files, ["b.pdf"], "a mixed folder keeps its PDF and drops the rest");

const textTree = withoutPdfFiles(tree);
eq(textTree.map((n) => n.path), ["cardiology/", "mixed/"], "a folder emptied of PDFs leaves the library");
eq(textTree[0].files, ["stemi.md"], "the library keeps only text files");
eq(textTree[1].files, ["a.md", "c.html"], "html stays a library article");

// A node with neither files nor children is not invented by pruning.
eq(withoutPdfFiles([folder("empty/", "Empty", [])]), [folder("empty/", "Empty", [])], "an empty folder is passed through");

// --- the display tree the hub renders -------------------------------------
const display = buildPdfTree(tree, [
  { file: "cardiology/gold.pdf", title: "GOLD 2026", specialty: "Cardiology", contentType: "pdf" },
  { file: "ent/book/ENT E-book.pdf", title: "ENT - 61st Edition", specialty: "ENT", contentType: "pdf" },
]);
const flat = [];
(function walk(nodes) {
  for (const node of nodes) {
    if (node.items.length === 0) flat.push(node);
    else walk(node.items);
  }
})(display);
eq(flat.map((n) => n.uid).sort(), ["cardiology/gold.pdf", "ent/book/ENT E-book.pdf", "guidelines/gold.pdf", "guidelines/nice.pdf", "mixed/b.pdf", "pdfs-only/only.pdf"], "every PDF is a leaf, addressed by its file path");
eq(flat.find((n) => n.uid === "ent/book/ENT E-book.pdf").title, "ENT - 61st Edition", "the sidecar title wins over the file name");
eq(flat.find((n) => n.uid === "mixed/b.pdf").title, "b", "a PDF without metadata falls back to its name");
eq(display.every((n) => n.files === undefined || (n.files ?? []).every((f) => isPdfPath(f))), true, "no text file is left in the shelf tree");

// --- counts ---------------------------------------------------------------
// A folder that holds one PDF collapses into that PDF (the library's own
// rule), so the only folder left standing is the one with several files.
const guidelines = display.find((n) => n.path === "guidelines/");
eq(countPdfs(guidelines), 2, "a folder counts the PDFs under it");
eq(countPdfs(flat.find((n) => n.uid === "ent/book/ENT E-book.pdf")), 1, "a leaf is one PDF");
eq(countPdfFolders(display), 1, "a single-PDF folder collapses into its PDF, so it is not counted as a folder");

if (failures.length) {
  console.error(`test:pdf-shelf - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:pdf-shelf - ok");
