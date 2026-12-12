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
  pdfShelfPath,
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
