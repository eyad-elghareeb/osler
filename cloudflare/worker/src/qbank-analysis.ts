/**
 * Question-bank analysis — the admin feature.
 *
 * An admin picks a D1 question bank, sees what the run will cost, confirms, and
 * then works through the flags the model produced. This module owns the runs,
 * the prompt shape, the judging rules and the routes. It never writes to a bank
 * table, never publishes, and never reads a deployed instance: it reads D1 and
 * talks to the Decision model, nothing else.
 *
 * Three rules carry the feature:
 *
 * 1. **The model returns numbers, not sentences.** Every `reason` stored here is
 *    composed in code from the probabilities and the question it was asked
 *    about. Nothing in the UI may present a stored reason as model-authored.
 * 2. **A flag is a probability crossing a stated threshold.** Thresholds live in
 *    the run row so a reader can disagree with the cut-off instead of having to
 *    trust it. The answer-key flag additionally requires the model to prefer a
 *    different option by a margin: "keeps the key but is only 0.4 sure" is a
 *    hard question, not a defect.
 * 3. **The run is resumable and cheap to resume.** Every question the run looks
 *    at is recorded, flagged or clean, so a closed tab or a killed Worker does
 *    not re-buy answers already paid for.
 */

import { catalogModel } from "./ai-policy";
import { bankCohortScope, questionBankDb, questionCount, rowInScope, type CohortScope } from "./question-banks";
import { pathUnder } from "./shared/path";
import { parseIntParam, parseOptionalEnum } from "./core";

export const DECISION_MODEL = "gemini-decision-2";
export const DECISION_PATH = "/decisions";

/** The classes a run can look for. Stored on the run so an old run keeps its
 *  meaning after the list changes. */
export const ANALYSIS_CLASSES = [
  "answer_key",
  "lecture_misfit",
  "near_duplicate",
  "item_defect",
  "no_explanation",
  "duplicate_option",
] as const;
export type AnalysisClass = (typeof ANALYSIS_CLASSES)[number];

export const ANALYSIS_THRESHOLDS = {
  /** The model must prefer another option by this much over the keyed one. */
  answerKeyMargin: 0.25,
  /** P(belongs to this chapter/group) below this is a misfiling flag. */
  lectureMisfit: 0.35,
  /** Between the two, the item is shown as uncertain rather than flagged. */
  lectureUnsure: 0.6,
  /** P(same question as a sibling) at or above this is a duplicate flag. */
  duplicate: 0.65,
  /** P(unfair or unanswerable as written) at or above this. */
  defect: 0.75,
  /** How many neighbours go into the request for the duplicate question. */
  siblingPool: 6,
  /** Characters of a sibling stem shown in the request. */
  stemChars: 140,
};

/** Free-tier pacing for this model: input tokens per minute. */
export const DEFAULT_TOKENS_PER_MINUTE = 45_000;
/** Items per step. A step is one HTTP call, so it must stay well inside a
 *  Worker invocation while still making visible progress. */
export const DEFAULT_STEP_ITEMS = 20;
/** Rough tokens per item with this prompt shape, measured over 1,858 items. */
export const TOKENS_PER_ITEM = 1_070;
/** How long a step's claim on a run lasts. A full batch is 20 model calls
 *  with a 30s timeout each, so the lease must outlast the slowest honest
 *  step; a crashed step frees the run when it expires. */
export const STEP_LEASE_MS = 15 * 60_000;

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export interface AnalysisQuestion {
  id: string;
  stem: string;
  options: string[];
  correct: number[];
  explanation: string;
  chapter: string;
  tags: string[];
}

export interface AnalysisCtx {
  request: Request;
  env: any;
  url: URL;
  origin: string;
  log: any;
  isAdmin: boolean;
  actorBatches?: string[] | null;
  actorPairs?: import("./staff-scope").ScopePair[] | null;
  userId: string | null;
  json: (payload: unknown, status?: number, origin?: string, log?: any) => Response;
  readJson: (req: Request) => Promise<any>;
  now: () => number;
  newId: () => string;
  auditLog: (
    env: any,
    userId: string,
    action: string,
    targetId: string | null,
    detail: Record<string, unknown> | null,
    log?: any,
  ) => Promise<unknown>;
  /** Decrypts a stored user secret with the instance key. Supplied by the
   *  Worker so this module never touches key material directly. */
  decryptField: (data: string | null | undefined, key?: string, context?: string) => Promise<string | null>;
  /** The cohort this request is for, and the instance default. A bank — and so
   *  a run — belongs to a cohort, and the analysis routes are scoped the same
   *  way the registry routes are. */
  cohort: string;
  cohortDefault: string;
  /** The admin's decisions feature, when the caller resolved it: a run
   *  honors its enabled switch and configured model instead of always
   *  spending on the pinned default. Absent (hand-built ctxs) keeps
   *  the historical default. */
  decisions?: { enabled: boolean; model: string };
  gatewayBase?: string;
}

/* ── Text helpers ────────────────────────────────────────────────────── */

const normalise = (s: unknown) =>
  String(s ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/[^A-Za-z0-9\u0600-\u06ff\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

function trigrams(s: string): Set<string> {
  const t = `  ${normalise(s)} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3));
  return out;
}

/** Dice over trigrams — the same measure the editor's duplicate check uses. */
export function similarity(a: string, b: string): number {
  const A = trigrams(a);
  const B = trigrams(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const g of A) if (B.has(g)) shared++;
  return (2 * shared) / (A.size + B.size);
}

const clip = (s: unknown, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const optionLetter = (i: number) => LETTERS[i] ?? String(i + 1);

/** What a question is filed under: its chapter, else its first tag. */
export function filingGroup(q: AnalysisQuestion): string {
  return (q.chapter || q.tags[0] || "").trim();
}

/* ── Deterministic checks (no model, no cost) ────────────────────────── */

export interface CheckFinding {
  code: AnalysisClass;
  reason: string;
  probability?: number | null;
  margin?: number | null;
  payload?: Record<string, unknown> | null;
}

export function deterministicChecks(q: AnalysisQuestion, siblings: AnalysisQuestion[]): CheckFinding[] {
  const out: CheckFinding[] = [];
  if (!q.options.length) out.push({ code: "no_explanation", reason: "the question has no options" });
  if (!q.correct.length) out.push({ code: "duplicate_option", reason: "the question has no answer key" });
  const seen = new Map<string, number>();
  q.options.forEach((o, i) => {
    const key = normalise(o);
    if (!key) return;
    if (seen.has(key)) out.push({ code: "duplicate_option", reason: `options ${optionLetter(seen.get(key)!)} and ${optionLetter(i)} are the same text` });
    else seen.set(key, i);
  });
  if (!q.explanation.trim()) out.push({ code: "no_explanation", reason: "the explanation is empty" });
  const best = siblings
    .filter((s) => s.id !== q.id)
    .map((s) => ({ id: s.id, score: similarity(q.stem, s.stem) }))
    .sort((a, b) => b.score - a.score)[0];
  if (best && best.score >= 0.85) out.push({ code: "near_duplicate", reason: `${best.score.toFixed(2)} trigram overlap with ${best.id} (same wording)` });
  return out;
}

/* ── Request building ────────────────────────────────────────────────── */

export function siblingPool(q: AnalysisQuestion, siblings: AnalysisQuestion[]) {
  return siblings
    .filter((s) => s.id !== q.id)
    .map((s) => ({ ...s, score: similarity(q.stem, s.stem) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, ANALYSIS_THRESHOLDS.siblingPool);
}

/**
 * One Decisions request per question, carrying four closed questions. Shared
 * input is billed once per request, so asking all four together is what makes
 * the whole-bank run affordable.
 */
export function buildDecisionRequest(q: AnalysisQuestion, pool: AnalysisQuestion[], bankName: string, group: string, model: string = DECISION_MODEL) {
  const optionLines = q.options.map((o, i) => `${optionLetter(i)}. ${o}`).join("\n");
  const keyed = q.correct.map((c) => `${optionLetter(c)}. ${q.options[c] ?? ""}`).join(" ; ") || "(no answer key)";
  const siblingLines = pool.map((s) => `- ${s.id}: ${clip(s.stem, ANALYSIS_THRESHOLDS.stemChars)}`).join("\n");

  const input = [
    "COURSE: ",
    bankName,
    group ? `\nCHAPTER / GROUP THIS QUESTION IS FILED UNDER: ${group}` : "",
    "\n\nQUESTION: ",
    q.stem,
    "\n\nOPTIONS:\n",
    optionLines,
    "\n\nMARKED ANSWER: ",
    keyed,
    q.explanation ? `\n\nEXPLANATION ON FILE: ${clip(q.explanation, 300)}` : "\n\nEXPLANATION ON FILE: (none)",
    siblingLines ? `\n\nOTHER QUESTIONS FILED IN THE SAME GROUP:\n${siblingLines}` : "",
  ].join("");

  const questions: Record<string, unknown> = {
    answer_key: {
      type: "choice",
      instructions:
        "Which option is the single best correct answer to QUESTION? Judge it on the medicine, not on which option is marked. If two options are equally defensible, pick the one that is more precisely correct.",
      criteria: Object.fromEntries(q.options.map((o, i) => [optionLetter(i), clip(o, 200)])),
    },
    lecture_fit: {
      type: "noul",
      instructions: group
        ? `Is QUESTION testing content that is taught under "${group}" in the course "${bankName}"? Judge by the subject matter the question examines, not by its tags.`
        : `Is QUESTION testing content that belongs to the course "${bankName}"?`,
      criteria: {
        true_description: group ? `The fact or reasoning tested is taught under "${group}".` : "It belongs to this course.",
        false_description: "It tests a topic taught elsewhere, or in no part of this course.",
      },
    },
    stem_defect: {
      type: "noul",
      instructions: "Does QUESTION have a defect that makes it unfair or unanswerable as written? Judge the item itself, not the key.",
      criteria: {
        true_description:
          "Two or more options are defensibly correct, the stem is ambiguous or contradictory, or the stem omits information needed to answer it.",
        false_description: "One option is clearly the best answer and the stem supplies what is needed to choose it.",
      },
    },
  };

  if (pool.length) {
    questions.duplicate_of = {
      type: "choice",
      instructions:
        "Is QUESTION a near-duplicate of any question listed under OTHER QUESTIONS FILED IN THE SAME GROUP — the same fact, tested to the same answer, even if the wording or the angle differs?",
      criteria: {
        ...Object.fromEntries(pool.map((s) => [s.id, clip(s.stem, 180)])),
        none: "It tests a different fact from every listed question.",
      },
    };
  }

  return { model, input, questions };
}

/* ── Judging ─────────────────────────────────────────────────────────── */

export interface JudgedFlag {
  code: AnalysisClass;
  probability: number | null;
  margin: number | null;
  reason: string;
  payload: Record<string, unknown> | null;
}

/**
 * Turn one Decisions response into flags. Pure: same answers, same flags, and
 * every reason string is built here rather than taken from the model.
 */
export function judgeAnswers(
  answers: any,
  q: AnalysisQuestion,
  thresholds = ANALYSIS_THRESHOLDS,
): JudgedFlag[] {
  const out: JudgedFlag[] = [];
  const keyed = q.correct[0];
  const keyLetter = keyed != null ? optionLetter(keyed) : null;

  const ak = answers?.answer_key;
  if (ak && keyLetter) {
    const pKeyed = Number(ak.probabilities?.[keyLetter] ?? 0);
    const top = String(ak.choice ?? "");
    const pTop = Number(ak.probabilities?.[top] ?? ak.confidence ?? 0);
    const margin = pTop - pKeyed;
    if (top && top !== keyLetter && margin >= thresholds.answerKeyMargin) {
      out.push({
        code: "answer_key",
        probability: pTop,
        margin,
        reason: `model prefers ${top} (${pTop.toFixed(2)}) over the keyed ${keyLetter} (${pKeyed.toFixed(2)}), margin ${margin.toFixed(2)}`,
        payload: { keyed: keyLetter, top, probabilities: ak.probabilities ?? null },
      });
    }
  }

  const fit = answers?.lecture_fit?.noul;
  if (fit != null && Number(fit) < thresholds.lectureMisfit) {
    out.push({
      code: "lecture_misfit",
      probability: 1 - Number(fit),
      margin: null,
      reason: `P(belongs to "${filingGroup(q) || "this course"}") = ${Number(fit).toFixed(2)}`,
      payload: { lectureFit: Number(fit) },
    });
  }

  const dup = answers?.duplicate_of;
  if (dup && dup.choice && dup.choice !== "none") {
    const p = Number(dup.probabilities?.[dup.choice] ?? dup.confidence ?? 0);
    if (p >= thresholds.duplicate) {
      out.push({
        code: "near_duplicate",
        probability: p,
        margin: null,
        reason: `same question as ${dup.choice} (${p.toFixed(2)})`,
        payload: { duplicateOf: dup.choice, probabilities: dup.probabilities ?? null },
      });
    }
  }

  const defect = answers?.stem_defect?.noul;
  if (defect != null && Number(defect) >= thresholds.defect) {
    out.push({
      code: "item_defect",
      probability: Number(defect),
      margin: null,
      reason: `P(unfair or unanswerable as written) = ${Number(defect).toFixed(2)}`,
      payload: { defect: Number(defect) },
    });
  }

  return out;
}

/** Cost shown before a run: items, input tokens, dollars at the paid rate. */
export function estimateRun(itemTotal: number) {
  const tokens = Math.round(itemTotal * TOKENS_PER_ITEM);
  return { itemTotal, estTokens: tokens, estUsd: Number(((tokens / 1_000_000) * 0.1).toFixed(4)) };
}

/* ── Storage helpers ─────────────────────────────────────────────────── */

interface RunRow {
  id: string;
  bank_id: string;
  bank_slug: string;
  bank_name: string;
  status: string;
  model: string;
  classes: string;
  thresholds: string;
  item_total: number;
  item_done: number;
  tokens_used: number;
  est_tokens: number | null;
  est_usd: number | null;
  window_tokens: number;
  window_started_at: number;
  step_claimed_at: number | null;
  step_claim_token: string | null;
  last_error: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

const parseJson = <T>(raw: unknown, fallback: T): T => {
  try {
    return typeof raw === "string" ? (JSON.parse(raw) as T) : ((raw as T) ?? fallback);
  } catch {
    return fallback;
  }
};

const toIndices = (raw: unknown): number[] => {
  const v = parseJson<unknown>(raw, []);
  if (Array.isArray(v)) return v.map((n) => Number(n)).filter((n) => Number.isInteger(n));
  const n = Number(v);
  return Number.isInteger(n) ? [n] : [];
};

const toList = (raw: unknown): string[] => {
  const v = parseJson<unknown>(raw, []);
  return Array.isArray(v) ? v.map((x) => String(x)) : [];
};

function runView(row: RunRow) {
  return {
    id: row.id,
    bankId: row.bank_id,
    bankSlug: row.bank_slug,
    bankName: row.bank_name,
    status: row.status,
    model: row.model,
    classes: parseJson<string[]>(row.classes, []),
    thresholds: parseJson<Record<string, number>>(row.thresholds, {}),
    itemTotal: row.item_total,
    itemDone: row.item_done,
    tokensUsed: row.tokens_used,
    estTokens: row.est_tokens,
    estUsd: row.est_usd,
    // Never surface a raw upstream body stored by an older build: it
    // can echo the admin's key or the question text. Only the safe
    // codes this module writes pass through.
    lastError: row.last_error && /^upstream_\d{3}$|^transport_error$/.test(row.last_error)
      ? row.last_error
      : row.last_error ? "upstream_error" : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

async function loadRun(env: any, id: string): Promise<RunRow | null> {
  const row = await env.DB.prepare("SELECT * FROM qbank_analysis_runs WHERE id = ?").bind(id).first();
  return (row as RunRow | null) ?? null;
}

/** The cohort clause every scoped run read shares, against the bank
 *  join: a run inherits its bank's cohort, so the bank row is the
 *  scope check and there is no cohort copy on the run to drift. */
function runScopeClause(scope: CohortScope): { clause: string; params: string[] } {
  if (scope.all) return { clause: "", params: [] };
  if (scope.batches) {
    return {
      clause: ` AND b.cohort_id IN (${scope.batches.map(() => "?").join(", ") || "NULL"})`,
      params: [...scope.batches],
    };
  }
  return { clause: " AND b.cohort_id = ?", params: [scope.cohort] };
}

/**
 * A run, if it belongs to a bank this request may see.
 *
 * A run inherits its bank's cohort, and the join is the check: adding a second
 * cohort column to the run row would be a copy that can drift from the bank it
 * names. The scoped read is the one the run routes use, so an admin on one
 * cohort's host cannot read, step, flag or pause another cohort's run by id —
 * and gets "not found" rather than "forbidden", which would confirm the id.
 */
async function loadRunInScope(env: any, id: string, scope: CohortScope): Promise<RunRow | null> {
  const { clause, params } = runScopeClause(scope);
  const sql = "SELECT r.* FROM qbank_analysis_runs r JOIN question_banks b ON b.id = r.bank_id WHERE r.id = ?" + clause;
  const stmt = env.DB.prepare(sql).bind(id, ...params);
  const row = await stmt.first();
  return (row as RunRow | null) ?? null;
}

export interface AnalysisStepState {
  run: RunRow;
  bank: { db_binding: string; table_name: string; name: string } | null;
  encryptedKey: string | null;
  last: string | null;
}

/**
 * Everything one analysis step reads before it spends anything, in ONE
 * statement. A step used to pay four sequential reads — the scoped
 * run, the bank row again (the scope join had just touched it), the
 * admin's stored key, and the resume point — and the client steps
 * until the run is done, so a long run paid the four per batch. The
 * bank columns ride the join, the key and the resume point ride as
 * scalars. Scope refusals are the scoped read's own: another
 * cohort's run is still "not found", and a bank deleted under a run
 * now answers that same not-found instead of a separate bank 404. A
 * database missing one of the folded tables (a fixture, a
 * half-migrated instance) falls back to the separate reads, so the
 * scope refusal still lands before the key table is touched.
 *
 * Exported for the statement-count test.
 */
export async function loadAnalysisStepState(
  db: D1Database,
  runId: string,
  scope: CohortScope,
  userId: string | null,
): Promise<AnalysisStepState | null> {
  const { clause, params } = runScopeClause(scope);
  let row: any;
  try {
    row = await db.prepare(
      `SELECT r.*,
              b.db_binding AS bank_db_binding,
              b.table_name AS bank_table_name,
              b.name AS bank_name_col,
              (SELECT gemini_api_key FROM users WHERE id = ?) AS step_gemini_api_key,
              (SELECT MAX(question_id) FROM qbank_analysis_checks WHERE run_id = r.id) AS step_last
         FROM qbank_analysis_runs r
         JOIN question_banks b ON b.id = r.bank_id
        WHERE r.id = ?${clause}`,
    ).bind(userId, runId, ...params).first<any>();
  } catch {
    const run = await loadRunInScope({ DB: db }, runId, scope);
    if (!run) return null;
    const bank = await loadBank({ DB: db }, run.bank_id);
    const keyRow = (await db.prepare("SELECT gemini_api_key FROM users WHERE id = ?").bind(userId).first()) as { gemini_api_key?: string | null } | null;
    const last = (await db.prepare("SELECT MAX(question_id) AS last FROM qbank_analysis_checks WHERE run_id = ?").bind(runId).first()) as { last?: string | null } | null;
    return {
      run,
      bank: bank ? { db_binding: bank.db_binding, table_name: bank.table_name, name: bank.name } : null,
      encryptedKey: keyRow?.gemini_api_key ?? null,
      last: last?.last ?? null,
    };
  }
  if (!row) return null;
  const { bank_db_binding, bank_table_name, bank_name_col, step_gemini_api_key, step_last, ...run } = row;
  return {
    run: run as RunRow,
    bank: { db_binding: bank_db_binding, table_name: bank_table_name, name: bank_name_col },
    encryptedKey: step_gemini_api_key ?? null,
    last: step_last ?? null,
  };
}

async function loadBank(env: any, id: string) {
  return (await env.DB.prepare("SELECT * FROM question_banks WHERE id = ?").bind(id).first()) ?? null;
}

/** Reads a batch of the bank's questions, plus the stems the duplicate question
 *  needs to compare against. */
async function loadQuestions(db: D1Database, table: string, opts: { limit: number; after: string | null }) {
  const stmt = opts.after
    ? db.prepare(`SELECT * FROM ${table} WHERE id > ? ORDER BY id LIMIT ?`).bind(opts.after, opts.limit)
    : db.prepare(`SELECT * FROM ${table} ORDER BY id LIMIT ?`).bind(opts.limit);
  const rows = (await stmt.all()).results ?? [];
  return rows.map((r: any) => ({
    id: String(r.id),
    stem: String(r.stem ?? ""),
    options: parseJson<string[]>(r.options, []).map(String),
    correct: toIndices(r.correct),
    explanation: String(r.explanation ?? ""),
    chapter: String(r.chapter ?? ""),
    tags: toList(r.tags),
  })) as AnalysisQuestion[];
}

/** All stems in the bank, for the duplicate question. Bounded: a bank larger
 *  than this reads the first 5,000 stems, which is the same set the editor's
 *  library scan uses. */
async function loadStems(db: D1Database, table: string): Promise<AnalysisQuestion[]> {
  const rows = (await db.prepare(`SELECT id, stem, chapter, tags FROM ${table} ORDER BY id LIMIT 5000`).all()).results ?? [];
  return rows.map((r: any) => ({
    id: String(r.id),
    stem: String(r.stem ?? ""),
    options: [],
    correct: [],
    explanation: "",
    chapter: String(r.chapter ?? ""),
    tags: toList(r.tags),
  })) as AnalysisQuestion[];
}

/* ── Routes ──────────────────────────────────────────────────────────── */

/**
 * POST /v1/admin/qbank-analysis/runs/:id/step
 *
 * Processes the next batch and returns what changed. The client calls it until
 * `remaining` is 0; a closed tab costs nothing because every question the run
 * looked at is already recorded.
 */
/**
 * Record one question's findings and its check row in a single batch.
 *
 * The per-finding form sent one sequential INSERT per flag plus the check
 * insert, so a 20-question step with a few findings each spent 60-100
 * statements between model calls. Findings now ride multi-row upserts
 * (11 rows x 9 binds under D1's 100-bind ceiling) in one batch with the
 * check row: two statements for a typical question, and the question is
 * recorded whole or not at all — a failure mid-question no longer leaves
 * flags landed with no check row, so the resume point and the flags can
 * never disagree about whether the question was paid for.
 *
 * Duplicate codes within one question (two duplicate-option pairs, an
 * empty explanation beside no options) collapse last-wins before the
 * upsert: that is the row the sequential form ended with, and a multi-row
 * ON CONFLICT cannot affect the same row twice in one statement.
 *
 * Exported for the statement-count test.
 */
export async function persistAnalysisFindings(
  db: D1Database,
  runId: string,
  questionId: string,
  findings: CheckFinding[],
  checkedAt: number,
): Promise<void> {
  const byCode = new Map<string, CheckFinding>();
  for (const f of findings) byCode.set(f.code, f);
  const rows = [...byCode.values()];
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += 11) {
    const chunk = rows.slice(i, i + 11);
    const binds: unknown[] = [];
    for (const f of chunk) {
      binds.push(runId, questionId, f.code, f.probability ?? null, f.margin ?? null, f.reason, f.payload ? JSON.stringify(f.payload) : null, checkedAt, checkedAt);
    }
    statements.push(db.prepare(
      `INSERT INTO qbank_analysis_flags (run_id, question_id, code, probability, margin, reason, payload, status, created_at, updated_at)
       VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)").join(", ")}
       ON CONFLICT(run_id, question_id, code) DO UPDATE SET probability = excluded.probability, margin = excluded.margin, reason = excluded.reason, payload = excluded.payload, updated_at = excluded.updated_at`,
    ).bind(...binds));
  }
  statements.push(db.prepare("INSERT OR IGNORE INTO qbank_analysis_checks (run_id, question_id, tokens, created_at) VALUES (?, ?, ?, ?)")
    .bind(runId, questionId, Math.round(TOKENS_PER_ITEM), checkedAt));
  await db.batch(statements);
}

/** The decisions model a run spends on, or null when it must not spend.
 *  This route spends the admin's own legacy Gemini key directly, so the
 *  only model it can honestly run is a Google decision model from the
 *  catalog — the same model the decisions feature is configured with.
 *  A configured model outside that (another provider, a chat model, a
 *  name no catalog knows) used to fall back silently to the pinned
 *  default, spending the key on a model the admin never chose; now it
 *  refuses and the admin hears it as their configuration. Absent
 *  settings (hand-built ctxs) keep the historical default. */
export function analysisDecisionModel(ctx: Pick<AnalysisCtx, "decisions">): string | null {
  const configured = ctx.decisions?.model?.trim() ?? "";
  if (!configured) return DECISION_MODEL;
  const entry = catalogModel(configured);
  if (!entry || entry.provider !== "google" || entry.kind !== "decision") return null;
  return configured.slice("google/".length);
}

async function step(ctx: AnalysisCtx, runId: string): Promise<Response> {
  const { env, json, origin, log, now } = ctx;
  // Scoped like every other run route: this one spends the admin's own model
  // quota, so a run id from another cohort must not be steppable.
  const state = await loadAnalysisStepState(env.DB, runId, bankCohortScope(ctx, ctx.url.searchParams.get("cohort")), ctx.userId);
  if (!state) return json({ error: "Run not found" }, 404, origin, log);
  const { run, bank } = state;
  if (ctx.decisions && !ctx.decisions.enabled) {
    return json({ error: "Decisions grading is turned off on this instance", code: "decisions_disabled", run: runView(run) }, 403, origin, log);
  }
  const decisionModel = analysisDecisionModel(ctx);
  if (!decisionModel) {
    return json(
      { error: "The configured decisions model cannot run QBank analysis; it needs a Google decision model", code: "decisions_model_unsupported", run: runView(run) },
      403, origin, log,
    );
  }
  if (run.status === "paused") return json({ error: "Run is paused", run: runView(run) }, 409, origin, log);
  if (run.status === "done") return json({ run: runView(run), remaining: 0, added: 0 }, 200, origin, log);

  if (!bank) return json({ error: "Bank not found" }, 404, origin, log);
  const db = questionBankDb(env, bank.db_binding);
  if (!db) return json({ error: `This Worker has no binding named ${bank.db_binding}` }, 400, origin, log);

  const apiKey = state.encryptedKey ? await ctx.decryptField(state.encryptedKey, env.GEMINI_ENCRYPTION_KEY, "gemini-api-key") : null;
  if (!apiKey) return json({ error: "No Gemini API key saved on this account" }, 400, origin, log);

  // Resume point: the last question this run recorded, so a step never re-asks
  // about one it already paid for.
  const batch = await loadQuestions(db, bank.table_name, { limit: DEFAULT_STEP_ITEMS, after: state.last });
  if (!batch.length) {
    const at = now();
    await env.DB.prepare("UPDATE qbank_analysis_runs SET status = 'done', finished_at = ?, updated_at = ? WHERE id = ?").bind(at, at, runId).run();
    return json({ run: runView({ ...run, status: "done", finished_at: at }), remaining: 0, added: 0 }, 200, origin, log);
  }

  const stems = await loadStems(db, bank.table_name);
  const gatewayBase = String((ctx as any).gatewayBase || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");

  // Pacing: this model meters input tokens per minute on the free tier. Reset
  // the window when it has elapsed; refuse to start work that cannot fit.
  const budget = Number(env.QBANK_ANALYSIS_TOKENS_PER_MINUTE) || DEFAULT_TOKENS_PER_MINUTE;
  const at = now();
  const windowFresh = at - Number(run.window_started_at ?? 0) >= 60_000;
  const windowTokens = windowFresh ? 0 : Number(run.window_tokens ?? 0);
  const windowStart = windowFresh ? at : Number(run.window_started_at);
  const estBatch = batch.length * TOKENS_PER_ITEM;
  if (windowTokens + estBatch > budget) {
    const retryAfterSec = Math.max(5, Math.ceil((60_000 - (at - windowStart)) / 1000));
    return json(
      { error: "Rate budget for this minute is used up", retryAfterSec, run: runView(run) },
      429,
      origin,
      { ...log, retryAfterSec },
    );
  }

  // Claim the batch before spending anything. Two steps racing (a second
  // tab, a retried request) both read the same resume point and the same
  // pacing window, so both bought the same questions and each overwrote
  // item_done/window_tokens with absolutes from the stale row — double
  // model spend, and a window that never saw half of it. The claim is a
  // lease (migration 0068, the push fan-out shape): it reserves the pacing
  // window in the same guarded write, so a step that loses — or whose read
  // of the run went stale under a step that just finished — is refused
  // before it spends. A crashed step's lease expires and the checks table
  // still says what was already paid for.
  const claimToken = crypto.randomUUID();
  const claim = await env.DB.prepare(
    `UPDATE qbank_analysis_runs
        SET step_claimed_at = ?, step_claim_token = ?, window_tokens = ?, window_started_at = ?, updated_at = ?
      WHERE id = ? AND status = ? AND item_done = ? AND window_tokens = ? AND window_started_at = ?
        AND (step_claimed_at IS NULL OR step_claimed_at <= ?)`,
  )
    .bind(
      at, claimToken, windowTokens + estBatch, windowStart, at,
      runId, run.status, run.item_done, Number(run.window_tokens ?? 0), Number(run.window_started_at ?? 0),
      at - STEP_LEASE_MS,
    )
    .run();
  if (Number(claim?.meta?.changes ?? 0) === 0) {
    return json(
      { error: "Another step is already running for this analysis", code: "step_in_progress", retryAfterSec: 5, run: runView(run) },
      409,
      origin,
      log,
    );
  }
  // Release the lease and record what this step actually did, however it
  // ends. Failure used to record neither the questions already checked nor
  // the tokens already spent, so item_done drifted below the checks table
  // and the pacing window forgot the spend it had just made.
  const settleClaim = async (processed: number, spentTokens: number, error: string | null) => {
    await env.DB.prepare(
      `UPDATE qbank_analysis_runs
          SET item_done = item_done + ?, tokens_used = tokens_used + ?,
              last_error = COALESCE(?, last_error),
              step_claimed_at = NULL, step_claim_token = NULL, updated_at = ?
        WHERE id = ? AND step_claim_token = ?`,
    )
      .bind(processed, spentTokens, error, now(), runId, claimToken)
      .run();
  };

  // Shared pacing: the window above is per run, but the key being
  // spent is the admin's, so parallel runs on different banks each
  // drew a full minute budget against the same key. One row per
  // admin, reserved with a conditional update (the same atomic shape
  // as the claim): the batch fits the shared window or it waits.
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS qbank_analysis_pacing (
         user_id TEXT PRIMARY KEY, window_started_at INTEGER NOT NULL DEFAULT 0,
         window_tokens INTEGER NOT NULL DEFAULT 0)`,
    ).run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO qbank_analysis_pacing (user_id, window_started_at, window_tokens) VALUES (?, 0, 0)",
    ).bind(ctx.userId ?? "").run();
    const pacing = await env.DB.prepare(
      `UPDATE qbank_analysis_pacing
          SET window_tokens = CASE WHEN ? - window_started_at >= 60000 THEN ? ELSE window_tokens + ? END,
              window_started_at = CASE WHEN ? - window_started_at >= 60000 THEN ? ELSE window_started_at END
        WHERE user_id = ?
          AND (? - window_started_at >= 60000 OR window_tokens + ? <= ?)`,
    ).bind(at, estBatch, estBatch, at, at, ctx.userId ?? "", at, estBatch, budget).run();
    if (Number(pacing?.meta?.changes ?? 0) === 0) {
      await settleClaim(0, 0, null);
      return json(
        { error: "Rate budget for this minute is used up", retryAfterSec: 30, run: runView(run) },
        429,
        origin,
        { ...log, retryAfterSec: 30 },
      );
    }
  } catch {
    // A pacing store that cannot be read must not silently unpace
    // spend on the admin's key.
    await settleClaim(0, 0, null).catch(() => undefined);
    return json({ error: "Analysis pacing is temporarily unavailable", run: runView(run) }, 503, origin, log);
  }

  let tokens = 0;
  let added = 0;
  let processed = 0;
  const checkedAt = at;
  for (const q of batch) {
    const pool = siblingPool(q, stems.filter((s) => filingGroup(s) === filingGroup(q) && s.id !== q.id));
    const body = buildDecisionRequest(q, pool, bank.name, filingGroup(q), decisionModel);
    let answers: any = null;
    try {
      const res = await fetch(`${gatewayBase}${DECISION_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        // Drain and discard: the raw upstream body can echo the
        // admin's key or the question text, and last_error is stored
        // and shown. Only the status code is recorded.
        await res.text().catch(() => "");
        await settleClaim(processed, tokens, `upstream_${res.status}`);
        return json({ error: "The model call failed", detail: `upstream_${res.status}`, run: runView(run) }, 502, origin, log);
      }
      const payload: any = await res.json();
      answers = payload?.answers ?? null;
      tokens += Number(payload?.usage?.total_input_tokens ?? 0);
    } catch {
      await settleClaim(processed, tokens, "transport_error");
      return json({ error: "The model call failed", detail: "transport_error", run: runView(run) }, 502, origin, log);
    }

    const findings = [...deterministicChecks(q, stems.filter((s) => filingGroup(s) === filingGroup(q))), ...judgeAnswers(answers, q)];
    await persistAnalysisFindings(env.DB, runId, q.id, findings, checkedAt);
    added += findings.length;
    processed += 1;
  }

  const done = run.item_done + batch.length;
  const finished = done >= run.item_total;
  // Relative counters under the claim token, and a pause that landed while
  // the batch was buying stays paused instead of being overwritten back to
  // running by the step it was trying to stop.
  await env.DB.prepare(
    `UPDATE qbank_analysis_runs
        SET item_done = item_done + ?, tokens_used = tokens_used + ?, updated_at = ?,
            status = CASE WHEN status = 'paused' AND ? = 0 THEN 'paused' ELSE ? END,
            finished_at = CASE WHEN ? = 1 THEN ? ELSE finished_at END,
            step_claimed_at = NULL, step_claim_token = NULL
      WHERE id = ? AND step_claim_token = ?`,
  )
    .bind(
      batch.length, tokens, now(),
      finished ? 1 : 0, finished ? "done" : "running",
      finished ? 1 : 0, now(),
      runId, claimToken,
    )
    .run();

  return json(
    {
      run: runView({ ...run, item_done: done, tokens_used: run.tokens_used + tokens, status: finished ? "done" : "running" }),
      added,
      checked: batch.length,
      remaining: Math.max(0, run.item_total - done),
      tokensThisStep: tokens,
    },
    200,
    origin,
    log,
  );
}

export async function handleQbankAnalysisRoutes(ctx: AnalysisCtx): Promise<Response | null> {
  const path = ctx.url.pathname;
  if (!pathUnder(path, "/v1/admin/qbank-analysis")) return null;
  if (!ctx.isAdmin) return ctx.json({ error: "Forbidden" }, 403, ctx.origin, ctx.log);
  const { env, json, origin, log, request, now, newId } = ctx;

  // Banks the admin can analyse, each with what a full run would cost.
  const scope = bankCohortScope(ctx, ctx.url.searchParams.get("cohort"));
  if (path === "/v1/admin/qbank-analysis/banks" && request.method === "GET") {
    const banks = (await env.DB
      .prepare("SELECT id, slug, name, status, db_binding, table_name FROM question_banks WHERE 1 = 1" + scope.clause + " ORDER BY created_at DESC")
      .bind(...scope.params)
      .all()).results ?? [];
    // Counts ride the admin list's one-minute coalesced cache
    // (questionCount): this list used to run a raw COUNT(*) — a full scan
    // of every bank's table — per bank, sequentially, on every open, so
    // 20 banks of 5,000 questions billed ~100k rows read each time the
    // analysis page opened and 0 on a repeat open inside the window now.
    // The estimate it feeds is a preview; the run start below still
    // counts fresh before anything is created or spent. A missing
    // binding or table still counts 0, as before.
    const out = await Promise.all((banks as any[]).map(async (b) => {
      const db = questionBankDb(env, b.db_binding);
      const count = db ? await questionCount(db, b.db_binding, b.table_name, now()) : 0;
      return { id: b.id, slug: b.slug, name: b.name, status: b.status, questions: count, estimate: estimateRun(count) };
    }));
    return json({ banks: out, cohort: scope.all ? "all" : scope.cohort, model: analysisDecisionModel(ctx), tokensPerItem: TOKENS_PER_ITEM }, 200, origin, log);
  }

  // Start a run. `confirm` must be true: the estimate is shown first, and a run
  // that spends money is never started by a stray GET or a double click.
  if (path === "/v1/admin/qbank-analysis/runs" && request.method === "POST") {
    const body = await ctx.readJson(request);
    const bankId = String(body?.bankId ?? "");
    if (!bankId) return json({ error: "bankId is required" }, 400, origin, log);
    const bank = await loadBank(env, bankId);
    if (!bank || !rowInScope(bank as { cohort_id?: string | null }, scope)) return json({ error: "Bank not found" }, 404, origin, log);
    const db = questionBankDb(env, bank.db_binding);
    if (!db) return json({ error: `This Worker has no binding named ${bank.db_binding}` }, 400, origin, log);
    let count = 0;
    try {
      count = Number(((await db.prepare(`SELECT COUNT(*) AS n FROM ${bank.table_name}`).first()) as any)?.n ?? 0);
    } catch {
      return json({ error: "The bank's table could not be read" }, 400, origin, log);
    }
    const estimate = estimateRun(count);
    if (body?.confirm !== true) {
      return json({ needsConfirm: true, estimate, bank: { id: bank.id, name: bank.name } }, 200, origin, log);
    }
    if (!count) return json({ error: "This bank has no questions" }, 400, origin, log);
    if (ctx.decisions && !ctx.decisions.enabled) {
      return json({ error: "Decisions grading is turned off on this instance", code: "decisions_disabled" }, 403, origin, log);
    }
    const decisionModel = analysisDecisionModel(ctx);
    if (!decisionModel) {
      return json(
        { error: "The configured decisions model cannot run QBank analysis; it needs a Google decision model", code: "decisions_model_unsupported" },
        403, origin, log,
      );
    }
    const id = newId();
    const at = now();
    // One active run per bank, atomically: two admins (or a double
    // click) starting runs on the same bank bought the same questions
    // twice against the same pacing window. The conditional insert
    // serializes on the table; the loser is told which run is live.
    const inserted = await env.DB.prepare(
      `INSERT INTO qbank_analysis_runs (id, bank_id, bank_slug, bank_name, status, model, classes, thresholds, item_total, item_done, tokens_used, est_tokens, est_usd, window_tokens, window_started_at, created_by, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'running', ?, ?, ?, ?, 0, 0, ?, ?, 0, 0, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM qbank_analysis_runs
           WHERE bank_id = ? AND status IN ('running', 'paused'))`,
    )
      .bind(
        id,
        bank.id,
        bank.slug,
        bank.name,
        decisionModel,
        JSON.stringify(ANALYSIS_CLASSES),
        JSON.stringify(ANALYSIS_THRESHOLDS),
        count,
        estimate.estTokens,
        estimate.estUsd,
        ctx.userId,
        at,
        at,
        bank.id,
      )
      .run();
    if (Number(inserted?.meta?.changes ?? 0) === 0) {
      const active = await env.DB.prepare(
        "SELECT id FROM qbank_analysis_runs WHERE bank_id = ? AND status IN ('running', 'paused') ORDER BY created_at DESC LIMIT 1",
      ).bind(bank.id).first() as { id?: string } | null;
      return json(
        { error: "An analysis run is already active for this bank", code: "run_already_active", runId: active?.id ?? null },
        409, origin, log,
      );
    }
    await ctx.auditLog(env, ctx.userId ?? "", "qbank_analysis_start", id, { bankId: bank.id, itemTotal: count, estTokens: estimate.estTokens }, log);
    const run = await loadRun(env, id);
    return json({ run: run ? runView(run) : null, estimate }, 201, origin, log);
  }

  const runMatch = path.match(/^\/v1\/admin\/qbank-analysis\/runs\/([A-Za-z0-9_-]{1,64})$/);
  if (runMatch && request.method === "GET") {
    const run = await loadRunInScope(env, runMatch[1], scope);
    if (!run) return json({ error: "Run not found" }, 404, origin, log);
    const counts = (await env.DB.prepare(
      "SELECT code, status, COUNT(*) AS n FROM qbank_analysis_flags WHERE run_id = ? GROUP BY code, status",
    )
      .bind(run.id)
      .all()).results ?? [];
    return json({ run: runView(run), counts }, 200, origin, log);
  }

  const stepMatch = path.match(/^\/v1\/admin\/qbank-analysis\/runs\/([A-Za-z0-9_-]{1,64})\/step$/);
  if (stepMatch && request.method === "POST") return step(ctx, stepMatch[1]);

  const flagsMatch = path.match(/^\/v1\/admin\/qbank-analysis\/runs\/([A-Za-z0-9_-]{1,64})\/flags$/);
  if (flagsMatch && request.method === "GET") {
    const run = await loadRunInScope(env, flagsMatch[1], scope);
    if (!run) return json({ error: "Run not found" }, 404, origin, log);
    // Absent is no filter; a present-but-unknown class/status used to
    // drop its filter and list every flag answering ok.
    const cls = parseOptionalEnum(ctx.url.searchParams.get("class") ?? undefined, ANALYSIS_CLASSES);
    if (cls === null) return json({ error: `class must be one of ${ANALYSIS_CLASSES.join(", ")}` }, 400, origin, log);
    const status = parseOptionalEnum(ctx.url.searchParams.get("status") ?? undefined, ["open", "agreed", "ignored"] as const);
    if (status === null) return json({ error: "status must be open, agreed or ignored" }, 400, origin, log);
    // A present-but-unusable limit refuses instead of clamping to
    // a different page size answering ok; absent keeps 50.
    const limitParam = parseIntParam(ctx.url.searchParams.get("limit"), 1, 200);
    if (limitParam === null) return json({ error: "limit must be an integer from 1 to 200" }, 400, origin, log);
    const limit = limitParam ?? 50;
    const cursor = ctx.url.searchParams.get("cursor");
    // Absent is the first page; a present-but-blank cursor used to
    // restart there answering ok, and "qid:" widened past the named
    // flag to every code on that question.
    if (cursor !== null && (!cursor || cursor.startsWith(":") || cursor.endsWith(":"))) {
      return json({ error: "cursor must be a flags cursor or be omitted" }, 400, origin, log);
    }
    const where: string[] = ["run_id = ?"];
    const binds: unknown[] = [run.id];
    if (cls) {
      where.push("code = ?");
      binds.push(cls);
    }
    if (status) {
      where.push("status = ?");
      binds.push(status);
    }
    if (cursor) {
      // The cursor is the full primary key past the run: a question
      // carries one flag row per code, so a question_id-only cursor
      // skipped the rest of a question whose flags straddled a page
      // boundary. A legacy bare question_id cursor (minted before this)
      // keeps its old meaning for the one page it can still be held by.
      const sep = cursor.lastIndexOf(":");
      if (sep > 0) {
        where.push("(question_id > ? OR (question_id = ? AND code > ?))");
        binds.push(cursor.slice(0, sep), cursor.slice(0, sep), cursor.slice(sep + 1));
      } else {
        where.push("(question_id > ?)");
        binds.push(cursor);
      }
    }
    const fetched = (await env.DB.prepare(
      `SELECT question_id, code, probability, margin, reason, payload, status, updated_at
         FROM qbank_analysis_flags WHERE ${where.join(" AND ")} ORDER BY question_id, code LIMIT ?`,
    )
      .bind(...binds, limit + 1)
      .all()).results ?? [];
    const rows = fetched.slice(0, limit);
    return json(
      {
        flags: rows,
        // The limit+1 probe decides, so an exactly-full final page
        // mints no cursor and costs no empty extra request.
        nextCursor: fetched.length > limit
          ? `${(rows[rows.length - 1] as any).question_id}:${(rows[rows.length - 1] as any).code}`
          : null,
      },
      200,
      origin,
      log,
    );
  }

  const statusMatch = path.match(/^\/v1\/admin\/qbank-analysis\/runs\/([A-Za-z0-9_-]{1,64})\/flags\/([A-Za-z0-9_-]{1,128})\/([a-z_]{1,40})$/);
  if (statusMatch && request.method === "PATCH") {
    const run = await loadRunInScope(env, statusMatch[1], scope);
    if (!run) return json({ error: "Run not found" }, 404, origin, log);
    const body = await ctx.readJson(request);
    // Only a real string names a status: String(["agreed"]) coerced an
    // array into a decision that landed.
    const next = typeof body?.status === "string" ? body.status : "";
    if (!["open", "agreed", "ignored"].includes(next)) return json({ error: "status must be open, agreed or ignored" }, 400, origin, log);
    const at = now();
    const decided = await env.DB.prepare(
      "UPDATE qbank_analysis_flags SET status = ?, updated_at = ?, updated_by = ? WHERE run_id = ? AND question_id = ? AND code = ?",
    )
      .bind(next, at, ctx.userId, run.id, statusMatch[2], statusMatch[3])
      .run();
    // A decision on a flag this run does not hold used to answer ok
    // while touching zero rows, so a stale or mistyped flag silently
    // stayed open under a success message.
    if ((decided.meta?.changes ?? 0) === 0) return json({ error: "Flag not found" }, 404, origin, log);
    return json({ ok: true, questionId: statusMatch[2], code: statusMatch[3], status: next }, 200, origin, log);
  }

  const pauseMatch = path.match(/^\/v1\/admin\/qbank-analysis\/runs\/([A-Za-z0-9_-]{1,64})\/(pause|resume)$/);
  if (pauseMatch && request.method === "POST") {
    const run = await loadRunInScope(env, pauseMatch[1], scope);
    if (!run) return json({ error: "Run not found" }, 404, origin, log);
    // 'done' is terminal, the way step already treats it. Pausing a
    // finished run flipped it to 'paused' and resuming flipped it back
    // to 'running', re-arming step (and its model spend) over a bank
    // that may have gained questions since it completed. Pause/resume
    // on a live run stays idempotent for a double click.
    if (run.status === "done") return json({ error: "Run is done", run: runView(run) }, 409, origin, log);
    const next = pauseMatch[2] === "pause" ? "paused" : "running";
    // Guarded on a live status: a step that finishes between the read
    // and this write wins, instead of being flipped back to life.
    const flipped = await env.DB.prepare("UPDATE qbank_analysis_runs SET status = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'paused')").bind(next, now(), run.id).run();
    if ((flipped.meta?.changes ?? 0) === 0) return json({ error: "Run is done", run: runView({ ...run, status: "done" }) }, 409, origin, log);
    return json({ run: runView({ ...run, status: next }) }, 200, origin, log);
  }

  return json({ error: "Not found" }, 404, origin, log);
}
