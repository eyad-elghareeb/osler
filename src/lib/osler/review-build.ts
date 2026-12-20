/**
 * Build the review list's candidates from what the device already has.
 *
 * This is the seam between three things that each have their own rules: the
 * question pool (`PoolQuestion`, one shape for every engine), the progress
 * records (`QuestionRecord`, one per answered question), and the review
 * ordering (`ReviewCandidate`, the only thing `review-order.ts` knows about).
 * It lives in a module of its own so the join can be tested without a browser —
 * the last time a list was assembled inside a component, the join read field
 * names the content never had and the page was empty on every real pack.
 *
 * The wrong/flagged predicates come from `qbank-pool`, the same ones the
 * Tracker uses, and the resolution ("latest answer" vs "ever") comes from the
 * student's quiz settings. That is deliberate: a review list that calls a
 * question wrong while the Tracker calls it right is worse than no list.
 */

import { recordIsFlagged, recordIsWrong, type PoolQuestion } from "./qbank-pool";
import type { ProgressResolution } from "./types";
import type { ReviewCandidate } from "./review-order";

/** The fields the join reads off a stored progress record. Structural on
 *  purpose: `QuestionRecord` satisfies it, and a test can hand in a literal. */
export interface ReviewRecordLike {
  attempts?: number;
  correctCount?: number;
  correct?: boolean;
  flagged?: boolean;
  everFlagged?: boolean | number;
  dismissed?: boolean;
  timestamp?: number;
}

/** One pack as the join needs it: its identity, its authored weight, and the
 *  questions the pool produced from it. */
export interface ReviewPack {
  uid: string;
  title?: string;
  /** Admin weight on the file, from its manifest node. Absent = not exam
   *  material, and its questions can only enter the list by their history. */
  reviewWeight?: number;
  questions: PoolQuestion[];
}

/** Only a question with choices and a known answer can be read in a list. */
function isAnswerable(question: PoolQuestion): boolean {
  return question.choices.length > 0 && question.correct >= 0;
}

/**
 * Join packs and records into candidates, in pack order.
 *
 * `packIndex` and `questionIndex` are assigned here, from the caller's pack
 * order and the pool's own order, because they are the last two tie-breakers
 * and the list has to come out the same on every render.
 */
export function buildReviewCandidates(
  packs: readonly ReviewPack[],
  records: ReadonlyMap<string, ReviewRecordLike>,
  resolution: ProgressResolution = "override",
): ReviewCandidate[] {
  const out: ReviewCandidate[] = [];
  packs.forEach((pack, packIndex) => {
    let questionIndex = 0;
    for (const question of pack.questions) {
      if (!isAnswerable(question)) continue;
      const record = records.get(`${pack.uid}:${question.id}`);
      const seen = record && (record.attempts ?? 0) > 0;
      out.push({
        id: question.id,
        uid: pack.uid,
        packIndex,
        questionIndex: questionIndex++,
        tags: question.tags,
        fileWeight: pack.reviewWeight,
        wrong: record ? recordIsWrong(record, resolution) : false,
        flagged: record ? recordIsFlagged(record, resolution) : false,
        attempts: record?.attempts ?? 0,
        correctCount: record?.correctCount ?? 0,
        // A record with zero attempts has no meaningful last-touched time: it
        // would sort as "just answered" and jump the recency bands.
        lastTouched: seen ? (record?.timestamp ?? null) : null,
        dismissed: record?.dismissed === true,
      });
    }
  });
  return out;
}

/** Progress records keyed the way a pack question is looked up. */
export function recordIndex(records: readonly (ReviewRecordLike & { uid: string; qid: string })[]): Map<string, ReviewRecordLike> {
  const map = new Map<string, ReviewRecordLike>();
  for (const record of records) map.set(`${record.uid}:${record.qid}`, record);
  return map;
}

/** Whether any pack in a manifest tree carries a review weight. This is the
 *  gate: with no weighted file anywhere, the review surface is unconfigured
 *  and must not appear. It reads the manifest, so it costs no pack bodies. */
export function treeHasWeightedFile(nodes: readonly { reviewWeight?: number; items?: readonly any[] }[]): boolean {
  for (const node of nodes) {
    if ((node.reviewWeight ?? 0) > 0) return true;
    if (Array.isArray(node.items) && node.items.length > 0 && treeHasWeightedFile(node.items)) return true;
  }
  return false;
}
