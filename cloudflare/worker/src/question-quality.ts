/**
 * Question quality — per-item aggregates from completed study sessions.
 *
 * WHAT THIS IS
 * The admin analytics panels have always known how much a pack was solved
 * (question_choice_stats counts which option was picked) but never whether a
 * QUESTION works: how hard it is, whether strong students get it right, which
 * distractor pulls them in, how long it takes, how often it is skipped. Those
 * facts live in the finished session records the student app already syncs
 * (`sessions` kind: answers, questionTimes, flagged, revealed, questionRefs)
 * plus the pack's answer key in R2. This module turns that into one row per
 * (pack, item) — no new client event, no Analytics Engine point.
 *
 * TWO HALVES
 *   • Pure (no I/O, unit-tested): deltas from one session, counter merge,
 *     difficulty / discrimination / distractor / timing / skip metrics, the
 *     problem-question rule.
 *   • Ingest (D1 + R2, called fire-and-forget from the sync PUT path): resolve
 *     answer keys, read the pack's current counters, merge, upsert.
 *
 * WHY A DECILE MATRIX INSTEAD OF PER-ATTEMPT ROWS
 * Point-biserial discrimination needs the joint distribution of "got this item
 * right" and "total session score". Storing every attempt would cost one row
 * per item per session forever. Instead each item keeps a bounded matrix
 * `options_json[option][scoreDecile]`, so the exact grouped correlation is
 * recoverable from one fixed-size row (12 options x 10 deciles of small ints).
 * The same matrix answers distractor uptake and, with `time_json`, the timing
 * distribution.
 *
 * KNOWN LIMIT — read-modify-write
 * The scalar counters are SQL increments (exact under concurrent sessions).
 * The JSON matrices are merged in memory from a row read before the upsert, so
 * two sessions finishing at the same instant for the same item can lose one
 * matrix cell. The counters that drive difficulty, skip rate and timing stay
 * exact; only a distractor tally can drift by one. A per-choice row table would
 * remove that window at ~5x the write cost on a 100k-writes/day account-wide
 * free budget, which is the wrong trade for a background analytic.
 */

/* ── Thresholds ──────────────────────────────────────────────────────── */

/** Minimum attempts before ANY discrimination number is shown or acted on.
 *  SE(r) ~ 1/sqrt(n-1): 0.19 at 30 attempts, 0.14 at 50, 0.10 at 100. Below
 *  30 the number is noise, so the UI says "insufficient data" instead. */
export const QQ_MIN_SAMPLE = 30;

/** A "the key is probably wrong" claim needs more evidence than a merely
 *  non-discriminating item: 50 attempts plus distractor support. */
export const QQ_KEY_ERROR_SAMPLE = 50;

/** Discrimination bands (Ebel). */
export const QQ_R_EXCELLENT = 0.4;
export const QQ_R_GOOD = 0.3;
export const QQ_R_MARGINAL = 0.2;
export const QQ_R_WEAK = 0.1;

/** Difficulty bands (p-value). For a 4-option MCQ chance is 0.25. */
export const QQ_P_VERY_HARD = 0.2;
export const QQ_P_HARD = 0.4;
export const QQ_P_GOOD = 0.8;
export const QQ_P_EASY = 0.9;
export const QQ_P_CHANCE_4 = 0.25;

/** Share of attempts that skipped the item before it reads as avoided. */
export const QQ_SKIP_RATE = 0.25;
/** Share of attempts that flagged the item before it reads as disputed. */
export const QQ_FLAG_RATE = 0.1;

/** Score deciles used for the discrimination matrix and the upper band.
 *  The upper band is the top three deciles (~top 30%), the streaming
 *  equivalent of the classic 27% upper group: incremental counters cannot know
 *  a cohort's 27th percentile, and a fixed band is stable per attempt. */
export const QQ_DECILES = 10;
export const QQ_UPPER_FROM = 7;

/** Per-question time histogram edges (ms). The last bucket is open-ended.
 *  Gives p50/p90 per item from the same bounded row, without an event stream. */
export const QQ_TIME_EDGES_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000] as const;

/** Options tracked per item — mirrors QBANK_STATS_MAX_OPTIONS. */
export const QQ_MAX_OPTIONS = 12;

/* ── Types ───────────────────────────────────────────────────────────── */

/** The student app's finished session record (the fields this module reads).
 *  Every field is optional: sessions saved before a field existed must still
 *  contribute what they can. */
export interface SessionRecord {
  id?: string;
  packUid?: string;
  completedAt?: number;
  /** Tombstone from sessions.delete — a deleted session must not be counted. */
  deletedAt?: number;
  engine?: string;
  mode?: string;
  totalQuestions?: number;
  /** index → chosen option index (single-answer items). */
  answers?: Record<string, number>;
  /** index → chosen option indexes (multi-select items). */
  multiAnswers?: Record<string, number[]>;
  /** item id → pause-adjusted ms spent on it. */
  questionTimes?: Record<string, number>;
  /** index → flagged. */
  flagged?: Record<string, boolean>;
  /** index → answer was revealed before the session ended. */
  revealed?: Record<string, boolean>;
  /** Ordered {id, sourceUid} parallel to the session's question list. */
  questionRefs?: Array<{ id?: string; sourceUid?: string }>;
}

/** One pack's answer key: item id → accepted option indexes + option count. */
export interface PackAnswerKey {
  /** item id → { correct: accepted indexes, options: option count } */
  items: Map<string, { correct: number[]; options: number }>;
}

/** What one session contributes to one item. */
export interface ItemDelta {
  packUid: string;
  itemId: string;
  /** Attempted at all (an unanswered item is a skip). */
  answered: boolean;
  /** Graded correct. Always false for a skip. */
  correct: boolean;
  /** Chosen option index, or null when unanswered / multi-select / unknown. */
  choice: number | null;
  /** All chosen indexes for a multi-select item (empty for single-answer). */
  choices: number[];
  ms: number | null;
  flagged: boolean;
  revealed: boolean;
  /** Total-session score decile (0..9) this attempt belongs to. */
  bucket: number;
}

/** The stored row shape (column names as they come back from D1). */
export interface ItemStatsRow {
  pack_uid: string;
  item_id: string;
  attempts: number;
  correct: number;
  wrong: number;
  skipped: number;
  ms_sum: number;
  ms_count: number;
  flag_count: number;
  revealed_count: number;
  options_json: string;
  time_json: string;
  updated_at: number;
}

export type Severity = "high" | "medium" | "low";

export interface ProblemFlag {
  code:
    | "non_discriminating"
    | "distractor_beats_key"
    | "negative_discrimination"
    | "below_chance"
    | "avoided"
    | "disputed";
  severity: Severity;
}

/** Everything the admin item page shows, computed from one row. */
export interface ItemMetrics {
  packUid: string;
  itemId: string;
  attempts: number;
  correct: number;
  wrong: number;
  skipped: number;
  /** Difficulty index (0..1): item points / (attempts x full marks). */
  difficulty: number | null;
  /** Skip share (0..1). */
  skipRate: number;
  /** Flag share (0..1). */
  flagRate: number;
  /** Share of attempts that revealed the answer first. */
  revealRate: number;
  /** Point-biserial discrimination, null below QQ_MIN_SAMPLE. */
  discrimination: number | null;
  /** True when there are too few attempts to trust discrimination. */
  insufficientSample: boolean;
  /** Mean ms per attempt (the scalar counters' view). */
  meanMs: number | null;
  /** Approximate p50/p90 from the bounded time histogram. */
  p50Ms: number | null;
  p90Ms: number | null;
  /** Per-option uptake: {index, chosen, share, upperShare}. */
  options: Array<{ index: number; chosen: number; share: number; upperShare: number }>;
  /** Answered attempts in the upper band (top three score deciles),
   *  from the option matrix; 0 when the matrix is empty. */
  upperAnswered: number;
  /** Share of upper-band attempts that picked a correct option, or
   *  null when the key is unknown or the band is empty. The
   *  naturally-hard guard in question-flags.ts reads this: strong
   *  students solving an item is what separates hard from broken. */
  upperCorrectRate: number | null;
  /** Sum of every cell in the option matrix. */
  optionTotal: number;
  /** True when the matrix records fewer choices than attempts that answered:
   *  the counters and the matrix have diverged (lost cells). Surfaced, never
   *  hidden — it is the one way this design can drift. */
  matrixMismatch: boolean;
  flags: ProblemFlag[];
  /** Worst severity present, or null when the item looks healthy. */
  severity: Severity | null;
}

/* ── Answer keys ─────────────────────────────────────────────────────── */

/** Parse a pack body into an answer key. Accepts the published/draft shape
 *  `{ questions: [{ id, options, correct }] }`; multi-select items carry an
 *  array in `correct`. Items without a usable key are skipped (a written item
 *  or a malformed question simply contributes nothing). */
export function parsePackAnswerKey(body: string | null): PackAnswerKey | null {
  if (!body) return null;
  let parsed: any;
  try { parsed = JSON.parse(body); } catch { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  const items = new Map<string, { correct: number[]; options: number }>();
  for (const q of Array.isArray(parsed.questions) ? parsed.questions : []) {
    if (!q || typeof q !== "object" || typeof q.id !== "string") continue;
    const options = Array.isArray(q.options) ? q.options.length : 0;
    if (options < 2 || options > QQ_MAX_OPTIONS) continue;
    const raw = q.correct;
    const correct: number[] = [];
    if (Array.isArray(raw)) {
      for (const v of raw) if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < options) correct.push(v);
      if (correct.length === 0) continue;
    } else if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw < options) {
      correct.push(raw);
    } else {
      continue;
    }
    items.set(q.id, { correct: [...new Set(correct)].sort((a, b) => a - b), options });
  }
  return items.size ? { items } : null;
}

/* ── Session → deltas ────────────────────────────────────────────────── */

function finiteOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

/**
 * Turn one finished session into per-item deltas.
 *
 * Only completed sessions count: an in-progress session is re-pushed on every
 * autosave, so counting it would inflate attempts by the number of autosaves.
 * `questionRefs` gives the item ids (index → {id, sourceUid}); the score decile
 * comes from the whole session, which is why grading happens here and not per
 * question.
 */
export function sessionItemDeltas(session: SessionRecord, keys: Map<string, PackAnswerKey>): ItemDelta[] {
  if (!session || !session.completedAt) return [];
  const refs = Array.isArray(session.questionRefs) ? session.questionRefs : [];
  if (!refs.length) return [];
  const answers = asRecord(session.answers) ?? {};
  const multi = asRecord(session.multiAnswers) ?? {};
  const times = asRecord(session.questionTimes) ?? {};
  const flagged = asRecord(session.flagged) ?? {};
  const revealed = asRecord(session.revealed) ?? {};

  // Pass 1 — grade every referenced item, keeping the index for the decile.
  const graded: Array<{
    packUid: string; itemId: string; answered: boolean; correct: boolean;
    choice: number | null; choices: number[]; ms: number | null;
    flagged: boolean; revealed: boolean;
  }> = [];
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    const itemId = typeof ref?.id === "string" ? ref.id : "";
    if (!itemId) continue;
    const packUid = typeof ref?.sourceUid === "string" && ref.sourceUid ? ref.sourceUid : (session.packUid ?? "");
    if (!packUid) continue;
    const key = keys.get(packUid)?.items.get(itemId);
    if (!key) continue; // no key → cannot grade → contributes nothing
    const chosenMulti = Array.isArray(multi[i]) ? multi[i].filter((v: unknown) => typeof v === "number") : null;
    const chosenSingle = typeof answers[i] === "number" ? answers[i] : null;
    const choices: number[] = chosenMulti && chosenMulti.length
      ? [...new Set(chosenMulti as number[])].sort((a, b) => a - b)
      : chosenSingle != null ? [chosenSingle] : [];
    const answered = choices.length > 0;
    const correct = answered && choices.length === key.correct.length && choices.every((v, n) => v === key.correct[n]);
    graded.push({
      packUid,
      itemId,
      answered,
      correct,
      choice: answered && choices.length === 1 ? choices[0] : null,
      choices,
      // The client stamps times under the composite `${sourceUid}|${id}`
      // key (questionTimeKey in qbank/shared.tsx) so pooled packs sharing
      // bare ids never collide; sessions saved before that carry the bare
      // id. Reading only the bare key dropped every current session's ms:
      // attempts counted, ms_sum/ms_count and the timing histogram stayed
      // at zero. Composite first, bare as the legacy fallback — the same
      // order the client's readQuestionTimeMs uses.
      ms: finiteOrNull(times[`${packUid}|${itemId}`]) ?? finiteOrNull(times[itemId]),
      flagged: flagged[i] === true,
      revealed: revealed[i] === true,
    });
  }
  if (!graded.length) return [];

  // Pass 2 — the session's score decile, over the items we could grade.
  const score = graded.reduce((n, g) => n + (g.correct ? 1 : 0), 0) / graded.length;
  const bucket = Math.max(0, Math.min(QQ_DECILES - 1, Math.floor(score * QQ_DECILES)));

  return graded.map((g) => ({ ...g, bucket }));
}

/* ── Counters ────────────────────────────────────────────────────────── */

/** options_json: option index → decile → chosen count. */
export function emptyOptionMatrix(): number[][] {
  return Array.from({ length: QQ_MAX_OPTIONS }, () => Array.from({ length: QQ_DECILES }, () => 0));
}

/** time_json: one count per QQ_TIME_EDGES_MS bucket plus the open-ended tail. */
export function emptyTimeHistogram(): number[] {
  return Array.from({ length: QQ_TIME_EDGES_MS.length + 1 }, () => 0);
}

function parseMatrix(json: string | null | undefined): number[][] {
  const base = emptyOptionMatrix();
  if (!json) return base;
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return base; }
  if (!Array.isArray(parsed)) return base;
  for (let o = 0; o < Math.min(parsed.length, QQ_MAX_OPTIONS); o++) {
    const row = parsed[o];
    if (!Array.isArray(row)) continue;
    for (let b = 0; b < Math.min(row.length, QQ_DECILES); b++) {
      const n = Number(row[b]);
      if (Number.isFinite(n) && n > 0) base[o][b] = n;
    }
  }
  return base;
}

function parseHistogram(json: string | null | undefined): number[] {
  const base = emptyTimeHistogram();
  if (!json) return base;
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return base; }
  if (!Array.isArray(parsed)) return base;
  for (let i = 0; i < Math.min(parsed.length, base.length); i++) {
    const n = Number(parsed[i]);
    if (Number.isFinite(n) && n > 0) base[i] = n;
  }
  return base;
}

/** Which timing bucket a duration belongs to. */
export function timeBucket(ms: number): number {
  for (let i = 0; i < QQ_TIME_EDGES_MS.length; i++) if (ms < QQ_TIME_EDGES_MS[i]) return i;
  return QQ_TIME_EDGES_MS.length;
}

/**
 * Fold one session's deltas into per-item counter increments.
 *
 * The counters are plain numbers the caller adds in SQL. The two matrices are
 * NOT merged here: a read-then-write of the whole matrix loses a cell when two
 * sessions finish at the same instant (exactly what a class does near a
 * deadline), so the caller increments the single affected cell atomically with
 * json_set instead. This function only says which cells to touch.
 */
export interface ItemCounterDelta {
  packUid: string;
  itemId: string;
  attempts: number;
  correct: number;
  wrong: number;
  skipped: number;
  msSum: number;
  msCount: number;
  flagCount: number;
  revealCount: number;
  /** Matrix cells to increment: one per chosen option (multi-select can be
   *  more than one), all at this attempt's score decile. */
  cells: Array<{ option: number; bucket: number }>;
  /** Timing histogram bucket, or null when the session recorded no duration. */
  timeBucket: number | null;
}

/** One entry per item, even if a session listed the item twice. */
export function sessionItemCounters(deltas: ItemDelta[]): ItemCounterDelta[] {
  const byItem = new Map<string, ItemCounterDelta>();
  for (const d of deltas) {
    const key = `${d.packUid}\u0000${d.itemId}`;
    if (byItem.has(key)) continue; // a session lists each item once; ignore a repeat
    const cells = d.choices
      .filter((choice) => choice >= 0 && choice < QQ_MAX_OPTIONS)
      .map((option) => ({ option, bucket: d.bucket }));
    byItem.set(key, {
      packUid: d.packUid,
      itemId: d.itemId,
      attempts: 1,
      correct: d.answered && d.correct ? 1 : 0,
      wrong: d.answered && !d.correct ? 1 : 0,
      skipped: d.answered ? 0 : 1,
      msSum: d.ms ?? 0,
      msCount: d.ms != null ? 1 : 0,
      flagCount: d.flagged ? 1 : 0,
      revealCount: d.revealed ? 1 : 0,
      cells,
      timeBucket: d.ms != null ? timeBucket(d.ms) : null,
    });
  }
  return [...byItem.values()];
}

/* ── Metrics ─────────────────────────────────────────────────────────── */

/** Difficulty index (p-value): share of the full marks earned. A skip is a
 *  zero, which is the convention that makes an avoided item read as hard. */
export function difficultyIndex(row: Pick<ItemStatsRow, "attempts" | "correct">): number | null {
  const attempts = Number(row.attempts) || 0;
  if (attempts <= 0) return null;
  return (Number(row.correct) || 0) / attempts;
}

/** Point-biserial discrimination from the grouped matrix.
 *  r = (M1 - M0) / SD * sqrt(p * q), where M1/M0 are the mean session scores of
 *  correct and incorrect attempts, p the share correct, and SD the standard
 *  deviation of session scores. Bucket midpoints stand in for the scores. */
export function pointBiserial(matrix: number[][], correctIndexes: number[]): number | null {
  const perBucketTotal = Array.from({ length: QQ_DECILES }, () => 0);
  const perBucketCorrect = Array.from({ length: QQ_DECILES }, () => 0);
  for (let o = 0; o < matrix.length; o++) {
    for (let b = 0; b < QQ_DECILES; b++) {
      const n = matrix[o][b] || 0;
      perBucketTotal[b] += n;
      if (correctIndexes.includes(o)) perBucketCorrect[b] += n;
    }
  }
  const n = perBucketTotal.reduce((a, b) => a + b, 0);
  if (n < QQ_MIN_SAMPLE) return null;
  const midpoint = (b: number) => (b + 0.5) / QQ_DECILES;
  let sumCorrect = 0, sumWrong = 0, nCorrect = 0, nWrong = 0;
  let sumScore = 0;
  for (let b = 0; b < QQ_DECILES; b++) {
    const c = perBucketCorrect[b];
    const w = perBucketTotal[b] - c;
    sumCorrect += c * midpoint(b);
    sumWrong += w * midpoint(b);
    nCorrect += c;
    nWrong += w;
    sumScore += perBucketTotal[b] * midpoint(b);
  }
  // No variance in the outcome, or nobody on one side: correlation undefined.
  if (nCorrect === 0 || nWrong === 0) return null;
  const mean = sumScore / n;
  let variance = 0;
  for (let b = 0; b < QQ_DECILES; b++) variance += perBucketTotal[b] * (midpoint(b) - mean) ** 2;
  const sd = Math.sqrt(variance / n);
  if (!(sd > 0)) return null;
  const p = nCorrect / n;
  const q = 1 - p;
  const m1 = sumCorrect / nCorrect;
  const m0 = sumWrong / nWrong;
  const r = ((m1 - m0) / sd) * Math.sqrt(p * q);
  return Number.isFinite(r) ? r : null;
}

/** Approximate quantile from a bucket histogram: linear inside the bucket that
 *  contains the requested rank. Good enough for "is this item an outlier". */
export function histogramQuantile(hist: number[], quantile: number): number | null {
  const total = hist.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  const target = quantile * total;
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    const count = hist[i] || 0;
    if (count <= 0) continue;
    if (seen + count >= target) {
      const lo = i === 0 ? 0 : QQ_TIME_EDGES_MS[i - 1];
      const hi = i < QQ_TIME_EDGES_MS.length ? QQ_TIME_EDGES_MS[i] : QQ_TIME_EDGES_MS[QQ_TIME_EDGES_MS.length - 1] * 2;
      const within = (target - seen) / count;
      return Math.round(lo + (hi - lo) * Math.max(0, Math.min(1, within)));
    }
    seen += count;
  }
  const last = QQ_TIME_EDGES_MS[QQ_TIME_EDGES_MS.length - 1];
  return last;
}

/** Per-option uptake, overall and inside the upper band (top three deciles). */
export function optionUptake(matrix: number[][], options: number): Array<{ index: number; chosen: number; share: number; upperShare: number }> {
  const total = matrix.reduce((sum, row) => sum + row.reduce((a, b) => a + b, 0), 0);
  let upperTotal = 0;
  for (const row of matrix) for (let b = QQ_UPPER_FROM; b < QQ_DECILES; b++) upperTotal += row[b] || 0;
  const out: Array<{ index: number; chosen: number; share: number; upperShare: number }> = [];
  for (let o = 0; o < Math.min(options, QQ_MAX_OPTIONS); o++) {
    const row = matrix[o] ?? [];
    const chosen = row.reduce((a, b) => a + b, 0);
    let upper = 0;
    for (let b = QQ_UPPER_FROM; b < QQ_DECILES; b++) upper += row[b] || 0;
    out.push({
      index: o,
      chosen,
      share: total > 0 ? chosen / total : 0,
      upperShare: upperTotal > 0 ? upper / upperTotal : 0,
    });
  }
  return out;
}

/**
 * The problem-question rule. Every condition is evaluated only once the item
 * has the attempts to support it, so a five-attempt item can never be reported
 * as broken.
 */
export function problemFlags(row: ItemStatsRow, metrics: { difficulty: number | null; discrimination: number | null; options: Array<{ index: number; share: number; upperShare: number }> }, correctIndexes: number[]): ProblemFlag[] {
  const flags: ProblemFlag[] = [];
  const attempts = Number(row.attempts) || 0;
  if (attempts < QQ_MIN_SAMPLE) return flags;
  const r = metrics.discrimination;
  const p = metrics.difficulty;
  const skipRate = attempts > 0 ? (Number(row.skipped) || 0) / attempts : 0;
  const flagRate = attempts > 0 ? (Number(row.flag_count) || 0) / attempts : 0;

  if (r != null && r < QQ_R_WEAK) flags.push({ code: "non_discriminating", severity: "high" });
  // A distractor that pulls the upper band as hard as the key does is the
  // strongest single signal of a wrong key or an ambiguous stem.
  const keyUpper = Math.max(0, ...metrics.options.filter((o) => correctIndexes.includes(o.index)).map((o) => o.upperShare));
  const worstDistractor = Math.max(0, ...metrics.options.filter((o) => !correctIndexes.includes(o.index)).map((o) => o.upperShare));
  if (keyUpper > 0 && worstDistractor >= keyUpper) flags.push({ code: "distractor_beats_key", severity: "high" });
  if (r != null && r < 0 && attempts >= QQ_KEY_ERROR_SAMPLE) flags.push({ code: "negative_discrimination", severity: "medium" });
  if (p != null && correctIndexes.length === 1 && p < QQ_P_CHANCE_4 && skipRate < QQ_FLAG_RATE) flags.push({ code: "below_chance", severity: "medium" });
  if (skipRate > QQ_SKIP_RATE || (flagRate > QQ_FLAG_RATE && (p ?? 1) < 0.6)) flags.push({ code: "disputed", severity: "low" });
  return flags;
}

const SEVERITY_RANK: Record<Severity, number> = { high: 3, medium: 2, low: 1 };

export function worstSeverity(flags: ProblemFlag[]): Severity | null {
  let worst: Severity | null = null;
  for (const f of flags) if (!worst || SEVERITY_RANK[f.severity] > SEVERITY_RANK[worst]) worst = f.severity;
  return worst;
}

/** Difficulty band label used by the UI (kept as a code so i18n owns words). */
export function difficultyBand(p: number | null): "very_hard" | "hard" | "good" | "easy" | "too_easy" | "unknown" {
  if (p == null) return "unknown";
  if (p < QQ_P_VERY_HARD) return "very_hard";
  if (p < QQ_P_HARD) return "hard";
  if (p < QQ_P_GOOD) return "good";
  if (p < QQ_P_EASY) return "easy";
  return "too_easy";
}

/** Discrimination band label used by the UI. */
export function discriminationBand(r: number | null): "excellent" | "good" | "marginal" | "weak" | "none" | "negative" | "unknown" {
  if (r == null) return "unknown";
  if (r < 0) return "negative";
  if (r >= QQ_R_EXCELLENT) return "excellent";
  if (r >= QQ_R_GOOD) return "good";
  if (r >= QQ_R_MARGINAL) return "marginal";
  if (r >= QQ_R_WEAK) return "weak";
  return "none";
}

/** Everything the item page needs, from one stored row plus its answer key. */
export function itemMetrics(row: ItemStatsRow, key: { correct: number[]; options: number } | null): ItemMetrics {
  const attempts = Number(row.attempts) || 0;
  const matrix = parseMatrix(row.options_json);
  const hist = parseHistogram(row.time_json);
  const correctIndexes = key?.correct ?? [];
  const difficulty = difficultyIndex(row);
  const options = optionUptake(matrix, key?.options ?? QQ_MAX_OPTIONS);
  const discrimination = correctIndexes.length ? pointBiserial(matrix, correctIndexes) : null;
  const flags = problemFlags(row, { difficulty, discrimination, options }, correctIndexes);
  const msCount = Number(row.ms_count) || 0;
  const skipped = Number(row.skipped) || 0;
  const optionTotal = matrix.reduce((sum, cells) => sum + cells.reduce((a, b) => a + b, 0), 0);
  // Every answered attempt records exactly one choice per selected option, so
  // the matrix can never hold FEWER choices than answered attempts. Fewer
  // means a cell was lost, and a multi-select item can only push it higher.
  const answered = Math.max(0, attempts - skipped);
  // Upper-band success straight from the matrix: cells in the top three
  // deciles, correct-option cells over all cells there. Multi-select
  // items record one cell per chosen option, so this is a choice share
  // rather than an exact attempt share there — close enough for a
  // guard, and exact for the single-answer items that dominate.
  let upperAnswered = 0;
  let upperCorrect = 0;
  for (let o = 0; o < matrix.length; o++) {
    for (let b = QQ_UPPER_FROM; b < QQ_DECILES; b++) {
      const n = matrix[o][b] || 0;
      upperAnswered += n;
      if (correctIndexes.includes(o)) upperCorrect += n;
    }
  }
  return {
    packUid: row.pack_uid,
    itemId: row.item_id,
    attempts,
    correct: Number(row.correct) || 0,
    wrong: Number(row.wrong) || 0,
    skipped: Number(row.skipped) || 0,
    difficulty,
    skipRate: attempts > 0 ? (Number(row.skipped) || 0) / attempts : 0,
    flagRate: attempts > 0 ? (Number(row.flag_count) || 0) / attempts : 0,
    revealRate: attempts > 0 ? (Number(row.revealed_count) || 0) / attempts : 0,
    discrimination,
    insufficientSample: attempts < QQ_MIN_SAMPLE,
    meanMs: msCount > 0 ? Math.round((Number(row.ms_sum) || 0) / msCount) : null,
    p50Ms: histogramQuantile(hist, 0.5),
    p90Ms: histogramQuantile(hist, 0.9),
    options,
    upperAnswered,
    upperCorrectRate: correctIndexes.length && upperAnswered > 0 ? upperCorrect / upperAnswered : null,
    optionTotal,
    matrixMismatch: attempts > 0 && optionTotal < answered,
    flags,
    severity: worstSeverity(flags),
  };
}
