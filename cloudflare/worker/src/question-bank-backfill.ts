/**
 * Planning a backfill into a bank: what would be inserted, what is already
 * there, and what cannot be inserted at all.
 *
 * The preview and the write are the same function. A preview built by one code
 * path and a write by another is how an admin ends up confirming one thing and
 * getting another, so `planBackfill` is pure: give it the source questions and
 * what the bank already holds, and it returns the exact partition. The apply
 * route re-runs it against the same inputs and refuses if the answer changed.
 *
 * Duplicates are reported, never silently dropped: an admin who ran the import
 * twice needs to see "412 already there" rather than a smaller number and no
 * explanation.
 */

export interface SourceQuestion {
  /** Identity inside the source, when it has one (a pack question id). */
  id?: string | null;
  stem: string;
  options: string[];
  /** Indices into `options`. */
  correct: number[];
  explanation?: string | null;
  tags?: string[] | null;
  difficulty?: string | null;
  chapter?: string | null;
  parentQId?: string | null;
  questionType?: number | null;
  itemIndex?: number | null;
  /** The source's other ids for this question, when it has them. */
  originalId?: string | null;
  contentHash?: string | null;
  pplTaken?: number | null;
  corrTaken?: number | null;
  sourcePassRate?: number | null;
  sourceDifficulty?: number | null;
  choiceStats?: Record<string, number> | null;
  status?: string | null;
}

/** What the bank already holds, as far as duplicate detection cares. */
export interface ExistingQuestion {
  sourceId: string | null;
  /** The source the row came from. Row ids are only unique inside their
   *  source - every bundle numbers its questions from 1 - so identity is
   *  (sourceBank, sourceId), never the id alone. Null is a legacy row
   *  whose source was not recorded; it matches any source, as before. */
  sourceBank?: string | null;
  fingerprint: string;
}

export type SkipReason = "source_id" | "fingerprint" | "duplicate_in_source";
export type FailReason =
  | "empty_stem"
  | "no_options"
  | "no_correct_answer"
  | "answer_out_of_range"
  | "missing_parent";

export interface BackfillPlan {
  toInsert: SourceQuestion[];
  skipped: { question: SourceQuestion; reason: SkipReason }[];
  failed: { question: SourceQuestion; reason: FailReason }[];
  /** Stable across runs for the same inputs; the apply route compares it. */
  signature: string;
}

const QUESTION_TYPES_WITH_PARENT = new Set([2, 3, 5, 6]);

/** Normalised stem + options. Case and whitespace and markup do not make two
 *  copies of the same question different. */
export function fingerprintQuestion(q: Pick<SourceQuestion, "stem" | "options">): string {
  const norm = (s: string) =>
    String(s ?? "")
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const options = (q.options ?? []).map(norm).join(" | ");
  return `${norm(q.stem)} || ${options}`;
}

/** The rules a question must pass to be stored, shared by the backfill planner
 *  and the editor so an edit cannot write a row the backfill would reject. */
export function validateQuestion(q: SourceQuestion): FailReason | null {
  if (!String(q.stem ?? "").trim()) return "empty_stem";
  if (!Array.isArray(q.options) || q.options.length === 0) return "no_options";
  if (!Array.isArray(q.correct) || q.correct.length === 0) return "no_correct_answer";
  if (q.correct.some((i) => !Number.isInteger(i) || i < 0 || i >= q.options.length)) return "answer_out_of_range";
  const type = Number(q.questionType ?? 0);
  const item = Number(q.itemIndex ?? 0);
  if ((item > 0 || QUESTION_TYPES_WITH_PARENT.has(type)) && !String(q.parentQId ?? "").trim()) return "missing_parent";
  return null;
}

/**
 * @param source questions as the source presents them, in order.
 * @param existing what the bank already holds (source ids and fingerprints).
 * @param sourceBank the source these questions claim to come from. When
 *   named, a source id only counts as already-there for rows that came
 *   from the same source (or a legacy row with no source recorded): two
 *   bundles both numbering from 1 must not eat each other. Content
 *   fingerprints still dedupe across sources.
 */
export function planBackfill(source: SourceQuestion[], existing: ExistingQuestion[], sourceBank?: string | null): BackfillPlan {
  const knownIds = new Set(
    existing
      .filter((e) => !sourceBank || !e.sourceBank || e.sourceBank === sourceBank)
      .map((e) => e.sourceId)
      .filter((v): v is string => !!v),
  );
  const knownPrints = new Set(existing.map((e) => e.fingerprint));
  /** Prints of source rows that turned out to be already in the bank, so a
   *  second copy of the same question under another id is still recognised as
   *  "already there" rather than as a repeat inside the import. */
  const bankPrintsSeenInSource = new Set<string>();
  const seenIds = new Set<string>();
  const seenPrints = new Set<string>();

  const toInsert: SourceQuestion[] = [];
  const skipped: BackfillPlan["skipped"] = [];
  const failed: BackfillPlan["failed"] = [];

  for (const q of source) {
    const reason = validateQuestion(q);
    if (reason) {
      failed.push({ question: q, reason });
      continue;
    }
    const sourceId = q.id ? String(q.id) : null;
    const print = fingerprintQuestion(q);

    // Already in the bank, by identity.
    if (sourceId && knownIds.has(sourceId)) {
      bankPrintsSeenInSource.add(print);
      seenIds.add(sourceId);
      skipped.push({ question: q, reason: "source_id" });
      continue;
    }
    // Already in the bank, by content - however that content got there.
    if (knownPrints.has(print) || bankPrintsSeenInSource.has(print)) {
      if (sourceId) seenIds.add(sourceId);
      skipped.push({ question: q, reason: "fingerprint" });
      continue;
    }
    // The import repeats itself: same id or same content twice, both new.
    if ((sourceId && seenIds.has(sourceId)) || seenPrints.has(print)) {
      skipped.push({ question: q, reason: "duplicate_in_source" });
      continue;
    }

    if (sourceId) seenIds.add(sourceId);
    seenPrints.add(print);
    toInsert.push(q);
  }

  const signature = [
    `src:${sourceBank ?? ""}`,
    `insert:${toInsert.length}`,
    `skip:${skipped.length}`,
    `fail:${failed.length}`,
    ...toInsert.map((q) => (q.id ? `i:${q.id}` : `f:${fingerprintQuestion(q)}`)).slice(0, 200),
    ...failed.map((f) => `x:${f.reason}:${f.question.id ?? ""}`).slice(0, 200),
  ].join("|");

  return { toInsert, skipped, failed, signature };
}

/** Counts for the preview header. */
export function planSummary(plan: BackfillPlan) {
  const byReason: Record<string, number> = {};
  for (const s of plan.skipped) byReason[s.reason] = (byReason[s.reason] ?? 0) + 1;
  const failedByReason: Record<string, number> = {};
  for (const f of plan.failed) failedByReason[f.reason] = (failedByReason[f.reason] ?? 0) + 1;
  return {
    insert: plan.toInsert.length,
    skipped: plan.skipped.length,
    failed: plan.failed.length,
    skippedByReason: byReason,
    failedByReason,
  };
}
