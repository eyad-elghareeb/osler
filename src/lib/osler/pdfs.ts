/**
 * The PDF shelf — which files belong to the PDFs section and which stay in the
 * Library.
 *
 * PDFs used to be listed inside the Library hub next to the text articles, so
 * a folder tree full of notes and books read as one undifferentiated pile.
 * They now live in their own storage category (`content-files/pdf/`) with their
 * own rail entry in the Content Studio, so a PDF folder structure never has to
 * answer to the Library's. The shelf reads that category's tree; a PDF that the
 * one-time move has not reached yet is still under `content-files/library/`,
 * which is why the Library keeps filtering PDFs out of its own tree.
 *
 * Everything that decides "is this a PDF, and where does it go" lives here, so
 * the Library and the PDFs hub can never disagree about which side a file is
 * on.
 */

import { buildArticleDisplayTree, type ArticleMeta } from "./articles";
import { isPdfPath } from "./pdf-file";
import type { ContentTreeNode } from "./types";

export { isPdfPath, pdfShelfPath, PDF_KEY_PREFIXES } from "./pdf-file";

/** The PDF entries of an article list. */
export function pdfArticles(articles: ArticleMeta[]): ArticleMeta[] {
  return articles.filter((article) => article.contentType === "pdf");
}

/** The text entries of an article list — everything the Library still shows. */
export function textArticles(articles: ArticleMeta[]): ArticleMeta[] {
  return articles.filter((article) => article.contentType !== "pdf");
}

/**
 * A copy of the tree holding only the files `keep` accepts.
 *
 * A leaf that loses all its files is dropped, and so is a folder that ends up
 * with neither files nor children — an empty folder row is noise, and a leaf
 * with no files renders as a blank card.
 */
function pruneTree(
  tree: ContentTreeNode[],
  keep: (file: string) => boolean,
  /**
   * Whether a node that never had any file of its own survives.
   *
   * The Library keeps such a node: an empty folder is not a PDF decision, and
   * dropping it here would change a tree the split has no business touching.
   * The shelf drops it, because a folder with nothing to open is noise.
   */
  keepEmptyNodes: boolean,
): ContentTreeNode[] {
  const out: ContentTreeNode[] = [];
  for (const node of tree) {
    // "Was empty" and "became empty" are different: only the second is this
    // module's decision, and only the caller decides whether it is dropped.
    const wasEmpty = (node.files ?? []).length === 0 && node.items.length === 0;
    const files = (node.files ?? []).filter(keep);
    if (node.items.length === 0) {
      if (files.length > 0 || (wasEmpty && keepEmptyNodes)) out.push({ ...node, files });
      continue;
    }
    const items = pruneTree(node.items, keep, keepEmptyNodes);
    if (items.length === 0 && files.length === 0) {
      if (wasEmpty && keepEmptyNodes) out.push({ ...node, files, items });
      continue;
    }
    out.push({ ...node, files, items });
  }
  return out;
}

/** The library tree with only its PDF files — the PDFs section's tree. */
export function pdfOnlyTree(tree: ContentTreeNode[]): ContentTreeNode[] {
  return pruneTree(tree, isPdfPath, false);
}

/** The library tree with its PDF files removed — what the Library browses. */
export function withoutPdfFiles(tree: ContentTreeNode[]): ContentTreeNode[] {
  return pruneTree(tree, (file) => !isPdfPath(file), true);
}

/**
 * Two category trees combined into one, folder by folder.
 *
 * The PDF shelf reads the `pdf` category, but an instance that has not had the
 * move run yet still keeps its PDFs under `library/`. The shelf has to show
 * those or it silently hides every document the moment this ships. Matching
 * folders merge, so `cardiology/` from both sides is one folder rather than two
 * nodes with the same uid, and the first tree wins a duplicate file name, which
 * is why the pdf side is passed first: once a file has moved, the copy in the
 * new category is the live one.
 */
export function mergeContentTrees(
  primary: ContentTreeNode[],
  secondary: ContentTreeNode[],
): ContentTreeNode[] {
  function mergeInto(a: ContentTreeNode, b: ContentTreeNode): ContentTreeNode {
    const files = [...(a.files ?? [])];
    for (const file of b.files ?? []) if (!files.includes(file)) files.push(file);
    return {
      ...a,
      title: a.title || b.title,
      files,
      items: mergeNodeLists(a.items ?? [], b.items ?? []),
    };
  }

  function mergeNodeLists(a: ContentTreeNode[], b: ContentTreeNode[]): ContentTreeNode[] {
    const out = a.map((node) => ({ ...node }));
    for (const node of b) {
      // A node is identified by its folder path, the same key the display tree
      // turns into a uid. Two different folders never share one.
      const index = out.findIndex((candidate) => (candidate.path ?? "") === (node.path ?? ""));
      if (index === -1) out.push({ ...node });
      else out[index] = mergeInto(out[index], node);
    }
    return out;
  }

  return mergeNodeLists(primary, secondary);
}

/**
 * The tree the PDF shelf renders: the `pdf` category plus any PDFs still filed
 * under `library/`.
 *
 * The union is what makes the shelf safe on an instance where the move has not
 * run. It also empties itself: once a migration moves the files, the Library
 * half holds no `.pdf` and the shelf is the pdf category alone, so nothing has
 * to flip a flag. A relative path present on both sides is merged with the pdf
 * copy winning, so a half-migrated instance never shows a document twice.
 */
export function pdfShelfTree(
  pdfTree: ContentTreeNode[],
  libraryTree: ContentTreeNode[],
): ContentTreeNode[] {
  return mergeContentTrees(pdfOnlyTree(pdfTree), pdfOnlyTree(libraryTree));
}

/**
 * How the shelf orders a level.
 *
 * `name` is the default an Arabic or English reader expects from a folder list;
 * `folders` keeps the folders on top so a deep tree stays navigable; `recent`
 * floats the documents this device opened last, which is the one order the
 * shelf can know that the manifest cannot.
 */
export type PdfSortMode = "name" | "folders" | "recent";

/** Display order for shelf siblings.
 *
 * An admin's explicit `order` wins in every mode: it is a decision someone made
 * on purpose, and no view preference should quietly undo it. Within that:
 *
 *   - `name` compares titles through a collator, not by code point. The manifest
 *     arrives in storage order, which for a folder named in Arabic means UTF-8
 *     byte order: `ة` lands nowhere near `ه`, `أ` sorts after `ي`, and an Arabic
 *     folder lands after every Latin one.
 *   - `folders` puts branches before documents, then compares by name.
 *   - `recent` ranks the documents this device opened, most recent first, and
 *     leaves everything else in name order behind them.
 */
export function sortPdfNodes(
  nodes: ContentTreeNode[],
  locale?: string,
  mode: PdfSortMode = "name",
  /** uid → rank, 0 being the most recently opened document. */
  recentRank?: Map<string, number>,
): ContentTreeNode[] {
  const collator = titleCollator(locale);
  return nodes
    .map((node) =>
      node.items.length > 0 ? { ...node, items: sortPdfNodes(node.items, locale, mode, recentRank) } : node,
    )
    .sort((a, b) => {
      const aOrder = a.order ?? Number.POSITIVE_INFINITY;
      const bOrder = b.order ?? Number.POSITIVE_INFINITY;
      if (aOrder !== bOrder) return aOrder - bOrder;

      if (mode === "folders") {
        const aBranch = a.items.length > 0 ? 0 : 1;
        const bBranch = b.items.length > 0 ? 0 : 1;
        if (aBranch !== bBranch) return aBranch - bBranch;
      }

      if (mode === "recent") {
        const aRank = recentRank?.get(a.uid) ?? Number.POSITIVE_INFINITY;
        const bRank = recentRank?.get(b.uid) ?? Number.POSITIVE_INFINITY;
        if (aRank !== bRank) return aRank - bRank;
      }

      return collator.compare(a.title ?? "", b.title ?? "");
    });
}

/**
 * Locale-aware title compare, one collator per language.
 *
 * `numeric` keeps "Lecture 2" before "Lecture 10"; `base` ignores case so a
 * lowercase folder is not parked after every capitalised one. The locale is the
 * UI language, because which script reads first is a property of the reader:
 * Arabic sorts before Latin in the Arabic UI and after it in the English one,
 * and inside either language every name sorts by its own alphabet.
 */
function titleCollator(locale?: string): Intl.Collator {
  const key = locale ?? "";
  const cached = TITLE_COLLATORS.get(key);
  if (cached) return cached;
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  TITLE_COLLATORS.set(key, collator);
  return collator;
}

const TITLE_COLLATORS = new Map<string, Intl.Collator>();

/**
 * The display tree for the PDFs hub: folders preserved, one leaf per PDF file.
 *
 * Same shape the Library hub uses (`buildArticleDisplayTree`), so a PDF opens
 * from the folder it was filed in and a folder that holds a single PDF reads
 * as that PDF rather than as a one-item folder.
 */
export function buildPdfTree(
  tree: ContentTreeNode[],
  articles: ArticleMeta[],
  /** UI language, for the display order. */
  locale?: string,
  mode: PdfSortMode = "name",
  recentRank?: Map<string, number>,
): ContentTreeNode[] {
  return sortPdfNodes(
    buildArticleDisplayTree(pdfOnlyTree(tree), pdfArticles(articles)),
    locale,
    mode,
    recentRank,
  );
}

/**
 * The leaves of a raw category tree that hold at least one PDF.
 *
 * These are the nodes whose sidecars carry a title, so the shelf can ask the
 * article loader for real metadata once per leaf instead of walking the whole
 * library.
 */
export function pdfLeaves(nodes: ContentTreeNode[]): ContentTreeNode[] {
  const out: ContentTreeNode[] = [];
  const walk = (list: ContentTreeNode[]) => {
    for (const node of list) {
      if (node.items.length > 0) walk(node.items);
      else if ((node.files ?? []).some(isPdfPath)) out.push(node);
    }
  };
  walk(nodes);
  return out;
}

/**
 * Fold a title down to something a search box can compare.
 *
 * Arabic needs this or a search feels broken: `أطفال` and `اطفال` are the same
 * word typed two ways, `مستشفى` and `مستشفي` likewise, and harakat are optional
 * in everything a student types. Latin accents and case fold the same way, so
 * `Röntgen` matches `rontgen`.
 */
export function normalizePdfText(value: string): string {
  return value
    .normalize("NFKD")
    // Harakat, tanwin, shadda, sukun and the superscript alef: nobody types
    // them into a search box.
    .replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g, "")
    .replace(/[\u0622\u0623\u0625\u0671]/g, "\u0627") // آ أ إ ٱ → ا
    .replace(/\u0649/g, "\u064A") // ى → ي
    .replace(/\u0629/g, "\u0647") // ة → ه
    .replace(/\u0640/g, "") // tatweel
    .replace(/[\u0300-\u036F]/g, "") // Latin diacritics left by NFKD
    .toLowerCase()
    .trim();
}

/** One shelf search hit: the node to show and the folder trail it sits in. */
export interface PdfSearchHit {
  node: ContentTreeNode;
  /** Folder titles from the shelf root to the node's parent, outermost first. */
  trail: string[];
}

/**
 * Every node on the shelf whose title matches, folders included.
 *
 * The shelf is a display tree, so a match deep inside a folder is reachable
 * only by drilling; searching flattens it and hands back the trail so the card
 * can say where the document lives.
 */
export function searchPdfShelf(nodes: ContentTreeNode[], query: string): PdfSearchHit[] {
  const needle = normalizePdfText(query);
  if (!needle) return [];
  const hits: PdfSearchHit[] = [];
  const walk = (list: ContentTreeNode[], trail: string[]) => {
    for (const node of list) {
      if (normalizePdfText(node.title ?? "").includes(needle)) hits.push({ node, trail });
      if (node.items.length > 0) walk(node.items, [...trail, node.title ?? ""]);
    }
  };
  walk(nodes, []);
  return hits;
}

/** How many PDFs a display node holds (a leaf is one file). */
export function countPdfs(node: ContentTreeNode): number {
  return node.items.length === 0
    ? 1
    : node.items.reduce((total, child) => total + countPdfs(child), 0);
}

/** How many folders a display tree holds. */
export function countPdfFolders(tree: ContentTreeNode[]): number {
  return tree.reduce(
    (total, node) => total + (node.items.length > 0 ? 1 + countPdfFolders(node.items) : 0),
    0,
  );
}
