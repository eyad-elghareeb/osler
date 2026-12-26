/**
 * Site-wide question numbers.
 *
 * A question's number is authored in its content file (`qid`), so it travels
 * with the pack to every instance, survives a re-import, and shows up in the
 * commit that introduced it. That is the whole point of it: "1042" has to mean
 * the same question on every instance and in every conversation about it.
 *
 * The number is bare — digits only, no prefix, no zero padding. What carries
 * the meaning is the word beside it: "سؤال 1042" / "Question 1042", never a
 * naked number floating in a sentence or a spreadsheet cell where it could be
 * read as a page or a pack-local number. Ticket numbers are their own space
 * with their own counter; the two will collide numerically, which is exactly
 * why the label is not optional.
 *
 * Stability rules (they are the reason this file exists):
 *
 *   · the number never changes — not on edit, not on reorder, not on a move
 *     to another pack;
 *   · deleting retires it: the number is kept as a trace and never reissued;
 *   · merging keeps the survivor's number and retires the other with a
 *     pointer to the survivor;
 *   · splitting keeps the original's number and gives the new item a new one;
 *   · copying into another pack gives the copy a new number. A deliberate
 *     reuse is a warning at publish time, never a block.
 *
 * Everything here is pure. The rules are pinned by `scripts/test-qid.mjs`, and
 * the backfill (`scripts/backfill-question-qids.mjs`) and the content editor
 * both go through these functions so they cannot disagree about what a valid
 * number is.
 */

/** Question vs ticket. Same numeric shape, different space. */
export type QidKind = "question" | "ticket";

/** Seven digits is far past any corpus this platform will hold, and it keeps
 *  a typo ("10429999") from being read as a number nobody assigned. */
export const QID_MAX = 9_999_999;

/**
 * A number that is gone but not forgotten.
 *
 * Stored on the pack root as `retiredQids`, so the trace travels with the
 * content like the numbers themselves do. `into` points at the item a merge
 * folded this one into; `reason` says why it was retired.
 */
export interface RetiredQid {
  qid: string;
  /** The pack-local id it belonged to, so a reader can tell them apart. */
  id: string;
  reason: "removed" | "merged" | "deleted";
  /** ISO timestamp of the retirement. */
  at: string;
  /** The surviving item's qid, for a merge. */
  into?: string;
}

/** One addressable item inside a pack body. */
export interface PackItemRef {
  qid: string;
  id: string;
  /** The collection it lives in: questions | prompts | passages | emqs. */
  collection: "questions" | "prompts" | "passages" | "emqs";
  /** Position inside that collection (for passages/emqs, the parent's). */
  index: number;
  /** The item object itself, so callers can patch it in place. */
  item: any;
}

/**
 * Canonical form of a stored number, or null when the value is not one.
 *
 * Accepts a digits-only string or a positive integer. Refuses padding ("007"),
 * a prefix ("Q-7"), a sign, a decimal, and anything past QID_MAX — a value
 * that cannot have come from the allocator is a data error, not a number to
 * quietly coerce.
 */
export function normalizeQid(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 && value <= QID_MAX ? String(value) : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[1-9][0-9]{0,6}$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n <= QID_MAX ? String(n) : null;
}

/** The numeric value of a stored number, or null. */
export function qidNumber(value: unknown): number | null {
  const normalized = normalizeQid(value);
  return normalized === null ? null : Number.parseInt(normalized, 10);
}

/**
 * What a person typed into a search box means.
 *
 * A bare number could be a question or a ticket, and the caller must not guess:
 * it searches both spaces and labels each hit. An explicit `Q`/`T` prefix is
 * accepted as an optional narrowing, never required — the stored format is bare.
 */
export interface RefInput {
  kind: QidKind | "any";
  number: number;
}

/**
 * The word a number is written with. It is not decoration: the design keeps
 * the number bare and puts the meaning in the word beside it, so a reference
 * copied out of a screen ("سؤال 1042", "Question 1042", "تذكرة 1042") has to
 * parse — and the word, when present, is what says which space it is.
 */
const REF_LABEL = /^(?:سؤال|سوال|تذكرة|تذكره|question|ticket)\s*[:#.\-–—]?\s*/i;

/**
 * Arabic-Indic (١٠٤٢) and extended Arabic-Indic (۱۰۴۲) digits → ASCII.
 *
 * Display stays Latin digits (`docs/numerals.md`), but a student typing on
 * an Arabic keyboard, or pasting a number out of Arabic prose, produces
 * these forms — and before this fold the reference parsers dropped the
 * token silently instead of resolving the question it names. Input-side
 * only: stored numbers are never rewritten by it. The search fold
 * (`search-normalise.ts`) already treats the two digit sets as one.
 */
export function foldRefDigits(value: string): string {
  return value.replace(/[٠-٩۰-۹]/g, (digit) => {
    const cp = digit.charCodeAt(0);
    return String(cp >= 0x06f0 ? cp - 0x06f0 : cp - 0x0660);
  });
}

export function parseRefInput(raw: string): RefInput | null {
  let value = foldRefDigits(String(raw ?? "").trim());
  if (!value) return null;
  const label = REF_LABEL.exec(value);
  if (label) {
    value = value.slice(label[0].length).trim();
    const kind: QidKind = /تذك|ticket/i.test(label[0]) ? "ticket" : "question";
    const number = Number.parseInt(value, 10);
    if (/^[1-9][0-9]{0,6}$/.test(value) && Number.isSafeInteger(number) && number <= QID_MAX) {
      return { kind, number };
    }
    return null;
  }
  const match = /^(?:([qQtT])\s*[-_ ]?\s*)?([1-9][0-9]{0,6})$/.exec(value);
  if (!match) return null;
  const number = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(number) || number > QID_MAX) return null;
  const prefix = (match[1] ?? "").toLowerCase();
  return { kind: prefix === "q" ? "question" : prefix === "t" ? "ticket" : "any", number };
}

/**
 * The next free number.
 *
 * `used` is every number already spoken for — the numbers in the pack being
 * edited plus the high-water mark of the category (the generated index's
 * largest number). Taking the maximum and adding one keeps allocation
 * deterministic and never reissues a retired number, as long as callers pass
 * the retired ones in too.
 */
export function allocateQid(used: Iterable<unknown>): string {
  let max = 0;
  for (const value of used) {
    const n = qidNumber(value);
    if (n !== null && n > max) max = n;
  }
  return String(Math.min(max + 1, QID_MAX));
}

/** Every addressable item in a pack body, with its stored number (if any).
 *
 * The collections mirror the worker's question-reference collector
 * (`cloudflare/worker/src/qid-index.ts`): passages, EMQ sets and chapters are
 * containers, not questions, and an item without an `id` cannot be addressed.
 */
export function collectPackItems(pack: any): PackItemRef[] {
  const out: PackItemRef[] = [];
  const push = (collection: PackItemRef["collection"], index: number) => (item: any) => {
    if (!item || typeof item !== "object") return;
    if (typeof item.id !== "string" || !item.id.trim()) return;
    const qid = normalizeQid(item.qid);
    out.push({ qid: qid ?? "", id: item.id.trim(), collection, index, item });
  };
  const body = pack ?? {};
  if (Array.isArray(body.questions)) body.questions.forEach((q: any, i: number) => push("questions", i)(q));
  if (Array.isArray(body.prompts)) body.prompts.forEach((p: any, i: number) => push("prompts", i)(p));
  if (Array.isArray(body.passages)) {
    body.passages.forEach((passage: any, i: number) => {
      if (Array.isArray(passage?.questions)) passage.questions.forEach((q: any) => push("passages", i)(q));
    });
  }
  if (Array.isArray(body.emqs)) {
    body.emqs.forEach((set: any, i: number) => {
      if (Array.isArray(set?.stems)) set.stems.forEach((s: any) => push("emqs", i)(s));
    });
  }
  return out;
}

/** Stored numbers that appear more than once inside one pack, in order. */
export function duplicateQids(pack: any): string[] {
  const seen = new Set<string>();
  const dupes: string[] = [];
  for (const ref of collectPackItems(pack)) {
    if (!ref.qid) continue;
    if (seen.has(ref.qid)) {
      if (!dupes.includes(ref.qid)) dupes.push(ref.qid);
    } else {
      seen.add(ref.qid);
    }
  }
  return dupes;
}

export interface ReconcileOptions {
  /** The number to give the next new item. Called once per item that needs
   *  one, in document order; the caller owns the counter so allocation is
   *  stable within a single edit. */
  allocate: () => string;
  /** ISO timestamp for retirement records. Injected so the caller (and the
   *  tests) control it. */
  now: string;
}

export interface ReconcileResult {
  /** The pack with numbers assigned and retirements recorded. A new object;
   *  the input is not mutated. */
  next: any;
  /** Numbers handed out in this pass, in assignment order. */
  assigned: string[];
  /** Retirements recorded in this pass. */
  retired: RetiredQid[];
  /** Stored numbers still repeated after this pass — reported, not fixed:
   *  a deliberate reuse is the author's call (3a), and publish warns. */
  duplicates: string[];
}

/**
 * Bring a pack body into line with the identity rules after an edit.
 *
 * Three things happen here and nowhere else:
 *
 *   1. an item with no valid number gets one;
 *   2. an item that disappeared keeps its number as a retirement trace;
 *   3. repeated numbers are reported for the publish check to warn about.
 *
 * Nothing else about the content is touched: the returned pack is the input
 * with `qid` fields added to items and a `retiredQids` array on the root. Text,
 * order, local ids and every other field are exactly as the editor left them.
 */
export function reconcilePackIdentity(prev: any, next: any, opts: ReconcileOptions): ReconcileResult {
  const assigned: string[] = [];
  const retired: RetiredQid[] = [];

  const before = collectPackItems(prev);
  const after = collectPackItems(next);
  const survivingQids = new Set(after.map((ref) => ref.qid).filter(Boolean));

  for (const ref of after) {
    if (ref.qid) continue;
    const qid = normalizeQid(opts.allocate());
    if (!qid) continue;
    ref.item.qid = qid;
    ref.qid = qid;
    assigned.push(qid);
  }

  for (const ref of before) {
    if (!ref.qid) continue;
    if (survivingQids.has(ref.qid)) continue;
    // A number that is already recorded as retired stays retired; do not stack
    // a second record for the same number when the editor re-saves.
    const existing: RetiredQid[] = Array.isArray(next?.retiredQids) ? next.retiredQids : [];
    if (existing.some((r) => normalizeQid(r?.qid) === ref.qid)) continue;
    retired.push({ qid: ref.qid, id: ref.id, reason: "removed", at: opts.now });
  }

  if (retired.length) {
    next.retiredQids = [...(Array.isArray(next?.retiredQids) ? next.retiredQids : []), ...retired];
  }

  return { next, assigned, retired, duplicates: duplicateQids(next) };
}

/**
 * Mark a merge: the survivor keeps its number, the other is retired pointing
 * at it. Used by the duplicate-scan merge path.
 */
export function retireMergedQid(pack: any, merged: { qid: string; id: string }, survivorQid: string, now: string): RetiredQid | null {
  const qid = normalizeQid(merged.qid);
  if (!qid || qid === normalizeQid(survivorQid)) return null;
  const existing: RetiredQid[] = Array.isArray(pack?.retiredQids) ? pack.retiredQids : [];
  if (existing.some((r) => normalizeQid(r?.qid) === qid)) return null;
  const record: RetiredQid = { qid, id: merged.id, reason: "merged", at: now, into: normalizeQid(survivorQid) ?? undefined };
  pack.retiredQids = [...existing, record];
  return record;
}

/** Numbers spoken for in a pack, retirements included — the `used` argument
 *  for `allocateQid`. */
export function usedQids(pack: any, extra: Iterable<unknown> = []): string[] {
  const used = new Set<string>();
  for (const ref of collectPackItems(pack)) if (ref.qid) used.add(ref.qid);
  for (const record of Array.isArray(pack?.retiredQids) ? pack.retiredQids : []) {
    const qid = normalizeQid(record?.qid);
    if (qid) used.add(qid);
  }
  for (const value of extra) {
    const qid = normalizeQid(value);
    if (qid) used.add(qid);
  }
  return Array.from(used);
}
