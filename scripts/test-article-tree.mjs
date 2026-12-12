#!/usr/bin/env node
/**
 * Library article tree and file paths: `npm run test:article-tree`.
 *
 * `articlesFromManifestTree` and `buildArticleDisplayTree` in
 * `src/lib/osler/articles.ts` turn the library manifest into the list and the
 * folder tree the library hub paints before any article body is fetched, and
 * the two path helpers decide where a sidecar lives and where an article's
 * images resolve from. All of it is silent when wrong: a lost `path` prefix
 * opens the wrong file, a wrong sidecar path silently drops an admin's title
 * and language, and a mis-collapsed folder hides articles from the list.
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/articles.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.articles-tree.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { articlesFromManifestTree, buildArticleDisplayTree, articleDirOf, articleSidecarPathFor, loadNodeArticles, loadPdfContent } = requireBundle("../out/.articles-tree.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

const leaf = (path, title, files, extra = {}) => ({ uid: path || "root", title, type: "library", path, files, items: [], ...extra });
const folder = (path, title, items, extra = {}) => ({ uid: path || "root", title, type: "library", path, items, ...extra });

// --- paths -----------------------------------------------------------------
eq(articleDirOf("cardiology/stemi.md"), "cardiology/", "the directory keeps its trailing slash");
eq(articleDirOf("cardiology/deep/stemi.md"), "cardiology/deep/", "nested directories are kept whole");
eq(articleDirOf("stemi.md"), "", "a root-level article has no directory");

eq(articleSidecarPathFor("cardiology/stemi.md"), "cardiology/stemi.meta.json", "the sidecar sits next to the article");
eq(articleSidecarPathFor("stemi.md"), "stemi.meta.json", "a root-level sidecar has no directory");
eq(articleSidecarPathFor("cardiology/stemi.v2.md"), "cardiology/stemi.v2.meta.json", "only the last extension is replaced");
eq(articleSidecarPathFor("cardiology/notes"), "cardiology/notes.meta.json", "a file with no extension still gets a sidecar name");
eq(articleSidecarPathFor(".hidden.md"), ".hidden.meta.json", "a dotfile keeps its leading dot");
eq(articleSidecarPathFor(".hidden"), ".hidden.meta.json", "a dotfile with no extension keeps its name rather than losing it to the sidecar suffix");

// --- flat list from the manifest ------------------------------------------
const tree = [
  leaf("cardiology/", "Cardiology", ["stemi.md", "heart-failure.md", "guideline.pdf"]),
  folder("neurology/", "Neurology", [
    leaf("neurology/stroke/", "Stroke", ["ischaemic.html"]),
  ]),
  leaf("", "Root shelf", ["intro.md", "welcome.epub"], { lang: "ar" }),
];
const articles = articlesFromManifestTree(tree);
eq(articles.map((a) => a.file), [
  "cardiology/stemi.md",
  "cardiology/heart-failure.md",
  "cardiology/guideline.pdf",
  "neurology/stroke/ischaemic.html",
  "intro.md",
  "welcome.epub",
], "every article is listed with its full path, nested folders included");
eq(articles.map((a) => a.title), [
  "Stemi", "Heart Failure", "Guideline", "Ischaemic", "Intro", "Welcome",
], "the title comes from the file name, dashes opened up and each word capitalised");
eq(articles.map((a) => a.specialty), ["Cardiology", "Cardiology", "Cardiology", "Stroke", "Root shelf", "Root shelf"], "the specialty is the leaf folder's title");
eq(articles.map((a) => a.contentType), ["md", "md", "pdf", "html", "md", "epub"], "the content type comes from the extension");
eq(articles.map((a) => a.lang), ["en", "en", "en", "en", "ar", "ar"], "the language follows the leaf folder, defaulting to English");

eq(articlesFromManifestTree([]), [], "an empty tree has no articles");
eq(articlesFromManifestTree([folder("x/", "X", [])]), [], "a folder with no articles has none");

// --- display tree ----------------------------------------------------------
const display = buildArticleDisplayTree(tree, articles);
const flat = (nodes) => nodes.flatMap((node) => (node.items.length ? flat(node.items) : [node]));
eq(flat(display).map((node) => node.uid), [
  "cardiology/stemi.md",
  "cardiology/heart-failure.md",
  "cardiology/guideline.pdf",
  "neurology/stroke/ischaemic.html",
  "intro.md",
  "welcome.epub",
], "every article is reachable in the display tree");
eq(flat(display).every((node) => node.type === "library"), true, "every article node is a library node");
eq(flat(display).map((node) => node.title), ["Stemi", "Heart Failure", "Guideline", "Ischaemic", "Intro", "Welcome"], "an article node takes its title from the metadata when there is one");

// A folder holding one article collapses into that article; a folder holding
// two keeps its own row, because the level does branch.
const collapsed = buildArticleDisplayTree([leaf("one/", "One", ["only.md"])], articlesFromManifestTree([leaf("one/", "One", ["only.md"])]));
eq(collapsed.length, 1, "a single-article folder becomes one row");
eq(collapsed[0].items.length, 0, "and that row is the article itself");
eq(collapsed[0].uid, "one/only.md", "pointing at the article's full path");

const kept = buildArticleDisplayTree([leaf("two/", "Two", ["a.md", "b.md"])], articlesFromManifestTree([leaf("two/", "Two", ["a.md", "b.md"])]));
eq(kept.length, 1, "a folder with two articles stays one row");
eq(kept[0].items.length, 2, "and keeps both articles inside it");

// Files on the category root itself are not wrapped in a shelf node: the root
// is already the top level, so each one becomes a top-level row of its own.
const shelfFiles = ["intro.md", "welcome.epub"];
const rootShelf = buildArticleDisplayTree([leaf("", "Root shelf", shelfFiles)], articlesFromManifestTree([leaf("", "Root shelf", shelfFiles)]));
eq(rootShelf.map((node) => node.uid), shelfFiles, "root files become top-level rows");
eq(rootShelf.map((node) => node.path), ["", ""], "with the empty root as their path");
eq(rootShelf.every((node) => node.items.length === 0), true, "and no children of their own");

// Nesting is preserved rather than flattened, and a single article deep inside
// a chain of folders still collapses up to the article.
const nested = buildArticleDisplayTree([
  folder("a/", "A", [folder("a/b/", "B", [leaf("a/b/c/", "C", ["deep.md"])])]),
], articlesFromManifestTree([
  folder("a/", "A", [folder("a/b/", "B", [leaf("a/b/c/", "C", ["deep.md"])])]),
]));
eq(nested.length, 1, "the collapsed article is the single row");
eq(nested[0].uid, "a/b/c/deep.md", "and it points at the deep article");

// A node with no files and no items is left exactly as it came in.
const emptyFolder = folder("empty/", "Empty", []);
eq(buildArticleDisplayTree([emptyFolder], []), [emptyFolder], "an empty folder is passed through untouched");

// A file with no metadata entry still gets a readable title from its name.
const orphan = buildArticleDisplayTree([leaf("x/", "X", ["no-meta.md"])], []);
eq(orphan[0].title, "no meta", "a file without metadata falls back to its name");

// --- the category a sidecar is read from ------------------------------------
// The PDF shelf is its own storage category, so a PDF's sidecar sits beside it
// under `pdf/`, not under `library/`. Reading the wrong one is silent: the title
// falls back to the file name and the admin's edit never reaches a student.
// The library half of the shelf still has files under `library/`, so both have
// to work.
const requested = [];
global.fetch = async (url) => {
  const href = String(url);
  requested.push(href);
  if (href.endsWith("gold.meta.json")) {
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ title: "GOLD 2026 — the sidecar title" }),
    };
  }
  return { ok: false, status: 404, text: async () => "" };
};

const pdfNode = leaf("cardiology/", "Cardiology", ["gold.pdf"]);
const pdfMetas = await loadNodeArticles(pdfNode, "pdf");
eq(pdfMetas.length, 1, "one PDF in the leaf, one metadata entry");
eq(pdfMetas[0].title, "GOLD 2026 — the sidecar title", "a pdf-category leaf takes its title from the sidecar");
eq(
  requested.some((url) => url.includes("/pdf/cardiology/gold.meta.json")),
  true,
  "and it asks the pdf category for it",
);
eq(
  requested.some((url) => url.includes("/library/cardiology/gold.meta.json")),
  false,
  "it never asks the library category for a pdf-category file",
);

requested.length = 0;
const legacyNode = leaf("cardiology/", "Cardiology", ["gold.pdf"]);
const legacyMetas = await loadNodeArticles(legacyNode, "library");
eq(legacyMetas[0].title, "GOLD 2026 — the sidecar title", "a not-yet-migrated PDF still finds its sidecar");
eq(
  requested.some((url) => url.includes("/library/cardiology/gold.meta.json")),
  true,
  "because the library half is asked in the library category",
);

requested.length = 0;
const opened = await loadPdfContent("cardiology/gold.pdf", "pdf");
eq(opened.title, "GOLD 2026 — the sidecar title", "opening a PDF reads the sidecar title");
eq(opened.fileUrl.includes("/pdf/cardiology/gold.pdf"), true, "and the document URL points at the pdf category");

requested.length = 0;
const legacyOpen = await loadPdfContent("cardiology/gold.pdf", "library");
eq(
  legacyOpen.fileUrl.includes("/library/cardiology/gold.pdf"),
  true,
  "a legacy PDF opens from the library category instead of 404ing",
);

if (failures.length) {
  console.error(`test:article-tree - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:article-tree - ok");
