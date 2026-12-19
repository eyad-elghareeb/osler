/**
 * Pure aggregation for question-choice statistics.
 *
 * Extracted from index.ts so the cron precompute, the student read and the
 * admin read all use the SAME grouping/privacy rules, and so they can be unit
 * tested without a D1 binding. No runtime dependencies.
 */

export const QBANK_STATS_MAX_OPTIONS = 12;
export const QBANK_STATS_DEFAULT_MIN_SAMPLE = 5;

export interface ChoiceCounts {
  /** Dense per-choice respondent counts. Unchosen options stay 0. */
  c: number[];
  /** Total respondents for the question. */
  t: number;
  /** Option count reported by the source (drift guard on the client). */
  oc: number;
}

export interface ChoiceCountRow {
  qid: string;
  choice: number;
  options_count: number;
  count: number;
}

/** Minimum sample for STUDENT-facing percentages. Invalid values fall back
 *  to the privacy-safe default; admins see the raw numbers (minSample = 0). */
export function qstatsMinSample(env: { QBANK_STATS_MIN_SAMPLE?: string }): number {
  const raw = Number(env.QBANK_STATS_MIN_SAMPLE);
  if (!Number.isFinite(raw) || raw < 0) return QBANK_STATS_DEFAULT_MIN_SAMPLE;
  return Math.min(50, Math.floor(raw));
}

/** Group raw counter rows into dense per-choice arrays. Out-of-range choices
 *  are dropped defensively; questions below `minSample` are omitted. */
export function groupChoiceRows(rows: ChoiceCountRow[], minSample: number): Record<string, ChoiceCounts> {
  const grouped = new Map<string, Map<number, number>>();
  const optionCounts = new Map<string, number>();
  for (const row of rows) {
    if (!row || typeof row.qid !== "string") continue;
    let counts = grouped.get(row.qid);
    if (!counts) grouped.set(row.qid, (counts = new Map()));
    counts.set(row.choice, (counts.get(row.choice) ?? 0) + (row.count ?? 0));
    if ((row.options_count ?? 0) > (optionCounts.get(row.qid) ?? 0)) {
      optionCounts.set(row.qid, row.options_count);
    }
  }
  const stats: Record<string, ChoiceCounts> = {};
  for (const [qid, counts] of grouped) {
    const choices = [...counts.keys()].sort((a, b) => a - b);
    if (choices.length === 0 || choices[choices.length - 1] >= QBANK_STATS_MAX_OPTIONS) continue;
    const maxIdx = choices[choices.length - 1];
    const c = Array.from({ length: maxIdx + 1 }, (_, i) => counts.get(i) ?? 0);
    const total = c.reduce((sum, n) => sum + n, 0);
    if (total < minSample) continue;
    stats[qid] = { c, t: total, oc: optionCounts.get(qid) ?? 0 };
  }
  return stats;
}

/** Precompute the percentages students actually render, so the read path
 *  never has to divide or allocate per choice. Rounded to whole percents —
 *  the UI only displays integers. */
export function toPercentages(stats: Record<string, ChoiceCounts>): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const [qid, stat] of Object.entries(stats)) {
    if (stat.t <= 0) { out[qid] = stat.c.map(() => 0); continue; }
    // Largest-remainder rounding: independent Math.round can produce 99% or
    // 102% for a single question, which reads as broken on a review row.
    const raw = stat.c.map((count) => (count / stat.t) * 100);
    const floored = raw.map(Math.floor);
    let left = 100 - floored.reduce((sum, n) => sum + n, 0);
    const order = raw.map((value, i) => ({ i, frac: value - floored[i] }))
      .sort((a, b) => b.frac - a.frac);
    for (let k = 0; k < order.length && left > 0; k++, left--) floored[order[k].i]++;
    out[qid] = floored;
  }
  return out;
}

export const QBANK_STATS_LIVE_MAX_ROWS = 4096;

/** The primary key is ordered by (uid, qid, choice). Read one extra row to
 * detect truncation, and never return a question with only some choices read. */
export async function readLiveChoiceRows(db: D1Database, uid: string, maxRows = QBANK_STATS_LIVE_MAX_ROWS): Promise<{
  rows: ChoiceCountRow[];
  truncated: boolean;
}> {
  const { results = [] } = await db.prepare(
    "SELECT qid, choice, options_count, count FROM question_choice_stats WHERE uid = ? ORDER BY qid, choice LIMIT ?",
  ).bind(uid, maxRows + 1).all<ChoiceCountRow>();
  if (results.length <= maxRows) return { rows: results, truncated: false };
  const boundary = results[maxRows].qid;
  const prefix = results.slice(0, maxRows);
  while (prefix.at(-1)?.qid === boundary) prefix.pop();
  return { rows: prefix, truncated: true };
}
