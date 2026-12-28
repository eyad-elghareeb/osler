/**
 * Auto-flagging statistically suspicious questions.
 *
 * A question almost nobody gets right is usually one of two things: a
 * genuinely hard item, or a broken one (wrong key, ambiguous stem, a
 * distractor that is actually correct). This module separates them with
 * the aggregates Osler already maintains — no new event stream, no scan:
 *
 *   tutor  question_item_stats (telemetry shard, finished study
 *          sessions): attempts/correct plus the option-by-decile matrix
 *          that yields point-biserial discrimination and top-band
 *          success. Scope comes from the pack's content_objects row.
 *   exam   exam_question_stats (exams DB, maintained at grading):
 *          attempts and score_sum per exam, aggregated across the exams
 *          of one pack inside one cohort/semester. No option matrix
 *          exists there, so discrimination/top-band read as unknown and
 *          the Wilson guard carries more of the weight.
 *
 * The two sources are NEVER pooled: a question can be fine in tutor mode
 * (students reveal, retry, study it) and broken under exam conditions,
 * or the reverse. Each source gets its own flag row and workflow.
 *
 * THE RULE (defaults Eyad set: threshold 10%, minimum 30 answered;
 * both admin-editable, and the whole feature has an instance toggle
 * that stops computation and notifications immediately):
 *
 *   answered >= minAttempts
 *   correct / answered < threshold
 *   Wilson 95% upper bound < 0.25 (below 4-option chance — the low
 *     rate is not small-sample noise; at the 30-attempt floor even
 *     0/30 has an upper bound of ~11%, so requiring the interval to
 *     clear the 10% threshold itself would make the floor unreachable)
 *   NOT naturally hard: discrimination >= 0.2 AND top-band (top three
 *     score deciles) success >= 25% means strong students solve it —
 *     hard, not broken, however low the overall rate.
 *
 * Negative discrimination, a distractor out-pulling the key among top
 * students, and top students failing too are recorded as reasons and
 * raise severity; they are not required, because exam data has none of
 * them and a 2%-correct question deserves a look either way.
 *
 * LIFECYCLE
 *   open -> confirmed -> fixed, or open -> false_positive.
 *   A false positive is PERMANENT: the admin verified the question
 *   against its source, so it never reappears however the stats move.
 *   Only a manual reopen from the hidden list brings it back.
 *   A fixed flag reopens only on a fresh minimum sample of answered
 *   attempts since the fix, still failing — that is new evidence, and
 *   it notifies again as a status transition. Confirmed never
 *   re-notifies.
 *
 * NOTIFICATIONS are incremental and bounded: the check runs only for
 * the items an ingest/grading just touched, a flag row's creation (or
 * fixed->open transition) is the dedupe, new flags in one batch become
 * ONE aggregated admin push per cohort/semester, and a 15-minute
 * per-scope window rate-limits further pushes (the count accumulates
 * as pending and rides the next push). No cron, no table scan. The
 * only scan is the admin's own Recompute click, prefiltered in SQL to
 * below-threshold candidates and capped.
 */
import { notifyAdmins } from "./admin-push";
import { pushConfigured, type PushEnv } from "./push";
import { itemMetrics, type ItemStatsRow, type PackAnswerKey } from "./question-quality";
import { telemetryDb } from "./d1";
import type { Env } from "./env";
import type { ScopePair } from "./staff-scope";

export interface QuestionFlagSettings {
  enabled: boolean;
  /** Correct-rate ceiling, 0..1 exclusive. Default 0.10. */
  threshold: number;
  /** Minimum ANSWERED attempts before a question can flag. Default 30. */
  minAttempts: number;
}

export const DEFAULT_QUESTION_FLAG_SETTINGS: QuestionFlagSettings = {
  enabled: true,
  threshold: 0.1,
  minAttempts: 30,
};

/** Wilson upper bound must clear this: below 4-option chance. */
export const QUESTION_FLAG_WILSON_CEILING = 0.25;
/** Discrimination at/above this reads as a working item (Ebel "good"
 *  starts at 0.3, marginal at 0.2 — marginal plus top-band success is
 *  enough to call an item hard rather than broken). */
export const QUESTION_FLAG_HARD_DISCRIMINATION = 0.2;
/** Top-band success at/above this means strong students solve it. */
export const QUESTION_FLAG_HARD_UPPER_RATE = 0.25;
/** One aggregated push per scope per window; the rest accumulate. */
export const QUESTION_FLAG_NOTIFY_WINDOW_MS = 15 * 60 * 1000;
/** Recompute candidate cap per source (admin click only). */
export const QUESTION_FLAG_RECOMPUTE_LIMIT = 500;

export type QuestionFlagSource = "tutor" | "exam";
export type QuestionFlagStatus = "open" | "false_positive" | "confirmed" | "fixed";

export type QuestionFlagReason =
  | "low_correct_rate"
  | "wilson_below_chance"
  | "negative_discrimination"
  | "weak_discrimination"
  | "distractor_beats_key"
  | "top_performers_fail";

export interface QuestionFlagEvidence {
  answered: number;
  correct: number;
  discrimination?: number | null;
  upperAnswered?: number | null;
  upperCorrectRate?: number | null;
  distractorBeatsKey?: boolean;
}

export interface QuestionFlagVerdict {
  suspicious: boolean;
  reasons: QuestionFlagReason[];
  correctRate: number | null;
  wilson: { low: number; high: number } | null;
  suppressedNaturallyHard: boolean;
  severity: "high" | "medium" | null;
}

/** Wilson score interval for a binomial proportion. Preferred over the
 *  normal approximation exactly where this feature lives: rates near
 *  zero on modest samples, where Wald intervals go negative and lie. */
export function wilsonInterval(correct: number, answered: number, z = 1.96): { low: number; high: number } {
  if (answered <= 0) return { low: 0, high: 1 };
  const p = Math.max(0, Math.min(1, correct / answered));
  const z2 = z * z;
  const denominator = 1 + z2 / answered;
  const centre = (p + z2 / (2 * answered)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * answered)) / answered)) / denominator;
  return {
    low: Math.max(0, centre - margin),
    high: Math.min(1, centre + margin),
  };
}

export function evaluateQuestionFlag(
  evidence: QuestionFlagEvidence,
  settings: QuestionFlagSettings,
): QuestionFlagVerdict {
  const answered = Math.max(0, Math.floor(evidence.answered) || 0);
  const correct = Math.max(0, Math.min(answered, evidence.correct) || 0);
  const correctRate = answered > 0 ? correct / answered : null;
  const wilson = answered > 0 ? wilsonInterval(correct, answered) : null;
  const none: QuestionFlagVerdict = {
    suspicious: false, reasons: [], correctRate, wilson,
    suppressedNaturallyHard: false, severity: null,
  };
  if (!settings.enabled) return none;
  if (answered < settings.minAttempts) return none;
  if (correctRate === null || correctRate >= settings.threshold) return none;
  if (!wilson || wilson.high >= QUESTION_FLAG_WILSON_CEILING) return none;

  const discrimination = evidence.discrimination ?? null;
  const upperRate = evidence.upperCorrectRate ?? null;
  const upperAnswered = evidence.upperAnswered ?? 0;
  // Naturally hard: the item separates strong from weak AND the strong
  // actually solve it. Both halves are required — discrimination alone
  // can be positive on a wrong key everyone strong also misses, and a
  // lucky top band on a non-discriminating item is not validity.
  if (
    discrimination !== null && discrimination >= QUESTION_FLAG_HARD_DISCRIMINATION
    && upperRate !== null && upperRate >= QUESTION_FLAG_HARD_UPPER_RATE
    && upperAnswered >= 10
    && !evidence.distractorBeatsKey
  ) {
    return { ...none, suppressedNaturallyHard: true };
  }

  const reasons: QuestionFlagReason[] = ["low_correct_rate", "wilson_below_chance"];
  if (discrimination !== null && discrimination < 0) reasons.push("negative_discrimination");
  else if (discrimination !== null && discrimination < 0.1) reasons.push("weak_discrimination");
  if (evidence.distractorBeatsKey) reasons.push("distractor_beats_key");
  if (upperRate !== null && upperAnswered >= 10 && upperRate < settings.threshold) {
    reasons.push("top_performers_fail");
  }
  const high = reasons.includes("negative_discrimination")
    || reasons.includes("distractor_beats_key")
    || reasons.includes("top_performers_fail");
  return {
    suspicious: true,
    reasons,
    correctRate,
    wilson,
    suppressedNaturallyHard: false,
    severity: high ? "high" : "medium",
  };
}

/* ── Storage ─────────────────────────────────────────────────────────── */

/** Canonical DDL; migration 0074 carries the same for instances that
 *  migrate normally. The self-heal covers a database that has not
 *  applied it yet (the admin-push pattern) — a flag check must never
 *  fail a student's sync or exam submit. */
const QUESTION_FLAG_DDL = [
  `CREATE TABLE IF NOT EXISTS question_flag_settings (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     enabled INTEGER NOT NULL DEFAULT 1,
     threshold REAL NOT NULL DEFAULT 0.1,
     min_attempts INTEGER NOT NULL DEFAULT 30,
     updated_by TEXT,
     updated_at INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS question_flags (
     source TEXT NOT NULL CHECK (source IN ('tutor', 'exam')),
     cohort_id TEXT NOT NULL DEFAULT '',
     semester_id TEXT NOT NULL DEFAULT '',
     pack_uid TEXT NOT NULL,
     item_id TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'open'
       CHECK (status IN ('open', 'false_positive', 'confirmed', 'fixed')),
     note TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     answered INTEGER NOT NULL DEFAULT 0,
     correct REAL NOT NULL DEFAULT 0,
     correct_rate REAL,
     wilson_low REAL,
     wilson_high REAL,
     discrimination REAL,
     upper_answered INTEGER,
     upper_correct_rate REAL,
     reasons_json TEXT NOT NULL DEFAULT '[]',
     options_json TEXT NOT NULL DEFAULT '[]',
     severity TEXT,
     still_suspicious INTEGER NOT NULL DEFAULT 1,
     first_seen_at INTEGER NOT NULL,
     last_seen_at INTEGER NOT NULL,
     status_changed_at INTEGER NOT NULL,
     status_changed_by TEXT,
     answered_at_status INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (source, cohort_id, semester_id, pack_uid, item_id)
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_question_flags_status_scope
     ON question_flags(status, cohort_id, semester_id)`,
  `CREATE TABLE IF NOT EXISTS question_flag_notify_state (
     cohort_id TEXT NOT NULL DEFAULT '',
     semester_id TEXT NOT NULL DEFAULT '',
     last_notified_at INTEGER NOT NULL DEFAULT 0,
     pending_count INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (cohort_id, semester_id)
   ) WITHOUT ROWID`,
];

let schemaReady = new WeakMap<D1Database, Promise<void>>();

export function resetQuestionFlagSchemaCache(): void {
  schemaReady = new WeakMap();
}

export function ensureQuestionFlagSchema(db: D1Database): Promise<void> {
  const cached = schemaReady.get(db);
  if (cached) return cached;
  const run = (async () => {
    for (const ddl of QUESTION_FLAG_DDL) await db.prepare(ddl).run();
  })();
  schemaReady.set(db, run);
  run.catch(() => {
    if (schemaReady.get(db) === run) schemaReady.delete(db);
  });
  return run;
}

function normalizeSettings(row: Record<string, unknown> | null | undefined): QuestionFlagSettings {
  if (!row) return { ...DEFAULT_QUESTION_FLAG_SETTINGS };
  const threshold = Number(row.threshold);
  const minAttempts = Number(row.min_attempts);
  return {
    enabled: Number(row.enabled) !== 0,
    threshold: Number.isFinite(threshold) && threshold > 0 && threshold < 1
      ? threshold
      : DEFAULT_QUESTION_FLAG_SETTINGS.threshold,
    minAttempts: Number.isInteger(minAttempts) && minAttempts >= 1 && minAttempts <= 100_000
      ? minAttempts
      : DEFAULT_QUESTION_FLAG_SETTINGS.minAttempts,
  };
}

/** One point read. Deliberately uncached: the instance toggle must stop
 *  computation and notifications immediately, with no redeploy and no
 *  stale isolate still flagging for another TTL. The read only happens
 *  on paths that just touched question aggregates. */
export async function readQuestionFlagSettings(db: D1Database): Promise<QuestionFlagSettings> {
  await ensureQuestionFlagSchema(db);
  const row = await db
    .prepare("SELECT enabled, threshold, min_attempts FROM question_flag_settings WHERE id = 1")
    .first<Record<string, unknown>>()
    .catch(() => null);
  return normalizeSettings(row);
}

export function parseQuestionFlagSettingsPatch(
  body: Record<string, unknown>,
): { ok: true; value: Partial<QuestionFlagSettings> } | { ok: false; field: string } {
  const value: Partial<QuestionFlagSettings> = {};
  for (const [field, raw] of Object.entries(body)) {
    if (field === "enabled") {
      if (typeof raw !== "boolean") return { ok: false, field };
      value.enabled = raw;
    } else if (field === "threshold") {
      // Percent on the wire (10 means 10%) or a fraction (0.1)? One
      // spelling only: a fraction in (0, 1). The UI converts.
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw >= 1) {
        return { ok: false, field };
      }
      value.threshold = raw;
    } else if (field === "minAttempts") {
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 100_000) {
        return { ok: false, field };
      }
      value.minAttempts = raw;
    } else {
      return { ok: false, field };
    }
  }
  return { ok: true, value };
}

export async function updateQuestionFlagSettings(
  db: D1Database,
  patch: Partial<QuestionFlagSettings>,
  updatedBy: string | null,
  stamp: number,
): Promise<QuestionFlagSettings> {
  await ensureQuestionFlagSchema(db);
  const current = await readQuestionFlagSettings(db);
  const next = { ...current, ...patch };
  await db.prepare(
    `INSERT INTO question_flag_settings (id, enabled, threshold, min_attempts, updated_by, updated_at)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       enabled = excluded.enabled, threshold = excluded.threshold,
       min_attempts = excluded.min_attempts, updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).bind(next.enabled ? 1 : 0, next.threshold, next.minAttempts, updatedBy, stamp).run();
  return next;
}

/* ── Candidates and recording ────────────────────────────────────────── */

export interface QuestionFlagCandidate extends QuestionFlagEvidence {
  source: QuestionFlagSource;
  /** '' = unknown pack scope; instance admins only. */
  cohortId: string;
  /** '' = batch-wide / unknown semester. */
  semesterId: string;
  packUid: string;
  packTitle?: string | null;
  itemId: string;
  attempts: number;
  options?: Array<{ index: number; chosen: number; share: number; upperShare: number }>;
}

export interface QuestionFlagRow {
  source: QuestionFlagSource;
  cohortId: string;
  semesterId: string;
  packUid: string;
  itemId: string;
  status: QuestionFlagStatus;
  note: string | null;
  attempts: number;
  answered: number;
  correct: number;
  correctRate: number | null;
  wilsonLow: number | null;
  wilsonHigh: number | null;
  discrimination: number | null;
  upperAnswered: number | null;
  upperCorrectRate: number | null;
  reasons: QuestionFlagReason[];
  options: Array<{ index: number; chosen: number; share: number; upperShare: number }>;
  severity: "high" | "medium" | null;
  stillSuspicious: boolean;
  firstSeenAt: number;
  lastSeenAt: number;
  statusChangedAt: number;
  statusChangedBy: string | null;
  answeredAtStatus: number;
}

function rowToFlag(row: Record<string, any>): QuestionFlagRow {
  const parse = (raw: unknown, fallback: unknown) => {
    try { return JSON.parse(String(raw ?? "")); } catch { return fallback; }
  };
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    source: row.source === "exam" ? "exam" : "tutor",
    cohortId: String(row.cohort_id ?? ""),
    semesterId: String(row.semester_id ?? ""),
    packUid: String(row.pack_uid ?? ""),
    itemId: String(row.item_id ?? ""),
    status: row.status,
    note: row.note ?? null,
    attempts: Number(row.attempts) || 0,
    answered: Number(row.answered) || 0,
    correct: Number(row.correct) || 0,
    correctRate: num(row.correct_rate),
    wilsonLow: num(row.wilson_low),
    wilsonHigh: num(row.wilson_high),
    discrimination: num(row.discrimination),
    upperAnswered: num(row.upper_answered),
    upperCorrectRate: num(row.upper_correct_rate),
    reasons: parse(row.reasons_json, []),
    options: parse(row.options_json, []),
    severity: row.severity === "high" || row.severity === "medium" ? row.severity : null,
    stillSuspicious: Number(row.still_suspicious) !== 0,
    firstSeenAt: Number(row.first_seen_at) || 0,
    lastSeenAt: Number(row.last_seen_at) || 0,
    statusChangedAt: Number(row.status_changed_at) || 0,
    statusChangedBy: row.status_changed_by ?? null,
    answeredAtStatus: Number(row.answered_at_status) || 0,
  };
}

const FLAG_COLUMNS =
  "source, cohort_id, semester_id, pack_uid, item_id, status, note, attempts, answered, correct, "
  + "correct_rate, wilson_low, wilson_high, discrimination, upper_answered, upper_correct_rate, "
  + "reasons_json, options_json, severity, still_suspicious, first_seen_at, last_seen_at, "
  + "status_changed_at, status_changed_by, answered_at_status";

/** Scope predicate for a flag list. `pairs: null` is the global actor.
 *  A semester pair also sees batch-wide rows (semester_id = '') of its
 *  batch — shared content is theirs to fix too. Unknown-scope rows
 *  (cohort_id = '') match no pair: instance admins only. */
export function questionFlagScopeClause(
  pairs: readonly ScopePair[] | null,
): { clause: string; params: string[] } {
  if (pairs === null) return { clause: "", params: [] };
  if (!pairs.length) return { clause: " AND 1 = 0", params: [] };
  const parts: string[] = [];
  const params: string[] = [];
  for (const pair of pairs) {
    if (pair.semesterId === null) {
      parts.push("cohort_id = ?");
      params.push(pair.cohortId);
    } else {
      parts.push("(cohort_id = ? AND (semester_id = '' OR semester_id = ?))");
      params.push(pair.cohortId, pair.semesterId);
    }
  }
  return { clause: ` AND (${parts.join(" OR ")})`, params };
}

export async function listQuestionFlags(
  db: D1Database,
  opts: { pairs: readonly ScopePair[] | null; statuses: QuestionFlagStatus[]; limit?: number },
): Promise<QuestionFlagRow[]> {
  await ensureQuestionFlagSchema(db);
  const scope = questionFlagScopeClause(opts.pairs);
  const statuses = opts.statuses.length ? opts.statuses : ["open" as const];
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 500));
  const rows = await db.prepare(
    `SELECT ${FLAG_COLUMNS} FROM question_flags
      WHERE status IN (${statuses.map(() => "?").join(", ")})${scope.clause}
      ORDER BY CASE severity WHEN 'high' THEN 0 ELSE 1 END, correct_rate ASC, answered DESC
      LIMIT ?`,
  ).bind(...statuses, ...scope.params, limit).all<Record<string, any>>();
  return (rows.results ?? []).map(rowToFlag);
}

export async function countQuestionFlags(
  db: D1Database,
  pairs: readonly ScopePair[] | null,
): Promise<Record<QuestionFlagStatus, number>> {
  await ensureQuestionFlagSchema(db);
  const scope = questionFlagScopeClause(pairs);
  const rows = await db.prepare(
    `SELECT status, COUNT(*) AS n FROM question_flags WHERE 1 = 1${scope.clause} GROUP BY status`,
  ).bind(...scope.params).all<{ status: QuestionFlagStatus; n: number }>();
  const counts: Record<QuestionFlagStatus, number> = {
    open: 0, false_positive: 0, confirmed: 0, fixed: 0,
  };
  for (const row of rows.results ?? []) {
    if (row.status in counts) counts[row.status] = Number(row.n) || 0;
  }
  return counts;
}

export async function readQuestionFlag(
  db: D1Database,
  identity: Pick<QuestionFlagRow, "source" | "cohortId" | "semesterId" | "packUid" | "itemId">,
): Promise<QuestionFlagRow | null> {
  await ensureQuestionFlagSchema(db);
  const row = await db.prepare(
    `SELECT ${FLAG_COLUMNS} FROM question_flags
      WHERE source = ? AND cohort_id = ? AND semester_id = ? AND pack_uid = ? AND item_id = ?`,
  ).bind(identity.source, identity.cohortId, identity.semesterId, identity.packUid, identity.itemId)
    .first<Record<string, any>>();
  return row ? rowToFlag(row) : null;
}

export async function updateQuestionFlagStatus(
  db: D1Database,
  identity: Pick<QuestionFlagRow, "source" | "cohortId" | "semesterId" | "packUid" | "itemId">,
  patch: { status: QuestionFlagStatus; note?: string | null },
  actorId: string | null,
  stamp: number,
): Promise<QuestionFlagRow | null> {
  await ensureQuestionFlagSchema(db);
  const note = patch.note === undefined ? undefined : (patch.note?.slice(0, 2000) ?? null);
  await db.prepare(
    `UPDATE question_flags SET
       status = ?, status_changed_at = ?, status_changed_by = ?,
       answered_at_status = answered,
       note = CASE WHEN ? THEN ? ELSE note END
     WHERE source = ? AND cohort_id = ? AND semester_id = ? AND pack_uid = ? AND item_id = ?`,
  ).bind(
    patch.status, stamp, actorId,
    note === undefined ? 0 : 1, note ?? null,
    identity.source, identity.cohortId, identity.semesterId, identity.packUid, identity.itemId,
  ).run();
  return readQuestionFlag(db, identity);
}

const flagIdentityKey = (
  identity: Pick<QuestionFlagRow, "source" | "cohortId" | "semesterId" | "packUid" | "itemId">,
): string => [identity.source, identity.cohortId, identity.semesterId, identity.packUid, identity.itemId].join("\u0000");

/** Existing flags for a candidate batch, grouped by the primary-key
 *  prefix (source, cohort, semester, pack) with the item ids in one IN
 *  list. The incremental check re-evaluates every item a finished
 *  session touched — a 60-question session paid 60 point reads to learn
 *  that healthy questions have no flag, on every student's sync. One
 *  grouped read per pack/scope answers the same question; semantics
 *  (snapshot refresh, still_suspicious flips, reopen) are unchanged. */
async function readExistingQuestionFlags(
  db: D1Database,
  candidates: readonly QuestionFlagCandidate[],
): Promise<Map<string, QuestionFlagRow>> {
  const groups = new Map<string, { head: QuestionFlagCandidate; itemIds: string[] }>();
  for (const candidate of candidates) {
    const key = [candidate.source, candidate.cohortId, candidate.semesterId, candidate.packUid].join("\u0000");
    const group = groups.get(key) ?? { head: candidate, itemIds: [] };
    group.itemIds.push(candidate.itemId);
    groups.set(key, group);
  }
  const existing = new Map<string, QuestionFlagRow>();
  for (const { head, itemIds } of groups.values()) {
    for (let i = 0; i < itemIds.length; i += 80) {
      const chunk = itemIds.slice(i, i + 80);
      const rows = await db.prepare(
        `SELECT ${FLAG_COLUMNS} FROM question_flags
          WHERE source = ? AND cohort_id = ? AND semester_id = ? AND pack_uid = ?
            AND item_id IN (${chunk.map(() => "?").join(", ")})`,
      ).bind(head.source, head.cohortId, head.semesterId, head.packUid, ...chunk)
        .all<Record<string, any>>();
      for (const row of rows.results ?? []) {
        const flag = rowToFlag(row);
        existing.set(flagIdentityKey(flag), flag);
      }
    }
  }
  return existing;
}

export interface RecordQuestionFlagsResult {
  created: number;
  reopened: number;
  updated: number;
  suppressedFalsePositive: number;
  notified: number;
  pendingNotification: number;
}

/**
 * Fold evaluated candidates into flag rows. This is the dedupe point:
 * the composite primary key means a question can only ever create one
 * flag per source/scope, and only creation (or a fixed->open
 * transition on fresh evidence) counts toward a notification.
 */
export async function recordSuspiciousQuestions(
  env: PushEnv & { DB: D1Database },
  candidates: QuestionFlagCandidate[],
  opts: {
    now: number;
    notify?: boolean;
    settings?: QuestionFlagSettings;
    fetchFn?: typeof fetch;
  },
): Promise<RecordQuestionFlagsResult> {
  const result: RecordQuestionFlagsResult = {
    created: 0, reopened: 0, updated: 0, suppressedFalsePositive: 0,
    notified: 0, pendingNotification: 0,
  };
  if (!candidates.length) return result;
  const db = env.DB;
  const settings = opts.settings ?? await readQuestionFlagSettings(db);
  if (!settings.enabled) return result;
  await ensureQuestionFlagSchema(db);

  // One flag per identity per batch, latest evidence wins.
  const byIdentity = new Map<string, QuestionFlagCandidate>();
  for (const candidate of candidates) {
    byIdentity.set(flagIdentityKey(candidate), candidate);
  }
  const existingFlags = await readExistingQuestionFlags(db, [...byIdentity.values()]);

  const notifyGroups = new Map<string, { cohortId: string; semesterId: string; count: number }>();
  const queueNotify = (candidate: QuestionFlagCandidate) => {
    const key = `${candidate.cohortId}\u0000${candidate.semesterId}`;
    const group = notifyGroups.get(key) ?? {
      cohortId: candidate.cohortId, semesterId: candidate.semesterId, count: 0,
    };
    group.count += 1;
    notifyGroups.set(key, group);
  };

  for (const candidate of byIdentity.values()) {
    const verdict = evaluateQuestionFlag(candidate, settings);
    const existing = existingFlags.get(flagIdentityKey(candidate));
    if (!existing) {
      if (!verdict.suspicious) continue;
      const inserted = await db.prepare(
        `INSERT INTO question_flags
           (source, cohort_id, semester_id, pack_uid, item_id, status, attempts, answered, correct,
            correct_rate, wilson_low, wilson_high, discrimination, upper_answered, upper_correct_rate,
            reasons_json, options_json, severity, still_suspicious, first_seen_at, last_seen_at,
            status_changed_at, answered_at_status)
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(source, cohort_id, semester_id, pack_uid, item_id) DO NOTHING`,
      ).bind(
        candidate.source, candidate.cohortId, candidate.semesterId, candidate.packUid, candidate.itemId,
        candidate.attempts, candidate.answered, candidate.correct,
        verdict.correctRate, verdict.wilson?.low ?? null, verdict.wilson?.high ?? null,
        candidate.discrimination ?? null, candidate.upperAnswered ?? null,
        candidate.upperCorrectRate ?? null,
        JSON.stringify(verdict.reasons), JSON.stringify(candidate.options ?? []),
        verdict.severity, opts.now, opts.now, opts.now, candidate.answered,
      ).run();
      if (Number((inserted as any).meta?.changes ?? 0) > 0) {
        result.created += 1;
        queueNotify(candidate);
      }
      continue;
    }

    if (existing.status === "false_positive") {
      // Permanent suppression. The snapshot still refreshes so the
      // hidden list shows current numbers, but the status never moves
      // and nothing notifies — only a manual reopen revives it.
      result.suppressedFalsePositive += 1;
    }
    const reopen = existing.status === "fixed"
      && verdict.suspicious
      && candidate.answered >= existing.answeredAtStatus + settings.minAttempts;
    // The status predicate is a compare-and-swap on the grouped read:
    // an admin verdict (false_positive above all) landing between that
    // read and this update must not be reopened or overwritten by it.
    // The next touch refreshes the snapshot instead.
    const updated = await db.prepare(
      `UPDATE question_flags SET
         attempts = ?, answered = ?, correct = ?, correct_rate = ?,
         wilson_low = ?, wilson_high = ?, discrimination = ?,
         upper_answered = ?, upper_correct_rate = ?, reasons_json = ?,
         options_json = ?, severity = ?, still_suspicious = ?, last_seen_at = ?,
         status = CASE WHEN ? THEN 'open' ELSE status END,
         status_changed_at = CASE WHEN ? THEN ? ELSE status_changed_at END,
         answered_at_status = CASE WHEN ? THEN ? ELSE answered_at_status END
       WHERE source = ? AND cohort_id = ? AND semester_id = ? AND pack_uid = ? AND item_id = ?
         AND status = ?`,
    ).bind(
      candidate.attempts, candidate.answered, candidate.correct, verdict.correctRate,
      verdict.wilson?.low ?? null, verdict.wilson?.high ?? null,
      candidate.discrimination ?? null, candidate.upperAnswered ?? null,
      candidate.upperCorrectRate ?? null,
      JSON.stringify(verdict.reasons), JSON.stringify(candidate.options ?? []),
      verdict.severity, verdict.suspicious ? 1 : 0, opts.now,
      reopen ? 1 : 0, reopen ? 1 : 0, opts.now, reopen ? 1 : 0, candidate.answered,
      candidate.source, candidate.cohortId, candidate.semesterId, candidate.packUid, candidate.itemId,
      existing.status,
    ).run();
    if (Number((updated as any).meta?.changes ?? 0) === 0) continue;
    result.updated += 1;
    if (reopen) {
      result.reopened += 1;
      queueNotify(candidate);
    }
  }

  if (opts.notify !== false && notifyGroups.size) {
    for (const group of notifyGroups.values()) {
      const outcome = await notifyQuestionFlagGroup(env, group, opts.now, opts.fetchFn);
      result.notified += outcome.notified;
      result.pendingNotification += outcome.pending;
    }
  }
  return result;
}

/** Aggregated, rate-limited admin push for one scope. The claim is a
 *  conditional update on the scope's notify row, so concurrent ingests
 *  cannot both send inside one window; suppressed counts accumulate
 *  and ride the next window's push instead of being lost. */
async function notifyQuestionFlagGroup(
  env: PushEnv & { DB: D1Database },
  group: { cohortId: string; semesterId: string; count: number },
  stamp: number,
  fetchFn?: typeof fetch,
): Promise<{ notified: number; pending: number }> {
  const db = env.DB;
  await db.prepare(
    `INSERT INTO question_flag_notify_state (cohort_id, semester_id, last_notified_at, pending_count)
     VALUES (?, ?, 0, 0) ON CONFLICT(cohort_id, semester_id) DO NOTHING`,
  ).bind(group.cohortId, group.semesterId).run();
  if (!pushConfigured(env)) {
    await db.prepare(
      `UPDATE question_flag_notify_state SET pending_count = pending_count + ?
        WHERE cohort_id = ? AND semester_id = ?`,
    ).bind(group.count, group.cohortId, group.semesterId).run();
    return { notified: 0, pending: group.count };
  }
  // Claim the window with a compare-and-swap on the row as read, so
  // the pending count that rides this push is the one actually
  // cleared (RETURNING would hand back the post-update 0).
  const state = await db.prepare(
    `SELECT last_notified_at, pending_count FROM question_flag_notify_state
      WHERE cohort_id = ? AND semester_id = ?`,
  ).bind(group.cohortId, group.semesterId)
    .first<{ last_notified_at: number; pending_count: number }>();
  const lastNotified = Number(state?.last_notified_at) || 0;
  const pendingBefore = Number(state?.pending_count) || 0;
  let claimed = false;
  if (lastNotified <= stamp - QUESTION_FLAG_NOTIFY_WINDOW_MS) {
    const claim = await db.prepare(
      `UPDATE question_flag_notify_state
          SET last_notified_at = ?, pending_count = 0
        WHERE cohort_id = ? AND semester_id = ?
          AND last_notified_at = ? AND pending_count = ?`,
    ).bind(stamp, group.cohortId, group.semesterId, lastNotified, pendingBefore).run();
    claimed = (claim.meta?.changes ?? 0) > 0;
  }
  if (!claimed) {
    await db.prepare(
      `UPDATE question_flag_notify_state SET pending_count = pending_count + ?
        WHERE cohort_id = ? AND semester_id = ?`,
    ).bind(group.count, group.cohortId, group.semesterId).run();
    return { notified: 0, pending: group.count };
  }
  const total = group.count + pendingBefore;
  const sent = await notifyAdmins(env, "questionFlagged", {
    cohortId: group.cohortId || null,
    semesterId: group.semesterId || null,
    detail: String(total),
    navigate: "/admin/question-flags/",
    fetchFn,
  });
  if (sent.sent === 0) {
    // Nobody could be reached (no subscription, toggles off): the
    // count goes back to pending instead of being silently dropped,
    // and rides the next window's push.
    await db.prepare(
      `UPDATE question_flag_notify_state SET pending_count = pending_count + ?
        WHERE cohort_id = ? AND semester_id = ?`,
    ).bind(total, group.cohortId, group.semesterId).run();
    return { notified: 0, pending: total };
  }
  return { notified: total, pending: 0 };
}

/* ── Incremental checks (touched items only) ─────────────────────────── */

interface PackScope { cohortId: string; semesterId: string; title: string | null }

async function packScopes(db: D1Database, packUids: string[]): Promise<Map<string, PackScope>> {
  const out = new Map<string, PackScope>();
  for (let i = 0; i < packUids.length; i += 90) {
    const chunk = packUids.slice(i, i + 90);
    const rows = await db.prepare(
      `SELECT id, cohort_id, semester_id, title FROM content_objects
        WHERE id IN (${chunk.map(() => "?").join(", ")})`,
    ).bind(...chunk).all<any>().catch(() => ({ results: [] as any[] }));
    for (const row of rows.results ?? []) {
      out.set(String(row.id), {
        cohortId: String(row.cohort_id ?? ""),
        semesterId: String(row.semester_id ?? ""),
        title: row.title ?? null,
      });
    }
  }
  return out;
}

function tutorCandidate(
  row: ItemStatsRow,
  scope: PackScope,
  key: PackAnswerKey | null,
): QuestionFlagCandidate {
  const itemKey = key?.items.get(row.item_id) ?? null;
  const metrics = itemMetrics(row, itemKey);
  const correctIndexes = itemKey?.correct ?? [];
  const keyUpper = Math.max(0, ...metrics.options.filter((o) => correctIndexes.includes(o.index)).map((o) => o.upperShare));
  const worstDistractor = Math.max(0, ...metrics.options.filter((o) => !correctIndexes.includes(o.index)).map((o) => o.upperShare));
  return {
    source: "tutor",
    cohortId: scope.cohortId,
    semesterId: scope.semesterId,
    packUid: row.pack_uid,
    packTitle: scope.title,
    itemId: row.item_id,
    attempts: metrics.attempts,
    answered: Math.max(0, metrics.attempts - metrics.skipped),
    correct: metrics.correct,
    discrimination: metrics.discrimination,
    upperAnswered: metrics.upperAnswered,
    upperCorrectRate: metrics.upperCorrectRate,
    distractorBeatsKey: correctIndexes.length > 0 && keyUpper > 0 && worstDistractor >= keyUpper,
    options: metrics.options,
  };
}

/**
 * Incremental tutor check: only the items a finished-session ingest
 * just touched. One settings read, one aggregate read per pack, one
 * scope read — proportional to the session, never to the library.
 * Best-effort: callers fire-and-forget from the sync path.
 */
export async function checkTutorQuestionFlags(
  env: Env,
  touched: Array<{ packUid: string; itemId: string }>,
  loadKey: (packUid: string) => Promise<PackAnswerKey | null>,
  opts: { now: number; fetchFn?: typeof fetch },
): Promise<RecordQuestionFlagsResult | null> {
  try {
    if (!touched.length) return null;
    const settings = await readQuestionFlagSettings(env.DB);
    if (!settings.enabled) return null;
    const byPack = new Map<string, Set<string>>();
    for (const item of touched) {
      const set = byPack.get(item.packUid) ?? new Set<string>();
      set.add(item.itemId);
      byPack.set(item.packUid, set);
    }
    const scopes = await packScopes(env.DB, [...byPack.keys()]);
    const candidates: QuestionFlagCandidate[] = [];
    for (const [packUid, itemIds] of byPack) {
      const ids = [...itemIds];
      const rows: ItemStatsRow[] = [];
      for (let i = 0; i < ids.length; i += 90) {
        const chunk = ids.slice(i, i + 90);
        const result = await telemetryDb(env).prepare(
          `SELECT * FROM question_item_stats WHERE pack_uid = ? AND item_id IN (${chunk.map(() => "?").join(", ")})`,
        ).bind(packUid, ...chunk).all<ItemStatsRow>().catch(() => ({ results: [] as ItemStatsRow[] }));
        rows.push(...(result.results ?? []));
      }
      if (!rows.length) continue;
      const key = await loadKey(packUid).catch(() => null);
      const scope = scopes.get(packUid) ?? { cohortId: "", semesterId: "", title: null };
      for (const row of rows) candidates.push(tutorCandidate(row, scope, key));
    }
    if (!candidates.length) return null;
    return await recordSuspiciousQuestions(env, candidates, { now: opts.now, settings, fetchFn: opts.fetchFn });
  } catch {
    return null;
  }
}

/**
 * Incremental exam check: the questions one grading just settled,
 * aggregated across the exams of the same pack in the same
 * cohort/semester (exams_content indexes the pack's exams; each
 * exam_question_stats row is a primary-key lookup). Best-effort.
 */
export async function checkExamQuestionFlags(
  env: Env,
  examId: string,
  itemIds: string[],
  opts: { now: number; fetchFn?: typeof fetch },
): Promise<RecordQuestionFlagsResult | null> {
  try {
    if (!env.DB || !env.EXAMS_DB || !itemIds.length) return null;
    const settings = await readQuestionFlagSettings(env.DB);
    if (!settings.enabled) return null;
    const exam = await env.EXAMS_DB.prepare(
      "SELECT content_id, cohort_id, semester_id, title FROM exams WHERE id = ?",
    ).bind(examId).first<any>().catch(() => null);
    if (!exam) return null;
    const cohortId = String(exam.cohort_id ?? "");
    const semesterId = String(exam.semester_id ?? "");
    const candidates: QuestionFlagCandidate[] = [];
    const uniqueIds = [...new Set(itemIds)];
    for (let i = 0; i < uniqueIds.length; i += 60) {
      const chunk = uniqueIds.slice(i, i + 60);
      const rows = await env.EXAMS_DB.prepare(
        `SELECT s.question_id AS item_id, SUM(s.attempts) AS attempts,
                SUM(s.skipped) AS skipped, SUM(s.score_sum) AS score_sum
           FROM exams e JOIN exam_question_stats s ON s.exam_id = e.id
          WHERE e.content_id = ? AND COALESCE(e.cohort_id, '') = ?
            AND COALESCE(e.semester_id, '') = ?
            AND s.question_id IN (${chunk.map(() => "?").join(", ")})
          GROUP BY s.question_id`,
      ).bind(exam.content_id, cohortId, semesterId, ...chunk).all<any>()
        .catch(() => ({ results: [] as any[] }));
      for (const row of rows.results ?? []) {
        const attempts = Number(row.attempts) || 0;
        const answered = Math.max(0, attempts - (Number(row.skipped) || 0));
        // score_sum is 0..100 per attempt (written partial credit
        // included), so correct-equivalents = score_sum / 100. Skipped
        // items score 0 and leave the answered denominator.
        const correct = (Number(row.score_sum) || 0) / 100;
        candidates.push({
          source: "exam",
          cohortId,
          semesterId,
          packUid: String(exam.content_id),
          packTitle: exam.title ?? null,
          itemId: String(row.item_id),
          attempts,
          answered,
          correct,
          discrimination: null,
          upperAnswered: null,
          upperCorrectRate: null,
          options: [],
        });
      }
    }
    if (!candidates.length) return null;
    return await recordSuspiciousQuestions(env, candidates, { now: opts.now, settings, fetchFn: opts.fetchFn });
  } catch {
    return null;
  }
}

/**
 * Admin-triggered recompute: the one bounded scan in the feature.
 * SQL prefilters to below-threshold candidates (the rule's first two
 * conditions) and caps each source, then the full rule — Wilson,
 * discrimination, naturally-hard suppression — decides in memory.
 * Existing flags in scope also refresh their snapshots, including ones
 * that no longer qualify (still_suspicious flips, status stays for the
 * admin to judge; false positives stay hidden regardless).
 */
export async function recomputeQuestionFlags(
  env: Env,
  loadKey: (packUid: string) => Promise<PackAnswerKey | null>,
  opts: { now: number; pairs: readonly ScopePair[] | null; fetchFn?: typeof fetch },
): Promise<RecordQuestionFlagsResult & { scanned: number; disabled?: boolean }> {
  const empty = {
    created: 0, reopened: 0, updated: 0, suppressedFalsePositive: 0,
    notified: 0, pendingNotification: 0, scanned: 0,
  };
  const settings = await readQuestionFlagSettings(env.DB);
  if (!settings.enabled) return { ...empty, disabled: true };

  const candidates: QuestionFlagCandidate[] = [];
  // Tutor candidates.
  const tutorRows = await telemetryDb(env).prepare(
    `SELECT * FROM question_item_stats
      WHERE attempts - skipped >= ?
        AND correct < ? * (attempts - skipped)
      ORDER BY attempts DESC LIMIT ?`,
  ).bind(settings.minAttempts, settings.threshold, QUESTION_FLAG_RECOMPUTE_LIMIT)
    .all<ItemStatsRow>().catch(() => ({ results: [] as ItemStatsRow[] }));
  const tutorList = tutorRows.results ?? [];
  const scopes = await packScopes(env.DB, [...new Set(tutorList.map((r) => r.pack_uid))]);
  const keys = new Map<string, PackAnswerKey | null>();
  for (const packUid of new Set(tutorList.map((r) => r.pack_uid))) {
    keys.set(packUid, await loadKey(packUid).catch(() => null));
  }
  for (const row of tutorList) {
    const scope = scopes.get(row.pack_uid) ?? { cohortId: "", semesterId: "", title: null };
    candidates.push(tutorCandidate(row, scope, keys.get(row.pack_uid) ?? null));
  }
  // Exam candidates, aggregated per pack/scope/question.
  if (env.EXAMS_DB) {
    const examRows = await env.EXAMS_DB.prepare(
      `SELECT e.content_id AS pack_uid, COALESCE(e.cohort_id, '') AS cohort_id,
              COALESCE(e.semester_id, '') AS semester_id, s.question_id AS item_id,
              SUM(s.attempts) AS attempts, SUM(s.skipped) AS skipped,
              SUM(s.score_sum) AS score_sum
         FROM exams e JOIN exam_question_stats s ON s.exam_id = e.id
        GROUP BY e.content_id, cohort_id, semester_id, s.question_id
       HAVING SUM(s.attempts) - SUM(s.skipped) >= ?
          AND SUM(s.score_sum) / 100.0 < ? * (SUM(s.attempts) - SUM(s.skipped))
        ORDER BY attempts DESC LIMIT ?`,
    ).bind(settings.minAttempts, settings.threshold, QUESTION_FLAG_RECOMPUTE_LIMIT)
      .all<any>().catch(() => ({ results: [] as any[] }));
    for (const row of examRows.results ?? []) {
      const attempts = Number(row.attempts) || 0;
      candidates.push({
        source: "exam",
        cohortId: String(row.cohort_id ?? ""),
        semesterId: String(row.semester_id ?? ""),
        packUid: String(row.pack_uid),
        itemId: String(row.item_id),
        attempts,
        answered: Math.max(0, attempts - (Number(row.skipped) || 0)),
        correct: (Number(row.score_sum) || 0) / 100,
        discrimination: null,
        upperAnswered: null,
        upperCorrectRate: null,
        options: [],
      });
    }
  }

  // A scoped admin's recompute only records inside their scope; the
  // scan itself is instance-wide but capped, and nothing outside the
  // scope is written or returned.
  const inScope = opts.pairs === null
    ? candidates
    : candidates.filter((candidate) => opts.pairs!.some((pair) =>
        pair.cohortId === candidate.cohortId
        && (pair.semesterId === null || candidate.semesterId === "" || pair.semesterId === candidate.semesterId)));
  const result = await recordSuspiciousQuestions(env, inScope, {
    now: opts.now, settings, fetchFn: opts.fetchFn,
  });
  return { ...result, scanned: inScope.length };
}
