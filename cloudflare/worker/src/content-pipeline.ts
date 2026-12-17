// ---------------------------------------------------------------------------
// The content pipeline's dry run.
//
// Publishing is the admin's most repeated job and the least forgiving: a pack
// lands in `content-files/<category>/` and every student sees it. Today the
// only way to find out that one file in a tree of forty is broken is to publish
// the tree and watch.
//
// This module is the check that runs first. Given what is staged and what is
// already published, it answers three questions without writing anything:
//
//   what will change   — new files, changed files, files already identical
//   what will break    — files that must not be published, and why
//   what it costs      — how many objects a batch publish would move
//
// It is pure: the caller does the R2/D1 reads (existence, etag, validation) and
// hands the facts in. That keeps the rules testable, and keeps one place
// responsible for what "publishable" means.
//
// Reasons are CODES, not sentences. The admin screen is translated, and English
// prose produced here would appear verbatim inside an Arabic panel — the exact
// mistake the invite panel made and had to undo.
// ---------------------------------------------------------------------------

/** Why a staged file cannot be published. */
export type BlockCode = "invalid_key" | "unknown_category" | "invalid_content" | "missing_object";

/** What publishing a staged file would do. */
export type ChangeKind = "new" | "changed" | "unchanged";

export interface StagedFacts {
  /** `content-staging/<category>/...` as the admin sent it. */
  key: string;
  /** Top-level segment under `content-staging/`; empty when the key is bad. */
  category: string;
  /** The student-facing key this would publish to, when the key is usable. */
  dstKey: string | null;
  /** A published object already exists at `dstKey`. */
  exists: boolean;
  /** The published object is byte-identical (etag + size matched). Unknown
   *  counts as changed: publishing it is harmless, and pretending it is
   *  unchanged would hide a real change behind a stale etag. */
  identical: boolean;
  /** No object behind the staged key (already moved by an earlier run). */
  missing: boolean;
  /** Validation errors for this file's content, when the caller parsed it. */
  errors: string[];
}

export interface DryRunItem {
  key: string;
  dstKey: string | null;
  category: string;
  /** null when the file is blocked: it would not publish, so it changes nothing. */
  kind: ChangeKind | null;
  block: BlockCode | null;
  /** The validation sentences for this file, capped. Empty for a clean file. */
  errors: string[];
}

export interface DryRunReport {
  counts: {
    total: number;
    /** Files a batch publish would move. */
    publishable: number;
    blocked: number;
    new: number;
    changed: number;
    unchanged: number;
  };
  /** One entry per input file, in the order given. */
  items: DryRunItem[];
  /** Distinct block codes present, so a screen can summarise without walking items. */
  blocks: BlockCode[];
  /** Categories a publish would touch — the manifests to regenerate after it. */
  categories: string[];
  /** True when `items` was capped; counts still describe the whole set. */
  truncated: boolean;
}

/** How many items a report carries. A tree bigger than this is published in
 *  batches anyway, and a report nobody can read is not a report. */
export const DRY_RUN_ITEM_LIMIT = 500;

/** Validation sentences kept per file: the first few explain a file, the rest
 *  are noise on a screen. */
export const MAX_ERRORS_PER_ITEM = 5;

/**
 * Whether a staged key can be published at all.
 *
 * The same rules the publish path enforces, checked here so the dry run and the
 * publish cannot disagree: a key inside `content-staging/`, no traversal, no
 * backslashes, no folder placeholder.
 */
export function stagedKeyProblem(key: string): BlockCode | null {
  if (typeof key !== "string" || !key.startsWith("content-staging/")) return "invalid_key";
  if (key.includes("..") || key.includes("\\")) return "invalid_key";
  if (key.endsWith("/") || key.endsWith("/.keep")) return "invalid_key";
  return null;
}

/** `content-staging/qbank/c/q.json` → `qbank/c/q.json`, or null for a bad key. */
export function stagedRelative(key: string): string | null {
  if (stagedKeyProblem(key)) return null;
  const rel = key.slice("content-staging/".length);
  return rel.length > 0 ? rel : null;
}

/**
 * The dry run.
 *
 * A file is blocked when it cannot be published; otherwise it is new, changed
 * or unchanged. A blocked file never counts as a change: saying "12 new" while
 * three of them would be refused is exactly the lie this is meant to stop.
 */
export function dryRunContent(facts: StagedFacts[], isCategory: (category: string) => boolean): DryRunReport {
  const items: DryRunItem[] = [];
  const counts = { total: facts.length, publishable: 0, blocked: 0, new: 0, changed: 0, unchanged: 0 };
  const blocks = new Set<BlockCode>();
  const categories = new Set<string>();

  for (const fact of facts) {
    const keyProblem = stagedKeyProblem(fact.key);
    let block: BlockCode | null = keyProblem;
    if (!block && !isCategory(fact.category)) block = "unknown_category";
    if (!block && fact.missing) block = "missing_object";
    if (!block && fact.errors.length > 0) block = "invalid_content";

    if (block) {
      counts.blocked += 1;
      blocks.add(block);
      items.push({
        key: fact.key,
        dstKey: block === "invalid_key" ? null : fact.dstKey,
        category: fact.category,
        kind: null,
        block,
        errors: fact.errors.slice(0, MAX_ERRORS_PER_ITEM),
      });
      continue;
    }

    const kind: ChangeKind = !fact.exists ? "new" : fact.identical ? "unchanged" : "changed";
    counts.publishable += 1;
    counts[kind] += 1;
    if (kind !== "unchanged" && fact.category) categories.add(fact.category);
    items.push({
      key: fact.key,
      dstKey: fact.dstKey,
      category: fact.category,
      kind,
      block: null,
      errors: [],
    });
  }

  return {
    counts,
    items: items.slice(0, DRY_RUN_ITEM_LIMIT),
    blocks: [...blocks],
    categories: [...categories].sort(),
    truncated: items.length > DRY_RUN_ITEM_LIMIT,
  };
}

/**
 * The one-line verdict a screen puts above the list.
 *
 * Same rule as the block codes: a code plus counts, so the sentence is written
 * in the reader's language.
 */
export function dryRunVerdict(report: DryRunReport): "nothing_to_publish" | "blocked_only" | "ready" {
  if (report.counts.blocked > 0 && report.counts.publishable === 0) return "blocked_only";
  if (report.counts.new + report.counts.changed === 0) return "nothing_to_publish";
  return "ready";
}
