/**
 * Next-action derivations for the Q-Bank hub landing pane.
 *
 * Everything here is computed from records the app already keeps (progress
 * records + saved/active sessions) — no new storage, no backend. The hub
 * already had a resume strip for the active session; these helpers add the
 * two things it could not say: how far a written attempt actually got
 * (drafts, not MCQ answers), which archived written draft is still waiting
 * to be finished, and the weakest topic per question family so the hub can
 * offer targeted practice instead of only a catalogue.
 */

import { summarizeMetrics, weakestTopics, type TopicStat } from "@/lib/osler/metrics";
import type { QuestionRecord, SavedSession, WrittenDraft } from "@/lib/osler/storage";

export type NextActionFamily = "quiz" | "written";

/** A topic only earns a "train this" suggestion below this accuracy. */
export const WEAK_TOPIC_MAX_ACCURACY = 80;
/** Archived written drafts stay resumable this long (they carry no clock). */
export const WRITTEN_DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const FAMILY_ENGINES: Record<NextActionFamily, ReadonlySet<string>> = {
  // MCQ progress is stamped "quiz" per question, except auto-submitted
  // answers which keep the session engine — a bank pack's records can
  // therefore read "bank". Both are the same practice family.
  quiz: new Set(["quiz", "bank"]),
  written: new Set(["written"]),
};

/**
 * The weakest topic in one question family, or null when there is not
 * enough evidence (fewer than 3 attempts — the metrics guard) or nothing
 * is actually weak. Reuses the metrics aggregation so the hub, Profile
 * and Dashboard can never disagree about what "weakest" means.
 */
export function weakestTopicForFamily(
  records: QuestionRecord[],
  family: NextActionFamily,
): TopicStat | null {
  const engines = FAMILY_ENGINES[family];
  const familyRecords = records.filter((r) => engines.has(r.engine));
  if (familyRecords.length === 0) return null;
  const weakest = weakestTopics(summarizeMetrics(familyRecords).topicStats, 3, 1)[0];
  if (!weakest || weakest.accuracy == null || weakest.accuracy >= WEAK_TOPIC_MAX_ACCURACY) {
    return null;
  }
  return weakest;
}

export interface DraftProgress {
  /** Prompts with work in them (see isDraftTouched) — always >= submitted. */
  drafted: number;
  /** Prompts whose draft was submitted / graded. */
  submitted: number;
}

/**
 * The one definition of "this prompt has work in it", shared by the
 * archived-draft row (`draftProgress`) and the active-session row
 * (`countTouchedQuestions`) so the two can never disagree about the same
 * draft: any written text — the main answer or a sub-answer — or a
 * submission/grading, even if the text was later cleared.
 */
export function isDraftTouched(draft: WrittenDraft | undefined | null): boolean {
  if (!draft || draft.deletedAt) return false;
  return !!(
    draft.text?.trim() ||
    (draft.childAnswers ?? []).some((a) => a?.trim()) ||
    draft.submitted ||
    draft.evaluation
  );
}

export function draftProgress(
  drafts: Record<string, WrittenDraft> | undefined | null,
): DraftProgress {
  let drafted = 0;
  let submitted = 0;
  for (const draft of Object.values(drafts ?? {})) {
    if (!isDraftTouched(draft)) continue;
    drafted++;
    if (draft.submitted || draft.evaluation) submitted++;
  }
  return { drafted, submitted };
}

export interface SessionProgressLike {
  questions?: Array<{ id: string; correct?: number }> | null;
  answers?: Record<number, number> | null;
  multiAnswers?: Record<number, number[]> | null;
  revealed?: Record<number, boolean> | null;
  writtenDrafts?: Record<string, WrittenDraft> | null;
}

/**
 * How many questions in a live session the student has actually touched.
 * The old strip counted `answers` keys only, so a written session with
 * three drafted essays read "0/5 attempted" — the exact session the strip
 * exists to bring them back to. A drafted (even unsubmitted) written
 * prompt counts, as does a revealed one.
 */
export function countTouchedQuestions(session: SessionProgressLike): number {
  const questions = session.questions ?? [];
  let touched = 0;
  questions.forEach((q, i) => {
    const answered =
      session.answers?.[i] !== undefined || (session.multiAnswers?.[i]?.length ?? 0) > 0;
    if (answered || isDraftTouched(session.writtenDrafts?.[q.id]) || session.revealed?.[i]) touched++;
  });
  return touched;
}

/**
 * The most recent archived written session that still has unfinished work:
 * not completed, at least one drafted prompt, and not every prompt
 * submitted. These are the sessions `archiveDisplacedActive` preserved
 * when another session took the active slot — until now the only way back
 * was Tracker review (read-only), so the draft could be seen but never
 * finished. The active session itself is excluded: the resume strip owns
 * that one, and offering both would double-promise the same work.
 */
export function findResumableWrittenDraft(
  saved: SavedSession[],
  activeSessionId: string | null | undefined,
  now: number = Date.now(),
): SavedSession | null {
  const candidates = saved
    .filter((s) => {
      if (s.deletedAt || s.completedAt || s.id === activeSessionId) return false;
      if (s.engine !== "written" && s.engine !== "mixed") return false;
      if (s.totalQuestions <= 0) return false;
      if (now - (s.startedAt ?? 0) > WRITTEN_DRAFT_MAX_AGE_MS) return false;
      const { drafted, submitted } = draftProgress(s.writtenDrafts);
      return drafted > 0 && submitted < s.totalQuestions;
    })
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  return candidates[0] ?? null;
}
