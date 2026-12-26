/**
 * Pure analytics for the QBank results (summary) view.
 *
 * Everything derives from the finished SessionData at render time — nothing is
 * persisted here, so the numbers always match what the user just played. The
 * score history reads the saved-session store (the same source the Tracker
 * tab uses) to place the current attempt in context of previous attempts on
 * the same content.
 */
import type { SavedSession } from "@/lib/osler/storage";
import type { SessionData } from "./shared";
import { readQuestionTimeMs, questionIsAnswered, questionIsCorrect } from "./shared";

// Re-export for consumers that already import these from the analytics barrel.
export { questionIsAnswered, questionIsCorrect };

export interface AccuracyBucket {
  /** Stable key — bucket id or tag text. */
  key: string;
  /** Display label (tag text; difficulty labels are localized in the view). */
  label: string;
  /** Questions in this bucket. */
  total: number;
  /** Questions actually answered (see questionIsAnswered). */
  answered: number;
  /** Correct answers among the answered. */
  correct: number;
}

export type DifficultyBucket = AccuracyBucket & { key: "easy" | "medium" | "hard" };

/** Content difficulty is stored as "N/5" → 1-2 easy, 3 medium, 4-5 hard. */
function difficultyLevel(difficulty?: string): 1 | 2 | 3 | null {
  const n = parseInt(difficulty ?? "", 10);
  if (Number.isNaN(n) || n < 1 || n > 5) return null;
  return n <= 2 ? 1 : n === 3 ? 2 : 3;
}

/** Accuracy per topic tag — only tags with answered questions (zero-signal
 *  rows like `0/0 · 0%` carry no information and drown the real topics),
 *  most-answered first, weakest first on ties, capped at `max`. */
export function topicBreakdown(session: SessionData, max = 6): AccuracyBucket[] {
  const byTag = new Map<string, AccuracyBucket>();
  session.questions.forEach((q, i) => {
    for (const tag of new Set(q.tags ?? [])) {
      const bucket = byTag.get(tag) ?? { key: tag, label: tag, total: 0, answered: 0, correct: 0 };
      bucket.total++;
      if (questionIsAnswered(session, q, i)) bucket.answered++;
      if (questionIsCorrect(session, q, i)) bucket.correct++;
      byTag.set(tag, bucket);
    }
  });
  return [...byTag.values()]
    .filter((b) => b.answered > 0)
    .sort((a, b) => b.answered - a.answered || a.correct / a.answered - b.correct / b.answered)
    .slice(0, max);
}

/**
 * One dot of the results dot-map — outcome plus the time behind it, so a
 * single glyph carries both halves of "accuracy × pacing".
 */
export interface InsightPoint {
  index: number;
  /** Pause-adjusted time on the question (ms), null when never timed. */
  ms: number | null;
  /** Answered and correct. */
  correct: boolean;
  /** Whether the question was actually answered (see questionIsAnswered). */
  answered: boolean;
}

/**
 * Accuracy bucket with its per-question dots and mean time — the merged
 * performance + pacing row the results view renders instead of a plain bar.
 */
export interface InsightBucket extends AccuracyBucket {
  /** Mean of the non-null per-question times, null when nothing was timed. */
  avgMs: number | null;
  /** One entry per question in the bucket, in session order. */
  items: InsightPoint[];
}

function insightItems(session: SessionData, indices: number[]): { avgMs: number | null; items: InsightPoint[] } {
  const times = session.questionTimes ?? {};
  const items: InsightPoint[] = indices.map((i) => {
    const q = session.questions[i];
    return {
      index: i,
      ms: readQuestionTimeMs(times, q),
      correct: questionIsCorrect(session, q, i),
      answered: questionIsAnswered(session, q, i),
    };
  });
  const timed = items.map((p) => p.ms).filter((ms): ms is number => ms != null);
  return {
    items,
    avgMs: timed.length > 0 ? Math.round(timed.reduce((a, b) => a + b, 0) / timed.length) : null,
  };
}

/** Accuracy + pacing per topic tag — same ordering/cap contract as topicBreakdown. */
export function topicInsights(session: SessionData, max = 6): InsightBucket[] {
  const byTag = new Map<string, { bucket: AccuracyBucket; indices: number[] }>();
  session.questions.forEach((q, i) => {
    for (const tag of new Set(q.tags ?? [])) {
      const entry = byTag.get(tag) ?? {
        bucket: { key: tag, label: tag, total: 0, answered: 0, correct: 0 },
        indices: [],
      };
      entry.bucket.total++;
      entry.indices.push(i);
      if (questionIsAnswered(session, q, i)) entry.bucket.answered++;
      if (questionIsCorrect(session, q, i)) entry.bucket.correct++;
      byTag.set(tag, entry);
    }
  });
  return [...byTag.values()]
    .filter((e) => e.bucket.answered > 0)
    .sort(
      (a, b) =>
        b.bucket.answered - a.bucket.answered ||
        a.bucket.correct / a.bucket.answered - b.bucket.correct / b.bucket.answered,
    )
    .slice(0, max)
    .map((e) => ({ ...e.bucket, ...insightItems(session, e.indices) }));
}

/** Accuracy + pacing per difficulty tier — only tiers present, easy → hard. */
export function difficultyInsights(session: SessionData): InsightBucket[] {
  const byLevel = new Map<1 | 2 | 3, { bucket: DifficultyBucket; indices: number[] }>();
  session.questions.forEach((q, i) => {
    const level = difficultyLevel(q.difficulty);
    if (level == null) return;
    const entry = byLevel.get(level) ?? {
      bucket: {
        key: level === 1 ? "easy" : level === 2 ? "medium" : "hard",
        label: "",
        total: 0,
        answered: 0,
        correct: 0,
      },
      indices: [],
    };
    entry.bucket.total++;
    entry.indices.push(i);
    if (questionIsAnswered(session, q, i)) entry.bucket.answered++;
    if (questionIsCorrect(session, q, i)) entry.bucket.correct++;
    byLevel.set(level, entry);
  });
  return [...byLevel.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, e]) => ({ ...e.bucket, ...insightItems(session, e.indices) }));
}

export interface ScoreHistory {
  /** Score percentages (oldest → newest, max 10), INCLUDING the current attempt. */
  scores: number[];
  /** Score of the previous attempt on the same content, null on a first attempt. */
  previous: number | null;
}

/**
 * Place the current attempt in the context of previous completed sessions over
 * the same content — matched by pack uid or shared source packs, mirroring how
 * the Tracker/history group sessions. Scores use correct/answered (the
 * Tracker's method) so trend points stay comparable across attempts.
 */
export function scoreHistory(current: SessionData, saved: SavedSession[]): ScoreHistory {
  const sources = new Set(current.questions.map((q) => q.sourceUid ?? current.itemId));
  const pctOf = (s: SavedSession) =>
    s.answeredCount > 0 ? Math.round((s.correctCount / s.answeredCount) * 100) : 0;
  const related = saved
    .filter((s) => !!s.completedAt && s.answeredCount > 0 && s.id !== current.sessionId)
    .filter((s) => sources.has(s.packUid) || (s.sources ?? []).some((src) => sources.has(src)))
    .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0));
  const currentAnswered = current.questions.filter((q, i) => questionIsAnswered(current, q, i)).length;
  const currentCorrect = current.questions.filter((q, i) => questionIsCorrect(current, q, i)).length;
  const previous = related.length > 0 ? pctOf(related[related.length - 1]) : null;
  const scores =
    currentAnswered > 0
      ? [...related.slice(-9).map(pctOf), Math.round((currentCorrect / currentAnswered) * 100)]
      : [];
  return { scores, previous };
}

export interface RepeatedError {
  label: string;
  /** Wrong answers carrying this tag in this session. */
  misses: number;
  answered: number;
  /** First missed question index, for deep-linking into review. */
  firstIndex: number;
}

/**
 * Repeated-error summary: only topics missed at least twice AND at a rate
 * of at least one in three answered. Two misses out of forty is a strong
 * topic with noise, not a pattern; 2/2 outranks 10/50.
 */
export function repeatedErrors(session: SessionData, max = 5): RepeatedError[] {
  const byTag = new Map<string, RepeatedError>();
  session.questions.forEach((q, i) => {
    if (!questionIsAnswered(session, q, i)) return;
    const missed = !questionIsCorrect(session, q, i);
    for (const tag of new Set(q.tags ?? [])) {
      const row = byTag.get(tag) ?? { label: tag, misses: 0, answered: 0, firstIndex: i };
      row.answered++;
      if (missed) {
        if (row.misses === 0) row.firstIndex = i;
        row.misses++;
      }
      byTag.set(tag, row);
    }
  });
  return [...byTag.values()]
    .filter((row) => row.misses >= 2 && row.misses * 3 >= row.answered)
    .sort((a, b) => b.misses / b.answered - a.misses / a.answered || b.misses - a.misses)
    .slice(0, max);
}

/** Why the repeated-error list is empty, so the card never claims every
 *  miss was a one-off when there were no misses, nothing was answered, the
 *  misses carried no topic tags, or a topic repeated below the rate bar. */
export type RepeatedErrorEmpty = "clean" | "unanswered" | "untagged" | "below" | "isolated";
export function repeatedErrorEmpty(session: SessionData): RepeatedErrorEmpty {
  let answered = 0;
  let missed = 0;
  let missedTagged = 0;
  const missesByTag = new Map<string, number>();
  session.questions.forEach((q, i) => {
    if (!questionIsAnswered(session, q, i)) return;
    answered++;
    if (questionIsCorrect(session, q, i)) return;
    missed++;
    const tags = [...new Set(q.tags ?? [])];
    if (tags.length > 0) missedTagged++;
    for (const tag of tags) missesByTag.set(tag, (missesByTag.get(tag) ?? 0) + 1);
  });
  if (answered === 0) return "unanswered";
  if (missed === 0) return "clean";
  if (missedTagged === 0) return "untagged";
  if ([...missesByTag.values()].some((n) => n >= 2)) return "below";
  return "isolated";
}
