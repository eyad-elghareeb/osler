import { adminCohortScope } from "./admin-cohort";
import { pairClause, type ScopePair } from "./staff-scope";
import { pathUnder } from "./shared/path";
import { parseBooleanFlag, parseOptionalEnum, safeDecodePathSegment } from "./core";
// Osler Cloud Worker — Exam mode (v2).
//
// Exams are scheduled events around a content_object with
// content_type='exam'. The pack lives in the object's DRAFT slot under
// `content/<type>/<uuid>/draft.json` — a key the public /v1/content/ route
// never serves — so the answer key never reaches a student's browser. All
// scoring happens here, server-side, at submit time (or at sweep time, from
// the last autosaved progress, when the deadline passes without an explicit
// submit).
//
// v3 adds:
//   * DEDICATED EXAMS DATABASE (REQUIRED) — every exams / exam_attempts /
//     exam_question_stats query routes through examDb(env), which resolves to
//     the EXAMS_DB binding (wrangler.toml, migrations-exams/) — the ONLY
//     supported location. There is deliberately no core-DB fallback: without
//     the binding every route answers 503 {code:"exams_not_configured"} and
//     the frontend surfaces hide exams behind the engines.exam config flag.
//     Exam traffic (hall-burst autosaves, grading sweeps, scores panels)
//     therefore spends none of the core database's read/write row
//     budget, and an empty exams DB self-heals its schema per isolate
//     (ensureExamSchema) instead of 500ing. Usernames/emails resolve through
//     the core users table via chunked IN() lookups (usersById), never a
//     cross-database JOIN (D1 cannot join across databases).
//   * EFFICIENCY — the autosave hot path is a single conditional UPDATE
//     (no read first), attempt start no longer touches the exams row, and
//     submit/grading build their response rows in memory instead of
//     re-reading the attempt. The admin list aggregates in one GROUP BY pass
//     over exam_attempts instead of six correlated subqueries per exam row.
//   * BATCHED RELEASE EMAILS — sendEmailBatch fans a release out in
//     provider batches (50 per relay call over ONE SMTP session, 100 per
//     Resend batch call), so a 200-student release costs 4 subrequests, not
//     200 — inside Workers Free's ~50-subrequest-per-invocation cap.
//   * WRITTEN GRADING EXPORT / IMPORT — server-side JSON export of every
//     pending written answer (with model answer + rubric) and a validating
//     import endpoint, so written exams can be batch-graded offline (LLM or
//     teaching assistant) and the grades re-imported through the exact same
//     scoring path as the manual queue.
//
// v2 adds:
//   * MIXED PACKS — an exam pack may combine flat MCQ `questions`,
//     passage-backed `passages`, `emqs` sets and written `prompts`. The
//     student runner renders them through the same interface patterns as the
//     QBank QuizView; every auto-graded item (MCQ / EMQ stem / passage
//     question) is scored server-side against the draft answer key, and
//     written answers are held server-side for MANUAL admin grading
//     (Admin → Exams → Grading queue).
//   * SANITIZATION — the start/resume payload strips `correct`,
//     `explanation`, `modelAnswer` and `rubric` (the rubric IS the answer
//     key for written items). Nothing gradeable is ever serialized to the
//     client before release.
//   * SCHEDULES — `release_at` schedules the grade release; the hourly cron
//     sweep flips it, pokes the realtime hub and (optionally) emails every
//     participant.
//   * EMAIL ON RELEASE — `notify_email` (default on) sends a branded
//     "results are out" email through the configured provider; delivery is
//     logged to email_log, best-effort, never blocking the release itself.
//   * GRADEBOOK CSV — server-side, bearer-authed CSV exports: per-exam
//     scores (`/v1/admin/exams/:id/scores.csv`) and the cross-exam gradebook
//     (`/v1/admin/exams/gradebook.csv`).
//   * RESOURCE EFFICIENCY — parsed packs are cached per isolate (TTL 60s) so
//     an exam hall of starts/resumes/autosaves stops re-reading R2 + JSON
//     per request; per-question analytics are maintained INCREMENTALLY in
//     `exam_question_stats` (one D1 batch per graded attempt) so the scores
//     panel no longer inflates every attempt blob.
//
// Handlers are wired from index.ts:
//   - handleExamAssetRequest  → public (ticket-authed) GET /v1/exams/:id/assets/*
//   - handleExamRoutes        → session-authed student routes under /v1/exams
//   - handleExamAdminRoutes   → admin routes under /v1/admin/exams
//   - sweepExpiredExamAttempts → cron: grade abandoned in_progress attempts
//                                + flip scheduled releases
//
// The module is intentionally self-contained: shared helpers (json, readJson,
// r2Get, r2Put, auditLog, id, now) are injected through the route context so
// this file never imports index.ts (which would be circular). The pure gzip
// codec comes from sync-docs and the email templates/provider from email.ts.

import { gzipString, gunzipString } from "./sync-docs";
import { sendEmailBatch, emailProviderReady, examResultsReleasedEmail, type EmailEnv } from "./email";
import { emailEnv } from "./request-helpers";
import { MAX_REALTIME_POKE_FANOUT, type UserSyncHub } from "./realtime-hub";
import type { RateLimitBucket } from "./rate-buckets";
import { bodyFallback, recastCacheScope, requestBodyText, safeParseJSON } from "./http";
import { coalesce, etagMatches, notModifiedIfMatches, quotedEtag, rangeSliceHit, storableRangeSlice } from "./caching";
import { contentServeDecision } from "./content-serve";
import { parseHttpRange } from "./http-range";
import { getObjectMeta, setObjectMeta } from "./media-meta";
import { mintExamAssetTicket, verifyExamAssetTicket } from "./exam-asset-ticket";
import { dropExamPublished, dropExamsPublished, queueExamPublished, syncExamPublished } from "./push";
import { checkExamQuestionFlags } from "./question-flags";
import type { Env } from "./env";

// The asset ticket itself lives in exam-asset-ticket.ts: the scope seam
// verifies it too, and neither side may grow its own copy. Re-exported here
// because this module is where callers already look for it.
export { mintExamAssetTicket, verifyExamAssetTicket };

/* ── Types ─────────────────────────────────────────────────────────────── */

/** Structural slice of the worker Env that exams actually use. */
export interface ExamEnv extends EmailEnv {
  DB: D1Database;
  /** REQUIRED dedicated exams database (wrangler.toml EXAMS_DB binding,
   *  migrations-exams/). The single supported location for the exam tables —
   *  when it is not bound, exam routes answer 503 exams_not_configured. */
  EXAMS_DB?: D1Database;
  CONTENT?: R2Bucket;
  /** The resolved request scope (seam-bound env). Exams belong to the
   *  cohort the reader is acting in, not their home batch. */
  COHORT?: string;
  SEMESTER?: string | null;
  USER_SYNC_HUB?: DurableObjectNamespace<UserSyncHub>;
  JWT_SECRET: string;
  /** Always set on the worker — used for cron-path email links where no
   *  request origin exists. */
  ALLOWED_ORIGIN?: string;
  /** Web Push (core DB push_events): creating an exam queues its
   *  announcement; absent keys = push off, queueing no-ops. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

/** Structural slice of an authenticated session (see requireUser in index.ts). */
export interface ExamSession {
  user: { id: string; role: string; cohort_id?: string | null };
  sessionId: string;
}

export interface ExamLogger {
  requestId: string;
}

/** Everything a handler needs, injected by index.ts. `json` and `auditLog`
 *  are the index.ts helpers — typed loosely here so this module never needs
 *  index.ts's private types. */
export interface ExamRouteCtx {
  request: Request;
  /** The cohort this request's host resolved to. */
  cohort?: string;
  env: ExamEnv;
  session: ExamSession;
  url: URL;
  origin: string;
  log: ExamLogger;
  isAdmin: boolean;
  /** Batches the actor may administer; null/absent = global. */
  actorBatches?: string[] | null;
  /** (batch, semester) slices the actor may publish in; null = global.
   *  When present it confines every admin exam surface: a semester
   *  pair sees only that semester's exams, and a batch-wide exam
   *  (semester_id NULL, incl. legacy rows) stays whole-batch tier. */
  actorPairs?: ScopePair[] | null;
  /** The request's resolved semester, when the seam resolved one. */
  semester?: string | null;
  json: (body: unknown, status?: number, origin?: string, options?: any) => Response;
  readJson: (request: Request) => Promise<any>;
  r2Get: (env: any, key: string) => Promise<string | null>;
  r2Put: (env: any, key: string, text: string, contentType?: string) => Promise<void>;
  auditLog: (env: any, actorId: string, action: string, targetId: string | null, detail: Record<string, unknown> | null, log?: any) => Promise<void>;
  id: () => string;
  now: () => number;
  rateLimitUser: (userId: string, bucket: RateLimitBucket) => boolean;
  /** Keeps post-response work (release emails) alive past the response.
   *  Absent on the cron path — there the outer waitUntil(sweep) owns it. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** Pair predicate over an exams row (legacy NULL cohort = default). */
function examPairPredicate(pairs: ScopePair[], alias = "e"): { clause: string; params: string[] } {
  return pairClause(pairs, `COALESCE(NULLIF(trim(${alias}.cohort_id), ''), 'default')`, `${alias}.semester_id`);
}

/** Whether an exam row sits inside the actor's slices. */
function examInScope(ctx: ExamRouteCtx, exam: any): boolean {
  const cohort = String(exam?.cohort_id ?? "").trim() || "default";
  if (ctx.actorPairs !== undefined) {
    if (ctx.actorPairs === null) return true;
    const semester = exam?.semester_id ?? null;
    return ctx.actorPairs.some((pair) => pair.cohortId === cohort && (pair.semesterId === null || pair.semesterId === semester));
  }
  return !ctx.actorBatches || ctx.actorBatches.includes(cohort);
}

/** Whole batches inside the actor's slices (folder tree ownership). */
function examWholeBatches(ctx: ExamRouteCtx): string[] | null {
  if (ctx.actorPairs !== undefined) {
    if (ctx.actorPairs === null) return null;
    return [...new Set(ctx.actorPairs.filter((pair) => pair.semesterId === null).map((pair) => pair.cohortId))];
  }
  return ctx.actorBatches ?? null;
}

/* ── Small helpers ─────────────────────────────────────────────────────── */

/** Accept-after-deadline grace. A submit racing the countdown (or a flaky
 *  upload) must not lose a student's exam; a real late submit minutes after
 *  the bell is capped by the sweep instead. */
const SUBMIT_GRACE_MS = 120_000;
/** How long the asset ticket lives. Minted at start/resume; the exam itself
 *  cannot outlast it by much (duration + 10 min headroom). */
export const EXAM_ASSET_TICKET_MS = 6 * 60 * 60 * 1000;
/** Exam progress autosave + list pulls: burst-tolerant, hall-tolerant. */
export const EXAM_RATE_BUCKET: RateLimitBucket = "exam_user";
/** Written answers are free text: hard server-side cap per answer. */
export const EXAM_WRITTEN_MAX_CHARS = 20_000;
/** Choice indexes (MCQ / EMQ stem / passage question). EMQ sets can carry
 *  long shared option lists, so the cap sits well above the usual 5. */
/** Upper bound on a question's option count, and therefore on the answer index
 *  the routes will record. The two must be the same number: a question with more
 *  options than this can never be answered, because normalizeAnswerMap() drops
 *  the index before grading sees it. The parser enforces the same bound, so a
 *  pack cannot contain a question nobody can answer. */
const EXAM_OPTION_MAX = 200;
/** Parsed-pack cache: per-isolate, short TTL, small. An exam hall of
 *  starts/resumes/autosaves would otherwise re-read + re-parse the draft
 *  from R2 on every request. */
const PACK_CACHE_TTL_MS = 60_000;
const PACK_CACHE_MAX = 24;
/** Release emails: bounded per exam; the provider batch sends them in
 * chunks of RELAY_BATCH (one SMTP session each) or RESEND_BATCH (one API
 * call each) — see email.ts sendEmailBatch. */
const RELEASE_EMAIL_MAX = 500;
/** Written grading export: hard caps so one download stays sane. */
const GRADING_EXPORT_MAX_ATTEMPTS = 500;
/** Written grading import: hard caps per call (split larger files). */
const GRADING_IMPORT_MAX_ATTEMPTS = 200;
const GRADING_IMPORT_MAX_GRADES = 5000;
/** How many per-attempt before/after records one import's audit row carries.
 *  Past this the row keeps the count (changesTruncated) instead of the list, so
 *  a large import still says how many marks it changed without writing a row
 *  nobody can read. */
const GRADING_IMPORT_MAX_AUDIT_CHANGES = 100;

/** Drop the per-isolate "this holder may read this exam's assets" memo. Called
 *  wherever attempts go away, so a deleted attempt loses access immediately
 *  instead of when its memo entry happens to expire. */
export function clearExamAssetAccessCache(): void {
  examAssetAccessCache.clear();
}

/* ── Pack model: flatten every item kind into one exam pool ─────────────── */

export type ExamItemType = "mcq" | "emq" | "passage" | "written";

/**
 * One scored item of an exam. Flat MCQ questions, EMQ stems, passage
 * sub-questions and written prompts all normalize to this shape; `type`
 * drives rendering, sanitization and grading.
 */
export interface ExamItem {
  id: string;
  type: ExamItemType;
  /** Stem (MCQ/EMQ/passage) or prompt (written) text. */
  question: string;
  /** ContentImage | ContentImage[] | string | string[] — kept opaque. */
  images?: unknown;
  /** Choice list: the question's own (MCQ/passage) or the EMQ set's shared list. */
  options?: string[];
  /** Answer key for auto-graded types. NEVER serialized to students pre-release. */
  correct?: number;
  explanation?: string;
  explanationImages?: unknown;
  /** Exam-style exhibits (HTML tables, documents, media, iframes). */
  exhibits?: unknown;
  /* Written-only — the manual grading answer key. */
  modelAnswer?: string;
  rubric?: string[];
  wordLimit?: number;
  /* EMQ linkage (stems of one set share an option list). */
  emq?: { setId: string; theme: string; instruction?: string; index: number; total: number };
  /* Passage context for passage-backed questions. */
  passage?: { content: string; images?: unknown };
}

/** Normalize the two rubric shapes (plain strings or review objects) to
 *  display strings — mirrors rubricText in the app's qbank-pool. */
function rubricTextOf(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .map((r) => {
      if (typeof r === "string") return r;
      if (r && typeof r === "object") {
        const o = r as { criterion?: unknown; label?: unknown; text?: unknown };
        return String(o.criterion ?? o.label ?? o.text ?? "");
      }
      return "";
    })
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/** Allowlist, never pass-through: sanitizeItem ships `images`/`exhibits`
 *  to students before release, so an imported pack whose image objects
 *  carry source-system metadata (answer/explanation fields) must not
 *  hand those fields to every attempt-holder. */
function validImages(v: unknown): unknown {
  if (v == null) return undefined;
  const list = Array.isArray(v) ? v : [v];
  const shaped = list
    .map((item) => {
      if (typeof item === "string") return item.trim() ? { src: item } : null;
      if (!item || typeof item !== "object" || typeof (item as any).src !== "string") return null;
      const image = item as { src: string; alt?: unknown; caption?: unknown };
      return {
        src: image.src,
        ...(typeof image.alt === "string" ? { alt: image.alt } : {}),
        ...(typeof image.caption === "string" ? { caption: image.caption } : {}),
      };
    })
    .filter(Boolean);
  return shaped.length > 0 ? shaped : undefined;
}

function validExhibits(v: unknown): unknown {
  if (!Array.isArray(v)) return undefined;
  const types = ["image", "html", "table", "document", "audio", "video", "iframe"];
  const shaped = v
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object" &&
      typeof (item as any).id === "string" && types.includes((item as any).type))
    .map((item) => ({
      id: item.id,
      ...(typeof item.title === "string" ? { title: item.title } : {}),
      type: item.type,
      ...(typeof item.content === "string" ? { content: item.content } : {}),
      ...(typeof item.src === "string" ? { src: item.src } : {}),
      ...(validImages(item.images) ? { images: validImages(item.images) } : {}),
      ...(typeof item.mime === "string" ? { mime: item.mime } : {}),
    }));
  return shaped.length > 0 ? shaped : undefined;
}

function validString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

/** The option list an auto-graded item may carry, or null. Every entry must
 *  be a string: filtering a non-string out (the old EMQ behaviour) shifts
 *  every later index, so the stored key grades a different option than the
 *  author named, and keeping it leaves a choice with no displayable text. */
function validOptions(v: unknown): string[] | null {
  return Array.isArray(v) && v.length >= 2 && v.length <= EXAM_OPTION_MAX && v.every((o) => typeof o === "string")
    ? (v as string[])
    : null;
}

/** True when `v` names one of `options`. Integer, not merely in numeric
 *  bounds: a fractional key (1.5) passes `0 <= v < length` yet no integer
 *  answer a student can send ever equals it, so the item would count in
 *  the total and score zero for everyone. */
function validCorrectIndex(v: unknown, options: string[]): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v < options.length;
}

/**
 * Parse + shape-check an exam pack draft body. Flattens `questions` (MCQ),
 * `emqs` (each stem is a scored item answering from the set's shared option
 * list), `passages` (each sub-question carries its passage) and `prompts`
 * (written, manually graded). Item ids must be unique across all kinds — a
 * duplicate id would corrupt answer keys, so later duplicates are dropped.
 * Returns null when the body has no usable item at all.
 */
export function parseExamPack(body: string | null): ExamItem[] | null {
  if (!body) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const items: ExamItem[] = [];
  const seen = new Set<string>();
  const push = (item: ExamItem | null) => {
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    items.push(item);
  };

  /* Flat MCQ questions. */
  for (const q of Array.isArray(parsed.questions) ? parsed.questions : []) {
    if (!q || typeof q !== "object" || typeof q.id !== "string") continue;
    const options = validOptions(q.options);
    if (!options || !validCorrectIndex(q.correct, options)) continue;
    const question = validString(q.question) ?? validString(q.stem) ?? "";
    if (!question) continue;
    push({
      id: q.id,
      type: "mcq",
      question,
      ...(validImages(q.images) ? { images: validImages(q.images) } : {}),
      ...(validExhibits(q.exhibits) ? { exhibits: validExhibits(q.exhibits) } : {}),
      options,
      correct: q.correct,
      ...(validString(q.explanation) ? { explanation: q.explanation } : {}),
      ...(validImages(q.explanationImages) ? { explanationImages: validImages(q.explanationImages) } : {}),
    });
  }

  /* EMQ sets → per-stem items sharing the set's option list. */
  for (const set of Array.isArray(parsed.emqs) ? parsed.emqs : []) {
    if (!set || typeof set !== "object" || typeof set.id !== "string") continue;
    const options = validOptions(set.options);
    const stems = Array.isArray(set.stems) ? set.stems : [];
    if (!options || stems.length === 0) continue;
    const theme = validString(set.theme) ?? "";
    const instruction = validString(set.instruction);
    const setImages = validImages(set.images);
    stems.forEach((s: any, si: number) => {
      if (!s || typeof s !== "object" || typeof s.id !== "string") return;
      if (!validCorrectIndex(s.correct, options)) return;
      const question = validString(s.question) ?? validString(s.stem) ?? "";
      if (!question) return;
      push({
        id: s.id,
        type: "emq",
        question,
        ...(validImages(s.images) ?? setImages ? { images: validImages(s.images) ?? setImages } : {}),
        options,
        correct: s.correct,
        ...(validString(s.explanation) ? { explanation: s.explanation } : {}),
        ...(validImages(s.explanationImages) ? { explanationImages: validImages(s.explanationImages) } : {}),
        ...(validExhibits(s.exhibits) ? { exhibits: validExhibits(s.exhibits) } : {}),
        emq: { setId: set.id, theme, ...(instruction ? { instruction } : {}), index: si, total: stems.length },
      });
    });
  }

  /* Passage-backed questions: each sub-question carries the passage text. */
  for (const passage of Array.isArray(parsed.passages) ? parsed.passages : []) {
    if (!passage || typeof passage !== "object" || typeof passage.id !== "string") continue;
    const content = validString(passage.content) ?? validString(passage.stem) ?? "";
    if (!content || !Array.isArray(passage.questions)) continue;
    const passageImages = validImages(passage.images);
    for (const q of passage.questions) {
      if (!q || typeof q !== "object" || typeof q.id !== "string") continue;
      const options = validOptions(q.options);
      if (!options || !validCorrectIndex(q.correct, options)) continue;
      const question = validString(q.question) ?? validString(q.stem) ?? "";
      if (!question) continue;
      push({
        id: q.id,
        type: "passage",
        question,
        ...(validImages(q.images) ?? passageImages ? { images: validImages(q.images) ?? passageImages } : {}),
        options,
        correct: q.correct,
        ...(validString(q.explanation) ? { explanation: q.explanation } : {}),
        ...(validImages(q.explanationImages) ? { explanationImages: validImages(q.explanationImages) } : {}),
        ...(validExhibits(q.exhibits) ? { exhibits: validExhibits(q.exhibits) } : {}),
        passage: { content, ...(passageImages ? { images: passageImages } : {}) },
      });
    }
  }

  /* Written prompts — manually graded, so no answer index; the model answer
   * + rubric stay server-side and only ever reach the admin grading queue. */
  for (const p of Array.isArray(parsed.prompts) ? parsed.prompts : []) {
    if (!p || typeof p !== "object" || typeof p.id !== "string") continue;
    const question = validString(p.prompt) ?? validString(p.question) ?? "";
    if (!question) continue;
    const rubric = rubricTextOf(p.rubric);
    push({
      id: p.id,
      type: "written",
      question,
      ...(validImages(p.images) ? { images: validImages(p.images) } : {}),
      ...(validString(p.modelAnswer) ? { modelAnswer: p.modelAnswer } : {}),
      ...(rubric ? { rubric } : {}),
      ...(typeof p.wordLimit === "number" && p.wordLimit > 0 && p.wordLimit <= 5000 ? { wordLimit: Math.round(p.wordLimit) } : {}),
      ...(validString(p.explanation) ? { explanation: p.explanation } : {}),
    });
  }

  return items.length > 0 ? items : null;
}

/* ── Pack cache (per isolate) ──────────────────────────────────────────── */

const packCache = new Map<string, { at: number; items: ExamItem[] }>();

/** The content object behind a pack, memoised on the same clock as the
 *  parse. loadExamPack read the row on EVERY call — cache hit or not —
 *  so a hall of 200 students starting together paid 200 core-DB point
 *  reads for one r2_key_base that cannot move inside the pack TTL (the
 *  only writer that touches the row mid-flight, convert, changes
 *  content_type and invalidates below; the pack parse itself was
 *  already served stale for the same window). Only hits are cached: a
 *  missing object is re-read next call, so a pack created a second
 *  later is never masked by a negative entry. */
const contentObjectCache = new Map<string, { at: number; obj: any }>();

/** Drop the cached parse for one draft key (called after convert rewrites
 *  the draft, and useful for tests). The content-object memo drops with
 *  it: convert rewrites the row's content_type in the same breath, and
 *  a memo that outlived the parse it vouched for would hand the next
 *  load a pre-convert object. */
export function invalidateExamPackCache(r2Key?: string): void {
  if (r2Key) {
    packCache.delete(r2Key);
    for (const [contentId, entry] of contentObjectCache) {
      if (`${entry.obj?.r2_key_base}/draft.json` === r2Key) contentObjectCache.delete(contentId);
    }
  } else {
    packCache.clear();
    contentObjectCache.clear();
  }
}

/* ── Deterministic shuffle ─────────────────────────────────────────────── */

/** Deterministic per-attempt shuffle so a resumed attempt (and its grading)
 *  always sees the same order. Seed is derived from the attempt id. Exported
 *  for the unit tests (pure). */
export function seededOrder(ids: string[], seed: string): string[] {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  const rand = () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
  const arr = [...ids];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/* ── Per-attempt option order (shuffled answer choices) ────────────────── */

/**
 * Option permutation for one attempt: questionId → permutation where
 * `perm[displayIndex] = originalIndex`.
 *
 * The student sees the options in DISPLAY order; everything the server
 * stores (the answer blob, the graded verdicts, the admin attempt view)
 * stays in ORIGINAL index space, so the answer key never moves. The client
 * receives the same permutation and converts its chosen display index back to
 * the original one before it reaches the wire.
 */
export type OptionOrder = Record<string, number[]>;

/**
 * Build the per-attempt option permutation. Deterministic in the attempt id,
 * so a resumed attempt sees the option order it started with. The stems of
 * one EMQ set share a single option list — they share one permutation too.
 */
export function buildOptionOrder(pack: ExamItem[], attemptId: string): OptionOrder {
  const out: OptionOrder = {};
  const groups = new Map<string, number[]>();
  for (const item of pack) {
    if (item.type === "written" || !item.options || item.options.length < 2) continue;
    const group = item.type === "emq" && item.emq ? `emq:${item.emq.setId}` : `q:${item.id}`;
    let perm = groups.get(group);
    if (!perm) {
      perm = seededOrder(item.options.map((_, i) => String(i)), `${attemptId}:${group}`).map(Number);
      groups.set(group, perm);
    }
    out[item.id] = perm;
  }
  return out;
}

/** Parse a stored `option_order` blob. Absent or garbage → no permutation. */
export function parseOptionOrder(raw: unknown): OptionOrder | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: OptionOrder = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      const perm = value.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0);
      if (perm.length > 0) out[id] = perm;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * The item's options in DISPLAY order. A pack edited mid-attempt can grow or
 * shrink an option list — every option is still shown, the permuted ones
 * first and the rest appended in authored order.
 */
export function displayOptions(item: ExamItem, order: OptionOrder | null): string[] | undefined {
  const opts = item.options;
  if (!opts) return undefined;
  const perm = effectivePerm(item, order);
  if (!perm) return opts;
  const used = new Set<number>();
  const out: string[] = [];
  for (let d = 0; d < opts.length; d++) {
    const orig = perm[d];
    if (typeof orig !== "number" || orig >= opts.length || used.has(orig)) continue;
    used.add(orig);
    out.push(opts[orig]);
  }
  for (let i = 0; i < opts.length; i++) if (!used.has(i)) out.push(opts[i]);
  return out;
}

/**
 * The permutation for an item — but only while it still matches the item's
 * CURRENT option count. A pack edited mid-attempt (an option added or
 * removed) leaves a permutation that no longer lines up: the display list
 * would shift and the index the client sends back would point at a
 * different option, so the attempt would be graded against the wrong key.
 * Such an item simply keeps its authored order.
 */
function effectivePerm(item: ExamItem, order: OptionOrder | null): number[] | undefined {
  const perm = order?.[item.id];
  if (!perm || !item.options || perm.length !== item.options.length) return undefined;
  return perm;
}

/** The permutation map with the stale entries dropped — this is what the
 *  client receives, so its display→original mapping matches the options it
 *  was shown exactly. */
function effectiveOptionOrder(pack: ExamItem[], order: OptionOrder | null): OptionOrder | null {
  if (!order) return null;
  const out: OptionOrder = {};
  for (const item of pack) {
    const perm = effectivePerm(item, order);
    if (perm) out[item.id] = perm;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Original index → display index (identity when the item is not permuted). */
export function toDisplayIndex(perm: number[] | undefined, originalIndex: number): number {
  if (!perm) return originalIndex;
  const d = perm.indexOf(originalIndex);
  return d >= 0 ? d : originalIndex;
}

/* ── Sanitization: what a student may see BEFORE release ───────────────── */

/**
 * The stem, options, images and (for EMQ) the set linkage — never the answer
 * key (`correct`), never `explanation`(+images), and for written items never
 * `modelAnswer`/`rubric` (they ARE the answer key) nor `wordLimit` leaks
 * nothing but is safe and useful, so it stays.
 *
 * `order` is the attempt's option permutation: when the exam shuffles answer
 * choices the options leave in DISPLAY order, the key stays in ORIGINAL
 * space.
 */
function sanitizeItem(item: ExamItem, order: OptionOrder | null): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: item.id,
    type: item.type,
    question: item.question,
  };
  if (item.images != null) out.images = item.images;
  if (item.exhibits != null) out.exhibits = item.exhibits;
  const options = displayOptions(item, order);
  if (item.type !== "written" && options) out.options = options;
  if (item.type === "emq" && item.emq) out.emq = item.emq;
  if (item.type === "passage" && item.passage) out.passage = item.passage;
  if (item.type === "written" && item.wordLimit != null) out.wordLimit = item.wordLimit;
  return out;
}

function sanitizeForOrder(pack: ExamItem[], order: string[], optionOrder: OptionOrder | null): Record<string, unknown>[] {
  const byId = new Map(pack.map((q) => [q.id, q]));
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const id of order) {
    const q = byId.get(id);
    if (!q || seen.has(id)) continue;
    seen.add(id);
    out.push(sanitizeItem(q, optionOrder));
  }
  // Items added to the draft after the attempt started still appear
  // (appended in authored order) so total > order.length never breaks the UI.
  for (const q of pack) {
    if (!seen.has(q.id)) out.push(sanitizeItem(q, optionOrder));
  }
  return out;
}

/* ── Grading (pure) ────────────────────────────────────────────────────── */

/** Per-item verdict persisted in exam_attempts.question_results. */
export interface ExamVerdictItem {
  id: string;
  type: ExamItemType;
  /** number (choice index) | string (written answer) | null (skipped). */
  chosen: number | string | null;
  /** Correct choice index for auto-graded types; null for written. */
  answer: number | null;
  /** true/false for auto-graded; null while a written item awaits grading. */
  correct: boolean | null;
  /** Item score 0..1 — fractional for written; null while pending. */
  score: number | null;
  /** True while a written answer awaits admin grading. */
  pending: boolean;
  /** Free-text teacher feedback on written items (post-release). */
  feedback: string | null;
}

export interface ExamVerdict {
  scorePercent: number;
  /** Earned points (written pending items contribute 0 until graded). */
  points: number;
  total: number;
  autoPoints: number;
  writtenTotal: number;
  writtenPending: number;
  results: ExamVerdictItem[];
}

/**
 * Grade an attempt against the pack's answer key. `answers` is
 * {questionId: chosenIndex | writtenText}; unanswered questions score 0.
 * Written answers become PENDING verdicts — an admin settles them through
 * the grading queue (applyWrittenGrades). Exported for the unit tests (pure).
 */
export function gradeAttempt(pack: ExamItem[], answers: Record<string, number | string>): ExamVerdict {
  let autoPoints = 0;
  let writtenTotal = 0;
  let writtenPending = 0;
  const results: ExamVerdictItem[] = [];
  for (const item of pack) {
    const chosenRaw = answers[item.id];
    if (item.type === "written") {
      writtenTotal += 1;
      const text = typeof chosenRaw === "string" ? chosenRaw : null;
      const answered = !!text && text.trim().length > 0;
      if (!answered) {
        // An empty written answer settles itself: zero, no admin needed.
        results.push({ id: item.id, type: "written", chosen: text, answer: null, correct: false, score: 0, pending: false, feedback: null });
      } else {
        writtenPending += 1;
        results.push({ id: item.id, type: "written", chosen: text, answer: null, correct: null, score: null, pending: true, feedback: null });
      }
      continue;
    }
    const chosen = typeof chosenRaw === "number" && Number.isInteger(chosenRaw) ? chosenRaw : null;
    const correct = chosen !== null && chosen === item.correct;
    if (correct) autoPoints += 1;
    results.push({ id: item.id, type: item.type, chosen, answer: Number(item.correct), correct, score: correct ? 1 : 0, pending: false, feedback: null });
  }
  const total = pack.length;
  const points = autoPoints;
  const scorePercent = total > 0 ? Math.round((points / total) * 1000) / 10 : 0;
  return { scorePercent, points, total, autoPoints, writtenTotal, writtenPending, results };
}

/**
 * Apply admin grades to a verdict's written items. `grades` is
 * {questionId: {score: 0..100, feedback?}}. Pure — returns the new verdict
 * (points + percent recomputed) and which items were graded. Scores outside
 * 0..100 are clamped; grades for unknown/non-written ids are ignored. A
 * pending item with no grade stays pending, so an admin can grade one part
 * at a time.
 */
export function applyWrittenGrades(
  results: ExamVerdictItem[],
  grades: Record<string, { score: number; feedback?: string }>,
): { verdict: ExamVerdict; changed: number; gradedIds: string[] } {
  const next = results.map((r) => ({ ...r }));
  let changed = 0;
  const gradedIds: string[] = [];
  for (const r of next) {
    if (r.type !== "written") continue;
    const g = grades[r.id];
    if (!g || typeof g.score !== "number" || !Number.isFinite(g.score)) continue;
    const score100 = Math.max(0, Math.min(100, g.score));
    const score = Math.round(score100) / 100;
    const feedback = typeof g.feedback === "string" ? g.feedback.slice(0, 2000) : r.feedback;
    const wasPending = r.pending;
    const prevScore = r.score;
    r.score = score;
    r.correct = score >= 0.5;
    r.pending = false;
    r.feedback = feedback ?? null;
    if (wasPending || prevScore !== score) changed += 1;
    gradedIds.push(r.id);
  }
  let autoPoints = 0;
  let writtenPoints = 0;
  let writtenTotal = 0;
  let writtenPending = 0;
  for (const r of next) {
    if (r.type === "written") {
      writtenTotal += 1;
      if (r.pending) writtenPending += 1;
      else writtenPoints += r.score ?? 0;
    } else if (r.correct) {
      autoPoints += 1;
    }
  }
  const total = next.length;
  const points = autoPoints + writtenPoints;
  const scorePercent = total > 0 ? Math.round((points / total) * 1000) / 10 : 0;
  return { verdict: { scorePercent, points, total, autoPoints, writtenTotal, writtenPending, results: next }, changed, gradedIds };
}

/* ── Answer blob codec (BLOB column, base64 gzip via sync-docs codec) ──── */

async function encodeBlob(value: unknown): Promise<{ data: string; compressed: number }> {
  const text = JSON.stringify(value);
  try {
    return { data: await gzipString(text), compressed: 1 };
  } catch {
    return { data: text, compressed: 0 };
  }
}

async function decodeBlob(data: unknown, compressed: unknown): Promise<any | null> {
  if (data == null) return null;
  try {
    if (data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(data);
      const text = new TextDecoder().decode(bytes);
      return JSON.parse(Number(compressed) === 1 ? await gunzipString(text) : text);
    }
    const text = String(data);
    return JSON.parse(Number(compressed) === 1 ? await gunzipString(text) : text);
  } catch {
    return null;
  }
}

/** Validate + normalize a client-supplied answer map: choice indexes for
 *  auto-graded items, capped strings for written items. Unknown keys and
 *  bad shapes are dropped — a hostile payload must never reach grading. */
/** The slice of a pack grading needs, frozen onto the attempt at start. Only
 *  the id, type and key travel — never the stem, options or explanation — so
 *  the column is not a second copy of the paper. */
function pinnedAnswerKey(pack: ExamItem[]): string {
  return JSON.stringify(pack.map((item) => ({ id: item.id, type: item.type, correct: item.correct ?? null })));
}

function parsePinnedAnswerKey(raw: unknown): ExamItem[] | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const items = parsed
      .filter((item: any) => item && typeof item.id === "string" && typeof item.type === "string")
      .map((item: any) => ({
        id: item.id,
        type: item.type,
        question: "",
        correct: typeof item.correct === "number" ? item.correct : undefined,
      }));
    return items.length > 0 ? (items as ExamItem[]) : null;
  } catch {
    return null;
  }
}

function normalizeAnswerMap(raw: unknown): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [qid, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof qid !== "string" || qid.length === 0 || qid.length > 200) continue;
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value < EXAM_OPTION_MAX) {
      out[qid] = value;
    } else if (typeof value === "string") {
      const text = value.length > EXAM_WRITTEN_MAX_CHARS ? value.slice(0, EXAM_WRITTEN_MAX_CHARS) : value;
      if (text.length > 0) out[qid] = text;
    }
  }
  return out;
}

/* ── Row shaping ───────────────────────────────────────────────────────── */

/* ── Folders (0002) — browsable organization for scheduled exams ───────── */

export interface ExamFolderOut {
  id: string;
  cohortId: string;
  parentId: string | null;
  name: string;
  position: number;
  createdAt: number;
  updatedAt: number;
}

const EXAM_FOLDER_NAME_MAX = 200;
/** Deepest folder level allowed (top level counts as 1). */
const EXAM_FOLDER_MAX_DEPTH = 5;

function folderPublic(row: any): ExamFolderOut {
  return {
    id: row.id,
    cohortId: String(row.cohort_id ?? "default") || "default",
    parentId: row.parent_id == null ? null : String(row.parent_id),
    name: String(row.name),
    position: Number(row.position ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Direct children of one parent within a flat folder list (server-ordered:
 *  position hint, then name). */
function folderChildrenRows(folders: any[], parentId: string | null): any[] {
  return folders.filter((f) => String(f.parent_id ?? "") === (parentId ?? ""));
}

/** Folder rows ordered for tree building (position hint, then name).
 *  `cohorts` scopes the tree: null = every cohort (a global admin's
 *  cross-cohort view), a list = exactly those batches (empty = none,
 *  never unfiltered). Folders are cohort-owned (0006); an unscoped list
 *  leaked every batch's folder names to a batch admin. */
export async function loadExamFolders(env: ExamEnv, cohorts?: readonly string[] | null): Promise<any[]> {
  if (cohorts && cohorts.length === 0) return [];
  const clause = cohorts
    ? ` WHERE COALESCE(NULLIF(trim(cohort_id), ''), 'default') IN (${cohorts.map(() => "?").join(", ")})`
    : "";
  const rows = await examDb(env)
    .prepare(`SELECT * FROM exam_folders${clause} ORDER BY position, name LIMIT 500`)
    .bind(...(cohorts ?? []))
    .all<any>();
  return rows.results ?? [];
}

/** The cohort a folder row belongs to, legacy rows included. */
export function folderCohortId(row: any): string {
  return String(row?.cohort_id ?? "").trim() || "default";
}

/** Trimmed + bounded folder name, or null when absent/empty. */
function folderNameOf(body: any): string | null {
  if (typeof body?.name !== "string") return null;
  const name = body.name.trim();
  return name.length === 0 || name.length > EXAM_FOLDER_NAME_MAX ? null : name;
}

/** 1-based nesting depth of a folder (0 when no id given).
 *
 *  One recursive statement, not a parent-by-parent walk: a folder at
 *  the depth cap cost five sequential point reads on every create and
 *  move. The walk's answers are kept exactly, including the odd ones:
 *  a missing folder counts as one level, a missing parent counts as
 *  the level above its child, and a cycle (or a legacy chain past the
 *  cap) bails at EXAM_FOLDER_MAX_DEPTH + 2 instead of recursing.
 *
 *  Exported for the statement-count test. */
export async function folderDepth(db: D1Database, id: string | null): Promise<number> {
  if (id == null) return 0;
  const row = await db.prepare(
    `WITH RECURSIVE walk(id, depth) AS (
       SELECT ?, 1
       UNION ALL
       SELECT f.parent_id, w.depth + 1
         FROM walk w JOIN exam_folders f ON f.id = w.id
        WHERE f.parent_id IS NOT NULL AND w.depth <= ?
     )
     SELECT MAX(depth) AS depth FROM walk`,
  ).bind(id, EXAM_FOLDER_MAX_DEPTH + 1).first<any>();
  return Number(row?.depth ?? 1);
}

/** Ids of a folder + every descendant (folder tables are tiny; walk in JS). */
function folderSubtreeIds(folders: any[], rootId: string): string[] {
  const ids: string[] = [];
  const walk = (parentId: string) => {
    for (const child of folderChildrenRows(folders, parentId)) {
      ids.push(child.id);
      walk(child.id);
    }
  };
  walk(rootId);
  ids.push(rootId);
  return ids;
}

/** Height of a folder subtree (the folder alone is 1). A move has to
 *  fit the whole tree under the depth cap, not just its root: checking
 *  the new parent's depth alone let a 4-deep tree move under a depth-4
 *  folder and build depth 8. Seen-set guarded so a cycle in stored
 *  data terminates instead of recursing forever. */
function folderSubtreeHeight(folders: any[], rootId: string): number {
  let height = 0;
  let level = [rootId];
  const seen = new Set<string>();
  while (level.length && height <= EXAM_FOLDER_MAX_DEPTH) {
    height += 1;
    const next: string[] = [];
    for (const id of level) {
      if (seen.has(id)) continue;
      seen.add(id);
      for (const child of folderChildrenRows(folders, id)) next.push(child.id);
    }
    level = next;
  }
  return height;
}

/** Validate a body's folderId reference (null/absent = unfiled). Returns the
 *  normalized id (or null), or an error string. */
async function examFolderIdOf(
  env: ExamEnv,
  raw: unknown,
  /** The exam's cohort: a folder of another batch is not a filing
   *  option, it is another tenant's tree. */
  cohortId?: string,
): Promise<{ ok: true; id: string | null } | { ok: false; error: string }> {
  if (raw == null) return { ok: true, id: null };
  if (typeof raw !== "string") return { ok: false, error: "folderId must be null or a folder id" };
  const folder = await examDb(env).prepare("SELECT cohort_id FROM exam_folders WHERE id = ?").bind(raw).first<any>();
  if (!folder) return { ok: false, error: "folderId does not reference an existing folder" };
  if (cohortId && folderCohortId(folder) !== cohortId) {
    return { ok: false, error: "folderId belongs to a different cohort than the exam" };
  }
  return { ok: true, id: raw };
}

/** Every visible folder for a student-facing list: the folders exams live
 *  in plus all their ancestors (emptier twin folders are not shared). */
function relevantFolderIds(all: any[], referenced: Set<string>): any[] {
  const byId = new Map(all.map((f) => [f.id, f]));
  const out = new Map<string, any>();
  for (const id of referenced) {
    let cursor: string | null = id;
    while (cursor != null && !out.has(cursor)) {
      const row = byId.get(cursor);
      if (!row) break;
      out.set(cursor, row);
      cursor = row.parent_id == null ? null : String(row.parent_id);
    }
  }
  return [...out.values()];
}

function examPublic(row: any, my: { attempts: number; active: any | null; best: any | null } | null) {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    language: row.language ?? "en",
    durationMinutes: Number(row.duration_minutes),
    attemptsPolicy: row.attempts_policy,
    maxAttempts: row.max_attempts == null ? null : Number(row.max_attempts),
    availableFrom: row.available_from == null ? null : Number(row.available_from),
    availableUntil: row.available_until == null ? null : Number(row.available_until),
    releasePolicy: row.release_policy,
    showAnswers: row.show_answers,
    passingPercent: row.passing_percent == null ? null : Number(row.passing_percent),
    shuffleQuestions: !!Number(row.shuffle_questions),
    shuffleChoices: !!Number(row.shuffle_choices),
    questionCount: Number(row.question_count ?? 0),
    releasedAt: row.released_at == null ? null : Number(row.released_at),
    /** Scheduled release instant, when the admin set one and it has not
     *  fired yet — lets the hub show "results on <date>". */
    releaseAt: row.release_at == null ? null : Number(row.release_at),
    released: row.released_at != null,
    folderId: row.folder_id ?? null,
    folderName: row.folder_name ?? null,
    createdAt: Number(row.created_at),
    ...(my
      ? { myAttempts: my.attempts, myActiveAttempt: my.active, myBestResult: my.best }
      : { myAttempts: 0, myActiveAttempt: null, myBestResult: null }),
  };
}

export function hasExamCohortAccess(
  exam: { cohort_id?: string | null; semester_id?: string | null },
  user: { cohort_id?: string | null },
  /** The resolved scope cohort; the seam already authorized membership
   *  in it, so it wins over the account's home batch. */
  scopeCohort?: string | null,
  /** The resolved scope semester. A semester-stamped exam belongs to
   *  that slice only, exactly as semester content and banks do; a
   *  batch-wide exam (NULL/empty semester) is open to every slice of
   *  its batch. No resolved semester means batch level, which sees
   *  batch-wide exams only. */
  scopeSemester?: string | null,
): boolean {
  const userCohort = scopeCohort?.trim() || user.cohort_id?.trim() || "default";
  const examCohort = exam.cohort_id?.trim() || "default";
  if (examCohort !== userCohort) return false;
  const examSemester = exam.semester_id?.trim() || null;
  return examSemester === null || examSemester === (scopeSemester?.trim() || null);
}

function parseCohortId(value: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (value === null || value === undefined) return { ok: true, value: "default" };
  if (typeof value !== "string") return { ok: false, error: "cohortId must be a string or null" };
  const cohortId = value.trim();
  if (!cohortId || cohortId.length > 80) return { ok: false, error: "cohortId must contain 1–80 characters" };
  return { ok: true, value: cohortId };
}

export function attemptPublic(row: any) {
  return {
    id: row.id,
    examId: row.exam_id,
    attemptNumber: Number(row.attempt_number),
    status: row.status,
    startedAt: Number(row.started_at),
    deadlineAt: Number(row.deadline_at),
    submittedAt: row.submitted_at == null ? null : Number(row.submitted_at),
    timeSpentMs: row.time_spent_ms == null ? null : Number(row.time_spent_ms),
    scorePercent: row.score_percent == null ? null : Number(row.score_percent),
    correctCount: row.correct_count == null ? null : Number(row.correct_count),
    totalQuestions: row.total_questions == null ? null : Number(row.total_questions),
    autoSubmitted: !!Number(row.auto_submitted),
    /** 'auto' | 'pending' | 'graded' — pending means written answers are
     *  still awaiting an admin's manual grade, so the score is provisional. */
    gradingStatus: row.grading_status ?? "auto",
    /** When an admin last set this mark. A score can be revised after a
     *  student has already seen it, and without this the API gave them no way
     *  to tell that the number changed rather than their memory of it.
     *  graded_by is deliberately absent: that is a staff id. */
    gradedAt: row.graded_at == null ? null : Number(row.graded_at),
  };
}

/** Student-facing attempt view with release gating enforced: a manual or
 *  scheduled release policy exists so the whole class sees scores at once —
 *  an individual submit must not betray its own score early. */
function attemptPublicScoped(row: any, released: boolean) {
  const pub = attemptPublic(row);
  return released ? pub : { ...pub, scorePercent: null, correctCount: null, totalQuestions: null };
}

/** The same gate for a score that is not an attempt row — the list routes'
 *  "best result" card and the tracker's result rows. Those two used to carry
 *  scorePercent/correctCount/totalQuestions straight out of the attempt row,
 *  so a student who submitted could read their own score from
 *  GET /v1/exams/results or GET /v1/exams while the exam was still unreleased,
 *  even though the submit response and /result both withheld it. One gate,
 *  applied to every student-facing score, is what keeps that from drifting
 *  again: a new list surface either goes through here or it is a bug.
 *
 *  Everything that is NOT the score survives, so the client can still say
 *  "submitted, results pending": attemptId, submittedAt, gradingStatus and the
 *  release flag all stay. */
function releaseScopedScore<
  T extends { scorePercent: number | null; correctCount: number | null; totalQuestions: number | null },
>(value: T, released: boolean): T {
  return released ? value : { ...value, scorePercent: null, correctCount: null, totalQuestions: null };
}

/* ── Database routing (dedicated exams DB ONLY) ────────────────────────── */

/**
 * The REQUIRED dedicated exams database (wrangler.toml EXAMS_DB binding).
 * Read/write row quotas are ACCOUNT-WIDE on D1's free tier, but isolating
 * exams still (a) keeps hall-burst autosaves and sweep grading out of the
 * core database's latency path, (b) gives exams their own 500 MB storage
 * ceiling, and (c) lets a broken/huge exam dataset be snapshot or wiped
 * without ever touching auth/content/sync tables. Every route entry checks
 * examsAvailable first, so the null case below is defensively unreachable.
 */
export function examsAvailable(env: ExamEnv): boolean {
  return env.EXAMS_DB != null;
}

export function examDb(env: ExamEnv): D1Database {
  if (!env.EXAMS_DB) {
    throw new Error("EXAMS_DB binding is not configured — see examsAvailable()");
  }
  return env.EXAMS_DB;
}

/** Full exam schema, byte-compatible with migrations-exams/0001. Used ONLY
 *  to self-heal the dedicated EXAMS_DB when its migrations have not
 *  been applied yet. */
const EXAM_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS exams (
  id                 TEXT NOT NULL PRIMARY KEY,
  content_id         TEXT NOT NULL,
  title              TEXT NOT NULL,
  duration_minutes   INTEGER NOT NULL CHECK (duration_minutes >= 1 AND duration_minutes <= 600),
  attempts_policy    TEXT NOT NULL DEFAULT 'single' CHECK (attempts_policy IN ('single','multiple')),
  max_attempts       INTEGER,
  available_from     INTEGER,
  available_until    INTEGER,
  release_policy     TEXT NOT NULL DEFAULT 'manual' CHECK (release_policy IN ('immediate','manual')),
  release_at         INTEGER,
  notify_email       INTEGER NOT NULL DEFAULT 1,
  show_answers       TEXT NOT NULL DEFAULT 'full' CHECK (show_answers IN ('full','score_only')),
  passing_percent    REAL,
  shuffle_questions  INTEGER NOT NULL DEFAULT 0,
  shuffle_choices    INTEGER NOT NULL DEFAULT 0,
  question_count     INTEGER NOT NULL DEFAULT 0,
  language           TEXT NOT NULL DEFAULT 'en',
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','converted')),
  released_at        INTEGER,
  closed_at          INTEGER,
  converted_at       INTEGER,
  created_by         TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS exam_attempts (
  id                        TEXT NOT NULL PRIMARY KEY,
  exam_id                   TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  user_id                   TEXT NOT NULL,
  attempt_number            INTEGER NOT NULL,
  status                    TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','expired','abandoned')),
  started_at                INTEGER NOT NULL,
  deadline_at               INTEGER NOT NULL,
  submitted_at              INTEGER,
  time_spent_ms             INTEGER,
  question_order            TEXT,
  option_order              TEXT,
  answers                   BLOB,
  answers_compressed        INTEGER,
  question_results          BLOB,
  question_results_compressed INTEGER,
  score_percent             REAL,
  correct_count             REAL,
  total_questions           INTEGER,
  auto_submitted            INTEGER NOT NULL DEFAULT 0,
  grading_status            TEXT NOT NULL DEFAULT 'auto' CHECK (grading_status IN ('auto','pending','graded')),
  graded_at                 INTEGER,
  graded_by                 TEXT
)`,
  `CREATE TABLE IF NOT EXISTS exam_question_stats (
  exam_id      TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  question_id  TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  correct      INTEGER NOT NULL DEFAULT 0,
  wrong        INTEGER NOT NULL DEFAULT 0,
  skipped      INTEGER NOT NULL DEFAULT 0,
  score_sum    REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (exam_id, question_id)
)`,
  `CREATE INDEX IF NOT EXISTS exams_status ON exams(status)`,
  `CREATE INDEX IF NOT EXISTS exams_content ON exams(content_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_attempts_user_active ON exam_attempts(exam_id, user_id) WHERE status = 'in_progress'`,
  `CREATE INDEX IF NOT EXISTS idx_exam_attempts_user ON exam_attempts(user_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS exams_scheduled_release ON exams(release_at) WHERE release_at IS NOT NULL AND released_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS exam_attempts_grading ON exam_attempts(grading_status, submitted_at) WHERE grading_status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS exam_attempts_exam_status ON exam_attempts(exam_id, status)`,
  `CREATE INDEX IF NOT EXISTS exam_attempts_sweep ON exam_attempts(deadline_at) WHERE status = 'in_progress'`,
  /* ── 0002 folders: table + sibling-name index live in the batch (only
   *  segment indexing exam_folders — safe pre-ALTER). The exams(folder_id)
   *  index CANNOT run here: on a fresh self-healed database the batch first
   *  creates exams WITHOUT folder_id, so the index creation throws "no such
   *  column" and wedges every exam route on the isolate. It is applied by
   *  the guarded stage in ensureExamSchema below, after the ALTER. ── */
  `CREATE TABLE IF NOT EXISTS exam_folders (
  id         TEXT NOT NULL PRIMARY KEY,
  cohort_id  TEXT NOT NULL DEFAULT 'default',
  parent_id  TEXT REFERENCES exam_folders(id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (length(name) >= 1 AND length(name) <= 200),
  position   INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  // The sibling unique index is cohort-scoped (0006) and created in the
  // guarded stage below: on a pre-0006 database this batch runs before
  // the cohort_id ALTER, so an index naming the column here would wedge
  // every exam route on the isolate.
];

/** Migrations-exams/0002 equivalent applied by ensureExamSchema AFTER the
 *  base schema: SQLite cannot "ADD COLUMN IF NOT EXISTS", so the
 *  exam-foldering column is added through a checked ALTER instead. */
const EXAM_FOLDER_COLUMN = "PRAGMA table_info(exams)";

/** Same checked-ALTER dance for the attempt's option-permutation column. */
const EXAM_ATTEMPT_COLUMNS = "PRAGMA table_info(exam_attempts)";

let examSchemaReady: Promise<void> | null = null;

/** Idempotently create the exam tables on the DEDICATED exams database (once
 *  per isolate — mirrors the shard-schema bootstrap in index.ts). No-op
 *  when EXAMS_DB is not bound (route guards answer 503 first); a failed
 *  bootstrap is never cached so the next request retries instead of wedging
 *  the isolate. */
export function ensureExamSchema(env: ExamEnv): Promise<void> {
  if (!env.EXAMS_DB) return Promise.resolve();
  if (!examSchemaReady) {
    const db = env.EXAMS_DB;
    examSchemaReady = (async () => {
      await db.batch(EXAM_SCHEMA_SQL.map((sql) => db.prepare(sql)));
      // 0002: migrated databases and self-healed fresh ones all
      // reach the folder column through this guarded ALTER.
      const cols = await db.prepare(EXAM_FOLDER_COLUMN).all<any>();
      const examColumnNames = (cols.results ?? []).map((c) => c.name as string);
      if (!examColumnNames.includes("folder_id")) {
        await db.prepare("ALTER TABLE exams ADD COLUMN folder_id TEXT").run();
      }
      await db.prepare("CREATE INDEX IF NOT EXISTS exams_folder ON exams(folder_id)").run();
      // Shuffled answer choices: the per-exam toggle and the per-attempt
      // permutation column both arrive through guarded ALTERs, so an
      // existing exams database picks them up without a migration run.
      if (!examColumnNames.includes("shuffle_choices")) {
        await db.prepare("ALTER TABLE exams ADD COLUMN shuffle_choices INTEGER NOT NULL DEFAULT 0").run();
      }
      if (!examColumnNames.includes("cohort_id")) {
        await db.prepare("ALTER TABLE exams ADD COLUMN cohort_id TEXT").run();
      }
      await db.prepare("CREATE INDEX IF NOT EXISTS exams_cohort_status ON exams(cohort_id, status)").run();
      // 0007: the semester slice an exam belongs to, stamped from its
      // pack at scheduling. Legacy rows stay NULL = batch-wide.
      if (!examColumnNames.includes("semester_id")) {
        await db.prepare("ALTER TABLE exams ADD COLUMN semester_id TEXT").run();
      }
      await db.prepare("CREATE INDEX IF NOT EXISTS exams_cohort_semester ON exams(cohort_id, semester_id)").run();
      // 0006: folders are cohort-owned. A pre-0006 table gains the
      // column here (backfilled from the exams inside each folder, the
      // migration's rule) and the sibling index is rebuilt cohort-scoped
      // so two batches may each have a "Finals" folder.
      const folderCols = await db.prepare("PRAGMA table_info(exam_folders)").all<any>();
      if (!(folderCols.results ?? []).some((c) => c.name === "cohort_id")) {
        await db.prepare("ALTER TABLE exam_folders ADD COLUMN cohort_id TEXT NOT NULL DEFAULT 'default'").run();
        await db.prepare(
          `UPDATE exam_folders SET cohort_id = COALESCE(
             (SELECT CASE WHEN COUNT(DISTINCT COALESCE(NULLIF(trim(e.cohort_id), ''), 'default')) = 1
                          THEN MIN(COALESCE(NULLIF(trim(e.cohort_id), ''), 'default')) END
                FROM exams e WHERE e.folder_id = exam_folders.id), 'default')`,
        ).run();
        await db.prepare("DROP INDEX IF EXISTS idx_exam_folders_sibling").run();
      }
      await db.prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_folders_sibling ON exam_folders(COALESCE(NULLIF(trim(cohort_id), ''), 'default'), COALESCE(parent_id, ''), lower(name))",
      ).run();
      await db.prepare("CREATE INDEX IF NOT EXISTS exam_folders_cohort ON exam_folders(cohort_id, parent_id, position)").run();
      const attemptCols = await db.prepare(EXAM_ATTEMPT_COLUMNS).all<any>();
      if (!(attemptCols.results ?? []).some((c) => c.name === "option_order")) {
        await db.prepare("ALTER TABLE exam_attempts ADD COLUMN option_order TEXT").run();
      }
      // 0005: the key an attempt started with, so a mid-attempt edit cannot
      // re-grade answers that were right when they were given.
      if (!(attemptCols.results ?? []).some((c) => c.name === "answer_key")) {
        await db.prepare("ALTER TABLE exam_attempts ADD COLUMN answer_key TEXT").run();
      }
    })().then(() => undefined);
    examSchemaReady.catch(() => {
      examSchemaReady = null;
    });
  }
  return examSchemaReady;
}

/** Core-DB identity lookup for admin panels and release emails. D1 cannot
 *  JOIN across databases, so exam tables reference user ids and the display
 *  fields resolve here in chunked IN() batches. Returns an id → row map;
 *  unknown ids (deleted users) are simply absent. */
async function usersById(
  env: ExamEnv,
  ids: string[],
  fields: "names" | "with_email" = "names",
): Promise<Map<string, { username: string; display_name: string | null; email: string | null }>> {
  const out = new Map<string, { username: string; display_name: string | null; email: string | null }>();
  const unique = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
  const cols = fields === "with_email" ? "id, username, display_name, email" : "id, username, display_name";
  for (let i = 0; i < unique.length; i += 40) {
    const chunk = unique.slice(i, i + 40);
    try {
      const rows = await env.DB.prepare(`SELECT ${cols} FROM users WHERE id IN (${chunk.map(() => "?").join(",")})`)
        .bind(...chunk)
        .all<any>();
      for (const r of rows.results ?? []) {
        out.set(r.id, { username: r.username, display_name: r.display_name ?? null, email: r.email ?? null });
      }
    } catch {
      /* a missing user is skipped, not fatal */
    }
  }
  return out;
}

/* ── Shared queries ────────────────────────────────────────────────────── */

async function getExam(ctx: ExamRouteCtx, examId: string): Promise<any | null> {
  return examDb(ctx.env)
    .prepare("SELECT e.*, f.name AS folder_name FROM exams e LEFT JOIN exam_folders f ON f.id = e.folder_id WHERE e.id = ?")
    .bind(examId)
    .first<any>();
}

/**
 * An exam and one student's attempt on it, in one statement.
 *
 * Resume, submit and result each read the exam first and the attempt
 * second — two sequential statements, and submit is the bell-time
 * burst: the whole hall hands in at once and every student paid both
 * hops before grading could start. The attempt rides the exam read
 * as a LEFT JOIN on its primary key, owner and exam, so the answers
 * are the two reads' answers: a missing exam is no row at all, a
 * missing, foreign or wrong-exam attempt is an exam with a null
 * attempt, and each route keeps its own refusal wording and order.
 * Measured at the D1 boundary on 200 exams / 2,001 attempts: a hit
 * 2 statements / 3 rows_read → 1 / 3, a missing attempt 2 / 2 → 1 / 2,
 * a missing exam stays 1 / 0.
 *
 * Attempt columns are named and prefixed, not a.*: the two tables
 * share column names (id above all), and the prefix is what lets the
 * joined row split back into exactly the two rows the routes read.
 *
 * Exported for the statement-count test.
 */
export async function readExamAttempt(
  db: D1Database,
  examId: string,
  attemptId: string,
  userId: string,
): Promise<{ exam: any | null; attempt: any | null }> {
  const row = await db.prepare(
    `SELECT e.*, f.name AS folder_name,
            a.id AS __attempt_id, a.exam_id AS __attempt_exam_id,
            a.user_id AS __attempt_user_id, a.attempt_number AS __attempt_attempt_number,
            a.status AS __attempt_status, a.started_at AS __attempt_started_at,
            a.deadline_at AS __attempt_deadline_at, a.submitted_at AS __attempt_submitted_at,
            a.time_spent_ms AS __attempt_time_spent_ms, a.question_order AS __attempt_question_order,
            a.option_order AS __attempt_option_order, a.answers AS __attempt_answers,
            a.answers_compressed AS __attempt_answers_compressed,
            a.question_results AS __attempt_question_results,
            a.question_results_compressed AS __attempt_question_results_compressed,
            a.score_percent AS __attempt_score_percent, a.correct_count AS __attempt_correct_count,
            a.total_questions AS __attempt_total_questions, a.auto_submitted AS __attempt_auto_submitted,
            a.grading_status AS __attempt_grading_status, a.graded_at AS __attempt_graded_at,
            a.graded_by AS __attempt_graded_by, a.answer_key AS __attempt_answer_key
       FROM exams e
       LEFT JOIN exam_folders f ON f.id = e.folder_id
       LEFT JOIN exam_attempts a ON a.id = ? AND a.user_id = ? AND a.exam_id = e.id
      WHERE e.id = ?`,
  ).bind(attemptId, userId, examId).first<any>();
  if (!row) return { exam: null, attempt: null };
  const exam: Record<string, unknown> = {};
  const attempt: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith("__attempt_")) attempt[key.slice("__attempt_".length)] = value;
    else exam[key] = value;
  }
  return { exam, attempt: attempt.id == null ? null : attempt };
}

/**
 * The start route's two reads in one statement: the running attempt to
 * resume (if any) and how many attempts already count against the cap.
 * They were two sequential reads on the hall-full path — every student
 * in the room pressing Start at once paid both — and the count is a
 * scalar over the same (exam, user) rows the active lookup indexes.
 * Abandoned attempts never counted and still do not; a second
 * in-progress row (the unique index normally forbids it) still resumes
 * the latest, as the ORDER BY ... LIMIT 1 read did.
 *
 * Exported for the statement-count test.
 */
export async function readExamStartState(
  db: D1Database,
  examId: string,
  userId: string,
): Promise<{ active: any | null; priorCount: number }> {
  // Columns are named, not a.*: the results blob and the grader id
  // never ride a start response, and the query-tax guard forbids the
  // star here for exactly that haul.
  const row = await db.prepare(
    `SELECT a.id, a.exam_id, a.user_id, a.attempt_number, a.status,
            a.started_at, a.deadline_at, a.submitted_at, a.time_spent_ms,
            a.question_order, a.option_order, a.answers, a.answers_compressed,
            a.score_percent, a.correct_count, a.total_questions,
            a.auto_submitted, a.grading_status, a.graded_at, a.answer_key,
            (SELECT COUNT(*) FROM exam_attempts
              WHERE exam_id = ? AND user_id = ? AND status != 'abandoned') AS prior_count
       FROM (SELECT 1 AS one)
       LEFT JOIN exam_attempts a
         ON a.exam_id = ? AND a.user_id = ? AND a.status = 'in_progress'
      ORDER BY a.started_at DESC
      LIMIT 1`,
  ).bind(examId, userId, examId, userId).first<any>();
  if (!row) return { active: null, priorCount: 0 };
  const { prior_count, ...active } = row;
  return {
    active: active.id == null ? null : active,
    priorCount: Number(prior_count ?? 0),
  };
}

async function getContentObject(ctx: ExamRouteCtx, contentId: string): Promise<any | null> {
  // content_objects lives in the CORE database (content management tables
  // stay with the content pipeline even when exams are isolated).
  return ctx.env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(contentId).first<any>();
}

/**
 * Load + parse the exam pack draft, through the per-isolate cache. The same
 * draft is read on start, resume, autosave-grace submits, sweeps and admin
 * panels — caching the parse removes an R2 GET + JSON.parse from each of
 * those requests during exam-hall bursts.
 *
 * Exported for the regression test: the burst cost is the point.
 */
export async function loadExamPack(ctx: ExamRouteCtx, exam: any): Promise<{ pack: ExamItem[]; obj: any } | null> {
  const contentId = String(exam.content_id ?? "");
  const memo = contentObjectCache.get(contentId);
  // Coalesced like the parse below: a cold isolate at exam start paid
  // one content_objects read per student in the herd before the first
  // memo entry landed. One read fills it for the burst.
  const obj = memo && Date.now() - memo.at < PACK_CACHE_TTL_MS
    ? memo.obj
    : await coalesce(`exam-content|${contentId}`, async () => {
        const filled = contentObjectCache.get(contentId);
        if (filled && Date.now() - filled.at < PACK_CACHE_TTL_MS) return filled.obj;
        const row = await getContentObject(ctx, exam.content_id);
        if (row) {
          if (contentObjectCache.size >= PACK_CACHE_MAX) {
            const oldest = contentObjectCache.keys().next().value;
            if (oldest) contentObjectCache.delete(oldest);
          }
          contentObjectCache.set(contentId, { at: Date.now(), obj: row });
        }
        return row;
      });
  if (!obj) return null;
  const draftKey = `${obj.r2_key_base}/draft.json`;
  const cached = packCache.get(draftKey);
  if (cached && Date.now() - cached.at < PACK_CACHE_TTL_MS) {
    return { pack: cached.items, obj };
  }
  // Coalesced: the cache only helps after the first parse lands, so a
  // cold isolate at exam start paid one R2 GET + full-pack JSON.parse
  // per student in the herd. One load fills the cache for the burst; a
  // missing/invalid draft is shared for the burst and retried by the
  // next caller, never cached.
  const pack = await coalesce(`exam-pack|${draftKey}`, async (): Promise<ExamItem[] | null> => {
    const filled = packCache.get(draftKey);
    if (filled && Date.now() - filled.at < PACK_CACHE_TTL_MS) return filled.items;
    const draft = await ctx.r2Get(ctx.env, draftKey);
    const parsed = parseExamPack(draft);
    if (!parsed) return null;
    if (packCache.size >= PACK_CACHE_MAX) {
      // Simple eviction: drop the oldest entry.
      const oldest = packCache.keys().next().value;
      if (oldest) packCache.delete(oldest);
    }
    packCache.set(draftKey, { at: Date.now(), items: parsed });
    return parsed;
  });
  if (!pack) return null;
  return { pack, obj };
}

/** Poke a bounded set of students with an attempt on this exam (grade
 *  released / exam converted). The notification poll covers everyone else. */
async function pokeExamUsers(ctx: ExamRouteCtx, examId: string): Promise<void> {
  if (!ctx.env.USER_SYNC_HUB) return;
  try {
    const rows = await examDb(ctx.env).prepare("SELECT DISTINCT user_id FROM exam_attempts WHERE exam_id = ? LIMIT ?")
      .bind(examId, MAX_REALTIME_POKE_FANOUT).all<{ user_id: string }>();
    for (const row of rows.results ?? []) {
      try {
        void ctx.env.USER_SYNC_HUB.getByName(row.user_id).notifyExam("", examId).catch(() => {});
      } catch {}
    }
  } catch {}
}

/* ── Release (manual / scheduled / immediate) + release emails ──────────── */

/** App origin for email links: the request's verified origin when there is
 *  one, else the worker's ALLOWED_ORIGIN (cron path). */
function appOriginOf(ctx: ExamRouteCtx): string {
  return (ctx.origin || ctx.env.ALLOWED_ORIGIN || "").replace(/\/$/, "");
}

/** Send the "results are out" email to every participant with an address.
 *  Recipient ids come from the exams DB, addresses from the core users table
 *  (usersById — D1 cannot join across databases). One sendEmailBatch call
 *  fans the list out in provider batches (one subrequest per 50 relay
 *  messages / per 100 Resend messages), so even a 500-student release stays
 *  inside the Workers Free ~50-subrequest-per-invocation cap. Best-effort:
 *  failures land in email_log and never fail the release. Skipped entirely
 *  when no provider is configured or the exam opted out. */
async function sendReleaseEmails(ctx: ExamRouteCtx, exam: any): Promise<void> {
  if (Number(exam.notify_email ?? 1) !== 1) return;
  if (!emailProviderReady(emailEnv(ctx.env))) return;
  const origin = appOriginOf(ctx);
  if (!origin) return;
  let userIds: string[] = [];
  try {
    const res = await examDb(ctx.env).prepare(
      "SELECT DISTINCT user_id FROM exam_attempts WHERE exam_id = ? LIMIT ?"
    ).bind(exam.id, RELEASE_EMAIL_MAX + 1).all<any>();
    userIds = (res.results ?? []).map((r) => String(r.user_id));
  } catch {
    return;
  }
  if (userIds.length === 0) return;
  const users = await usersById(ctx.env, userIds, "with_email");
  const emails = [...new Set(userIds.map((id) => users.get(id)?.email).filter((e): e is string => !!e && e.includes("@")))].slice(0, RELEASE_EMAIL_MAX);
  if (emails.length === 0) return;
  const { html, text } = examResultsReleasedEmail(origin, String(exam.title ?? ""));
  const subject = exam.title ? `Your Osler exam results are out: ${exam.title}` : "Your Osler exam results are out";
  try {
    await sendEmailBatch(
      emailEnv(ctx.env),
      ctx.env.DB,
      emails.map((to) => ({ to, subject, text, html })),
    );
  } catch {
    /* best-effort — per-message outcomes are already in email_log */
  }
}

/**
 * Flip released_at (once), poke participants, and queue release emails.
 * Idempotent: an already-released exam is a no-op. Shared by the manual
 * admin release, the scheduled-release sweep, and the immediate policy.
 */
async function releaseExamInternal(
  ctx: ExamRouteCtx,
  exam: any,
  opts: { onlyWhenSettled?: boolean } = {},
): Promise<boolean> {
  if (exam.released_at != null) return false;
  const t = ctx.now();
  // Converted is terminal (the scheduled sweep already excludes it):
  // releasing one queued result emails for results the student list
  // deliberately hides. The guard rides the flip so a convert racing
  // this release wins instead of being emailed over.
  // onlyWhenSettled (the immediate policy) additionally refuses the flip
  // while any attempt is still in progress or awaiting written grading,
  // decided inside the same statement so a classmate's start/submit racing
  // the flip cannot slip past a count read a moment earlier. It also
  // refuses while a NEW attempt can still start (the exam is active and
  // its window has not ended): the first settled submit used to release
  // the full answer key into a still-open sitting, so that student could
  // retake with the key read, or hand it to a classmate who had not
  // started yet. The start door's own guard (released_at IS NULL, in its
  // INSERT) closes the boundary race from the other side.
  const settledGuard = opts.onlyWhenSettled
    ? ` AND (status = 'closed' OR (status = 'active' AND available_until IS NOT NULL AND available_until < ?))
        AND NOT EXISTS (SELECT 1 FROM exam_attempts WHERE exam_id = exams.id
          AND (status = 'in_progress' OR grading_status = 'pending'))`
    : "";
  const flip = await examDb(ctx.env).prepare(`UPDATE exams SET released_at = ?, updated_at = ? WHERE id = ? AND released_at IS NULL AND status != 'converted'${settledGuard}`)
    .bind(t, t, exam.id, ...(opts.onlyWhenSettled ? [t] : [])).run<any>();
  // Only the release that won the flip proceeds: a manual release racing the
  // scheduled sweep (or another admin) must not double-send the email burst.
  if (Number((flip as any)?.meta?.changes ?? 0) === 0) return false;
  await pokeExamUsers(ctx, exam.id);
  const emails = sendReleaseEmails(ctx, exam);
  if (ctx.waitUntil) ctx.waitUntil(emails);
  else await emails;
  return true;
}

/**
 * Immediate release: grades open as soon as grading finishes — but the flip
 * is exam-wide, so "finished" means the whole sitting, not the first
 * student to hand in. Releasing on the first auto-graded submit handed that
 * student the full answer key (show_answers=full) while classmates were
 * still writing, emailed the whole hall mid-exam, and a mixed pack's
 * blank-written submit released scores while other written answers still
 * awaited a grade. Waiting only for attempts already in progress still
 * released the key into a window where a retake or a late start could
 * sit with it, so the flip also waits until no new attempt can start
 * (window ended or exam closed). Every immediate path goes through
 * here: the last attempt to settle (submit, sweep, or final written
 * grade), the admin close, a config edit that ends the window, and the
 * cron sweep once the window passes. A manual/scheduled release is the
 * admin's explicit decision and is not gated by this.
 */
async function maybeReleaseImmediateExam(ctx: ExamRouteCtx, exam: any): Promise<boolean> {
  if (!exam || exam.released_at != null || exam.release_policy !== "immediate") return false;
  return releaseExamInternal(ctx, exam, { onlyWhenSettled: true });
}

/** Build the student-facing start/resume payload. Sanitizes the pack in the
 *  attempt's pinned order and mints a fresh asset ticket. */
async function attemptStartPayload(ctx: ExamRouteCtx, exam: any, obj: any, pack: ExamItem[], attempt: any) {
  let order: string[] = [];
  try {
    order = attempt.question_order ? JSON.parse(attempt.question_order) : [];
  } catch {}
  if (!Array.isArray(order) || order.length === 0) order = pack.map((q) => q.id);
  const optionOrder = effectiveOptionOrder(pack, parseOptionOrder(attempt.option_order));
  const saved = (await decodeBlob(attempt.answers, attempt.answers_compressed)) ?? {};
  // The answer blob is stored in ORIGINAL index space; the client works in
  // DISPLAY space, so the saved choices travel back permuted.
  const itemById = new Map(pack.map((q) => [q.id, q]));
  const savedAnswers: Record<string, number | string> = {};
  for (const [qid, raw] of Object.entries(saved)) {
    if (typeof raw !== "number" && typeof raw !== "string") continue;
    const item = itemById.get(qid);
    const perm = item ? effectivePerm(item, optionOrder) : undefined;
    savedAnswers[qid] = typeof raw === "number" && perm ? toDisplayIndex(perm, raw) : raw;
  }
  return {
    attempt: attemptPublic(attempt),
    exam: examPublic(exam, null),
    questions: sanitizeForOrder(pack, order, optionOrder),
    savedAnswers,
    /** The permutation the options were shuffled with — the client converts
     *  its chosen display index back to the original one before sending. */
    optionOrder: optionOrder ?? undefined,
    assetBase: `/v1/exams/${exam.id}/assets/`,
    // Ticket outlives the exam deadline + submit grace by an hour, so a
    // resume payload minted seconds before the bell still renders its images.
    assetTicket: await mintExamAssetTicket(ctx.env, exam.id, ctx.session.user.id, Number(attempt.deadline_at) + SUBMIT_GRACE_MS + 3_600_000, attempt.id),
    serverTime: ctx.now(),
  };
}

/* ── Per-question stats (incremental, one batch per graded attempt) ────── */

/**
 * Merge one attempt's item verdicts into exam_question_stats.
 *  - `settleIds`: count these items now (attempts +1, buckets + score_sum).
 *  - `adjust`: written items being re-graded — attempts stays, score_sum
 *    shifts by (new − old).
 * Auto-graded items always settle exactly once (at grading time); written
 * items settle either at grading time (empty answer) or the first time an
 * admin grades them, then only adjust on re-grade. One D1 batch per call.
 */
export async function applyQuestionStats(
  env: ExamEnv,
  examId: string,
  results: ExamVerdictItem[],
  opts: { settleIds?: Set<string>; adjust?: Array<{ id: string; prevScore: number | null; nextScore: number }> },
): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  const settle = opts.settleIds;
  // Aggregate by question first, then ride multi-row upserts: one
  // statement per question sent 100 statements for a 100-question
  // submit (200 students at the bell: 20,000 statements in batches to
  // write 100 counter rows each). Aggregating is also what makes the
  // multi-row form exact — SQLite refuses an upsert that would affect
  // the same row twice in one statement, and a duplicated id in the
  // verdict (dropped at parse time today, but this door does not get
  // to assume it) summed in memory lands the same totals the per-row
  // form wrote. Rows written are unchanged; only statements drop:
  // 14 settle rows x 7 binds under the 100-bind ceiling, so a
  // 100-question submit sends 8 statements, not 100.
  const settled = new Map<string, { attempts: number; correct: number; wrong: number; skipped: number; score: number }>();
  for (const r of results) {
    if (settle && !settle.has(r.id)) continue;
    if (r.pending) continue;
    const isWritten = r.type === "written";
    const row = settled.get(r.id) ?? { attempts: 0, correct: 0, wrong: 0, skipped: 0, score: 0 };
    row.attempts += 1;
    row.correct += isWritten ? 0 : r.correct ? 1 : 0;
    row.wrong += isWritten ? 0 : !r.correct && r.chosen != null ? 1 : 0;
    row.skipped += isWritten ? 0 : r.chosen == null ? 1 : 0;
    row.score += isWritten ? Math.round((r.score ?? 0) * 1000) / 10 : r.correct ? 100 : 0;
    settled.set(r.id, row);
  }
  const settledRows = [...settled.entries()];
  for (let i = 0; i < settledRows.length; i += 14) {
    const chunk = settledRows.slice(i, i + 14);
    stmts.push(
      examDb(env).prepare(
        `INSERT INTO exam_question_stats (exam_id, question_id, attempts, correct, wrong, skipped, score_sum)
         VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")}
         ON CONFLICT(exam_id, question_id) DO UPDATE SET
           attempts = attempts + excluded.attempts, correct = correct + excluded.correct,
           wrong = wrong + excluded.wrong, skipped = skipped + excluded.skipped,
           score_sum = score_sum + excluded.score_sum`
      ).bind(...chunk.flatMap(([id, row]) => [examId, id, row.attempts, row.correct, row.wrong, row.skipped, row.score])),
    );
  }
  // Adjusts fold the same way (32 rows x 3 binds): a bulk re-grade of
  // every written item in a 100-question exam was one statement each.
  const adjusted = new Map<string, number>();
  for (const adj of opts.adjust ?? []) {
    const delta = Math.round((adj.nextScore - (adj.prevScore ?? 0)) * 1000) / 10;
    if (delta === 0) continue;
    adjusted.set(adj.id, (adjusted.get(adj.id) ?? 0) + delta);
  }
  const adjustedRows = [...adjusted.entries()];
  for (let i = 0; i < adjustedRows.length; i += 32) {
    const chunk = adjustedRows.slice(i, i + 32);
    stmts.push(
      examDb(env).prepare(
        `INSERT INTO exam_question_stats (exam_id, question_id, attempts, correct, wrong, skipped, score_sum)
         VALUES ${chunk.map(() => "(?, ?, 0, 0, 0, 0, ?)").join(", ")}
         ON CONFLICT(exam_id, question_id) DO UPDATE SET score_sum = score_sum + excluded.score_sum`
      ).bind(...chunk.flatMap(([id, delta]) => [examId, id, delta])),
    );
  }
  if (stmts.length === 0) return;
  try {
    await examDb(env).batch(stmts);
  } catch (e) {
    console.error("exam stats upsert failed", examId, e);
    return;
  }
  // Incremental suspicious-question check over exactly the questions
  // this grading settled/adjusted (question-flags.ts): one settings
  // read (the instance toggle stops it immediately), one exam read,
  // one aggregate over this pack's exams. Best-effort — a flag check
  // must never fail a submit.
  const touchedIds = [...settled.keys(), ...adjusted.keys()];
  if (touchedIds.length) {
    await checkExamQuestionFlags(env as Env, examId, touchedIds, { now: Date.now() })
      .catch(() => null);
  }
}

/* ── Student routes ────────────────────────────────────────────────────── */

/** Handles session-authed /v1/exams* routes. Returns null when the path is
 *  not an exams route (the caller falls through). */
export async function handleExamRoutes(ctx: ExamRouteCtx): Promise<Response | null> {
  const { request, env, session, url, origin, log, json } = ctx;
  const path = url.pathname;
  if (!pathUnder(path, "/v1/exams")) return null;
  if (!examsAvailable(env)) {
    /* List routes answer 200 with the flag (the hub paints a calm "not
     * configured" state); action routes 503 below. */
    if (request.method === "GET" && path === "/v1/exams") {
      return json({ exams: [], serverTime: ctx.now(), notConfigured: true }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/exams/results") {
      return json({ results: [], serverTime: ctx.now(), notConfigured: true }, 200, origin, log);
    }
    return json({ error: "Exams are not configured on this instance (dedicated EXAMS_DB binding missing)", code: "exams_not_configured" }, 503, origin, log);
  }
  if (!ctx.rateLimitUser(session.user.id, EXAM_RATE_BUCKET)) {
    return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: 60 });
  }
  await ensureExamSchema(env);

  /* GET /v1/exams — every exam visible to this student. Drafts are the
   *  author's workspace (never student-visible) and converted exams have
   *  rejoined the QBank as practice packs; both stay off the list. Closed
   *  exams remain listed so released results stay reviewable.
   *
   *  An exam this student has already sat stays listed even when its cohort
   *  is no longer theirs: moving a student between cohorts does not un-take
   *  their exams, and a sitting that vanishes from the hub reads as a lost
   *  result. The extra row is read-only by construction — /start still gates
   *  on the CURRENT cohort, so it can only be opened, never retaken. */
  if (request.method === "GET" && path === "/v1/exams") {
    // Columns are named, not e.*: the star hauled content_id and the
    // audit stamps into every hub open for fields examPublic never reads.
    const rows = await examDb(env).prepare(
      `SELECT e.id, e.title, e.status, e.language, e.duration_minutes, e.attempts_policy, e.max_attempts,
              e.available_from, e.available_until, e.release_policy, e.show_answers, e.passing_percent,
              e.shuffle_questions, e.shuffle_choices, e.question_count, e.released_at, e.release_at,
              e.folder_id, e.cohort_id, e.created_at, f.name AS folder_name
         FROM exams e LEFT JOIN exam_folders f ON f.id = e.folder_id
        WHERE e.status IN ('active','closed') AND ((COALESCE(NULLIF(trim(e.cohort_id), ''), 'default') = ?
          AND (e.semester_id IS NULL OR trim(e.semester_id) = '' OR e.semester_id = ?))
          OR e.id IN (SELECT exam_id FROM exam_attempts WHERE user_id = ?))
        ORDER BY e.created_at DESC LIMIT 200`
    ).bind(env.COHORT?.trim() || session.user.cohort_id?.trim() || "default", env.SEMESTER?.trim() || "", session.user.id).all<any>();
    const exams = rows.results ?? [];
    let mine: any[] = [];
    if (exams.length > 0) {
      // Only the attempts that decorate THIS list, and only the columns
      // the decoration reads. The old query loaded every attempt the
      // student had ever made — answer and result blobs included — on
      // every hub open, so the cost grew with their whole history instead
      // of with the 200 exams being listed.
      //
      // One bind per listed exam was 201 binds at this route's own
      // 200-exam cap — past D1's 100-bind ceiling, so a cohort with more
      // than 99 visible exams got "too many SQL variables" on hub open,
      // not a slower list. Up to 90 ids the plain IN list is the cheapest
      // form there is; past that the ids ride one JSON bind through
      // json_each (the search index's shape for the same ceiling), so
      // the decoration stays one statement with two binds. Measured on
      // a local D1 at 150 exams and 3 attempts: json_each reads 153
      // rows, re-running the list criteria as a subquery reads 305, and
      // chunked IN lists re-scan the student's attempt history once per
      // chunk. Same attempt rows either way.
      const examIds = exams.map((e) => e.id);
      const attemptRows = examIds.length <= 90
        ? await examDb(env).prepare(
            `SELECT id, exam_id, status, score_percent, correct_count, total_questions, submitted_at, started_at, deadline_at, attempt_number, grading_status
             FROM exam_attempts WHERE user_id = ? AND exam_id IN (${examIds.map(() => "?").join(", ")}) ORDER BY started_at ASC`
          ).bind(session.user.id, ...examIds).all<any>()
        : await examDb(env).prepare(
            `SELECT id, exam_id, status, score_percent, correct_count, total_questions, submitted_at, started_at, deadline_at, attempt_number, grading_status
             FROM exam_attempts WHERE user_id = ? AND exam_id IN (SELECT value FROM json_each(?)) ORDER BY started_at ASC`
          ).bind(session.user.id, JSON.stringify(examIds)).all<any>();
      mine = attemptRows.results ?? [];
    }
    const byExam = new Map<string, any[]>();
    for (const a of mine) {
      const list = byExam.get(a.exam_id) ?? [];
      list.push(a);
      byExam.set(a.exam_id, list);
    }
    const out = exams.map((row) => {
      const mineAttempts = byExam.get(row.id) ?? [];
      const active = mineAttempts.find((a) => a.status === "in_progress") ?? null;
      const scored = mineAttempts
        .filter((a) => (a.status === "submitted" || a.status === "expired") && a.score_percent != null)
        .sort((a, b) => Number(b.score_percent) - Number(a.score_percent));
      const best = scored.length > 0
        ? releaseScopedScore({
            attemptId: scored[0].id,
            scorePercent: Number(scored[0].score_percent),
            correctCount: Number(scored[0].correct_count),
            totalQuestions: Number(scored[0].total_questions),
            submittedAt: Number(scored[0].submitted_at ?? scored[0].started_at),
            passingPercent: row.passing_percent == null ? null : Number(row.passing_percent),
            gradingStatus: scored[0].grading_status ?? "auto",
          }, row.released_at != null)
        : null;
      return examPublic(row, { attempts: mineAttempts.length, active: active ? { id: active.id, deadlineAt: Number(active.deadline_at), startedAt: Number(active.started_at), attemptNumber: Number(active.attempt_number) } : null, best });
    });
    // Only the folders housing these exams (plus their ancestors) travel to
    // the student — the tree is organization, not a syllabus leak.
    const folderIds = new Set(exams.map((e) => e.folder_id).filter(Boolean));
    const examCohorts = [...new Set(exams.map((e) => String(e.cohort_id ?? "").trim() || "default"))];
    const folders: ExamFolderOut[] =
      folderIds.size === 0 ? [] : relevantFolderIds(await loadExamFolders(env, examCohorts), folderIds).map((f) => folderPublic(f));
    return json({ exams: out, folders, serverTime: ctx.now() }, 200, origin, log);
  }

  /* GET /v1/exams/results — every one of my past tries (tracker panel).
   * Explicit attempt columns: a.* carried the answers/results blobs for up
   * to 200 tries into a panel that only shows scores.
   *  in-progress attempts (Continue), submitted/expired tries whose exam
   *  has released (score rows), and tries still awaiting grading. Rows
   *  carry status + the exam's release state so clients can split them. */
  if (request.method === "GET" && path === "/v1/exams/results") {
    const rows = await examDb(env).prepare(
      `SELECT a.id, a.exam_id, a.status, a.score_percent, a.correct_count, a.total_questions,
              a.submitted_at, a.started_at, a.deadline_at, a.time_spent_ms, a.auto_submitted,
              a.attempt_number, a.grading_status,
              e.title AS exam_title, e.passing_percent AS exam_passing, e.released_at AS exam_released, e.show_answers AS exam_show_answers
       FROM exam_attempts a JOIN exams e ON e.id = a.exam_id
       WHERE a.user_id = ? AND a.status != 'abandoned' AND e.status != 'draft' AND e.status != 'converted'
       ORDER BY COALESCE(a.submitted_at, a.started_at) DESC LIMIT 200`
    ).bind(session.user.id).all<any>();
    const results = (rows.results ?? []).map((r) => releaseScopedScore({
      attemptId: r.id,
      examId: r.exam_id,
      title: r.exam_title,
      scorePercent: r.score_percent == null ? null : Number(r.score_percent),
      correctCount: r.correct_count == null ? null : Number(r.correct_count),
      totalQuestions: r.total_questions == null ? null : Number(r.total_questions),
      passingPercent: r.exam_passing == null ? null : Number(r.exam_passing),
      showAnswers: r.exam_show_answers,
      submittedAt: r.submitted_at == null ? null : Number(r.submitted_at),
      startedAt: r.started_at == null ? null : Number(r.started_at),
      deadlineAt: r.deadline_at == null ? null : Number(r.deadline_at),
      timeSpentMs: r.time_spent_ms == null ? null : Number(r.time_spent_ms),
      autoSubmitted: !!Number(r.auto_submitted),
      attemptNumber: Number(r.attempt_number),
      gradingStatus: r.grading_status ?? "auto",
      status: r.status as "in_progress" | "submitted" | "expired",
      examReleased: !!Number(r.exam_released),
    }, !!Number(r.exam_released)));
    return json({ results, serverTime: ctx.now() }, 200, origin, log);
  }

  /* POST /v1/exams/:id/start — begin (or resume) an attempt. */
  const startMatch = path.match(/^\/v1\/exams\/([^/]+)\/start$/);
  if (request.method === "POST" && startMatch) {
    const exam = await getExam(ctx, startMatch[1]);
    if (!exam || !hasExamCohortAccess(exam, session.user, env.COHORT, env.SEMESTER)) return json({ error: "Exam not found" }, 404, origin, log);
    const t = ctx.now();
    const loaded = await loadExamPack(ctx, exam);
    if (!loaded) return json({ error: "The exam pack is unavailable or invalid" }, 503, origin, log);
    const { pack, obj } = loaded;

    // RESUME first: closing the exam (or the window) must never strand an
    // attempt that is already in flight — the deadline still governs it, and
    // the sweep grades whatever was autosaved when it passes.
    const startState = await readExamStartState(examDb(env), exam.id, session.user.id);
    const active = startState.active;
    let priorCount = startState.priorCount;
    if (active) {
      // A stale in-progress attempt past its deadline is graded by the sweep;
      // starting again must not strand it.
      if (Number(active.deadline_at) + SUBMIT_GRACE_MS < t) {
        await finalizeAttemptFromProgress(ctx, exam, active, true);
        // The folded count predates the finalize; on this rare path the
        // cap below still decides on a count read after it settled, as
        // the separate count query used to.
        priorCount = Number((await examDb(env).prepare(
          "SELECT COUNT(*) AS n FROM exam_attempts WHERE exam_id = ? AND user_id = ? AND status != 'abandoned'"
        ).bind(exam.id, session.user.id).first<any>())?.n ?? 0);
      } else {
        return json(await attemptStartPayload(ctx, exam, obj, pack, active), 200, origin, log);
      }
    }

    // Only NEW attempts are gated on the exam's state and window. A
    // released exam accepts none either: the answer key is out, so a
    // fresh sitting (a retake, a late start after a manual release, a
    // window an edit extended past the release) would be sat with it.
    // Resuming an attempt started before the release stays allowed
    // above — that student is already mid-paper.
    if (exam.status !== "active" || exam.released_at != null) return json({ error: "This exam is not accepting attempts", code: "exam_closed" }, 403, origin, log);
    if (exam.available_from != null && t < Number(exam.available_from)) return json({ error: "This exam has not opened yet", code: "exam_not_open" }, 403, origin, log);
    if (exam.available_until != null && t > Number(exam.available_until)) return json({ error: "This exam window has closed", code: "exam_window_closed" }, 403, origin, log);

    if (exam.attempts_policy === "single" && priorCount > 0) {
      return json({ error: "This exam allows only one attempt", code: "single_attempt_used" }, 403, origin, log);
    }
    const maxAttempts = exam.max_attempts == null ? null : Number(exam.max_attempts);
    if (exam.attempts_policy === "multiple" && maxAttempts != null && priorCount >= maxAttempts) {
      return json({ error: "You have used all attempts for this exam", code: "attempts_exhausted", attemptsUsed: priorCount, maxAttempts }, 403, origin, log);
    }

    const attemptId = ctx.id();
    const deadline = t + Number(exam.duration_minutes) * 60_000;
    const order = Number(exam.shuffle_questions) === 1 ? seededOrder(pack.map((q) => q.id), attemptId) : pack.map((q) => q.id);
    // Answer choices are shuffled per attempt as well — the permutation is
    // frozen on the attempt row so a resume reproduces the exact option
    // order the student started with.
    const optionOrder = Number(exam.shuffle_choices) === 1 ? buildOptionOrder(pack, attemptId) : null;
    // The one-in-progress-per-student index is what actually stops a duplicate
    // attempt, and it has to stay: the SELECT above cannot. Two starts that
    // interleave (a double-tap on Start, the client retrying a slow request,
    // two tabs) both see no active attempt, and the loser's INSERT raises a
    // UNIQUE constraint. That used to escape to the top-level handler and come
    // back as "Internal server error" — an error screen for a student whose
    // attempt is in fact running, with the clock going. The constraint is the
    // right answer, so catch it and hand the loser the same resume payload the
    // winner got; anything else still throws.
    //
    // The INSERT itself is guarded, because the index alone does not hold the
    // attempt cap: a start that read "no prior attempts" and then stalled
    // while another attempt started AND submitted landed a second attempt
    // against a spent single-attempt policy (and, the same shape, past a
    // close/convert/window-end that landed in the gap). The exam's live
    // status, release state, window, cohort/semester scope and the cap
    // are therefore re-decided inside the one statement that writes, and
    // attempt_number is counted there too — an admin moving the exam
    // to a sibling semester in the gap must not let this start land.
    const attemptCap = exam.attempts_policy === "single" ? 1 : maxAttempts;
    const scopeCohort = env.COHORT?.trim() || session.user.cohort_id?.trim() || "default";
    const scopeSemester = env.SEMESTER?.trim() || "";
    let attemptNumber = priorCount + 1;
    try {
      const inserted = await examDb(env).prepare(
        `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, question_order, option_order, answer_key)
         SELECT ?, e.id, ?,
           (SELECT COUNT(*) FROM exam_attempts WHERE exam_id = e.id AND user_id = ? AND status != 'abandoned') + 1,
           'in_progress', ?, ?, ?, ?, ?
         FROM exams e
         WHERE e.id = ? AND e.status = 'active' AND e.released_at IS NULL
           AND COALESCE(NULLIF(trim(e.cohort_id), ''), 'default') = ?
           AND (e.semester_id IS NULL OR trim(e.semester_id) = '' OR e.semester_id = ?)
           AND (e.available_from IS NULL OR e.available_from <= ?)
           AND (e.available_until IS NULL OR e.available_until >= ?)
           AND (? IS NULL OR (SELECT COUNT(*) FROM exam_attempts WHERE exam_id = e.id AND user_id = ? AND status != 'abandoned') < ?)
         RETURNING attempt_number`
      ).bind(
        attemptId, session.user.id, session.user.id,
        t, deadline, JSON.stringify(order), optionOrder ? JSON.stringify(optionOrder) : null, pinnedAnswerKey(pack),
        exam.id, scopeCohort, scopeSemester, t, t, attemptCap, session.user.id, attemptCap,
      ).first<any>();
      if (!inserted) {
        // The guard refused: the world changed between the checks above and
        // this write. Answer with whichever refusal is now true — a running
        // attempt to resume, else the precise 403.
        const racedState = await readExamStartState(examDb(env), exam.id, session.user.id);
        if (racedState.active) return json(await attemptStartPayload(ctx, exam, obj, pack, racedState.active), 200, origin, log);
        const fresh = await getExam(ctx, exam.id);
        // Moved out of this student's cohort/semester in the gap: the
        // same 404 a fresh start would now get, never a 403 that
        // confirms where it went.
        if (!fresh || !hasExamCohortAccess(fresh, session.user, env.COHORT, env.SEMESTER)) {
          return json({ error: "Exam not found" }, 404, origin, log);
        }
        const nowCount = racedState.priorCount;
        if (fresh?.attempts_policy === "single" && nowCount > 0) {
          return json({ error: "This exam allows only one attempt", code: "single_attempt_used" }, 403, origin, log);
        }
        const freshMax = fresh?.max_attempts == null ? null : Number(fresh.max_attempts);
        if (fresh?.attempts_policy === "multiple" && freshMax != null && nowCount >= freshMax) {
          return json({ error: "You have used all attempts for this exam", code: "attempts_exhausted", attemptsUsed: nowCount, maxAttempts: freshMax }, 403, origin, log);
        }
        if (fresh && fresh.available_from != null && t < Number(fresh.available_from)) {
          return json({ error: "This exam has not opened yet", code: "exam_not_open" }, 403, origin, log);
        }
        if (fresh && fresh.available_until != null && t > Number(fresh.available_until)) {
          return json({ error: "This exam window has closed", code: "exam_window_closed" }, 403, origin, log);
        }
        return json({ error: "This exam is not accepting attempts", code: "exam_closed" }, 403, origin, log);
      }
      attemptNumber = Number(inserted.attempt_number ?? attemptNumber);
    } catch (error: any) {
      if (/UNIQUE constraint failed/i.test(String(error?.message ?? ""))) {
        const raced = await examDb(env).prepare(
          "SELECT * FROM exam_attempts WHERE exam_id = ? AND user_id = ? AND status = 'in_progress' ORDER BY started_at DESC LIMIT 1"
        ).bind(exam.id, session.user.id).first<any>();
        if (raced) {
          // The attempt this request was about to create was never written, so
          // there is nothing to audit — the winner already logged the start.
          return json(await attemptStartPayload(ctx, exam, obj, pack, raced), 200, origin, log);
        }
      }
      throw error;
    }
    await ctx.auditLog(ctx.env, session.user.id, "exam_attempt_start", exam.id, { attemptId, attemptNumber }, log);
    // The response row is built from the values just written — a hall-full of
    // simultaneous starts must not also pay one re-SELECT (or an exams-row
    // UPDATE) each on the database.
    const attempt = {
      id: attemptId, exam_id: exam.id, user_id: session.user.id, attempt_number: attemptNumber,
      status: "in_progress", started_at: t, deadline_at: deadline, question_order: JSON.stringify(order),
      option_order: optionOrder ? JSON.stringify(optionOrder) : null, answer_key: pinnedAnswerKey(pack),
      answers: null, answers_compressed: null, question_results: null, question_results_compressed: null,
      score_percent: null, correct_count: null, total_questions: null, time_spent_ms: null,
      submitted_at: null, auto_submitted: 0, grading_status: "auto", graded_at: null, graded_by: null,
    };
    return json(await attemptStartPayload(ctx, exam, obj, pack, attempt), 201, origin, log);
  }

  /* GET /v1/exams/:id/attempts/:attemptId — resume state after a reload.
   *
   * This is the only route that hands the LIVE pack to a student, so the
   * attempt id stops working the moment the ATTEMPT does: the two guards below
   * close it for a submitted attempt and for one past its deadline. After the
   * bell the release-gated result route is the read path.
   *
   * The cohort is deliberately NOT re-checked here. Moving a student's cohort
   * is an admin action, and the attempt they already started stays theirs to
   * read, autosave and hand in; only /start refuses a NEW attempt in the new
   * cohort. Punishing the student for the admin's change is the worse failure,
   * and pulling a running paper's questions out from under them is worse
   * still. src/__tests__/exam-cohort-attempt.test.ts pins this ("cohort
   * changes preserve attempt ownership") — do not "fix" it by adding a cohort
   * gate here without changing that test and the decision behind it. */
  const attemptMatch = path.match(/^\/v1\/exams\/([^/]+)\/attempts\/([^/]+)$/);
  if (request.method === "GET" && attemptMatch && !path.endsWith("/result")) {
    const { exam, attempt } = await readExamAttempt(examDb(env), attemptMatch[1], attemptMatch[2], session.user.id);
    // One refusal for a missing exam and a foreign/missing attempt:
    // distinguishing them confirms a sibling semester's exam exists to
    // a student who holds no attempt on it.
    if (!exam || !attempt) return json({ error: "Attempt not found" }, 404, origin, log);
    if (attempt.status !== "in_progress") {
      return json({ error: "This attempt is already submitted", code: "not_in_progress" }, 409, origin, log);
    }
    if (ctx.now() > Number(attempt.deadline_at) + SUBMIT_GRACE_MS) {
      // Same rule /start applies to a stale in-progress attempt: grade what was
      // autosaved instead of serving a pack the student can no longer answer.
      await finalizeAttemptFromProgress(ctx, exam, attempt, true);
      return json({ error: "The attempt deadline has passed — your saved answers were submitted", code: "deadline_passed" }, 410, origin, log);
    }
    const loaded = await loadExamPack(ctx, exam);
    if (!loaded) return json({ error: "The exam pack is unavailable" }, 503, origin, log);
    return json(await attemptStartPayload(ctx, exam, loaded.obj, loaded.pack, attempt), 200, origin, log);
  }

  /* PUT /v1/exams/:id/attempts/:attemptId/progress — autosave answers.
   *  HOT PATH: one conditional UPDATE, no preceding read. Ownership, status
   *  and the deadline all live in the WHERE clause; only when zero rows
   *  matched does the handler fall back to a read to produce the precise
   *  error (404 / 409 / 410). A 200-student hall autosaving every 20 s costs
   *  exactly one write row per save. */
  const progressMatch = path.match(/^\/v1\/exams\/([^/]+)\/attempts\/([^/]+)\/progress$/);
  if (request.method === "PUT" && progressMatch) {
    const body = await ctx.readJson(request).catch(bodyFallback(null));
    if (!body || typeof body !== "object") return json({ error: "Malformed request body" }, 400, origin, log);
    // Answers are {questionId: chosenIndex | writtenText}. Bind-typed
    // defensively — a bad payload must never reach the grading path.
    const answers = normalizeAnswerMap(body.answers);
    const blob = await encodeBlob(answers);
    // The identical-blob guard: a resend of what is already stored
    // (a second tab, a retry, a force-save racing the periodic one)
    // used to rewrite the row and bill a write for changing nothing.
    // Measured: identical UPDATE 1 row_written, guarded 0. The client
    // already skips unchanged payloads; this is the server half, so
    // no client can burn the write budget re-saving the same paper.
    const saved = await examDb(env).prepare(
      `UPDATE exam_attempts SET answers = ?, answers_compressed = ?
       WHERE id = ? AND user_id = ? AND exam_id = ? AND status = 'in_progress' AND deadline_at + ? >= ?
         AND (answers IS NOT ? OR answers_compressed IS NOT ?)`
    ).bind(blob.data, blob.compressed, progressMatch[2], session.user.id, progressMatch[1], SUBMIT_GRACE_MS, ctx.now(), blob.data, blob.compressed).run<any>();
    if (Number((saved as any)?.meta?.changes ?? 0) === 1) {
      return json({ ok: true, savedAt: ctx.now() }, 200, origin, log);
    }
    // Nothing matched — read the attempt back to say precisely why.
    // One folded statement: the identical-resend answer below is a
    // success a retrying client can hit repeatedly, not just an error.
    const { exam, attempt } = await readExamAttempt(examDb(env), progressMatch[1], progressMatch[2], session.user.id);
    if (!attempt) return json({ error: "Attempt not found" }, 404, origin, log);
    if (!exam) return json({ error: "Attempt not found" }, 404, origin, log);
    if (attempt.status !== "in_progress") return json({ error: "Attempt is no longer in progress", code: "not_in_progress" }, 409, origin, log);
    if (ctx.now() > Number(attempt.deadline_at) + SUBMIT_GRACE_MS) {
      return json({ error: "Attempt deadline has passed", code: "deadline_passed" }, 410, origin, log);
    }
    // In progress, inside the deadline, and the update matched
    // nothing: the stored blob already IS this payload. That is a
    // successful autosave that cost no write.
    return json({ ok: true, savedAt: ctx.now() }, 200, origin, log);
  }

  /* POST /v1/exams/:id/attempts/:attemptId/submit — final submit + grading. */
  const submitMatch = path.match(/^\/v1\/exams\/([^/]+)\/attempts\/([^/]+)\/submit$/);
  if (request.method === "POST" && submitMatch) {
    /* An absent body is a deliberate "submit what you have" — the client sends
     * one when the last autosave is the final answer. A body that is present
     * and unparseable is NOT that: treating it as empty grades the autosave
     * and closes the attempt, so a truncated final payload would cost the
     * student their last answers and still answer 200. Refuse it and leave the
     * attempt open so the client can retry. */
    // Bounded like every other body in the worker (readJson's 1 MB): this
    // route used to buffer whatever the client sent — up to the platform
    // request limit — and JSON.parse it, at 240 calls a minute per user.
    // An oversized submit is refused with the attempt left open, exactly
    // like a malformed one: the autosave is still the student's paper.
    let rawBody: string;
    try {
      rawBody = await requestBodyText(request, 1_000_000);
    } catch (error) {
      const tooLarge = error instanceof Error && /too large/i.test(error.message);
      return json(
        { error: tooLarge ? "Submit body is too large" : "Malformed request body" },
        tooLarge ? 413 : 400,
        origin,
        log,
      );
    }
    let body: any = {};
    if (rawBody.trim()) {
      try {
        // safeParseJSON, not bare JSON.parse: a repeated or
        // case-variant field here graded the last spelling and closed
        // the attempt on it.
        body = safeParseJSON(rawBody);
      } catch (error) {
        return json(
          { error: error instanceof Error && /^(Duplicate JSON key|JSON key |JSON is too deeply)/.test(error.message) ? error.message : "Malformed request body" },
          400, origin, log,
        );
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "Malformed request body" }, 400, origin, log);
      }
    }
    const { exam, attempt } = await readExamAttempt(examDb(env), submitMatch[1], submitMatch[2], session.user.id);
    if (!exam) return json({ error: "Attempt not found" }, 404, origin, log);
    if (!attempt) return json({ error: "Attempt not found" }, 404, origin, log);
    if (attempt.status === "submitted" || attempt.status === "expired") {
      // Idempotent re-submit: return the current verdict (score only if released).
      const released = exam?.released_at != null;
      return json({ ok: true, attempt: attemptPublicScoped(attempt, released), released }, 200, origin, log);
    }
    if (attempt.status !== "in_progress") return json({ error: "Attempt is not submittable", code: "not_in_progress" }, 409, origin, log);
    const late = ctx.now() > Number(attempt.deadline_at) + SUBMIT_GRACE_MS;
    if (late) {
      await finalizeAttemptFromProgress(ctx, exam, attempt, true);
      return json({ error: "Attempt deadline has passed — your last saved answers were submitted", code: "deadline_passed" }, 410, origin, log);
    }
    // Explicit submit answers win; anything missing falls back to autosaved.
    const incoming = normalizeAnswerMap((body as any)?.answers);
    const saved = (await decodeBlob(attempt.answers, attempt.answers_compressed)) ?? {};
    const merged = { ...saved, ...incoming };
    const verdict = await gradeAndStore(ctx, attempt, merged, false);
    // The exam row above predates grading: an immediate exam whose last
    // attempt this was flipped inside gradeAndStore, and the response must
    // say so instead of reporting the stale unreleased snapshot.
    const released = verdict.released;
    await ctx.auditLog(ctx.env, session.user.id, "exam_attempt_submit", attempt.exam_id, { attemptId: attempt.id, scorePercent: verdict.scorePercent, auto: false, gradingStatus: verdict.writtenPending > 0 ? "pending" : "auto" }, log);
    return json({
      ok: true,
      attempt: attemptPublicScoped(verdict.row, released),
      released,
      ...(released
        ? { scorePercent: verdict.scorePercent, correctCount: verdict.points, totalQuestions: verdict.total }
        : {}),
    }, 200, origin, log);
  }

  /* GET /v1/exams/:id/attempts/:attemptId/result — released verdict. */
  const resultMatch = path.match(/^\/v1\/exams\/([^/]+)\/attempts\/([^/]+)\/result$/);
  if (request.method === "GET" && resultMatch) {
    const { exam, attempt } = await readExamAttempt(examDb(env), resultMatch[1], resultMatch[2], session.user.id);
    // Same uniform refusal as resume: no exam-existence oracle for a
    // student holding no attempt on it.
    if (!exam || !attempt) return json({ error: "Attempt not found" }, 404, origin, log);
    if (attempt.status === "in_progress") return json({ error: "Attempt is still in progress", code: "in_progress" }, 409, origin, log);
    const gradingStatus = attempt.grading_status ?? "auto";
    const released = exam.released_at != null;
    const base = {
      attempt: attemptPublicScoped(attempt, released),
      exam: examPublic(exam, null),
      released,
      serverTime: ctx.now(),
    };
    if (!released) return json({ ...base, resultsPending: true }, 200, origin, log);
    const results = (await decodeBlob(attempt.question_results, attempt.question_results_compressed)) ?? [];
    const out: any = {
      ...base,
      scorePercent: attempt.score_percent == null ? null : Number(attempt.score_percent),
      correctCount: attempt.correct_count == null ? null : Number(attempt.correct_count),
      totalQuestions: attempt.total_questions == null ? null : Number(attempt.total_questions),
      passingPercent: exam.passing_percent == null ? null : Number(exam.passing_percent),
      passed: exam.passing_percent == null ? null : (attempt.score_percent ?? 0) >= Number(exam.passing_percent),
      gradingStatus,
      // Provisional while written answers await the teacher's grade.
      ...(gradingStatus === "pending" ? { gradingPending: true } : {}),
    };
    if (exam.show_answers === "full") {
      const loaded = await loadExamPack(ctx, exam);
      if (loaded) {
        const verdictById = new Map<string, any>((results as any[]).map((r) => [r.id, r]));
        // The review shows the options in the order the student SAW them:
        // the verdict stores ORIGINAL index space, so both the option list
        // and the two indexes travel back through the permutation.
        const optionOrder = effectiveOptionOrder(loaded.pack, parseOptionOrder(attempt.option_order));
        out.questions = loaded.pack.map((item) => {
          const v = verdictById.get(item.id);
          const perm = effectivePerm(item, optionOrder);
          const chosenRaw = v?.chosen ?? null;
          const common = {
            id: item.id,
            type: item.type,
            question: item.question,
            ...(item.images != null ? { images: item.images } : {}),
            ...(item.exhibits != null ? { exhibits: item.exhibits } : {}),
            ...(item.passage ? { passage: item.passage } : {}),
            ...(item.emq ? { emq: item.emq } : {}),
            chosen: typeof chosenRaw === "number" && perm ? toDisplayIndex(perm, chosenRaw) : chosenRaw,
            correct: v?.correct ?? null,
            score: v?.score ?? null,
            feedback: v?.feedback ?? null,
          };
          if (item.type === "written") {
            // After release the written item shows the model answer + rubric
            // (the student's own answer is `chosen`) — the key is out anyway.
            return {
              ...common,
              ...(v?.pending != null ? { pending: !!v.pending } : {}),
              ...(item.modelAnswer ? { modelAnswer: item.modelAnswer } : {}),
              ...(item.rubric ? { rubric: item.rubric } : {}),
              ...(item.wordLimit != null ? { wordLimit: item.wordLimit } : {}),
            };
          }
          return {
            ...common,
            options: displayOptions(item, optionOrder),
            answer: toDisplayIndex(perm, Number(item.correct)),
            explanation: typeof item.explanation === "string" ? item.explanation : "",
            ...(item.explanationImages != null ? { explanationImages: item.explanationImages } : {}),
          };
        });
      }
      out.assetBase = `/v1/exams/${exam.id}/assets/`;
      out.assetTicket = await mintExamAssetTicket(ctx.env, exam.id, session.user.id, ctx.now() + EXAM_ASSET_TICKET_MS, attempt.id);
    }
    return json(out, 200, origin, log);
  }

  return json({ error: "Not found" }, 404, origin, log);
}

/* ── Grading core (shared by submit + sweep) ───────────────────────────── */

async function gradeAndStore(
  ctx: ExamRouteCtx,
  attempt: any,
  answers: Record<string, number | string>,
  auto: boolean,
): Promise<{ scorePercent: number; points: number; total: number; writtenPending: number; row: any; released: boolean }> {
  const exam = await getExam(ctx, attempt.exam_id);
  const loaded = exam ? await loadExamPack(ctx, exam) : null;
  const pack = loaded?.pack ?? [];
  // The paper the student actually sat: the key frozen at start wins over the
  // live pack, so an edit made while the attempt was running cannot re-grade it
  // and cannot shrink its total. A pack that vanished or broke after attempts
  // started still grades as 0 rather than stranding the attempt forever.
  const pinned = parsePinnedAnswerKey(attempt.answer_key);
  const verdict = gradeAttempt(pinned ?? pack, answers);
  const gradingStatus = verdict.writtenPending > 0 ? "pending" : "auto";
  const t = ctx.now();
  const answersBlob = await encodeBlob(answers);
  const resultsBlob = await encodeBlob(verdict.results);
  const upd = await examDb(ctx.env).prepare(
    `UPDATE exam_attempts SET status = ?, submitted_at = ?, time_spent_ms = ?, answers = ?, answers_compressed = ?,
     question_results = ?, question_results_compressed = ?, score_percent = ?, correct_count = ?, total_questions = ?, auto_submitted = ?, grading_status = ?
     WHERE id = ? AND status = 'in_progress'`
  ).bind(
    auto ? "expired" : "submitted",
    t,
    Math.max(0, t - Number(attempt.started_at)),
    answersBlob.data, answersBlob.compressed,
    resultsBlob.data, resultsBlob.compressed,
    verdict.scorePercent, Math.round(verdict.points * 100) / 100, verdict.total,
    auto ? 1 : 0,
    gradingStatus,
    attempt.id,
  ).run<any>();
  // The status guard lost a race: a concurrent submit (or the sweep) settled
  // this attempt first — its row stands, and analytics/release are already
  // handled by the winner. Return the stored row; settle nothing here.
  if (Number((upd as any)?.meta?.changes ?? 0) === 0) {
    const stored = await examDb(ctx.env).prepare("SELECT * FROM exam_attempts WHERE id = ?").bind(attempt.id).first<any>();
    const row = stored ?? attempt;
    return {
      scorePercent: row.score_percent == null ? 0 : Number(row.score_percent),
      points: row.correct_count == null ? 0 : Number(row.correct_count),
      total: row.total_questions == null ? 0 : Number(row.total_questions),
      writtenPending: (row.grading_status ?? "auto") === "pending" ? 1 : 0,
      row,
      released: exam?.released_at != null,
    };
  }
  // Incremental analytics: every settled (non-pending) item counts now; the
  // written items still pending settle when an admin grades them.
  await applyQuestionStats(ctx.env, attempt.exam_id, verdict.results, {});
  // The response row is exactly what the UPDATE just persisted — no re-read.
  const row = {
    ...attempt,
    status: auto ? "expired" : "submitted",
    submitted_at: t,
    time_spent_ms: Math.max(0, t - Number(attempt.started_at)),
    score_percent: verdict.scorePercent,
    correct_count: Math.round(verdict.points * 100) / 100,
    total_questions: verdict.total,
    auto_submitted: auto ? 1 : 0,
    grading_status: gradingStatus,
  };
  // Immediate-release policy: results open when the sitting is fully
  // graded — this submit may be the last attempt to settle, or a classmate
  // may still be writing / awaiting a written grade, in which case the
  // flip waits for whoever settles last (submit, sweep, admin grade).
  const flipped = await maybeReleaseImmediateExam(ctx, exam);
  return { ...verdict, row, released: exam?.released_at != null || flipped };
}

/** Grade an in-progress attempt from its last autosaved answers (deadline
 *  passed with no explicit submit). */
async function finalizeAttemptFromProgress(ctx: ExamRouteCtx, exam: any, attempt: any, _auto: boolean): Promise<void> {
  if (!attempt || attempt.status !== "in_progress") return;
  void exam;
  const saved = (await decodeBlob(attempt.answers, attempt.answers_compressed)) ?? {};
  await gradeAndStore(ctx, attempt, saved, true);
}

/** Synthetic route context for the cron sweep paths (no live request). */
function cronCtx(env: ExamEnv): ExamRouteCtx {
  return {
    env, session: { user: { id: "system", role: "admin" }, sessionId: "cron" },
    request: new Request("https://cron.invalid/"), url: new URL("https://cron.invalid/"),
    origin: "", log: { requestId: "cron" }, isAdmin: true,
    json: () => new Response(), readJson: async () => ({}),
    r2Get: async (_e, key) => {
      if (!_e.CONTENT) return null;
      const obj = await _e.CONTENT.get(key);
      return obj ? await obj.text() : null;
    },
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => crypto.randomUUID(),
    now: () => Date.now(),
    rateLimitUser: () => true,
  };
}

/** Cron: flip every exam whose scheduled release instant passed. Manual
 *  release (admin button) and the immediate policy both win if they fired
 *  first — released_at IS NULL guards the double flip. The same pass keeps
 *  the window-derived status honest: a draft whose open instant arrived
 *  goes live, and an active exam whose close instant passed stops showing
 *  as open (its start gate already rejects late attempts — this only makes
 *  the admin/student labels tell the truth). */
async function sweepScheduledReleases(env: ExamEnv): Promise<void> {
  if (!env?.DB) return;
  try {
    const t = Date.now();
    const db = examDb(env);
    // One UPDATE for both flips: until>from is validated at create/PATCH,
    // so the two arms can never fight over the same row in one pass. A
    // draft whose window is live (or still open) goes live; a draft whose
    // whole window already passed stays draft — the sweep must never
    // resurrect an exam the admin deliberately parked. The boundary is
    // unchanged: available_until == t neither opens nor closes.
    // RETURNING names exactly the exams this pass flipped, so the closed
    // ones' pending announcements can be dropped like a manual close
    // drops its own — otherwise an exam that opened and closed while
    // PUSH_CRON was off (or inside one fan-out interval) is announced
    // after it already closed. The drop is one core-DB statement for the
    // whole batch, and only when something actually closed.
    const flipped = await db.prepare(
      `UPDATE exams SET status = CASE status WHEN 'draft' THEN 'active' ELSE 'closed' END, updated_at = ?
       WHERE (status = 'draft' AND available_from IS NOT NULL AND available_from <= ? AND (available_until IS NULL OR available_until > ?))
          OR (status = 'active' AND available_until IS NOT NULL AND available_until < ?)
       RETURNING id, status`
    ).bind(t, t, t, t).all<any>();
    const flippedRows = flipped.results ?? [];
    const closedIds = flippedRows.filter((row: any) => row.status === "closed").map((row: any) => String(row.id));
    const openedCount = flippedRows.length - closedIds.length;
    if (closedIds.length > 0) await dropExamsPublished(env, closedIds);
    if (flippedRows.length > 0) {
      console.log(`exam window sweep: opened ${openedCount}, closed ${closedIds.length}`);
    }
    const rows = await db.prepare(
      `SELECT * FROM exams
       WHERE release_at IS NOT NULL AND release_at <= ? AND released_at IS NULL
         AND release_policy = 'manual' AND status != 'converted'
       ORDER BY release_at ASC
       LIMIT 20`
    ).bind(t).all<any>();
    for (const exam of rows.results ?? []) {
      try {
        await releaseExamInternal(cronCtx(env), exam);
      } catch (e) {
        console.error("exam scheduled release failed", exam.id, e);
      }
    }
    // Immediate exams whose window ended (or that an admin closed) with
    // every attempt already settled have no submit/grade left to flip
    // them — this pass is that trigger. The settled/window guard rides
    // the flip statement itself, so an attempt still in progress or a
    // window an admin just extended refuses here and flips on whichever
    // settle/close comes last instead.
    const immediate = await db.prepare(
      `SELECT * FROM exams
       WHERE release_policy = 'immediate' AND released_at IS NULL AND status != 'converted'
         AND (status = 'closed' OR (status = 'active' AND available_until IS NOT NULL AND available_until < ?))
       ORDER BY updated_at ASC
       LIMIT 20`
    ).bind(t).all<any>();
    for (const exam of immediate.results ?? []) {
      try {
        await maybeReleaseImmediateExam(cronCtx(env), exam);
      } catch (e) {
        console.error("exam immediate release failed", exam.id, e);
      }
    }
  } catch (e) {
    console.error("exam release sweep failed", e);
  }
}

/** Cron sweep: (1) release exams whose schedule arrived, (2) grade every
 *  in_progress attempt whose deadline+grace passed. Bounded to one pass of
 *  100 attempts per invocation. Silently skips when EXAMS_DB is not bound. */
export async function sweepExpiredExamAttempts(env: ExamEnv): Promise<void> {
  if (!env?.DB || !examsAvailable(env)) return;
  await ensureExamSchema(env);
  await sweepScheduledReleases(env);
  try {
    const rows = await examDb(env).prepare(
      "SELECT * FROM exam_attempts WHERE status = 'in_progress' AND deadline_at < ? ORDER BY deadline_at ASC LIMIT 100"
    ).bind(Date.now() - SUBMIT_GRACE_MS).all<any>();
    for (const attempt of rows.results ?? []) {
      try {
        const saved = (await decodeBlob(attempt.answers, attempt.answers_compressed)) ?? {};
        await gradeAndStore(cronCtx(env), attempt, saved, true);
      } catch (e) {
        console.error("exam sweep failed for attempt", attempt.id, e);
      }
    }
  } catch (e) {
    console.error("exam sweep failed", e);
  }
}

/* ── CSV export (server-side, bearer-authed) ───────────────────────────── */

/** RFC-4180 cell escaping: quote everything, double the quotes. A string
 *  cell whose first non-blank character is =, +, -, @, | or % is prefixed
 *  with an apostrophe: written answers and display names are
 *  student-controlled text landing in an admin's spreadsheet, where a
 *  leading one of those can be read as a formula, not text (spreadsheet
 *  formula safety). The blank run is every whitespace character (\s), not
 *  just space/tab: CR/LF (which the newline normalisation above turns into
 *  a clean line break in front of the starter), vertical tab, form feed,
 *  NBSP and a BOM are all trimmed by some spreadsheet reader before it
 *  decides a cell is a formula. Real numbers stay numeric. */
export function csvEscape(value: unknown): string {
  const text = String(value ?? "").replaceAll('"', '""').replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const formula = typeof value === "string" && /^\s*[=+\-@|%]/.test(text);
  return `"${formula ? "'" : ""}${text}"`;
}

function csvRow(cells: unknown[]): string {
  return cells.map(csvEscape).join(",");
}

export function csvResponse(origin: string, log: ExamLogger, filename: string, body: string, nowMs: number): Response {
  // BOM keeps Excel happy with UTF-8 (student names are often non-ASCII).
  const text = `\uFEFF${body}`;
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
      ...(origin ? { "access-control-allow-origin": origin } : {}),
      "x-request-id": log.requestId,
      "x-generated-at": String(nowMs),
    },
  });
}

/** ISO timestamp or empty — CSV-friendly. */
function iso(ts: number | null | undefined): string {
  return ts != null && Number.isFinite(ts) ? new Date(ts).toISOString() : "";
}

/** GET /v1/admin/exams/gradebook.csv — one row per student × exam: attempts,
 *  best score, pass state, grading state. Built from one grouped SQL pass on
 *  the exams DB (no attempt blobs are read); usernames/emails resolve from
 *  the core users table via one chunked IN() round-trip per 40 students. */
async function gradebookCsv(ctx: ExamRouteCtx): Promise<Response> {
  const db = examDb(ctx.env);
  const [aggRows, examRows] = await Promise.all([
    db.prepare(
      `SELECT exam_id, user_id,
              COUNT(*) AS attempts,
              MAX(score_percent) AS best_score,
              MIN(started_at) AS first_attempt_at,
              MAX(COALESCE(submitted_at, started_at)) AS last_activity_at,
              SUM(CASE WHEN grading_status = 'pending' THEN 1 ELSE 0 END) AS pending_count
       FROM exam_attempts
       WHERE status IN ('submitted','expired')
       GROUP BY exam_id, user_id
       LIMIT 10000`
    ).all<any>(),
    ctx.actorPairs !== undefined && ctx.actorPairs !== null
      ? (() => { const scope = examPairPredicate(ctx.actorPairs, "exams"); return db.prepare(`SELECT id, title, status, passing_percent, released_at, release_at, created_at FROM exams WHERE 1 = 1${scope.clause} LIMIT 2000`).bind(...scope.params).all<any>(); })()
      : ctx.actorBatches
        ? db.prepare(`SELECT id, title, status, passing_percent, released_at, release_at, created_at FROM exams WHERE cohort_id IN (${ctx.actorBatches.map(() => "?").join(", ") || "NULL"}) LIMIT 2000`).bind(...ctx.actorBatches).all<any>()
        : db.prepare("SELECT id, title, status, passing_percent, released_at, release_at, created_at FROM exams LIMIT 2000").all<any>(),
  ]);
  const aggs = (aggRows.results ?? []).filter((r: any) => (ctx.actorPairs === undefined || ctx.actorPairs === null) && !ctx.actorBatches || (examRows.results ?? []).some((e: any) => e.id === r.exam_id));
  const examById = new Map((examRows.results ?? []).map((e: any) => [e.id, e]));
  const users = await usersById(ctx.env, aggs.map((r: any) => r.user_id), "with_email");
  // Same ordering the JOINed version used: newest exam first, then username.
  const examOrder = new Map((examRows.results ?? []).map((e: any, i: number) => [e.id, i]));
  aggs.sort((a: any, b: any) => {
    const ea = examOrder.get(a.exam_id) ?? 0;
    const eb = examOrder.get(b.exam_id) ?? 0;
    if (ea !== eb) return ea - eb;
    return String(users.get(a.user_id)?.username ?? "").localeCompare(String(users.get(b.user_id)?.username ?? ""));
  });
  const lines: string[] = [];
  lines.push(csvRow([
    "exam", "exam_status", "released_at", "scheduled_release_at", "student", "display_name", "email",
    "attempts", "attempts_pending_grading", "best_score_percent", "pass_mark", "passed",
    "first_attempt_at", "last_activity_at",
  ]));
  for (const r of aggs) {
    const exam = examById.get(r.exam_id);
    const user = users.get(r.user_id);
    const passMark = exam?.passing_percent == null ? null : Number(exam.passing_percent);
    const best = r.best_score == null ? null : Number(r.best_score);
    lines.push(csvRow([
      exam?.title ?? r.exam_id, exam?.status ?? "", iso(exam?.released_at ?? null), iso(exam?.release_at ?? null),
      user?.username ?? r.user_id, user?.display_name ?? "", user?.email ?? "",
      Number(r.attempts), Number(r.pending_count ?? 0),
      best == null ? "" : Math.round(best * 10) / 10,
      passMark ?? "",
      passMark == null || best == null ? "" : best >= passMark ? "yes" : "no",
      iso(r.first_attempt_at), iso(r.last_activity_at),
    ]));
  }
  return csvResponse(ctx.origin, ctx.log, "osler-gradebook.csv", lines.join("\n"), ctx.now());
}

/** GET /v1/admin/exams/:id/scores.csv — the full per-exam scores sheet:
 *  one row per attempt, then a per-question analytics section (from the
 *  precomputed stats table). */
async function examScoresCsv(ctx: ExamRouteCtx, exam: any): Promise<Response> {
  const db = examDb(ctx.env);
  const [attemptRows, statsRows] = await Promise.all([
    // Named columns: the sheet reads ids/scores/times plus the first
    // attempt's question_order — SELECT * hauled every answers/results
    // blob for up to 5,000 attempts into a CSV export.
    db.prepare(
      `SELECT id, user_id, attempt_number, status, grading_status, started_at, submitted_at,
              time_spent_ms, score_percent, correct_count, total_questions, auto_submitted, question_order
         FROM exam_attempts WHERE exam_id = ? ORDER BY attempt_number ASC LIMIT 5000`
    ).bind(exam.id).all<any>(),
    db.prepare("SELECT question_id, attempts, correct, wrong, skipped, score_sum FROM exam_question_stats WHERE exam_id = ? LIMIT 2000").bind(exam.id).all<any>(),
  ]);
  const attempts = attemptRows.results ?? [];
  const users = await usersById(ctx.env, attempts.map((a: any) => a.user_id), "with_email");
  const statsById = new Map((statsRows.results ?? []).map((r: any) => [r.question_id, r]));

  const lines: string[] = [];
  lines.push(csvRow([
    "exam", "attempt", "attempt_number", "user", "display_name", "email", "status", "grading_status",
    "started_at", "submitted_at", "minutes_spent", "score_percent", "points", "total_questions", "auto_submitted",
  ]));
  // Same ordering the JOIN produced: username A→Z, then attempt number.
  attempts.sort((a: any, b: any) => {
    const ua = String(users.get(a.user_id)?.username ?? "");
    const ub = String(users.get(b.user_id)?.username ?? "");
    if (ua !== ub) return ua.localeCompare(ub);
    return Number(a.attempt_number) - Number(b.attempt_number);
  });
  for (const a of attempts) {
    const user = users.get(a.user_id);
    lines.push(csvRow([
      exam.title, a.id, Number(a.attempt_number), user?.username ?? a.user_id, user?.display_name ?? "", user?.email ?? "", a.status,
      a.grading_status ?? "auto",
      iso(a.started_at), iso(a.submitted_at),
      a.time_spent_ms != null ? Math.round(Number(a.time_spent_ms) / 60000) : "",
      a.score_percent == null ? "" : Math.round(Number(a.score_percent) * 10) / 10,
      a.correct_count == null ? "" : Number(a.correct_count),
      a.total_questions == null ? "" : Number(a.total_questions),
      Number(a.auto_submitted) === 1 ? "yes" : "no",
    ]));
  }
  lines.push("");
  // Per-question analytics section. `answer` is the correct option index
  // (1-based) for auto-graded items; written items show the awarded-score
  // average instead.
  const loaded = await loadExamPack(ctx, exam);
  const orderById = new Map<string, number>();
  try {
    const order = attempts[0]?.question_order ? JSON.parse(attempts[0].question_order) : [];
    order.forEach((qid: string, i: number) => orderById.set(qid, i));
  } catch {}
  lines.push(csvRow([
    "question_index", "question_id", "type", "answer", "attempts", "correct", "wrong", "skipped", "avg_score_percent",
  ]));
  const questions = loaded?.pack ?? [];
  const indexed = questions.map((q, i) => ({ q, index: orderById.has(q.id) ? orderById.get(q.id)! : i }));
  for (const { q, index } of indexed) {
    const s = statsById.get(q.id);
    const attempts = Number(s?.attempts ?? 0);
    const avg = attempts > 0 && s?.score_sum != null ? Math.round((Number(s.score_sum) / attempts) * 10) / 10 : null;
    lines.push(csvRow([
      index + 1, q.id, q.type,
      q.type === "written" ? "" : Number(q.correct) + 1,
      attempts, Number(s?.correct ?? 0), Number(s?.wrong ?? 0), Number(s?.skipped ?? 0),
      avg ?? "",
    ]));
  }
  const safeName = String(exam.title ?? "exam").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  return csvResponse(ctx.origin, ctx.log, `exam-${safeName}-scores.csv`, lines.join("\n"), ctx.now());
}

/* ── Written grading import/export (LLM-assisted patch grading) ─────────── */

export interface GradingImportItem {
  attemptId: string;
  questionId: string;
  score: number;
  feedback?: string;
}

/**
 * Validate + normalize a grading-import payload. Accepts either
 * {grades: [...]} or a bare array; each entry needs string attemptId +
 * questionId and a finite score (clamped to 0–100 by applyWrittenGrades at
 * apply time — this pass only rejects non-numbers). Feedback over
 * 2000 chars (same cap as the manual queue) or non-string counts the
 * entry invalid instead of clipping it into feedback nobody wrote.
 * Duplicates keep the LAST occurrence (an LLM re-writing an entry is the common case). Entries past
 * GRADING_IMPORT_MAX_GRADES are dropped and counted as invalid. Pure —
 * exported for the unit tests.
 */
export function normalizeGradingImport(raw: unknown): { grades: GradingImportItem[]; invalid: number } {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as any).grades)
      ? (raw as any).grades
      : null;
  if (!list) return { grades: [], invalid: 0 };
  const byKey = new Map<string, GradingImportItem>();
  let invalid = 0;
  for (const entry of list) {
    if (!entry || typeof entry !== "object") {
      invalid += 1;
      continue;
    }
    const { attemptId, questionId, score, feedback } = entry as Record<string, unknown>;
    if (typeof attemptId !== "string" || attemptId.length === 0 || attemptId.length > 200) {
      invalid += 1;
      continue;
    }
    if (typeof questionId !== "string" || questionId.length === 0 || questionId.length > 200) {
      invalid += 1;
      continue;
    }
    if (typeof score !== "number" || !Number.isFinite(score)) {
      invalid += 1;
      continue;
    }
    if (feedback !== undefined && feedback !== null && (typeof feedback !== "string" || feedback.length > 2000)) {
      invalid += 1;
      continue;
    }
    const item: GradingImportItem = {
      attemptId,
      questionId,
      score,
      ...(typeof feedback === "string" && feedback.trim().length > 0 ? { feedback } : {}),
    };
    byKey.set(`${attemptId}\u0000${questionId}`, item);
  }
  const grades = [...byKey.values()];
  if (grades.length > GRADING_IMPORT_MAX_GRADES) {
    invalid += grades.length - GRADING_IMPORT_MAX_GRADES;
    return { grades: grades.slice(0, GRADING_IMPORT_MAX_GRADES), invalid };
  }
  return { grades, invalid };
}

/** A decoded question_results blob is only a verdict list when it actually
 *  is one: a corrupt or legacy blob (object, string, number) must read as
 *  "no standing results", never crash a .map/.find downstream. */
function resultsArray(decoded: unknown): ExamVerdictItem[] {
  return Array.isArray(decoded) ? decoded : [];
}

/** Same for the answers blob: only a plain record maps questionId → text. */
function answersRecord(decoded: unknown): Record<string, unknown> {
  return decoded && typeof decoded === "object" && !Array.isArray(decoded)
    ? (decoded as Record<string, unknown>)
    : {};
}

/** One import grade refused by the blank/released filter, named so the
 *  caller can report it per question instead of folding it into invalid. */
export interface SkippedImportGrade {
  questionId: string;
  reason: "blank_answer" | "already_released";
}

/** Persist one round of written grades for a submitted attempt: recompute
 *  the verdict, store it, and settle the incremental per-question stats.
 *  Shared by the manual grading route and the bulk import so both paths
 *  produce byte-identical attempts.
 *
 *  The verdict is a whole-blob recompute from the results the caller read, so
 *  the write is guarded on that blob still standing: two graders on the same
 *  attempt (manual queue racing a bulk import, two admins splitting the
 *  paper) used to overwrite each other — the loser's items went back to
 *  pending while their stats had already settled, and grading them again
 *  settled them twice. On a lost guard the standing row is re-read and this
 *  round's grades are re-applied on top of it, so both marks survive and the
 *  stats delta is computed against the mark actually standing. Stats move
 *  only after the guarded write lands.
 *
 *  `filterGrades` (the bulk import's blank/released refusals) is re-run
 *  against the STANDING results and attempt row on every round, never
 *  once up front: a grade that was first-time work on the caller's
 *  snapshot can be a post-release regrade by the time a lost guard
 *  retries, and re-applying the upfront filter would wave it through.
 *  When `guardReleasedExamId` is set and this round would change a
 *  standing (non-pending) written mark, the UPDATE itself also refuses
 *  while the exam is released, so a release landing between the filter
 *  read and the write loses the guard and the retry re-filters instead
 *  of overwriting a released mark. */
async function persistWrittenGrades(
  ctx: ExamRouteCtx,
  examId: string,
  attempt: any,
  results: ExamVerdictItem[],
  grades: Record<string, { score: number; feedback?: string }>,
  gradedBy: string,
  options?: {
    filterGrades?: (
      standingResults: ExamVerdictItem[],
      standingAttempt: any,
    ) => Promise<{ grades: Record<string, { score: number; feedback?: string }>; skipped: SkippedImportGrade[] }>;
    guardReleasedExamId?: string;
  },
): Promise<{
  verdict: ExamVerdict;
  gradedIds: string[];
  skipped: SkippedImportGrade[];
  /** What this pass replaced. A grading pass overwrites score_percent and
   *  question_results in place, so unless the caller records these the previous
   *  mark is gone: the attempt row keeps only who graded last and when. */
  previous: { scorePercent: number | null; items: Array<{ id: string; previous: number | null; next: number }> };
}> {
  let standingAttempt = attempt;
  let standingResults = resultsArray(results);
  for (let round = 0; round < 4; round++) {
    const filtered = options?.filterGrades
      ? await options.filterGrades(standingResults, standingAttempt)
      : { grades, skipped: [] as SkippedImportGrade[] };
    const { verdict, gradedIds } = applyWrittenGrades(standingResults, filtered.grades);
    const previous = {
      scorePercent: standingAttempt?.score_percent == null ? null : Number(standingAttempt.score_percent),
      items: gradedIds.map((id) => ({
        id,
        previous: (() => {
          const before = standingResults.find((r) => r.id === id) as any;
          return before && typeof before.score === "number" ? before.score : null;
        })(),
        next: Number((verdict.results.find((r) => r.id === id) as any)?.score ?? 0),
      })),
    };
    if (gradedIds.length === 0) return { verdict, gradedIds, skipped: filtered.skipped, previous };
    const t = ctx.now();
    const resultsBlob = await encodeBlob(verdict.results);
    // Changing a standing mark needs the exam still unreleased at write
    // time, not just at filter time; first-time grading of pending work
    // carries no such guard, so a manual release cannot strand it.
    const changesStandingMark = gradedIds.some((id) => {
      const standing = standingResults.find((r) => r.id === id) as any;
      return standing?.type === "written" && !standing.pending;
    });
    const releaseGuard = options?.guardReleasedExamId && changesStandingMark
      ? " AND NOT EXISTS (SELECT 1 FROM exams WHERE id = ? AND released_at IS NOT NULL)"
      : "";
    const upd = await examDb(ctx.env).prepare(
      `UPDATE exam_attempts SET question_results = ?, question_results_compressed = ?, score_percent = ?, correct_count = ?,
       grading_status = ?, graded_at = ?, graded_by = ?
       WHERE id = ? AND status IN ('submitted', 'expired')
         AND question_results IS ? AND question_results_compressed IS ?${releaseGuard}`
    ).bind(
      resultsBlob.data, resultsBlob.compressed,
      verdict.scorePercent, Math.round(verdict.points * 100) / 100,
      verdict.writtenPending > 0 ? "pending" : "graded",
      t, gradedBy, standingAttempt.id,
      standingAttempt.question_results ?? null,
      standingAttempt.question_results_compressed ?? null,
      ...(releaseGuard ? [options!.guardReleasedExamId] : []),
    ).run<any>();
    if (Number((upd as any)?.meta?.changes ?? 0) === 0) {
      // Another grader settled first (or the attempt left the submitted
      // states): re-read and re-apply on the standing verdict. Nothing was
      // written and no stats moved, so the retry cannot double-settle.
      const fresh = await examDb(ctx.env).prepare("SELECT * FROM exam_attempts WHERE id = ?")
        .bind(standingAttempt.id).first<any>();
      if (!fresh || (fresh.status !== "submitted" && fresh.status !== "expired")) {
        return { verdict, gradedIds: [], skipped: filtered.skipped, previous };
      }
      standingAttempt = fresh;
      standingResults = resultsArray(await decodeBlob(fresh.question_results, fresh.question_results_compressed));
      continue;
    }
    // Incremental analytics: first-time grades settle (attempts +1), regrades
    // only shift the score delta — against the standing results this round
    // actually replaced.
    const prevById = new Map<string, any>((standingResults as any[]).map((r) => [r.id, r]));
    const settleIds = new Set<string>();
    const adjust: Array<{ id: string; prevScore: number | null; nextScore: number }> = [];
    for (const id of gradedIds) {
      const prev = prevById.get(id);
      if (!prev || prev.pending) settleIds.add(id);
      else adjust.push({ id, prevScore: prev.score ?? 0, nextScore: verdict.results.find((r) => r.id === id)?.score ?? 0 });
    }
    await applyQuestionStats(ctx.env, examId, verdict.results, { settleIds, adjust });
    return { verdict, gradedIds, skipped: filtered.skipped, previous };
  }
  // Four lost guards in a row means the attempt is being graded continuously;
  // surface it rather than overwriting a mark or settling stats twice. The
  // import route reports it per attempt; the manual route 500s and the admin
  // retries against the standing verdict.
  throw new Error("written grading conflict: attempt kept changing under concurrent graders");
}

/** Shared item collection for the written-grading exporters (JSON + CSV):
 *  every still-pending written answer across pending attempts, with the
 *  model answer + rubric beside it. */
async function collectWrittenGradingItems(ctx: ExamRouteCtx, examIdFilter: string | null): Promise<any[]> {
  const db = examDb(ctx.env);
  // Cohort scope applies to the export exactly as to the grading queue: a
  // scoped admin must never receive another cohort's prompts, model
  // answers, rubrics, or student answers.
  const scope = ctx.actorPairs !== undefined && ctx.actorPairs !== null
    ? examPairPredicate(ctx.actorPairs)
    : ctx.actorBatches
      ? { clause: ` AND COALESCE(NULLIF(trim(e.cohort_id), ''), 'default') IN (${ctx.actorBatches.map(() => "?").join(", ") || "NULL"})`, params: ctx.actorBatches }
      : { clause: "", params: [] as string[] };
  const rows = await db.prepare(
    `SELECT a.id, a.exam_id, a.user_id, a.answers, a.answers_compressed, a.question_results, a.question_results_compressed, e.title AS exam_title FROM exam_attempts a JOIN exams e ON e.id = a.exam_id
     WHERE a.grading_status = 'pending' AND a.status IN ('submitted','expired')${examIdFilter ? " AND a.exam_id = ?" : ""}${scope.clause}
     ORDER BY a.submitted_at ASC LIMIT ${GRADING_EXPORT_MAX_ATTEMPTS}`
  ).bind(...(examIdFilter ? [examIdFilter] : []), ...scope.params).all<any>();
  const attempts = rows.results ?? [];
  const users = await usersById(ctx.env, attempts.map((a: any) => a.user_id));
  const packByExam = new Map<string, ExamItem[]>();
  const items: any[] = [];
  for (const a of attempts) {
    let pack = packByExam.get(a.exam_id);
    if (pack === undefined) {
      const exam = await getExam(ctx, a.exam_id);
      const loaded = exam ? await loadExamPack(ctx, exam) : null;
      pack = loaded?.pack ?? [];
      packByExam.set(a.exam_id, pack);
    }
    const answers = (await decodeBlob(a.answers, a.answers_compressed)) ?? {};
    const results = (await decodeBlob(a.question_results, a.question_results_compressed)) ?? [];
    const verdictById = new Map<string, any>((results as any[]).map((r) => [r.id, r]));
    for (const item of pack) {
      if (item.type !== "written") continue;
      const v = verdictById.get(item.id);
      if (v && !v.pending) continue; // already graded — export only what awaits a grade
      items.push({
        attemptId: a.id,
        examId: a.exam_id,
        examTitle: a.exam_title,
        student: users.get(a.user_id)?.username ?? a.user_id,
        questionId: item.id,
        prompt: item.question,
        ...(item.wordLimit != null ? { wordLimit: item.wordLimit } : {}),
        ...(item.modelAnswer ? { modelAnswer: item.modelAnswer } : {}),
        ...(item.rubric ? { rubric: item.rubric } : {}),
        studentAnswer: typeof answers[item.id] === "string" ? answers[item.id] : "",
      });
    }
  }
  return items;
}

/** GET /v1/admin/exams/grading/export?examId=… — server-side JSON export of
 *  every still-pending written answer, with the model answer + rubric beside
 *  it: everything a teacher (or an LLM pipeline) needs to grade offline.
 *  The file documents its own import contract so the graded file can be
 *  posted straight back to /grading/import. */
async function gradingExport(ctx: ExamRouteCtx, examIdFilter: string | null): Promise<Response> {
  const items = await collectWrittenGradingItems(ctx, examIdFilter);
  const payload = {
    schema: "osler-exam-written-grading/1",
    generatedAt: new Date(ctx.now()).toISOString(),
    instructions:
      "Grade each item's studentAnswer against modelAnswer and rubric. Score is 0-100 (percent of full credit for the item). " +
      "feedback is optional, shown to the student after release (max 2000 chars). Keep attemptId and questionId EXACTLY as given, " +
      "then POST {\"grades\": [{\"attemptId\": …, \"questionId\": …, \"score\": …, \"feedback\": …}]} back to /v1/admin/exams/grading/import.",
    expectedImportShape: { grades: [{ attemptId: "string", questionId: "string", score: 0, feedback: "optional string" }] },
    count: items.length,
    items,
  };
  return new Response(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="osler-written-grading.json"`,
      "cache-control": "no-store",
      ...(ctx.origin ? { "access-control-allow-origin": ctx.origin } : {}),
      "x-request-id": ctx.log.requestId,
    },
  });
}

/** GET /v1/admin/exams/grading/export.csv?examId=… — the same pending written
 *  answers as an Excel-friendly CSV round-trip: fill the `score` (0–100) and
 *  optional `feedback` columns in any spreadsheet, save as CSV, and post the
 *  file back to /grading/import (text/csv). attemptId + questionId are the
 *  import keys and must stay untouched. */
async function gradingExportCsv(ctx: ExamRouteCtx, examIdFilter: string | null): Promise<Response> {
  const items = await collectWrittenGradingItems(ctx, examIdFilter);
  const lines = [csvRow(["attemptId", "questionId", "examTitle", "student", "score", "feedback", "prompt", "studentAnswer", "modelAnswer", "rubric"])];
  for (const it of items) {
    lines.push(csvRow([
      it.attemptId,
      it.questionId,
      it.examTitle,
      it.student,
      "", // score — filled by the grader
      "", // feedback — optional
      it.prompt,
      it.studentAnswer,
      it.modelAnswer ?? "",
      Array.isArray(it.rubric) ? it.rubric.join(" | ") : "",
    ]));
  }
  return csvResponse(ctx.origin, ctx.log, "osler-written-grading.csv", lines.join("\r\n"), ctx.now());
}

/** Minimal RFC-4180-style CSV row parser: quoted fields, "" escapes, CR/LF/
 *  CRLF rows. Good enough for the grading round-trip (spreadsheet exports). */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") {
      quoted = true;
    } else if (ch === ",") {
      row.push(field); field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
  }
  return rows;
}

/** CSV → grading entries for /grading/import. Columns are matched by HEADER
 *  NAME (attemptId, questionId, score, feedback) so column order is free;
 *  rows missing a key or a finite score are counted invalid. */
export function normalizeGradingCsv(text: string): { grades: Array<{ attemptId: string; questionId: string; score: number; feedback?: string }>; invalid: number } {
  const rows = parseCsvRows(text.replace(/^\uFEFF/, ""));
  if (rows.length < 2) return { grades: [], invalid: 0 };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const ai = header.indexOf("attemptid");
  const qi = header.indexOf("questionid");
  const si = header.indexOf("score");
  const fi = header.indexOf("feedback");
  if (ai < 0 || qi < 0 || si < 0) return { grades: [], invalid: Math.max(0, rows.length - 1) };
  const grades: Array<{ attemptId: string; questionId: string; score: number; feedback?: string }> = [];
  let invalid = 0;
  for (const row of rows.slice(1)) {
    const attemptId = (row[ai] ?? "").trim();
    const questionId = (row[qi] ?? "").trim();
    const scoreText = (row[si] ?? "").trim();
    // Strict decimal only: Number("") is 0, so an unfilled score cell in
    // the round-trip file used to grade that answer zero, and Number()
    // also reads hex and exponent spellings nobody typed as a mark.
    if (!attemptId || !questionId || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(scoreText)) { invalid++; continue; }
    const score = Number(scoreText);
    const feedback = fi >= 0 ? (row[fi] ?? "").trim() : "";
    if (feedback.length > 2000) { invalid++; continue; }
    grades.push({ attemptId, questionId, score, ...(feedback ? { feedback } : {}) });
  }
  return { grades, invalid };
}

/** Cheap exam counters for the admin dashboard stats endpoint. Each query
 *  is an indexed COUNT on the exams DB and degrades to zero on an older
 *  worker or missing tables. */
export async function examAdminStats(env: ExamEnv, pairs?: ScopePair[] | null): Promise<{ activeExams: number; pendingGrading: number }> {
  try {
    if (!examsAvailable(env)) return { activeExams: 0, pendingGrading: 0 };
    const db = examDb(env);
    // A scoped admin's dashboard counts their slices' exams only; a
    // legacy NULL cohort reads as the default batch, as everywhere else.
    const scoped = pairs !== undefined && pairs !== null;
    const scope = scoped ? pairClause(pairs, "COALESCE(NULLIF(trim(cohort_id), ''), 'default')", "semester_id") : { clause: "", params: [] as string[] };
    const examClause = scope.clause;
    const pendingClause = scoped
      ? ` AND exam_id IN (SELECT id FROM exams WHERE 1 = 1${scope.clause})`
      : "";
    const row = await db.prepare(
      `SELECT
         (SELECT COUNT(*) FROM exams WHERE status = 'active'${examClause}) AS active,
         (SELECT COUNT(*) FROM exam_attempts WHERE grading_status = 'pending' AND status IN ('submitted','expired')${pendingClause}) AS pending`,
    ).bind(...(scoped ? [...scope.params, ...scope.params] : [])).first<{ active: number; pending: number }>();
    return { activeExams: Number(row?.active ?? 0), pendingGrading: Number(row?.pending ?? 0) };
  } catch {
    return { activeExams: 0, pendingGrading: 0 };
  }
}

/** A student's latest exam attempts for the admin user-detail view. Both
 *  tables live in the exams DB, so this stays a single-database JOIN. */
export async function examAttemptsForUser(env: ExamEnv, userId: string, limit = 10, pairs?: ScopePair[] | null): Promise<Array<Record<string, unknown>>> {
  try {
    if (!examsAvailable(env)) return [];
    const scope = pairs ? examPairPredicate(pairs) : { clause: "", params: [] as string[] };
    const rows = await examDb(env).prepare(
      `SELECT a.id, a.exam_id, a.attempt_number, a.status, a.grading_status, a.score_percent, a.started_at, a.submitted_at,
              e.title AS exam_title, e.released_at AS exam_released
       FROM exam_attempts a JOIN exams e ON e.id = a.exam_id
       WHERE a.user_id = ?${scope.clause} ORDER BY a.started_at DESC LIMIT ?`
    ).bind(userId, ...scope.params, limit).all<any>();
    return (rows.results ?? []).map((r) => ({
      attemptId: r.id,
      examId: r.exam_id,
      title: r.exam_title,
      attemptNumber: Number(r.attempt_number),
      status: r.status,
      gradingStatus: r.grading_status ?? "auto",
      scorePercent: r.score_percent == null ? null : Number(r.score_percent),
      released: r.exam_released != null,
      startedAt: Number(r.started_at),
      submittedAt: r.submitted_at == null ? null : Number(r.submitted_at),
    }));
  } catch {
    return [];
  }
}

/* ── Admin routes ──────────────────────────────────────────────────────── */

function adminExamPublic(row: any, agg: any) {
  return {
    id: row.id,
    contentId: row.content_id,
    title: row.title,
    status: row.status,
    language: row.language ?? "en",
    durationMinutes: Number(row.duration_minutes),
    attemptsPolicy: row.attempts_policy,
    maxAttempts: row.max_attempts == null ? null : Number(row.max_attempts),
    availableFrom: row.available_from == null ? null : Number(row.available_from),
    availableUntil: row.available_until == null ? null : Number(row.available_until),
    releasePolicy: row.release_policy,
    showAnswers: row.show_answers,
    passingPercent: row.passing_percent == null ? null : Number(row.passing_percent),
    shuffleQuestions: !!Number(row.shuffle_questions),
    shuffleChoices: !!Number(row.shuffle_choices),
    questionCount: Number(row.question_count ?? 0),
    releasedAt: row.released_at == null ? null : Number(row.released_at),
    releaseAt: row.release_at == null ? null : Number(row.release_at),
    notifyEmail: Number(row.notify_email ?? 1) === 1,
    folderId: row.folder_id ?? null,
    folderName: row.folder_name ?? null,
    cohortId: row.cohort_id ?? null,
    semesterId: row.semester_id ?? null,
    closedAt: row.closed_at == null ? null : Number(row.closed_at),
    convertedAt: row.converted_at == null ? null : Number(row.converted_at),
    createdAt: Number(row.created_at),
    createdBy: row.created_by,
    attempts: Number(agg?.attempts ?? 0),
    attemptUsers: Number(agg?.users ?? 0),
    submittedAttempts: Number(agg?.submitted ?? 0),
    inProgressAttempts: Number(agg?.in_progress ?? 0),
    pendingGradingAttempts: Number(agg?.pending_grading ?? 0),
    avgScorePercent: agg?.avg_score == null ? null : Number(agg.avg_score),
  };
}

export function parseExamConfig(body: any): { ok: true; values: Record<string, unknown> } | { ok: false; error: string } {
  // Numbers must arrive as numbers: Number() coercion turned true into a
  // 1-minute duration, a 1970 availability stamp and a 1% pass mark, and
  // "60" into a duration nobody typed as a number.
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const stamp = (v: unknown) => {
    const n = num(v);
    return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
  };
  const durationMinutes = num(body.durationMinutes);
  if (durationMinutes === null || !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 600) return { ok: false, error: "durationMinutes must be 1–600" };
  const attemptsPolicy = body.attemptsPolicy === "multiple" ? "multiple" : body.attemptsPolicy === "single" ? "single" : null;
  if (!attemptsPolicy) return { ok: false, error: "attemptsPolicy must be 'single' or 'multiple'" };
  let maxAttempts: number | null = null;
  if (body.maxAttempts != null) {
    maxAttempts = num(body.maxAttempts);
    if (maxAttempts === null || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 50) return { ok: false, error: "maxAttempts must be 1–50" };
    if (attemptsPolicy !== "multiple") maxAttempts = 1;
  }
  let availableFrom: number | null = null;
  let availableUntil: number | null = null;
  if (body.availableFrom != null) {
    availableFrom = stamp(body.availableFrom);
    if (availableFrom === null) return { ok: false, error: "availableFrom must be an epoch-ms number" };
  }
  if (body.availableUntil != null) {
    availableUntil = stamp(body.availableUntil);
    if (availableUntil === null) return { ok: false, error: "availableUntil must be an epoch-ms number" };
  }
  if (availableFrom != null && availableUntil != null && availableUntil <= availableFrom) return { ok: false, error: "availableUntil must be after availableFrom" };
  const releasePolicy = body.releasePolicy === "immediate" ? "immediate" : body.releasePolicy === "manual" ? "manual" : null;
  if (!releasePolicy) return { ok: false, error: "releasePolicy must be 'immediate' or 'manual'" };
  // Scheduled release: only meaningful alongside the manual policy — an
  // immediate exam releases itself once the sitting ends and grading
  // has settled (see maybeReleaseImmediateExam).
  let releaseAt: number | null = null;
  if (body.releaseAt != null) {
    releaseAt = stamp(body.releaseAt);
    if (releaseAt === null) return { ok: false, error: "releaseAt must be an epoch-ms number" };
    if (releasePolicy === "immediate") releaseAt = null;
  }
  // Absent keeps the historical default; a present-but-unknown value is
  // refused rather than defaulted to "full" — a typo like "score-only"
  // used to hand students the answer key and explanations.
  if (body.showAnswers !== undefined && body.showAnswers !== "full" && body.showAnswers !== "score_only") {
    return { ok: false, error: "showAnswers must be 'full' or 'score_only'" };
  }
  const showAnswers = body.showAnswers === "score_only" ? "score_only" : "full";
  let passingPercent: number | null = null;
  if (body.passingPercent != null) {
    passingPercent = num(body.passingPercent);
    if (passingPercent === null || passingPercent < 0 || passingPercent > 100) return { ok: false, error: "passingPercent must be 0–100" };
  }
  // Shuffle flags refuse other spellings like notifyEmail below:
  // "true"/"1" used to store an unshuffled exam answering ok.
  for (const field of ["shuffleQuestions", "shuffleChoices"] as const) {
    const v = body[field];
    if (v !== undefined && v !== true && v !== false && v !== 1 && v !== 0) {
      return { ok: false, error: `${field} must be a boolean` };
    }
  }
  const shuffleQuestions = body.shuffleQuestions === true || body.shuffleQuestions === 1 ? 1 : 0;
  const shuffleChoices = body.shuffleChoices === true || body.shuffleChoices === 1 ? 1 : 0;
  if (
    body.notifyEmail !== undefined &&
    body.notifyEmail !== true &&
    body.notifyEmail !== false &&
    body.notifyEmail !== 1 &&
    body.notifyEmail !== 0
  ) {
    return { ok: false, error: "notifyEmail must be a boolean" };
  }
  const notifyEmail = body.notifyEmail === false || body.notifyEmail === 0 ? 0 : 1;
  return {
    ok: true,
    values: { durationMinutes, attemptsPolicy, maxAttempts, availableFrom, availableUntil, releasePolicy, releaseAt, showAnswers, passingPercent, shuffleQuestions, shuffleChoices, notifyEmail },
  };
}

/** Aggregate attempt stats for exactly the exams being listed.
 *
 *  The list page is LIMIT 500, but the aggregate used to GROUP BY the
 *  whole exam_attempts table — every attempt ever recorded, including
 *  exams outside the page and outside the cohort filter. Restricting to
 *  `WHERE exam_id IN (listed ids)` lets the exam_id index serve only the
 *  listed exams' attempts. Ids are chunked at 90 (D1 caps bound
 *  variables at 100) and the chunks run as one batch. */
export async function examAttemptAggregates(
  db: D1Database,
  examIds: string[],
): Promise<Map<string, any>> {
  const aggByExam = new Map<string, any>();
  if (!examIds.length) return aggByExam;
  const statements = [];
  for (let i = 0; i < examIds.length; i += 90) {
    const chunk = examIds.slice(i, i + 90);
    statements.push(
      db.prepare(
        `SELECT exam_id,
           SUM(CASE WHEN status != 'abandoned' THEN 1 ELSE 0 END) AS attempts,
           COUNT(DISTINCT CASE WHEN status != 'abandoned' THEN user_id END) AS users,
           SUM(CASE WHEN status IN ('submitted','expired') THEN 1 ELSE 0 END) AS submitted,
           SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
           SUM(CASE WHEN grading_status = 'pending' THEN 1 ELSE 0 END) AS pending_grading,
           AVG(CASE WHEN status IN ('submitted','expired') THEN score_percent END) AS avg_score
         FROM exam_attempts WHERE exam_id IN (${chunk.map(() => "?").join(",")}) GROUP BY exam_id`,
      ).bind(...chunk),
    );
  }
  for (const result of await db.batch<any>(statements)) {
    for (const r of result.results ?? []) aggByExam.set(r.exam_id, r);
  }
  return aggByExam;
}

/** Handles admin /v1/admin/exams* routes. Returns null when not an exams
 *  route. Callers must already have verified the bearer is an admin. */
export async function handleExamAdminRoutes(ctx: ExamRouteCtx): Promise<Response | null> {
  const { request, env, session, url, origin, log, json } = ctx;
  const path = url.pathname;
  if (!pathUnder(path, "/v1/admin/exams")) return null;
  if (!ctx.isAdmin) return json({ error: "Forbidden" }, 403, origin, log);
  if (!examsAvailable(env)) {
    /* List routes answer 200 with the flag (the console paints a "not
     * configured" state); action routes 503 below. */
    if (request.method === "GET" && path === "/v1/admin/exams") {
      return json({ exams: [], notConfigured: true }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/admin/exams/grading") {
      return json({ queue: [], serverTime: ctx.now(), notConfigured: true }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/admin/exams/folders") {
      return json({ folders: [] }, 200, origin, log);
    }
    return json({ error: "Exams are not configured on this instance (dedicated EXAMS_DB binding missing)", code: "exams_not_configured" }, 503, origin, log);
  }
  await ensureExamSchema(env);

  /* GET /v1/admin/exams — list with aggregate attempt stats. One GROUP BY
   *  pass over exam_attempts (indexed by exam_id) replaces the six
   *  correlated subqueries per exam row the v2 list ran. The aggregate is
   *  restricted to the listed exams (examAttemptAggregates), so the cost
   *  scales with attempts on the page, not every attempt ever recorded. */
  if (request.method === "GET" && path === "/v1/admin/exams") {
    const db = examDb(env);
    // Absent means every cohort's exams - what this list has always returned -
    // and `?cohort=` only ever narrows it. The student list is a different
    // query and keeps its own session-cohort rule untouched.
    const cohort = adminCohortScope(ctx.cohort ?? "default", ctx.url.searchParams.get("cohort"), "e.cohort_id");
    if (ctx.actorPairs !== undefined && ctx.actorPairs !== null) {
      const scope = examPairPredicate(ctx.actorPairs);
      cohort.clause += scope.clause;
      cohort.params.push(...scope.params);
    } else if (ctx.actorBatches) {
      cohort.clause += ` AND COALESCE(NULLIF(trim(e.cohort_id), ''), 'default') IN (${ctx.actorBatches.map(() => "?").join(", ") || "NULL"})`;
      cohort.params.push(...ctx.actorBatches);
    }
    const rows = await db.prepare(
      "SELECT e.*, f.name AS folder_name FROM exams e LEFT JOIN exam_folders f ON f.id = e.folder_id WHERE 1 = 1" + cohort.clause + " ORDER BY e.created_at DESC LIMIT 500"
    ).bind(...cohort.params).all<any>();
    const exams = rows.results ?? [];
    const aggByExam = await examAttemptAggregates(db, exams.map((r) => r.id));
    const folders = (await loadExamFolders(env, examWholeBatches(ctx))).map((f) => folderPublic(f));
    return json({ exams: exams.map((r) => adminExamPublic(r, aggByExam.get(r.id))), folders }, 200, origin, log);
  }

  /* GET /v1/admin/exams/gradebook.csv — the cross-exam gradebook. MUST be
   *  matched before the /:id routes ("gradebook.csv" is a valid :id). */
  if (request.method === "GET" && path === "/v1/admin/exams/gradebook.csv") {
    return gradebookCsv(ctx);
  }

  /* POST /v1/admin/exams — schedule an exam around an exam-type pack. */
  if (request.method === "POST" && path === "/v1/admin/exams") {
    const body = await ctx.readJson(request).catch(bodyFallback(null));
    if (!body || typeof body !== "object") return json({ error: "Malformed request body" }, 400, origin, log);
    const contentId = typeof body.contentId === "string" ? body.contentId.trim() : "";
    if (!contentId) return json({ error: "contentId is required" }, 400, origin, log);
    const obj = await getContentObject(ctx, contentId);
    if (!obj) return json({ error: "Content object not found" }, 404, origin, log);
    if (obj.content_type !== "exam") return json({ error: "That content object is not an exam pack — create it with the Exam type in Content" }, 400, origin, log);
    const draft = await ctx.r2Get(env, `${obj.r2_key_base}/draft.json`);
    const pack = parseExamPack(draft);
    if (!pack) return json({ error: "The exam pack draft has no valid items (MCQs need id, 2+ options and a correct index; written prompts need a prompt; EMQ sets need valid stems)" }, 400, origin, log);
    const config = parseExamConfig(body);
    if (!config.ok) return json({ error: config.error }, 400, origin, log);
    // A present-but-invalid title refuses: it used to clip at 200 or
    // fall back to the pack title, scheduling the exam under a name
    // nobody typed. Absent/null/empty keeps the pack-title default.
    if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.trim().length > 200)) {
      return json({ error: "title must be a string of at most 200 characters" }, 400, origin, log);
    }
    const title = (typeof body.title === "string" && body.title.trim()) ? body.title.trim() : (obj.title ?? "Untitled exam").slice(0, 200);
    const t = ctx.now();
    const examId = ctx.id();
    const cohort = parseCohortId(body.cohortId === undefined ? (ctx.cohort ?? undefined) : body.cohortId);
    if (!cohort.ok) return json({ error: cohort.error }, 400, origin, log);
    if (!examInScope(ctx, { cohort_id: cohort.value, semester_id: obj.semester_id ?? null })) return json({ error: "Forbidden", code: "cohort_forbidden" }, 403, origin, log);
    // The pack's cohort is checked unconditionally, resolved the way the
    // content layer resolves it: a legacy NULL/empty stamp is the default
    // cohort's pack, not nobody's. Guarding on truthiness let a scoped
    // admin of another batch schedule that pack — paper and key — for
    // their own students.
    const packCohort = typeof obj.cohort_id === "string" && obj.cohort_id.trim() ? obj.cohort_id.trim() : "default";
    if (!examInScope(ctx, { cohort_id: packCohort, semester_id: obj.semester_id ?? null })) return json({ error: "Forbidden", code: "cohort_forbidden" }, 403, origin, log);
    if (body.folderId != null && examWholeBatches(ctx) !== null && !examWholeBatches(ctx)!.includes(cohort.value)) {
      // Folders are batch-wide: a semester admin schedules unfiled.
      return json({ error: "Forbidden", code: "cohort_forbidden" }, 403, origin, log);
    }
    const folder = await examFolderIdOf(env, body.folderId, cohort.value);
    if (!folder.ok) return json({ error: folder.error }, 400, origin, log);
    // Mirror of the convert claim's sibling guard: a converted exam on this
    // pack means a convert has claimed it (the pack row is retyped a moment
    // later, and the content_type check above then refuses on its own).
    // Scheduling into that window would leave a live exam on a publishable
    // pack. The guard rides the INSERT so create and convert decide against
    // each other inside their writing statements in the same table.
    const inserted = await examDb(env).prepare(
      `INSERT INTO exams (id, content_id, title, duration_minutes, attempts_policy, max_attempts, available_from, available_until,
        release_policy, release_at, notify_email, show_answers, passing_percent, shuffle_questions, shuffle_choices, question_count, language, folder_id, cohort_id, semester_id, status, created_by, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM exams WHERE content_id = ? AND status = 'converted')`
    ).bind(
      examId, contentId, title,
      config.values.durationMinutes, config.values.attemptsPolicy, config.values.maxAttempts,
      config.values.availableFrom, config.values.availableUntil,
      config.values.releasePolicy, config.values.releaseAt, config.values.notifyEmail,
      config.values.showAnswers, config.values.passingPercent,
      config.values.shuffleQuestions, config.values.shuffleChoices,
      pack.length, obj.language ?? "en", folder.id, cohort.value, obj.semester_id ?? null,
      session.user.id, t, t,
      contentId,
    ).run<any>();
    if (Number((inserted as any)?.meta?.changes ?? 0) === 0) {
      return json({ error: "This pack was converted to practice material — it can no longer host an exam.", code: "exam_pack_in_use" }, 409, origin, log);
    }
    await ctx.auditLog(env, session.user.id, "exam_create", examId, { title, contentId, attemptsPolicy: config.values.attemptsPolicy, durationMinutes: config.values.durationMinutes, releaseAt: config.values.releaseAt, folderId: folder.id, cohortId: cohort.value }, log);
    // Creation is the exam's publish moment (status starts 'active';
    // exam packs never go through content publish). Queue the push
    // announcement for the cohort; a future availableFrom defers the
    // fan-out until the exam opens. Best-effort, never fails creation.
    await queueExamPublished(env, { examId, title, cohortId: cohort.value, semesterId: obj.semester_id ?? null, availableFrom: config.values.availableFrom as number | null });
    const exam = await getExam(ctx, examId);
    return json({ exam: adminExamPublic(exam, { attempts: 0, users: 0, submitted: 0, in_progress: 0, pending_grading: 0, avg_score: null }) }, 201, origin, log);
  }

  /* ── Folders: organize exams into a nested browser tree ──────────────── */

  /* GET /v1/admin/exams/folders — the full tree. MUST be matched before the
   *  generic /:id matcher ("folders" is a valid :id). */
  if (request.method === "GET" && path === "/v1/admin/exams/folders") {
    const named = url.searchParams.get("cohort");
    let cohorts: string[] | null = examWholeBatches(ctx);
    if (named !== null && named !== "all") {
      const parsed = parseCohortId(named);
      if (!parsed.ok || !named.trim()) return json({ error: "cohort must name a cohort or all" }, 400, origin, log);
      if (cohorts && !cohorts.includes(parsed.value)) return json({ error: "Forbidden", code: "cohort_forbidden" }, 403, origin, log);
      cohorts = [parsed.value];
    }
    const folders = (await loadExamFolders(env, cohorts)).map((f) => folderPublic(f));
    return json({ folders }, 200, origin, log);
  }

  /* POST /v1/admin/exams/folders — create { name, parentId?, cohortId? }.
   * The folder belongs to one cohort: the body's, else the parent's,
   * else the request scope's. A batch admin creates only in their own. */
  if (request.method === "POST" && path === "/v1/admin/exams/folders") {
    const body = await ctx.readJson(request).catch(bodyFallback(null));
    if (!body || typeof body !== "object") return json({ error: "Malformed request body" }, 400, origin, log);
    const name = folderNameOf(body);
    if (!name) return json({ error: `name is required (1–${EXAM_FOLDER_NAME_MAX} characters)` }, 400, origin, log);
    const parentId = body.parentId == null ? null : (typeof body.parentId === "string" ? body.parentId : "");
    if (parentId === "") return json({ error: "parentId must be null or a folder id" }, 400, origin, log);
    let parentCohort: string | null = null;
    if (parentId != null) {
      const parent = await examDb(env).prepare("SELECT cohort_id FROM exam_folders WHERE id = ?").bind(parentId).first<any>();
      if (!parent) return json({ error: "parentId does not reference an existing folder" }, 400, origin, log);
      parentCohort = folderCohortId(parent);
      if ((await folderDepth(examDb(env), parentId)) >= EXAM_FOLDER_MAX_DEPTH) {
        return json({ error: `Folders nest at most ${EXAM_FOLDER_MAX_DEPTH} levels` }, 400, origin, log);
      }
    }
    const namedCohort = body.cohortId === undefined ? null : parseCohortId(body.cohortId);
    if (namedCohort && !namedCohort.ok) return json({ error: namedCohort.error }, 400, origin, log);
    const folderCohort = namedCohort?.value ?? parentCohort ?? ctx.cohort ?? "default";
    if (parentCohort && folderCohort !== parentCohort) {
      return json({ error: "A folder cannot nest inside another cohort's folder" }, 400, origin, log);
    }
    const wholeBatches = examWholeBatches(ctx);
    if (wholeBatches && !wholeBatches.includes(folderCohort)) {
      return json({ error: "Forbidden", code: "cohort_forbidden" }, 403, origin, log);
    }
    const t = ctx.now();
    const id = ctx.id();
    // Guarded insert: the sibling check rides in the statement, so a
    // racing create answers the 409 below instead of the sibling unique
    // index turning the loser into a 500.
    const inserted = await examDb(env).prepare(
      `INSERT INTO exam_folders (id, cohort_id, parent_id, name, position, created_by, created_at, updated_at)
       SELECT ?, ?, ?, ?, 0, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM exam_folders WHERE COALESCE(NULLIF(trim(cohort_id), ''), 'default') = ? AND COALESCE(parent_id, '') = ? AND lower(name) = lower(?))`
    ).bind(id, folderCohort, parentId, name, session.user.id, t, t, folderCohort, parentId ?? "", name).run();
    if (Number((inserted as any)?.meta?.changes ?? 0) === 0) {
      return json({ error: "A sibling folder with that name already exists" }, 409, origin, log);
    }
    await ctx.auditLog(env, session.user.id, "exam_folder_create", id, { name, parentId, cohortId: folderCohort }, log);
    return json({ folder: folderPublic({ id, cohort_id: folderCohort, parent_id: parentId, name, position: 0, created_at: t, updated_at: t }) }, 201, origin, log);
  }

  /* PATCH /v1/admin/exams/folders/:id — rename, or move within the tree.
   *  Moves are validated against cycles and the depth cap. */
  const folderIdPathMatch = path.match(/^\/v1\/admin\/exams\/folders\/([^/]+)$/);
  if (folderIdPathMatch && (request.method === "PATCH" || request.method === "DELETE")) {
    const folderId = safeDecodePathSegment(folderIdPathMatch[1]);
    const db = examDb(env);
    const folder = await db.prepare("SELECT * FROM exam_folders WHERE id = ?").bind(folderId).first<any>();
    if (!folder) return json({ error: "Folder not found" }, 404, origin, log);
    const wholeBatches = examWholeBatches(ctx);
    if (wholeBatches) {
      // The folder's own cohort decides, empty folder or not: before
      // folders carried one, a batch admin could rename/delete another
      // batch's empty tree. "Not found", never "forbidden" — existence
      // in another cohort is not theirs to learn. A semester admin holds
      // no whole batch, so every folder is not found for them.
      if (!wholeBatches.includes(folderCohortId(folder))) return json({ error: "Folder not found" }, 404, origin, log);
      const subtree = folderSubtreeIds(await loadExamFolders(env, [folderCohortId(folder)]), folderId);
      let outsideCount = 0;
      for (let i = 0; i < subtree.length; i += 50) {
        const chunk = subtree.slice(i, i + 50);
        const ph = chunk.map(() => "?").join(",");
        const outside = await db.prepare(
          `SELECT COUNT(*) AS n FROM exams WHERE folder_id IN (${ph}) AND COALESCE(NULLIF(trim(cohort_id), ''), 'default') NOT IN (${wholeBatches.map(() => "?").join(",")})`,
        ).bind(...chunk, ...wholeBatches).first<any>();
        outsideCount += Number(outside?.n ?? 0);
      }
      if (outsideCount > 0) return json({ error: "Folder not found" }, 404, origin, log);
    }

    if (request.method === "PATCH") {
      const body = await ctx.readJson(request).catch(bodyFallback(null));
      if (!body || typeof body !== "object") return json({ error: "Malformed request body" }, 400, origin, log);
      const name = body.name === undefined ? folder.name : folderNameOf(body);
      if (!name) return json({ error: `name must be 1–${EXAM_FOLDER_NAME_MAX} characters` }, 400, origin, log);
      let parentId: string | null;
      if (body.parentId === undefined) {
        parentId = folder.parent_id == null ? null : String(folder.parent_id);
      } else if (body.parentId === null) {
        parentId = null;
      } else if (typeof body.parentId === "string") {
        parentId = body.parentId;
      } else {
        return json({ error: "parentId must be null or a folder id" }, 400, origin, log);
      }
      if (parentId && parentId !== folderId) {
        const parent = await db.prepare("SELECT cohort_id FROM exam_folders WHERE id = ?").bind(parentId).first<any>();
        if (!parent) return json({ error: "parentId does not reference an existing folder" }, 400, origin, log);
        if (folderCohortId(parent) !== folderCohortId(folder)) {
          return json({ error: "A folder cannot move inside another cohort's folder" }, 400, origin, log);
        }
        const foldersAll = await loadExamFolders(env, [folderCohortId(folder)]);
        const descendants = folderSubtreeIds(foldersAll, folderId);
        if (descendants.includes(parentId)) {
          return json({ error: "A folder cannot be moved inside its own subtree", code: "folder_cycle" }, 400, origin, log);
        }
        // New nesting depth: the new parent's depth plus the moved
        // subtree's whole height. The root alone fitting is not enough —
        // its deepest descendant is what the cap bounds. A rename that
        // keeps the same parent is not a move and stays allowed even
        // for a legacy tree already past the cap.
        const ancestors = await folderDepth(db, parentId);
        const currentParent = folder.parent_id == null ? null : String(folder.parent_id);
        if (parentId !== currentParent && ancestors + folderSubtreeHeight(foldersAll, folderId) > EXAM_FOLDER_MAX_DEPTH) {
          return json({ error: `Folders nest at most ${EXAM_FOLDER_MAX_DEPTH} levels` }, 400, origin, log);
        }
      } else if (parentId === folderId) {
        return json({ error: "A folder cannot be its own parent", code: "folder_cycle" }, 400, origin, log);
      }
      // Guarded update, as create above: the sibling check rides in the
      // statement (excluding this folder), so two renames racing to one
      // name answer one 200 and one 409, never a unique-index 500. The
      // snapshot read above rides along too: absent fields were filled
      // from that row, so without it a rename-only edit racing a move
      // moved the folder back, and a move-only edit racing a rename
      // restored the old name. The snapshot fields (not updated_at
      // alone) are the guard, so a race inside the same millisecond is
      // still caught; IS keeps a NULL parent/cohort comparable. A
      // refused update re-reads to tell the three refusals apart: gone
      // is the 404 it always was, a changed snapshot is folder_changed,
      // and an unchanged snapshot means the sibling clash refused it.
      const renamed = await db.prepare(
        `UPDATE exam_folders SET parent_id = ?, name = ?, updated_at = ? WHERE id = ?
           AND name IS ? AND parent_id IS ? AND cohort_id IS ? AND updated_at IS ?
           AND NOT EXISTS (SELECT 1 FROM exam_folders WHERE COALESCE(NULLIF(trim(cohort_id), ''), 'default') = ? AND COALESCE(parent_id, '') = ? AND lower(name) = lower(?) AND id != ?)`,
      ).bind(
        parentId, name, ctx.now(), folderId,
        folder.name ?? null, folder.parent_id ?? null, folder.cohort_id ?? null, folder.updated_at ?? null,
        folderCohortId(folder), parentId ?? "", name, folderId,
      ).run();
      if (Number((renamed as any)?.meta?.changes ?? 0) === 0) {
        const current = await db.prepare(
          "SELECT name, parent_id, cohort_id, updated_at FROM exam_folders WHERE id = ?",
        ).bind(folderId).first<any>();
        if (!current) return json({ error: "Folder not found" }, 404, origin, log);
        if (
          (current.name ?? null) !== (folder.name ?? null) ||
          (current.parent_id ?? null) !== (folder.parent_id ?? null) ||
          (current.cohort_id ?? null) !== (folder.cohort_id ?? null) ||
          (current.updated_at ?? null) !== (folder.updated_at ?? null)
        ) {
          return json(
            { error: "This folder changed since you read it. Reload it and re-apply your edit.", code: "folder_changed" },
            409, origin, log,
          );
        }
        return json({ error: "A sibling folder with that name already exists" }, 409, origin, log);
      }
      await ctx.auditLog(env, session.user.id, "exam_folder_update", folderId, { name, parentId, previous: { name: folder.name, parentId: folder.parent_id } }, log);
      return json({ folder: folderPublic({ ...folder, parent_id: parentId, name }) }, 200, origin, log);
    }

    /* DELETE /v1/admin/exams/folders/:id[?cascade=1] — the subtree's exams
     *  move up to the deleted folder's parent; cascading removes nested
     *  folders too. Nothing is ever lost to the void. */
    // cascade=yes used to read as no-cascade on a destructive delete;
    // the flag is 1, 0 or absent, refused before anything moves.
    const cascadeParam = url.searchParams.get("cascade");
    if (cascadeParam !== null && cascadeParam !== "1" && cascadeParam !== "0") {
      return json({ error: "cascade must be 1 or 0", code: "invalid_cascade" }, 400, origin, log);
    }
    const cascade = cascadeParam === "1";
    const foldersNow = await loadExamFolders(env, [folderCohortId(folder)]);
    const children = folderChildrenRows(foldersNow, folderId);
    if (children.length > 0 && !cascade) {
      return json({ error: "This folder still contains subfolders — delete them first, or pass cascade=1", code: "folder_not_empty", subfolders: children.length }, 409, origin, log);
    }
    const subtreeIds = folderSubtreeIds(foldersNow, folderId);
    const subtreeSet = new Set(subtreeIds);
    const snapshot = foldersNow.filter((f) => subtreeSet.has(f.id));
    if (!snapshot.some((f) => f.id === folderId)) snapshot.push(folder);
    const destination = snapshot.find((f) => f.id === folderId)?.parent_id ?? null;
    // Claim the tree before anything moves, in one DELETE guarded on
    // the snapshot's structure: every row still sits under the parent
    // and cohort it was read with (IS-compared, so NULLs match), and
    // no newcomer child has attached itself to the subtree. Unguarded,
    // a folder moved in the window still deleted and filed its exams
    // under the parent it had just left, a subfolder created inside
    // an "empty" folder was silently cascade-deleted with it, a
    // descendant moved out of a
    // cascade was deleted from its new home, and a racing delete
    // answered ok with an audit for a delete that landed nowhere.
    // Only structure is guarded, so a racing rename still lands
    // beside the delete. The snapshot rides as one json_each bind,
    // not a placeholder per folder (the bind ceiling).
    const claimed = await db.prepare(
      `WITH snap AS (
         SELECT json_extract(value, '$[0]') AS id,
                json_extract(value, '$[1]') AS parent_id,
                json_extract(value, '$[2]') AS cohort_id
           FROM json_each(?)
       )
       DELETE FROM exam_folders
        WHERE id IN (SELECT id FROM snap)
          AND (SELECT COUNT(*) FROM snap
                JOIN exam_folders f ON f.id = snap.id
                 AND f.parent_id IS snap.parent_id
                 AND f.cohort_id IS snap.cohort_id) = (SELECT COUNT(*) FROM snap)
          AND NOT EXISTS (SELECT 1 FROM exam_folders c
                           WHERE c.parent_id IN (SELECT id FROM snap)
                             AND c.id NOT IN (SELECT id FROM snap))`,
    ).bind(JSON.stringify(snapshot.map((f) => [f.id, f.parent_id ?? null, f.cohort_id ?? null]))).run();
    if (Number((claimed as any)?.meta?.changes ?? 0) !== subtreeIds.length) {
      // The claim landed nowhere; re-read to tell the refusals apart,
      // as the PATCH door does: gone is the 404 it always was, a
      // non-cascade folder that gained a child is folder_not_empty,
      // anything else that moved is folder_changed. Nothing was
      // moved or audited.
      const current = await db.prepare("SELECT id FROM exam_folders WHERE id = ?").bind(folderId).first<any>();
      if (!current) return json({ error: "Folder not found" }, 404, origin, log);
      if (!cascade) {
        const nowChildren = folderChildrenRows(await loadExamFolders(env, [folderCohortId(folder)]), folderId);
        if (nowChildren.length > 0) {
          return json({ error: "This folder still contains subfolders — delete them first, or pass cascade=1", code: "folder_not_empty", subfolders: nowChildren.length }, 409, origin, log);
        }
      }
      return json(
        { error: "This folder changed since you read it. Reload it and re-apply your edit.", code: "folder_changed" },
        409, origin, log,
      );
    }
    // Only a landed claim moves the exams: up to the snapshot parent
    // if it still exists, else unfiled — never under a folder deleted
    // in the window.
    const moveExams = await db.prepare(
      `UPDATE exams SET folder_id = CASE WHEN ? IS NOT NULL AND EXISTS (SELECT 1 FROM exam_folders WHERE id = ?) THEN ? ELSE NULL END,
              updated_at = ?
        WHERE folder_id IN (SELECT value FROM json_each(?))`,
    ).bind(destination, destination, destination, ctx.now(), JSON.stringify(subtreeIds)).run();
    await ctx.auditLog(env, session.user.id, "exam_folder_delete", folderId, { name: folder.name, cascade, movedExams: moveExams.meta?.changes ?? 0, deletedFolders: subtreeIds.length }, log);
    return json({ ok: true, movedExams: moveExams.meta?.changes ?? 0, deletedFolders: claimed.meta?.changes ?? subtreeIds.length }, 200, origin, log);
  }

  /* GET /v1/admin/exams/grading — the manual grading queue: every submitted
   *  attempt with written answers still awaiting a grade. Packs load through
   *  the shared cache, so a full queue costs one parse per distinct exam.
   *  Usernames resolve from the core users table (chunked IN(), one round
   *  trip per 40 students — no cross-database JOIN). */
  const gradingMatch = path === "/v1/admin/exams/grading";
  if (request.method === "GET" && gradingMatch) {
    const gradingScope = ctx.actorPairs !== undefined && ctx.actorPairs !== null
      ? examPairPredicate(ctx.actorPairs)
      : ctx.actorBatches
        ? { clause: ` AND COALESCE(NULLIF(trim(e.cohort_id), ''), 'default') IN (${ctx.actorBatches.map(() => "?").join(", ") || "NULL"})`, params: ctx.actorBatches }
        : { clause: "", params: [] as string[] };
    const rows = await examDb(env).prepare(
      `SELECT a.id, a.exam_id, a.user_id, a.attempt_number, a.status, a.started_at, a.deadline_at,
              a.submitted_at, a.time_spent_ms, a.score_percent, a.correct_count, a.total_questions,
              a.auto_submitted, a.grading_status, a.graded_at,
              a.answers, a.answers_compressed, a.question_results, a.question_results_compressed,
              e.title AS exam_title
       FROM exam_attempts a JOIN exams e ON e.id = a.exam_id
       WHERE a.grading_status = 'pending' AND a.status IN ('submitted','expired')${gradingScope.clause}
       ORDER BY a.submitted_at ASC LIMIT 100`
    ).bind(...gradingScope.params).all<any>();
    const attempts = rows.results ?? [];
    const users = await usersById(ctx.env, attempts.map((a: any) => a.user_id));
    const packByExam = new Map<string, ExamItem[]>();
    const out: any[] = [];
    for (const a of attempts) {
      let pack = packByExam.get(a.exam_id);
      if (pack === undefined) {
        const exam = await getExam(ctx, a.exam_id);
        const loaded = exam ? await loadExamPack(ctx, exam) : null;
        pack = loaded?.pack ?? [];
        packByExam.set(a.exam_id, pack);
      }
      const answers = (await decodeBlob(a.answers, a.answers_compressed)) ?? {};
      const results = (await decodeBlob(a.question_results, a.question_results_compressed)) ?? [];
      const verdictById = new Map<string, any>((results as any[]).map((r) => [r.id, r]));
      const user = users.get(a.user_id);
      const written = pack
        .filter((item) => item.type === "written")
        .map((item) => {
          const v = verdictById.get(item.id);
          return {
            id: item.id,
            prompt: item.question,
            ...(item.images != null ? { images: item.images } : {}),
            ...(item.wordLimit != null ? { wordLimit: item.wordLimit } : {}),
            ...(item.modelAnswer ? { modelAnswer: item.modelAnswer } : {}),
            ...(item.rubric ? { rubric: item.rubric } : {}),
            studentAnswer: typeof answers[item.id] === "string" ? answers[item.id] : "",
            graded: v ? !v.pending : false,
            score: v?.score != null ? Math.round(v.score * 1000) / 10 : null,
            feedback: v?.feedback ?? null,
          };
        });
      out.push({
        attempt: { ...attemptPublic(a), userId: a.user_id, username: user?.username ?? a.user_id, displayName: user?.display_name ?? "" },
        exam: { id: a.exam_id, title: a.exam_title },
        written,
      });
    }
    return json({ queue: out, serverTime: ctx.now() }, 200, origin, log);
  }

  /* GET /v1/admin/exams/grading/export[.csv][?examId=…] — pending written
   *  answers for offline grading: JSON for LLM pipelines, CSV for spreadsheets
   *  (Excel/Sheets round-trip). MUST be matched before the /:id routes (a
   *  bare "grading" would be a valid exam id). */
  if (request.method === "GET" && (path === "/v1/admin/exams/grading/export.csv" || path === "/v1/admin/exams/grading/export")) {
    // Absent is every exam's pending written answers; a present-but-blank
    // examId used to widen to that same all-exams export (student answers
    // and model answers included) answering ok.
    const examIdParam = url.searchParams.get("examId");
    if (examIdParam !== null && !examIdParam.trim()) return json({ error: "examId must name an exam or be omitted" }, 400, origin, log);
    const examIdFilter = examIdParam?.trim() || null;
    return path.endsWith(".csv") ? gradingExportCsv(ctx, examIdFilter) : gradingExport(ctx, examIdFilter);
  }

  /* POST /v1/admin/exams/grading/import — apply graded written answers in
   *  bulk. Body is either JSON ({grades: [{attemptId, questionId, score 0–100,
   *  feedback?}]}) or the CSV the /grading/export.csv round-trip produces
   *  (content-type text/csv; columns matched by header name). Each attempt
   *  runs through the SAME scoring path as the manual queue (recomputed
   *  verdict + incremental stats); grades on attempts that are not pending
   *  submission are reported per-entry, never fail the batch. Optional
   *  examId pins the import to one exam; changing a standing mark after
   *  release needs allowRegrade, and blank answers are never graded.
   *  Refused grades are named in `skipped`; `invalid` counts malformed
   *  entries only. */
  if (request.method === "POST" && path === "/v1/admin/exams/grading/import") {
    // Optional scoping, from the query string (the CSV form has no body
    // fields) or the JSON body: examId pins the import to one exam, so a
    // file exported for one sitting cannot land on another's attempts;
    // allowRegrade is the explicit word needed before an import may
    // change a mark on an exam whose results are already released.
    // false/0 (and examId: null) spell "absent", the way a client that
    // always serialises its options sends them.
    const examIdParam = url.searchParams.get("examId");
    const allowRegradeParam = url.searchParams.get("allowRegrade");
    if (examIdParam !== null && !examIdParam.trim()) return json({ error: "examId must name an exam or be omitted" }, 400, origin, log);
    let queryAllowRegrade: boolean | null = null;
    if (allowRegradeParam !== null) {
      const value = allowRegradeParam.trim().toLowerCase();
      if (value === "1" || value === "true") queryAllowRegrade = true;
      else if (value === "0" || value === "false") queryAllowRegrade = false;
      else return json({ error: "allowRegrade must be 1, true, 0 or false when present" }, 400, origin, log);
    }
    let importExamId = examIdParam?.trim() || null;
    let allowRegrade = queryAllowRegrade === true;
    const contentType = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    let body: unknown = null;
    let csvInvalid = 0;
    if (contentType === "text/csv") {
      // The JSON half of this route reads through the 1 MB-capped
      // readJson; the CSV half buffered unbounded text and parsed every
      // row before the grade caps applied. 30 MB is the worker's existing
      // large-body ceiling (readJsonLarge), far past a 5,000-grade file.
      let text: string;
      try {
        text = await requestBodyText(request, 30_000_000);
      } catch {
        return json({ error: "Grading import file is too large" }, 413, origin, log);
      }
      const parsed = normalizeGradingCsv(text);
      body = { grades: parsed.grades };
      csvInvalid = parsed.invalid;
    } else {
      body = await ctx.readJson(request).catch(bodyFallback(null));
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const namedExam = (body as any).examId;
        if (namedExam !== undefined && namedExam !== null) {
          if (typeof namedExam !== "string" || !namedExam.trim()) return json({ error: "examId must name an exam or be omitted" }, 400, origin, log);
          if (importExamId && importExamId !== namedExam.trim()) return json({ error: "examId in the query and body disagree" }, 400, origin, log);
          importExamId = namedExam.trim();
        }
        const namedRegrade = (body as any).allowRegrade;
        if (namedRegrade !== undefined && namedRegrade !== null) {
          if (namedRegrade !== true && namedRegrade !== false && namedRegrade !== 1 && namedRegrade !== 0) {
            return json({ error: "allowRegrade must be true, false, 1 or 0 when present" }, 400, origin, log);
          }
          const bodyAllowRegrade = namedRegrade === true || namedRegrade === 1;
          if (queryAllowRegrade !== null && queryAllowRegrade !== bodyAllowRegrade) {
            return json({ error: "allowRegrade in the query and body disagree" }, 400, origin, log);
          }
          allowRegrade = bodyAllowRegrade;
        }
      }
    }
    const { grades, invalid } = normalizeGradingImport(body);
    if (grades.length === 0) {
      return json({ error: "No valid grades in the request — expected {grades: [{attemptId, questionId, score, feedback?}]} or a CSV from /grading/export.csv" }, 400, origin, log);
    }
    const byAttempt = new Map<string, Record<string, { score: number; feedback?: string }>>();
    for (const g of grades) {
      const map = byAttempt.get(g.attemptId) ?? {};
      map[g.questionId] = { score: g.score, ...(g.feedback ? { feedback: g.feedback } : {}) };
      byAttempt.set(g.attemptId, map);
    }
    const attemptIds = [...byAttempt.keys()].slice(0, GRADING_IMPORT_MAX_ATTEMPTS);
    const truncatedAttempts = byAttempt.size - attemptIds.length;
    let applied = 0;
    let stillPendingTotal = 0;
    const touchedExams = new Set<string>();
    const errors: Array<{ attemptId: string; error: string }> = [];
    // Grades the blank/released filter refused, per question: a partial
    // skip (one blank among applied marks) must be as visible as a whole
    // attempt refused, and neither is a malformed entry, so neither
    // folds into `invalid`.
    const skipped: Array<{ attemptId: string; questionId: string; reason: SkippedImportGrade["reason"] }> = [];
    const db = examDb(env);
    const changes: Array<{ attemptId: string; examId: string; previousScorePercent: number | null; scorePercent: number; items: number }> = [];
    let changesTruncated = 0;
    // Fetch the attempts in chunked IN reads, not one point read per
    // attempt: a full 200-attempt import sent 200 SELECTs before grading
    // anything, and 200 more getExam reads for what is usually one exam.
    // 90 ids a chunk stays under D1's 100-bind ceiling; the rows read are
    // the same rows. A snapshot taken up front is safe here because
    // persistWrittenGrades guards its UPDATE on the standing
    // question_results and re-reads on a lost guard, so an attempt graded
    // concurrently mid-import still settles against the fresh verdict —
    // and the blank/released filter re-runs on that fresh verdict, so
    // the snapshot never decides a refusal either.
    const attemptById = new Map<string, any>();
    for (let i = 0; i < attemptIds.length; i += 90) {
      const chunk = attemptIds.slice(i, i + 90);
      const rows = await db.prepare(
        `SELECT * FROM exam_attempts WHERE id IN (${chunk.map(() => "?").join(", ")})`,
      ).bind(...chunk).all<any>();
      for (const row of rows.results ?? []) attemptById.set(row.id, row);
    }
    // One getExam per distinct exam in the import. The release check
    // below still re-reads fresh: released_at is the field that must not
    // be served from this memo.
    const examById = new Map<string, any>();
    for (const attemptId of attemptIds) {
      const attempt = attemptById.get(attemptId);
      if (!attempt) {
        errors.push({ attemptId, error: "not_found" });
        continue;
      }
      if (attempt.status !== "submitted" && attempt.status !== "expired") {
        errors.push({ attemptId, error: "not_submitted" });
        continue;
      }
      if (!examById.has(attempt.exam_id)) examById.set(attempt.exam_id, await getExam(ctx, attempt.exam_id));
      const exam = examById.get(attempt.exam_id);
      if (!exam) {
        errors.push({ attemptId, error: "exam_unavailable" });
        continue;
      }
      if (!examInScope(ctx, exam)) {
        errors.push({ attemptId, error: "not_found" });
        continue;
      }
      // The exam pin is checked only after cohort scope: an out-of-scope
      // attempt answers not_found either way, so the pin can never be
      // used to probe which exam another cohort's attempt belongs to.
      if (importExamId && attempt.exam_id !== importExamId) {
        errors.push({ attemptId, error: "wrong_exam" });
        continue;
      }
      const loaded = await loadExamPack(ctx, exam);
      if (!loaded) {
        errors.push({ attemptId, error: "pack_unavailable" });
        continue;
      }
      const results = resultsArray(await decodeBlob(attempt.question_results, attempt.question_results_compressed));
      const attemptGrades = byAttempt.get(attemptId)!;
      let graded: Awaited<ReturnType<typeof persistWrittenGrades>>;
      try {
        graded = await persistWrittenGrades(ctx, exam.id, attempt, results, attemptGrades, session.user.id, {
          // Re-evaluated by persistWrittenGrades on every round against
          // the standing results/answers and a FRESH released_at: the
          // upfront snapshot and the exam memo above are exactly what a
          // concurrent grader or a release landing mid-import makes
          // stale, and the retry must refuse what the snapshot allowed.
          filterGrades: async (standingResults, standingAttempt) => {
            const answers = answersRecord(await decodeBlob(standingAttempt.answers, standingAttempt.answers_compressed));
            const resultById = new Map<string, any>((standingResults as any[]).map((r) => [r?.id, r]));
            const refusalById = new Map<string, SkippedImportGrade["reason"]>();
            let changesStandingMark = false;
            for (const questionId of Object.keys(attemptGrades)) {
              const standing = resultById.get(questionId);
              // A blank written answer already settled itself at zero; an
              // import row naming it (a stale export, a shifted column)
              // must not invent a mark for text that was never written.
              // The answer blob is the record, with the verdict's chosen
              // text as the fallback for rows graded before it was kept.
              const answerText = typeof answers[questionId] === "string" ? answers[questionId] : typeof standing?.chosen === "string" ? standing.chosen : "";
              if (standing?.type === "written" && answerText.trim().length === 0) {
                refusalById.set(questionId, "blank_answer");
              } else if (standing?.type === "written" && !standing.pending) {
                changesStandingMark = true;
              }
            }
            // Once results are released, changing a standing mark needs
            // the explicit allowRegrade word; first-time grading of a
            // still pending answer stays allowed so a manual release
            // cannot strand ungraded work. The fresh read is only owed
            // when a standing mark is actually at stake.
            if (!allowRegrade && changesStandingMark) {
              const freshExam = await db.prepare("SELECT released_at FROM exams WHERE id = ?")
                .bind(exam.id).first<any>();
              if (freshExam?.released_at != null) {
                for (const questionId of Object.keys(attemptGrades)) {
                  const standing = resultById.get(questionId);
                  if (!refusalById.has(questionId) && standing?.type === "written" && !standing.pending) {
                    refusalById.set(questionId, "already_released");
                  }
                }
              }
            }
            const kept: Record<string, { score: number; feedback?: string }> = {};
            const refused: SkippedImportGrade[] = [];
            for (const [questionId, grade] of Object.entries(attemptGrades)) {
              const reason = refusalById.get(questionId);
              if (reason) refused.push({ questionId, reason });
              else kept[questionId] = grade;
            }
            return { grades: kept, skipped: refused };
          },
          ...(allowRegrade ? {} : { guardReleasedExamId: exam.id }),
        });
      } catch {
        // One attempt under continuous concurrent grading must not kill the
        // whole import after earlier attempts already applied.
        errors.push({ attemptId, error: "grading_conflict" });
        continue;
      }
      const { verdict, gradedIds, previous } = graded;
      for (const refusal of graded.skipped) skipped.push({ attemptId, ...refusal });
      if (gradedIds.length === 0) {
        errors.push({
          attemptId,
          error: graded.skipped.some((s) => s.reason === "already_released")
            ? "already_released"
            : graded.skipped.some((s) => s.reason === "blank_answer")
              ? "blank_answer"
              : "no_written_items_matched",
        });
        continue;
      }
      applied += gradedIds.length;
      stillPendingTotal += verdict.writtenPending;
      touchedExams.add(exam.id);
      // The import overwrites every mark it touches in place, so this list is
      // the only record of what they were. Bounded, with the count kept for
      // whatever falls past the cap: an import of a thousand attempts must
      // still say how many marks it changed, even when it cannot name them all.
      if (changes.length < GRADING_IMPORT_MAX_AUDIT_CHANGES) {
        changes.push({ attemptId, examId: exam.id, previousScorePercent: previous.scorePercent, scorePercent: verdict.scorePercent, items: previous.items.length });
      } else {
        changesTruncated += 1;
      }
    }
    // Immediate-release exams fire when the whole sitting settles — the
    // last written grade AND no attempt still in progress — checked
    // across the whole exam, not just the imported attempts. The fresh
    // rows ride chunked reads (90 ids a chunk, under the bind ceiling);
    // released_at is re-read fresh, never the memo above. The settled
    // guard rides the flip statement itself (maybeReleaseImmediateExam),
    // so no separate pending count is read here. Columns are the ones
    // the release path reads (id, title and notify_email for the email
    // fan-out).
    const touchedIds = [...touchedExams];
    const freshById = new Map<string, any>();
    for (let i = 0; i < touchedIds.length; i += 90) {
      const chunk = touchedIds.slice(i, i + 90);
      const rows = await db.prepare(
        `SELECT id, title, notify_email, released_at, release_policy FROM exams WHERE id IN (${chunk.map(() => "?").join(", ")})`,
      ).bind(...chunk).all<any>();
      for (const row of rows.results ?? []) freshById.set(row.id, row);
    }
    for (const examId of touchedIds) {
      await maybeReleaseImmediateExam(ctx, freshById.get(examId));
    }
    // The exam id goes on the row: someone reading the log a term later needs
    // to know which exam a change belongs to without correlating timestamps.
    // One exam is the subject; a multi-exam import names them in the detail.
    const auditExams = [...touchedExams];
    await ctx.auditLog(env, session.user.id, "exam_grading_import", auditExams.length === 1 ? auditExams[0] : null, {
      applied,
      attempts: attemptIds.length,
      invalid: invalid + csvInvalid,
      errors: errors.length,
      stillPending: stillPendingTotal,
      examIds: auditExams,
      // The scoping the import ran under and what the filter refused:
      // without these the row cannot say whether a post-release mark
      // changed under the explicit word or an unpinned file wandered.
      importExamId,
      allowRegrade,
      skipped: skipped.length,
      skipBreakdown: {
        blank_answer: skipped.filter((s) => s.reason === "blank_answer").length,
        already_released: skipped.filter((s) => s.reason === "already_released").length,
      },
      changes,
      changesTruncated,
    }, log);
    return json({
      ok: true,
      applied,
      invalid: invalid + csvInvalid,
      attemptsTouched: attemptIds.length - errors.length,
      stillPending: stillPendingTotal,
      ...(truncatedAttempts > 0 ? { truncatedAttempts } : {}),
      ...(skipped.length > 0 ? { skipped: skipped.slice(0, 50), skippedCount: skipped.length } : {}),
      ...(errors.length > 0 ? { errors: errors.slice(0, 50) } : {}),
    }, 200, origin, log);
  }

  /* Per-exam routes. The CSV route must be matched before the generic
   *  action matcher — "scores.csv" is not in its alternation. */
  const scoresCsvMatch = path.match(/^\/v1\/admin\/exams\/([^/]+)\/scores\.csv$/);
  if (request.method === "GET" && scoresCsvMatch) {
    const exam = await getExam(ctx, scoresCsvMatch[1]);
    if (!exam || !examInScope(ctx, exam)) return json({ error: "Exam not found" }, 404, origin, log);
    return examScoresCsv(ctx, exam);
  }

  const idMatch = path.match(/^\/v1\/admin\/exams\/([^/]+)(?:\/(close|release|scores|convert))?$/);
  const attemptMatch = path.match(/^\/v1\/admin\/exams\/([^/]+)\/attempts\/([^/]+)(?:\/(grade))?$/);
  if (!idMatch && !attemptMatch) return json({ error: "Not found" }, 404, origin, log);
  const examId = idMatch ? idMatch[1] : attemptMatch![1];
  const action = idMatch ? idMatch[2] : undefined;
  const exam = await getExam(ctx, examId);
  if (!exam || !examInScope(ctx, exam)) return json({ error: "Exam not found" }, 404, origin, log);

  /* PATCH /v1/admin/exams/:id — config edits (affect NEW attempts only). */
  if (request.method === "PATCH" && !action) {
    const body = await ctx.readJson(request).catch(bodyFallback(null));
    if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
    const config = parseExamConfig({ ...examConfigFromRow(exam), ...body });
    if (!config.ok) return json({ error: config.error }, 400, origin, log);
    // Same rule on edit: an invalid title kept the stored one (or
    // clipped) while the save answered ok.
    if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.trim().length > 200)) {
      return json({ error: "title must be a string of at most 200 characters" }, 400, origin, log);
    }
    const title = (typeof body.title === "string" && body.title.trim()) ? body.title.trim() : exam.title;
    let questionCount = Number(exam.question_count ?? 0);
    // refreshQuestionCount: "true" used to keep the stale stored
    // count while answering ok.
    const refreshQuestionCount = parseBooleanFlag(body.refreshQuestionCount, false);
    if (refreshQuestionCount === null) return json({ error: "refreshQuestionCount must be a boolean" }, 400, origin, log);
    if (refreshQuestionCount) {
      const loaded = await loadExamPack(ctx, exam);
      if (!loaded) return json({ error: "The exam pack draft has no valid items" }, 400, origin, log);
      questionCount = loaded.pack.length;
    }
    // folderId moves are independent of the schedule config: a bare
    // re-filing PATCH must not re-dirty the exam's config columns.
    const onlyFolder = body.folderId !== undefined && Object.keys(body).every((k) => k === "folderId");
    const cohort = body.cohortId === undefined ? { ok: true as const, value: exam.cohort_id?.trim() || "default" } : parseCohortId(body.cohortId);
    if (cohort.ok && !examInScope(ctx, { cohort_id: cohort.value, semester_id: exam.semester_id ?? null })) return json({ error: "Forbidden", code: "cohort_forbidden" }, 403, origin, log);
    if (!cohort.ok) return json({ error: cohort.error }, 400, origin, log);
    let folderId: string | null = null;
    if (body.folderId !== undefined) {
      const folder = await examFolderIdOf(env, body.folderId, cohort.value);
      if (!folder.ok) return json({ error: folder.error }, 400, origin, log);
      folderId = folder.id;
    } else if (exam.folder_id && cohort.value !== (exam.cohort_id?.trim() || "default")) {
      // Moving the exam to another cohort while it sits in a folder of
      // the old one would file it in another tenant's tree.
      const folder = await examFolderIdOf(env, exam.folder_id, cohort.value);
      if (!folder.ok) return json({ error: "Move the exam out of its folder before changing its cohort" }, 400, origin, log);
    }
    // Guarded on the snapshot read above: absent fields were filled
    // from that row, so a bare WHERE id = ? let a stale PATCH
    // overwrite an edit that landed in between — a title-only edit
    // racing a duration + cohort move restored both, an edit racing
    // a convert landed on the converted exam and queued it a fresh
    // announcement, and an edit racing a delete audited and
    // announced a gone exam before throwing on the read-back. The
    // snapshot fields (not updated_at alone) are the guard, so a
    // race inside the same millisecond is still caught; IS keeps
    // NULL config values comparable. Status rides along because the
    // announcement decision below reads it from the same snapshot.
    // A config edit that also re-files is one statement, so the
    // folder move cannot land after the config half refused; a
    // folder-only re-filing still touches no config column. Zero
    // rows changed is a 409, nothing written.
    const snapshotGuard =
      "title IS ? AND duration_minutes IS ? AND attempts_policy IS ? AND max_attempts IS ?" +
      " AND available_from IS ? AND available_until IS ? AND release_policy IS ? AND release_at IS ?" +
      " AND notify_email IS ? AND show_answers IS ? AND passing_percent IS ? AND shuffle_questions IS ?" +
      " AND shuffle_choices IS ? AND question_count IS ? AND cohort_id IS ? AND folder_id IS ?" +
      " AND status IS ? AND updated_at IS ?";
    const snapshot = [
      exam.title ?? null, exam.duration_minutes ?? null, exam.attempts_policy ?? null,
      exam.max_attempts ?? null, exam.available_from ?? null, exam.available_until ?? null,
      exam.release_policy ?? null, exam.release_at ?? null, exam.notify_email ?? null,
      exam.show_answers ?? null, exam.passing_percent ?? null, exam.shuffle_questions ?? null,
      exam.shuffle_choices ?? null, exam.question_count ?? null, exam.cohort_id ?? null,
      exam.folder_id ?? null, exam.status ?? null, exam.updated_at ?? null,
    ];
    const written = onlyFolder
      ? await examDb(env).prepare(
          `UPDATE exams SET folder_id = ?, updated_at = ? WHERE id = ? AND ${snapshotGuard}`,
        ).bind(folderId, ctx.now(), examId, ...snapshot).run<any>()
      : await examDb(env).prepare(
          `UPDATE exams SET title = ?, duration_minutes = ?, attempts_policy = ?, max_attempts = ?, available_from = ?, available_until = ?,
           release_policy = ?, release_at = ?, notify_email = ?, show_answers = ?, passing_percent = ?, shuffle_questions = ?, shuffle_choices = ?, question_count = ?, cohort_id = ?,${body.folderId !== undefined ? " folder_id = ?," : ""} updated_at = ? WHERE id = ? AND ${snapshotGuard}`,
        ).bind(
          title, config.values.durationMinutes, config.values.attemptsPolicy, config.values.maxAttempts,
          config.values.availableFrom, config.values.availableUntil, config.values.releasePolicy,
          config.values.releaseAt, config.values.notifyEmail, config.values.showAnswers,
          config.values.passingPercent, config.values.shuffleQuestions, config.values.shuffleChoices,
          questionCount, cohort.value, ...(body.folderId !== undefined ? [folderId] : []),
          ctx.now(), examId, ...snapshot,
        ).run<any>();
    if (Number((written as any)?.meta?.changes ?? 0) === 0) {
      return json(
        { error: "This exam changed since you read it. Reload it and re-apply your edit.", code: "exam_changed" },
        409, origin, log,
      );
    }
    await ctx.auditLog(env, session.user.id, "exam_update", examId, { title, releaseAt: config.values.releaseAt, notifyEmail: config.values.notifyEmail, folderId: body.folderId !== undefined ? folderId : undefined, cohortId: body.cohortId !== undefined ? cohort.value : undefined }, log);
    if (!onlyFolder) {
      // Editing a closed/converted exam must not announce it: sync
      // would queue a fresh announcement for an exam students cannot
      // start. Dropping also tombstones any announcement still
      // pending from before the close.
      if (exam.status === "closed" || exam.status === "converted") {
        await dropExamPublished(env, examId);
      } else {
        await syncExamPublished(env, { examId, title, cohortId: cohort.value, semesterId: exam.semester_id ?? null, availableFrom: config.values.availableFrom as number | null });
      }
    }
    let updated = await getExam(ctx, examId);
    // An edit can be the transition that ends the sitting — the window
    // moved into the past, or the policy switched to immediate on an
    // already-closed exam — so it carries the same release check the
    // close route does. The flip's own guards refuse while a new
    // attempt can still start or one is still settling.
    if (!onlyFolder && await maybeReleaseImmediateExam(ctx, updated)) {
      updated = await getExam(ctx, examId);
    }
    return json({ exam: adminExamPublic(updated, null) }, 200, origin, log);
  }

  /* POST /v1/admin/exams/:id/close — stop accepting new attempts. */
  if (request.method === "POST" && action === "close") {
    // Converted is terminal: flipping it back to 'closed' resurrects
    // its attempts in the student results list (which excludes
    // converted) and re-arms convert over a pack that may already be
    // published as a quiz/bank. Guarded on the UPDATE too, so a
    // convert that landed first wins the race honestly.
    if (exam.status === "converted") return json({ error: "This exam was already converted — it cannot be closed", code: "already_converted" }, 409, origin, log);
    const closed = await examDb(env).prepare("UPDATE exams SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND status != 'converted'").bind(ctx.now(), ctx.now(), examId).run<any>();
    if (Number((closed as any)?.meta?.changes ?? 0) === 0) return json({ error: "This exam was already converted — it cannot be closed", code: "already_converted" }, 409, origin, log);
    await dropExamPublished(env, examId);
    // Closing is what ends an immediate exam's sitting when its window
    // has no end: if every attempt already settled, the grades open
    // now; an attempt still in progress flips it on submit instead.
    await maybeReleaseImmediateExam(ctx, { ...exam, status: "closed" });
    await ctx.auditLog(env, session.user.id, "exam_close", examId, { title: exam.title }, log);
    return json({ ok: true }, 200, origin, log);
  }

  /* POST /v1/admin/exams/:id/release — publish grades to students (+ email). */
  if (request.method === "POST" && action === "release") {
    if (exam.status === "converted") return json({ error: "This exam was already converted — its results cannot be released", code: "already_converted" }, 409, origin, log);
    const released = await releaseExamInternal(ctx, exam);
    await ctx.auditLog(env, session.user.id, "exam_release", examId, { title: exam.title, changed: released, notifyEmail: Number(exam.notify_email ?? 1) === 1 }, log);
    return json({ ok: true, changed: released }, 200, origin, log);
  }

  /* GET /v1/admin/exams/:id — one exam in full: schedule config, pack
   *  summary, per-question difficulty stats and the attempts list.
   *  ?include=attempts answers the attempt list only; ?include=scores
   *  answers the scores panel payload below; any other include refuses
   *  instead of silently reading the default view. This route did not
   *  exist: the MCP get_exam tool dispatched here (its header promises
   *  the exact web-admin code path) and every call answered 404. */
  const includeParam = request.method === "GET" && !action && idMatch ? url.searchParams.get("include") : null;
  if (includeParam !== null && includeParam !== "scores" && includeParam !== "attempts") {
    return json({ error: "include must be scores or attempts, or omitted" }, 400, origin, log);
  }
  if (request.method === "GET" && !action && idMatch && includeParam !== "scores") {
    const db = examDb(env);
    const aggByExam = await examAttemptAggregates(db, [examId]);
    const attemptRows = await db.prepare(
      `SELECT id, exam_id, user_id, attempt_number, status, started_at, deadline_at,
              submitted_at, time_spent_ms, score_percent, correct_count, total_questions,
              auto_submitted, grading_status, graded_at
         FROM exam_attempts WHERE exam_id = ? ORDER BY attempt_number ASC LIMIT 2000`
    ).bind(examId).all<any>();
    const attemptList = attemptRows.results ?? [];
    const attemptUsers = await usersById(ctx.env, attemptList.map((a: any) => a.user_id));
    const attempts = attemptList.map((a: any) => ({
      ...attemptPublic(a),
      userId: a.user_id,
      username: attemptUsers.get(a.user_id)?.username ?? a.user_id,
      displayName: attemptUsers.get(a.user_id)?.display_name ?? "",
    }));
    const examPublic = adminExamPublic(exam, aggByExam.get(examId));
    if (includeParam === "attempts") return json({ exam: examPublic, attempts }, 200, origin, log);
    const loaded = await loadExamPack(ctx, exam);
    const byType: Record<string, number> = {};
    for (const item of loaded?.pack ?? []) byType[item.type] = (byType[item.type] ?? 0) + 1;
    const statsRows = await db.prepare(
      "SELECT question_id, attempts, correct, wrong, skipped, score_sum FROM exam_question_stats WHERE exam_id = ? LIMIT 2000"
    ).bind(examId).all<any>();
    const statsById = new Map((statsRows.results ?? []).map((r: any) => [r.question_id, r]));
    const questions = (loaded?.pack ?? []).map((item) => {
      const st = statsById.get(item.id);
      const seen = Number(st?.attempts ?? 0);
      return {
        id: item.id,
        type: item.type,
        stem: item.question.slice(0, 220),
        attempts: seen,
        correct: Number(st?.correct ?? 0),
        wrong: Number(st?.wrong ?? 0),
        skipped: Number(st?.skipped ?? 0),
        avgScore: seen > 0 ? Math.round((Number(st.score_sum) / seen) * 100) / 100 : null,
      };
    });
    return json(
      { exam: examPublic, pack: { itemCount: loaded?.pack.length ?? 0, byType }, questions, attempts },
      200, origin, log,
    );
  }

  /* GET /v1/admin/exams/:id/scores — the scores panel payload. Per-question
   *  analytics come from the precomputed stats table (no blob inflation).
   *  ?include=scores on the detail route answers this same payload. */
  if (request.method === "GET" && (action === "scores" || includeParam === "scores")) {
    const db = examDb(env);
    // Explicit columns, never SELECT *: the panel reads attemptPublic's
    // fields plus user_id and the first attempt's question_order, but *
    // also hauled every attempt's answers / question_results blobs — at
    // 2,000 attempts with ~8 KB blobs that is tens of MB read per panel
    // open for data nothing here touches.
    const attemptRows = await db.prepare(
      `SELECT id, exam_id, user_id, attempt_number, status, started_at, deadline_at,
              submitted_at, time_spent_ms, score_percent, correct_count, total_questions,
              auto_submitted, grading_status, graded_at, question_order
         FROM exam_attempts WHERE exam_id = ? ORDER BY attempt_number ASC LIMIT 2000`
    ).bind(examId).all<any>();
    const attempts = attemptRows.results ?? [];
    const users = await usersById(ctx.env, attempts.map((a: any) => a.user_id));
    const statsRows = await db.prepare(
      "SELECT question_id, attempts, correct, wrong, skipped, score_sum FROM exam_question_stats WHERE exam_id = ? LIMIT 2000"
    ).bind(examId).all<any>();
    const statsById = new Map((statsRows.results ?? []).map((r: any) => [r.question_id, r]));
    // Question metadata (stem preview + type + correct answer) from the draft.
    let questions: any[] = [];
    const loaded = await loadExamPack(ctx, exam);
    if (loaded) {
      const orderById = new Map<string, number>();
      try {
        const order = attempts[0]?.question_order ? JSON.parse(attempts[0].question_order) : [];
        order.forEach((qid: string, i: number) => orderById.set(qid, i));
      } catch {}
      questions = loaded.pack.map((item, i) => {
        const s = statsById.get(item.id);
        const attemptsN = Number(s?.attempts ?? 0);
        const scoreSum = Number(s?.score_sum ?? 0);
        return {
          id: item.id,
          type: item.type,
          index: orderById.has(item.id) ? orderById.get(item.id)! : i,
          stem: item.question.slice(0, 220),
          answer: item.type === "written" ? null : Number(item.correct),
          optionsCount: item.options?.length ?? 0,
          ...(item.type === "written" ? { modelAnswer: item.modelAnswer ?? "", rubric: item.rubric ?? [] } : {}),
          attempts: attemptsN,
          correct: Number(s?.correct ?? 0),
          wrong: Number(s?.wrong ?? 0),
          skipped: Number(s?.skipped ?? 0),
          avgScorePercent: attemptsN > 0 ? Math.round((scoreSum / attemptsN) * 10) / 10 : null,
        };
      });
      questions.sort((a, b) => a.index - b.index);
    }
    const scored = attempts.filter((a) => a.score_percent != null);
    const avgScore = scored.length > 0 ? scored.reduce((sum, a) => sum + Number(a.score_percent), 0) / scored.length : null;
    const bestByUser = new Map<string, number>();
    for (const a of scored) {
      const prev = bestByUser.get(a.user_id);
      if (prev == null || Number(a.score_percent) > prev) bestByUser.set(a.user_id, Number(a.score_percent));
    }
    const passMark = exam.passing_percent == null ? null : Number(exam.passing_percent);
    const passedUsers = passMark == null ? null : [...bestByUser.values()].filter((s) => s >= passMark).length;
    const fullyGraded = attempts.filter((a) => (a.grading_status ?? "auto") !== "pending");
    return json({
      exam: adminExamPublic(exam, {
        attempts: attempts.filter((a) => a.status !== "abandoned").length,
        users: new Set(attempts.filter((a) => a.status !== "abandoned").map((a) => a.user_id)).size,
        submitted: attempts.filter((a) => a.status === "submitted" || a.status === "expired").length,
        in_progress: attempts.filter((a) => a.status === "in_progress").length,
        pending_grading: attempts.filter((a) => a.grading_status === "pending").length,
        avg_score: fullyGraded.length > 0
          ? fullyGraded.reduce((sum, a) => sum + Number(a.score_percent ?? 0), 0) / fullyGraded.length
          : avgScore,
      }),
      attempts: attempts.map((a) => ({
        ...attemptPublic(a),
        userId: a.user_id,
        username: users.get(a.user_id)?.username ?? a.user_id,
        displayName: users.get(a.user_id)?.display_name ?? "",
      })),
      questions,
      summary: {
        attemptedUsers: new Set(attempts.filter((a) => a.status !== "abandoned").map((a) => a.user_id)).size,
        totalAttempts: attempts.filter((a) => a.status !== "abandoned").length,
        submittedAttempts: attempts.filter((a) => a.status === "submitted" || a.status === "expired").length,
        inProgressAttempts: attempts.filter((a) => a.status === "in_progress").length,
        pendingGradingAttempts: attempts.filter((a) => a.grading_status === "pending").length,
        avgScorePercent: avgScore == null ? null : Math.round(avgScore * 10) / 10,
        passMark,
        passedUsers,
      },
    }, 200, origin, log);
  }

  /* GET /v1/admin/exams/:id/attempts/:attemptId — one attempt in full,
   *  including the student's written answers and the answer key. */
  if (request.method === "GET" && attemptMatch && !attemptMatch[3]) {
    const attempt = await examDb(env).prepare("SELECT * FROM exam_attempts WHERE id = ? AND exam_id = ?")
      .bind(attemptMatch[2], examId).first<any>();
    if (!attempt) return json({ error: "Attempt not found" }, 404, origin, log);
    const user = (await usersById(ctx.env, [attempt.user_id])).get(attempt.user_id);
    const answers = (await decodeBlob(attempt.answers, attempt.answers_compressed)) ?? {};
    const results = (await decodeBlob(attempt.question_results, attempt.question_results_compressed)) ?? [];
    const loaded = await loadExamPack(ctx, exam);
    const items = (loaded?.pack ?? []).map((item) => {
      const v = (results as any[]).find((r) => r?.id === item.id);
      return {
        id: item.id,
        type: item.type,
        question: item.question,
        ...(item.images != null ? { images: item.images } : {}),
        ...(item.passage ? { passage: item.passage } : {}),
        ...(item.emq ? { emq: item.emq } : {}),
        ...(item.type !== "written" ? { options: item.options, answer: Number(item.correct), explanation: item.explanation ?? "" } : { modelAnswer: item.modelAnswer ?? "", rubric: item.rubric ?? [], wordLimit: item.wordLimit ?? null }),
        chosen: v?.chosen ?? (answers[item.id] ?? null),
        correct: v?.correct ?? null,
        score: v?.score ?? null,
        pending: v?.pending ?? false,
        feedback: v?.feedback ?? null,
      };
    });
    return json({
      attempt: { ...attemptPublic(attempt), userId: attempt.user_id, username: user?.username ?? attempt.user_id, displayName: user?.display_name ?? "" },
      answers,
      questionResults: results,
      items,
    }, 200, origin, log);
  }

  /* POST /v1/admin/exams/:id/attempts/:attemptId/grade — grade the written
   *  parts of a submitted attempt. Body: {written: {questionId: {score:
   *  0–100, feedback?}}}. Scores can be revised any time before release. */
  if (request.method === "POST" && attemptMatch && attemptMatch[3] === "grade") {
    const attempt = await examDb(env).prepare(
      "SELECT * FROM exam_attempts WHERE id = ? AND exam_id = ?"
    ).bind(attemptMatch[2], examId).first<any>();
    if (!attempt) return json({ error: "Attempt not found" }, 404, origin, log);
    if (attempt.status !== "submitted" && attempt.status !== "expired") {
      return json({ error: "Only submitted attempts can be graded", code: "not_submitted" }, 409, origin, log);
    }
    const body = await ctx.readJson(request).catch(bodyFallback(null));
    const rawGrades = body && typeof body === "object" && typeof (body as any).written === "object" ? (body as any).written : null;
    if (!rawGrades) return json({ error: "Malformed request body — expected {written: {questionId: {score, feedback?}}}" }, 400, origin, log);
    const grades: Record<string, { score: number; feedback?: string }> = {};
    for (const [qid, g] of Object.entries(rawGrades)) {
      if (!g || typeof g !== "object") continue;
      const { score, feedback } = g as { score?: unknown; feedback?: unknown };
      // Present-but-invalid feedback refuses the whole save before any
      // write: it used to clip at 2000 (or drop to the stored text)
      // while the score landed, so the student read feedback the
      // grader never wrote.
      if (feedback !== undefined && feedback !== null && (typeof feedback !== "string" || feedback.length > 2000)) {
        return json({ error: "feedback must be a string of at most 2000 characters" }, 400, origin, log);
      }
      if (typeof score !== "number" || !Number.isFinite(score)) continue;
      if (typeof qid !== "string" || qid.length === 0 || qid.length > 200) continue;
      grades[qid] = { score, ...(typeof feedback === "string" && feedback.length > 0 ? { feedback } : {}) };
    }
    if (Object.keys(grades).length === 0) return json({ error: "No valid grades in the request" }, 400, origin, log);
    const loaded = await loadExamPack(ctx, exam);
    if (!loaded) return json({ error: "The exam pack is unavailable" }, 503, origin, log);
    const results = (await decodeBlob(attempt.question_results, attempt.question_results_compressed)) ?? [];
    const { verdict, gradedIds, previous } = await persistWrittenGrades(ctx, examId, attempt, results, grades, session.user.id);
    if (gradedIds.length === 0) return json({ error: "None of those question ids are written items" }, 400, origin, log);
    await ctx.auditLog(env, session.user.id, "exam_attempt_grade", examId, {
      attemptId: attempt.id,
      graded: gradedIds.length,
      scorePercent: verdict.scorePercent,
      previousScorePercent: previous.scorePercent,
      items: previous.items,
      stillPending: verdict.writtenPending,
    }, log);
    // Immediate policy: the release fires when the WHOLE sitting settles —
    // the last pending written grade and no attempt still in progress, the
    // same whole-exam check the bulk import and the submit path use.
    // Grading one student must not leak the class's scores (or the answer
    // key) while others still await a grade or are still writing.
    const fresh = await getExam(ctx, examId);
    await maybeReleaseImmediateExam(ctx, fresh);
    return json({ ok: true, attempt: attemptPublic({ ...attempt, score_percent: verdict.scorePercent, correct_count: Math.round(verdict.points * 100) / 100, grading_status: verdict.writtenPending > 0 ? "pending" : "graded", graded_at: ctx.now(), graded_by: session.user.id }), scorePercent: verdict.scorePercent, points: verdict.points, total: verdict.total, stillPending: verdict.writtenPending }, 200, origin, log);
  }

  /* POST /v1/admin/exams/:id/convert — turn the exam pack into a normal
   * quiz/bank draft, ready for the standard publish flow. The exam stops
   * being startable immediately; released results stay readable. */
  if (request.method === "POST" && action === "convert") {
    if (exam.status === "converted") return json({ error: "This exam was already converted" }, 409, origin, log);
    const body = await ctx.readJson(request).catch(bodyFallback({}));
    // Absent keeps the historical quiz default; a present-but-unknown
    // targetType refuses instead of converting into a different engine
    // than the one named ("Bank" used to become a quiz).
    const namedTarget = parseOptionalEnum(body?.targetType, ["quiz", "bank"] as const);
    if (namedTarget === null) return json({ error: "targetType must be 'quiz' or 'bank'" }, 400, origin, log);
    const targetType = namedTarget ?? "quiz";
    const obj = await getContentObject(ctx, exam.content_id);
    if (!obj) return json({ error: "The exam pack no longer exists" }, 404, origin, log);
    const draftKey = `${obj.r2_key_base}/draft.json`;
    const draft = await ctx.r2Get(env, draftKey);
    let parsed: any = null;
    try {
      parsed = draft ? JSON.parse(draft) : null;
    } catch {}
    if (!parsed || typeof parsed !== "object") return json({ error: "The exam pack draft is empty or invalid" }, 400, origin, log);
    // Claim the exam before writing anything. The flip used to come
    // last — after the draft rewrite and the content_type flip — so
    // its refusal arrived after the writes it was refusing: a losing
    // convert to a different engine had already overwritten the
    // winner's pack, a student who started in the window (the start
    // INSERT is guarded on status='active', still true until the
    // flip) sat an exam converting under them, and a deleted exam
    // still had its pack retyped. The claim is guarded on the
    // snapshot status and content_id and on no in-progress attempt
    // existing, so the start door and this door decide against each
    // other inside their writing statements.
    // The pack may be shared: a resit or a second cohort's exam can sit on
    // the same content_id, and converting this one retypes the shared pack
    // to quiz/bank — publishable, answer key included — while the sibling
    // exam is still live (and a scoped admin could do it to another
    // cohort's exam this way). A live sibling therefore refuses the claim;
    // the create door carries the mirror guard against a converted
    // sibling, so a create racing this claim decides in the same table.
    const claimStamp = ctx.now();
    const claimed = await examDb(env).prepare(
      `UPDATE exams SET status = 'converted', converted_at = ?, updated_at = ?
        WHERE id = ? AND status IS ? AND content_id IS ?
          AND NOT EXISTS (SELECT 1 FROM exam_attempts WHERE exam_id = ? AND status = 'in_progress')
          AND NOT EXISTS (SELECT 1 FROM exams sibling
                           WHERE sibling.content_id = exams.content_id
                             AND sibling.id != exams.id
                             AND sibling.status != 'converted')`,
    ).bind(claimStamp, claimStamp, examId, exam.status ?? null, exam.content_id ?? null, examId).run<any>();
    if (Number((claimed as any)?.meta?.changes ?? 0) === 0) {
      // Nothing was written; re-read to answer the refusal that is
      // now true rather than the one the snapshot suggested.
      const current = await examDb(env).prepare(
        `SELECT status,
                (SELECT COUNT(*) FROM exam_attempts WHERE exam_id = ? AND status = 'in_progress') AS in_progress,
                (SELECT COUNT(*) FROM exams sibling
                  WHERE sibling.content_id = exams.content_id
                    AND sibling.id != exams.id
                    AND sibling.status != 'converted') AS siblings
           FROM exams WHERE id = ?`,
      ).bind(examId, examId).first<any>();
      if (!current) return json({ error: "Exam not found" }, 404, origin, log);
      if (current.status === "converted") return json({ error: "This exam was already converted" }, 409, origin, log);
      if (Number(current.siblings ?? 0) > 0) {
        return json({ error: "Another exam still uses this pack — converting it would publish the shared answer key. Delete or convert the other exam first.", code: "exam_pack_in_use" }, 409, origin, log);
      }
      if (Number(current.in_progress ?? 0) > 0) {
        return json({ error: "Students still have this exam in progress — close it and wait for attempts to finish (or let the deadline pass) first", code: "attempts_in_progress" }, 409, origin, log);
      }
      return json(
        { error: "This exam changed since you read it. Reload it and re-apply your edit.", code: "exam_changed" },
        409, origin, log,
      );
    }
    // A write failing after the claim must not strand the exam
    // behind "already converted" with an unconverted pack: roll the
    // claim back to the snapshot status, guarded on this claim's
    // stamp so a later convert is never undone.
    const rollbackClaim = () => examDb(env).prepare(
      "UPDATE exams SET status = ?, converted_at = NULL, updated_at = ? WHERE id = ? AND status = 'converted' AND converted_at = ?",
    ).bind(exam.status, ctx.now(), examId, claimStamp).run().catch(() => {});
    let packGone = false;
    try {
      // Rewrite the body as the target type and persist it back to the draft
      // slot; the pack keeps its questions, prompts, EMQ sets, passages,
      // images, chapters and meta as-is.
      const converted = { ...parsed, type: targetType };
      delete (converted as any).examConfig;
      await ctx.r2Put(env, draftKey, JSON.stringify(converted, null, 2));
      invalidateExamPackCache(draftKey);
      const retyped = await env.DB.prepare(
        "UPDATE content_objects SET content_type = ?, updated_at = ? WHERE id = ? AND r2_key_base IS ?",
      ).bind(targetType, ctx.now(), obj.id, obj.r2_key_base ?? null).run<any>();
      if (Number((retyped as any)?.meta?.changes ?? 0) === 0) {
        // The pack row moved or went in the window: put the draft
        // back, so the exam is left exactly as the snapshot found it.
        await ctx.r2Put(env, draftKey, draft as string).catch(() => {});
        invalidateExamPackCache(draftKey);
        packGone = true;
      }
    } catch (error) {
      await rollbackClaim();
      throw error;
    }
    if (packGone) {
      await rollbackClaim();
      return json({ error: "The exam pack no longer exists" }, 404, origin, log);
    }
    await dropExamPublished(env, examId);
    await pokeExamUsers(ctx, examId);
    await ctx.auditLog(env, session.user.id, "exam_convert", examId, { title: exam.title, contentType: targetType, contentId: obj.id }, log);
    return json({ ok: true, contentId: obj.id, contentType: targetType, nextStep: "publish" }, 200, origin, log);
  }

  /* DELETE /v1/admin/exams/:id — remove the exam (and its attempts). */
  if (request.method === "DELETE" && !action) {
    const db = examDb(env);
    // Claim the exam this authorization read before anything is
    // purged: the attempts and stats used to go first and the row
    // last, every statement unguarded, so an exam edited, converted
    // or moved to another cohort in the window was deleted unseen on
    // the stale snapshot (a batch admin deleting outside their scope
    // on the snapshot's say-so), and a racing delete answered ok
    // with a second audit. The row's own DELETE is the claim,
    // guarded on the snapshot fields the decision and the audit
    // read — title, cohort, folder, status, updated_at, IS-compared
    // so NULLs match. Only a landed claim purges and audits; a claim
    // landing nowhere re-reads to answer gone 404 or moved 409,
    // writing nothing.
    const claimed = await db.prepare(
      `DELETE FROM exams
        WHERE id = ? AND title IS ? AND cohort_id IS ? AND folder_id IS ?
          AND status IS ? AND updated_at IS ?`,
    ).bind(
      examId, exam.title ?? null, exam.cohort_id ?? null, exam.folder_id ?? null,
      exam.status ?? null, exam.updated_at ?? null,
    ).run<any>();
    if (Number((claimed as any)?.meta?.changes ?? 0) === 0) {
      const current = await db.prepare("SELECT id FROM exams WHERE id = ?").bind(examId).first<any>();
      if (!current) return json({ error: "Exam not found" }, 404, origin, log);
      return json(
        { error: "This exam changed since you read it. Reload it and re-apply your delete.", code: "exam_changed" },
        409, origin, log,
      );
    }
    await db.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
    clearExamAssetAccessCache();
    await db.prepare("DELETE FROM exam_question_stats WHERE exam_id = ?").bind(examId).run();
    // Like close/convert: a deleted exam must not still be announced
    // as newly published by a pending (or in-flight) fan-out.
    await dropExamPublished(env, examId);
    await ctx.auditLog(env, session.user.id, "exam_delete", examId, { title: exam.title }, log);
    return json({ ok: true }, 200, origin, log);
  }

  return json({ error: "Not found" }, 404, origin, log);
}

function examConfigFromRow(row: any) {
  return {
    title: row.title,
    durationMinutes: Number(row.duration_minutes),
    attemptsPolicy: row.attempts_policy,
    maxAttempts: row.max_attempts == null ? null : Number(row.max_attempts),
    availableFrom: row.available_from == null ? null : Number(row.available_from),
    availableUntil: row.available_until == null ? null : Number(row.available_until),
    releasePolicy: row.release_policy,
    releaseAt: row.release_at == null ? null : Number(row.release_at),
    notifyEmail: Number(row.notify_email ?? 1) === 1,
    showAnswers: row.show_answers,
    passingPercent: row.passing_percent == null ? null : Number(row.passing_percent),
    shuffleQuestions: !!Number(row.shuffle_questions),
    shuffleChoices: !!Number(row.shuffle_choices),
  };
}

/* ── Asset route (public path, ticket-authed) ──────────────────────────── */

const MIME_BY_EXT: Record<string, string> = {
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", avif: "image/avif", mp3: "audio/mpeg", mp4: "video/mp4",
};

/** Per-isolate memo for "this user has an attempt on this exam" — one exam
 *  page is a burst of asset requests, and the check is otherwise a D1 read per
 *  image. Keyed exam:user, bounded, 60s. */
const examAssetAccessCache = new Map<string, number>();
const EXAM_ASSET_ACCESS_TTL_MS = 60_000;

/** How long an exam asset stays fresh: in the browser, and in the edge cache.
 *  Short enough that an image replaced under the same name is visible within
 *  the window the browser already honoured. */
const EXAM_ASSET_EDGE_TTL_S = 600;

/** GET /v1/exams/:examId/assets/<name>?t=<ticket> — serves a pack image (or
 *  media file) from the DRAFT key space. Tickets are minted per student per
 *  exam at start/resume/result time, so only attempt-holders can read the
 *  (answer-free) assets. Returns null when the path is not an asset path.
 *
 *  The bytes are the same for every student of an exam, so the response is
 *  also held in the edge cache (Cache API), keyed on the PATH alone — the
 *  ticket is deliberately not part of the key. That is only safe because the
 *  ticket and attempt checks below run first, on every request, hit or miss:
 *  a cache entry is a copy of bytes that an authorized request already
 *  earned, never a way around the check. Before this, one image cost one R2
 *  read per student per ten minutes — a hall of fifty students reading thirty
 *  figures was 1,500 reads for the same thirty objects. */
export async function handleExamAssetRequest(
  env: ExamEnv,
  request: Request,
  url: URL,
  origin: string,
  rateLimit: (ip: string, bucket: RateLimitBucket) => boolean,
  clientIpOf: (request: Request) => string,
  ctx?: { waitUntil(promise: Promise<unknown>): void },
): Promise<Response | null> {
  const match = url.pathname.match(/^\/v1\/exams\/([^/]+)\/assets\/(.+)$/);
  if (!match || request.method !== "GET") return null;
  if (!env.EXAMS_DB) {
    return new Response(JSON.stringify({ error: "Exams are not configured on this instance" }), { status: 503, headers: { "content-type": "application/json", ...(origin ? { "access-control-allow-origin": origin } : {}) } });
  }
  if (!rateLimit(clientIpOf(request), "content")) {
    return new Response(JSON.stringify({ error: "Too many requests" }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "60", ...(origin ? { "access-control-allow-origin": origin } : {}) },
    });
  }
  const badRequest = (msg: string, status: number) =>
    new Response(JSON.stringify({ error: msg }), { status, headers: { "content-type": "application/json", ...(origin ? { "access-control-allow-origin": origin } : {}) } });
  let name: string;
  try {
    name = decodeURIComponent(match[2]);
  } catch {
    // Malformed percent-encoding is a junk path, not a server fault: the
    // content route answers the same bytes with a 404.
    return badRequest("Not found", 404);
  }
  if (!name || name.includes("..") || name.includes("\\") || name.startsWith("/") || /[\u0000-\u001f]/.test(name)) {
    return badRequest("Not found", 404);
  }
  if (!env.DB || !env.JWT_SECRET) return badRequest("Worker is not configured", 503);
  if (!env.CONTENT) return badRequest("Content storage not configured", 503);
  await ensureExamSchema(env);
  const ticket = url.searchParams.get("t") ?? "";
  const verified = await verifyExamAssetTicket(env, ticket, match[1]);
  if (!verified) return badRequest("Invalid or expired asset ticket", 401);
  // The ticket proves WHO, WHICH EXAM and WHICH ATTEMPT. The attempt is what
  // keeps it honest: a ticket names one attempt, so a deleted attempt (an admin
  // wiping a cohort, an account deletion) loses asset access at once instead of
  // whenever the ticket happens to expire. An attempt that exists but is
  // finished still reads its assets, because the result page shows the same
  // images in review.
  //
  // Per-isolate 60s memo, because one exam page is a burst of image requests and
  // this is one indexed read each time it misses. Keyed by attempt id, and
  // cleared wherever attempts go away (clearExamAssetAccessCache).
  // ACCEPTED WINDOW: this memo is per isolate and lives 60 seconds, keyed by
  // attempt id. It is cleared by clearExamAssetAccessCache() on the
  // account-deletion path (account-deletion-complete.ts) and wherever attempts
  // go away (the attempt-delete route in this file), so the worst case is a
  // deletion in one isolate leaving another isolate serving that student for
  // up to a minute. Bounded and deliberate; do not "fix" it with a D1 read per
  // image, which is what it exists to avoid.
  const accessKey = verified.attemptId;
  const accessAt = examAssetAccessCache.get(accessKey);
  if (!accessAt || Date.now() - accessAt > EXAM_ASSET_ACCESS_TTL_MS) {
    const attempt = await examDb(env).prepare("SELECT 1 AS ok FROM exam_attempts WHERE id = ? AND exam_id = ? AND user_id = ?").bind(verified.attemptId, match[1], verified.userId).first<any>();
    if (!attempt) return badRequest("Not found", 404);
    if (examAssetAccessCache.size > 500) examAssetAccessCache.clear();
    examAssetAccessCache.set(accessKey, Date.now());
  }
  // ── Authorized. Only now may a cached copy be considered. ──
  // The key drops `?t=` on purpose: the ticket is what decides WHO reads,
  // and that decision has already been made above for this request. A hit
  // re-stamps the CORS origin (the entry was keyed on the path, not on a
  // caller) exactly as the public content route does.
  const assetCacheKey = new Request(`${url.origin}${url.pathname}`, { method: "GET" });
  const edge = typeof caches !== "undefined" ? (caches as CacheStorage & { default?: Cache }).default : undefined;
  // A Range request never reads or writes the full-body entry: a cached
  // whole object answering a seek (or a slice stored under the whole-object
  // key) is exactly the confusion the content route's range keys exist to
  // prevent. Slices get their own keys, keyed by the exact Range header:
  // an exam video exhibit is a seek storm (probe + seeks + stall
  // re-probes) and every seek used to cost two D1 reads, an R2 head and
  // a ranged get, per student. A slice hit costs none of them; the
  // ticket/attempt check above has already run, exactly as for the
  // full-body entry, and the entry inherits the same 600s window.
  const rangeHeader = request.headers.get("range");
  const sliceCacheKey = rangeHeader
    ? new Request(`${url.origin}${url.pathname}?__range=${encodeURIComponent(rangeHeader.trim())}`, { method: "GET" })
    : null;
  if (edge && sliceCacheKey) {
    try {
      const cached = await edge.match(sliceCacheKey);
      if (cached) {
        const hit = rangeSliceHit(recastCacheScope(new Response(cached.body, cached), "private"));
        const notModified = notModifiedIfMatches(request.headers.get("if-none-match"), hit);
        if (notModified) {
          if (origin) notModified.headers.set("access-control-allow-origin", origin);
          return notModified;
        }
        if (origin) hit.headers.set("access-control-allow-origin", origin);
        return hit;
      }
    } catch {
      // A cache failure is never a reason to refuse a seek.
    }
  }
  if (edge && !rangeHeader) {
    try {
      const cached = await edge.match(assetCacheKey);
      if (cached) {
        // The stored entry says `public` so the Cache API would keep it (see
        // below); a caller gets the browser-facing instruction back, and the
        // CORS origin of THIS request, because the entry was keyed on the path.
        const hit = recastCacheScope(new Response(cached.body, cached), "private");
        // A revalidating browser already holds these bytes: 304 from the
        // cached headers, no body transfer. Authorization already ran above,
        // so this is never a way around the ticket check.
        const notModified = notModifiedIfMatches(request.headers.get("if-none-match"), hit);
        if (notModified) {
          if (origin) notModified.headers.set("access-control-allow-origin", origin);
          return notModified;
        }
        if (origin) hit.headers.set("access-control-allow-origin", origin);
        return hit;
      }
    } catch {
      // A cache failure is never a reason to refuse an image.
    }
  }
  // Two single-table reads (exams DB, then core content_objects) instead of
  // one cross-database JOIN, which D1 cannot do.
  const exam = await examDb(env).prepare("SELECT id, content_id FROM exams WHERE id = ?").bind(match[1]).first<any>();
  if (!exam?.content_id) return badRequest("Not found", 404);
  const contentObj = await env.DB.prepare(
    "SELECT r2_key_base, origin_r2_key, published_r2_key FROM content_objects WHERE id = ?",
  ).bind(exam.content_id).first<any>();
  if (!contentObj?.r2_key_base) return badRequest("Not found", 404);
  const rel = name.startsWith("images/") || name.startsWith("media/") ? name : `images/${name}`;
  // Imported packs can leave their assets beside the published/origin keys
  // instead of under r2_key_base. Mirror the admin asset fallback so an
  // exam never 404s on an image the student can see elsewhere.
  const candidateKeys = [
    `${contentObj.r2_key_base}/${rel}`,
    ...[contentObj.origin_r2_key, contentObj.published_r2_key]
      .filter((k: unknown): k is string => typeof k === "string" && k.length > 0)
      .map((k: string) => `${k.replace(/[^/]*$/, "")}${rel}`),
  ];
  let obj: R2ObjectBody | null = null;
  let range: { start: number; end: number } | null = null;
  let objectSize: number | null = null;
  if (rangeHeader) {
    // Exam media (a video/audio exhibit) used to answer every seek with the
    // whole object: no Range support on this door, while the content route
    // has had it all along. One head() to learn the size, then one ranged
    // get() for the slice — the same shape as /v1/content.
    for (const key of candidateKeys) {
      // Size/etag through the shared per-isolate metadata memo (the
      // content route's range path already does this): a seek storm
      // against one exhibit paid one head() per seek on top of the
      // ranged get. Keyed by origin + R2 key, so two cohort hosts
      // serving the same relative path never share a size.
      const metaKey = `${url.origin}|${key}`;
      let meta = getObjectMeta(metaKey, Date.now());
      if (!meta) {
        const head = await env.CONTENT.head(key);
        if (!head) continue;
        meta = setObjectMeta(metaKey, head.size, quotedEtag((head as unknown as { etag?: unknown }).etag), Date.now());
      }
      objectSize = meta.size;
      const parsed = parseHttpRange(rangeHeader, meta.size);
      if (parsed === "unsatisfiable") {
        return new Response("Range Not Satisfiable", {
          status: 416,
          headers: {
            "content-range": `bytes */${meta.size}`,
            "accept-ranges": "bytes",
            ...(origin ? { "access-control-allow-origin": origin } : {}),
            "x-content-type-options": "nosniff",
          },
        });
      }
      // Malformed/multi-range: full 200 below, as the content route does.
      range = parsed;
      obj = range
        ? await env.CONTENT.get(key, { range: { offset: range.start, length: range.end - range.start + 1 } })
        : await env.CONTENT.get(key);
      break;
    }
  } else {
    for (const key of candidateKeys) {
      obj = await env.CONTENT.get(key);
      if (obj) break;
    }
  }
  if (!obj) return badRequest("Not found", 404);
  const r2Key = rel.startsWith("images/") || rel.startsWith("media/") ? `${contentObj.r2_key_base}/${rel}` : `${contentObj.r2_key_base}/images/${rel}`;
  const ext = r2Key.split(".").pop()?.toLowerCase() ?? "";
  // The same serve decision the content and admin-asset routes make
  // (content-serve.ts): the stored type is the uploader's, and this route
  // was the one door onto pack bytes that served it verbatim — an SVG or
  // HTML object under images/ rendered, script included, in the worker
  // origin, with no CSP and no nosniff. HTML/script types download, SVG
  // carries its no-script policy, everything else is unchanged.
  const serve = contentServeDecision(obj.httpMetadata?.contentType, rel, MIME_BY_EXT[ext] ?? "application/octet-stream");
  const headers = new Headers();
  // R2 metadata first: writeHttpMetadata writes the uploader's
  // content-type/disposition/cache-control back over whatever is already
  // set, so the decision below must land after it to mean anything.
  obj.writeHttpMetadata(headers);
  headers.set("content-type", serve.contentType);
  headers.set("cache-control", `private, max-age=${EXAM_ASSET_EDGE_TTL_S}`);
  headers.set("cross-origin-resource-policy", "cross-origin");
  if (origin) headers.set("access-control-allow-origin", origin);
  headers.set("x-content-type-options", "nosniff");
  if (serve.contentDisposition) headers.set("content-disposition", serve.contentDisposition);
  else headers.delete("content-disposition");
  if (serve.contentSecurityPolicy) headers.set("content-security-policy", serve.contentSecurityPolicy);
  else headers.delete("content-security-policy");
  headers.set("accept-ranges", "bytes");
  // The validator for the next revalidation. writeHttpMetadata does not set
  // it, so without this the edge entry above could never answer a 304.
  const assetEtag = quotedEtag((obj as unknown as { etag?: unknown }).etag);
  if (assetEtag) headers.set("etag", assetEtag);
  if (range && objectSize != null) {
    headers.set("content-range", `bytes ${range.start}-${range.end}/${objectSize}`);
    headers.set("content-length", String(range.end - range.start + 1));
  }
  const response = new Response(obj.body, { status: range ? 206 : 200, headers });
  // ACCEPTED WINDOW, and why no purge covers it. This entry is keyed on the
  // request path with `?t=` dropped, and `purgeAssetEdges` (content.ts) only
  // knows `content-files/...` keys mapped to `/v1/content/...`, so nothing
  // deletes an exam-asset entry: EXAM_ASSET_EDGE_TTL_S below is the whole
  // invalidation story. That was a decision, not an omission. A purge would
  // have to run backwards from a written R2 key to the exams whose
  // content_id maps to that r2_key_base and then to this route's path, and it
  // would buy less than it looks: the browser copy is also `private,
  // max-age=600`, so a student who already has the figure keeps it for the
  // same ten minutes either way. And a wrong key in a second invalidation path
  // deletes nothing, silently, on both sides. If the ten minutes ever bites,
  // the cheap lever is this constant, not a purge: lowering it costs R2 reads
  // and nothing else.
  //
  // The browser copy stays `private`: the URL carries this student's ticket
  // and nothing between here and the tab should keep it. The EDGE copy has to
  // be cacheable, or the Cache API silently refuses to store it (a 413 under
  // `Cache-Control: private` — measured, not assumed), which is exactly the
  // state this route was in. So the stored copy says `public` with the same
  // ten-minute window: an image replaced under the same name goes stale for at
  // most that long, and every student inside it is served without an R2 read.
  // Bounded slices only, mirroring the content route: an open-ended
  // range against a multi-GB exhibit must never become one cache entry.
  const sliceBytes = range ? range.end - range.start + 1 : 0;
  if (edge && (!rangeHeader || (range && sliceBytes <= 32 * 1024 * 1024))) {
    try {
      const put = edge.put(
        range && sliceCacheKey ? sliceCacheKey : assetCacheKey,
        range ? storableRangeSlice(recastCacheScope(response.clone(), "public")) : recastCacheScope(response.clone(), "public"),
      );
      if (ctx) ctx.waitUntil(put);
      else await put;
    } catch {
      // Storing is best-effort; the response is already correct.
    }
  }
  // Edge miss, but the client already holds this exact object: the entry is
  // stored above for the next student, and this one gets a 304.
  if (etagMatches(request.headers.get("if-none-match"), assetEtag)) {
    const notModified = notModifiedIfMatches(request.headers.get("if-none-match"), response);
    if (notModified) {
      if (origin) notModified.headers.set("access-control-allow-origin", origin);
      return notModified;
    }
  }
  return response;
}
