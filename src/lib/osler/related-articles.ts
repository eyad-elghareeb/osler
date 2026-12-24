import type { ContentTreeNode } from "./types";

/**
 * Linking quiz/QBank questions to library articles.
 *
 * Two channels, explicit first:
 *  1. `relatedArticles` authored on the question, its passage, its chapter,
 *     or the pack meta (merged into the pool question by qbank-pool). Each
 *     entry is a library-relative path; the extension and the folders may be
 *     omitted ("st-elevation-mi", "cardiology/st-elevation-mi") and are
 *     resolved against the article tree the picker already holds.
 *  2. When nothing is authored, a conservative tag/title match: the
 *     question's tags, chapter and source pack title are tokenised and scored
 *     against each article's title and path. Only articles sharing a
 *     meaningful token surface, so an unrelated pack never gets random
 *     "related" reading pinned on it.
 *
 * Pure and tree-shaped on purpose: the picker, the explanation strip and the
 * test script all read the same answer.
 */

export interface RelatedArticle {
  node: ContentTreeNode;
  /** "linked" = authored relatedArticles; "matched" = tag/title inference. */
  kind: "linked" | "matched";
  score: number;
}

export interface RelatedArticleQuery {
  relatedArticles?: string[];
  tags?: string[];
  chapter?: string;
  sourceTitle?: string;
}

/** Every article leaf in the display tree, in tree order. */
export function articleLeavesOf(tree: ContentTreeNode[]): ContentTreeNode[] {
  const out: ContentTreeNode[] = [];
  const walk = (nodes: ContentTreeNode[]) => {
    for (const node of nodes) {
      if (!node.items?.length) out.push(node);
      else walk(node.items);
    }
  };
  walk(tree);
  return out;
}

const ARTICLE_EXT = /\.(md|pdf|html|epub)$/i;

function normalizeRef(ref: string): string {
  return ref.trim().replace(/^\.?\//, "").replace(ARTICLE_EXT, "").toLowerCase();
}

/**
 * Resolve one authored reference to a leaf. Exact path wins, then a unique
 * path suffix, then a unique basename — an ambiguous basename resolves to
 * nothing rather than opening the wrong article.
 */
export function resolveArticleRef(
  leaves: ContentTreeNode[],
  ref: string,
): ContentTreeNode | null {
  const wanted = normalizeRef(ref);
  if (!wanted) return null;
  const byPath = leaves.map((leaf) => ({ leaf, path: normalizeRef(leaf.uid) }));
  const exact = byPath.find((e) => e.path === wanted);
  if (exact) return exact.leaf;
  const suffix = byPath.filter((e) => e.path.endsWith(`/${wanted}`));
  if (suffix.length === 1) return suffix[0].leaf;
  if (suffix.length > 1) return null;
  const base = wanted.split("/").pop() ?? wanted;
  const byBase = byPath.filter((e) => e.path.split("/").pop() === base);
  return byBase.length === 1 ? byBase[0].leaf : null;
}

const STOP_TOKENS = new Set([
  "the", "and", "for", "with", "quiz", "qbank", "bank", "questions",
  "question", "exam", "test", "pack", "part", "chapter", "osce", "written",
  "في", "من", "إلى", "على", "أسئلة", "سؤال",
]);

export function articleTokens(text: string | undefined): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u0600-\u06ff]+/)
    .filter((token) => token.length >= 3 && !STOP_TOKENS.has(token));
}

/**
 * The articles related to one question: authored links first (in authored
 * order), then inferred matches by score. `limit` caps the inferred tail;
 * authored links are never dropped by it.
 */
export function relatedArticlesFor(
  tree: ContentTreeNode[],
  query: RelatedArticleQuery,
  limit = 4,
): RelatedArticle[] {
  const leaves = articleLeavesOf(tree);
  if (leaves.length === 0) return [];

  const out: RelatedArticle[] = [];
  const seen = new Set<string>();
  for (const ref of query.relatedArticles ?? []) {
    if (typeof ref !== "string") continue;
    const leaf = resolveArticleRef(leaves, ref);
    if (leaf && !seen.has(leaf.uid)) {
      seen.add(leaf.uid);
      out.push({ node: leaf, kind: "linked", score: Number.MAX_SAFE_INTEGER - out.length });
    }
  }

  const wanted = new Set<string>([
    ...(query.tags ?? []).flatMap((tag) => articleTokens(tag)),
    ...articleTokens(query.chapter),
    ...articleTokens(query.sourceTitle),
  ]);
  if (wanted.size === 0) return out;

  const matched: RelatedArticle[] = [];
  for (const leaf of leaves) {
    if (seen.has(leaf.uid)) continue;
    const titleTokens = new Set(articleTokens(leaf.title));
    const pathTokens = new Set(articleTokens(leaf.uid.replace(ARTICLE_EXT, "")));
    const tagTokens = new Set((leaf.tags ?? []).flatMap((tag) => articleTokens(tag)));
    let score = 0;
    for (const token of wanted) {
      if (titleTokens.has(token)) score += 3;
      if (tagTokens.has(token)) score += 3;
      if (pathTokens.has(token)) score += 2;
    }
    // One shared folder word ("cardiology") is context, not a relation;
    // a title/tag hit or two path hits is the bar.
    if (score >= 3) matched.push({ node: leaf, kind: "matched", score });
  }
  matched.sort((a, b) => b.score - a.score || a.node.title.localeCompare(b.node.title));
  return [...out, ...matched.slice(0, Math.max(0, limit))];
}

/** Merge authored link lists (question > passage/chapter > pack), deduped. */
export function mergeRelatedArticles(
  ...lists: (string[] | undefined)[]
): string[] | undefined {
  const out: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const ref of list) {
      if (typeof ref === "string" && ref.trim() && !out.includes(ref)) out.push(ref);
    }
  }
  return out.length > 0 ? out : undefined;
}
