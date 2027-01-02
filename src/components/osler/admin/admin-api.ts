"use client";

import { readCloudSession, cloudEnabled } from "@/lib/osler/cloud";
import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import { getConfig } from "@/lib/osler/config";
import type { TicketContext, TicketSource } from "@/lib/osler/support";
import { contentApi } from "@/components/osler/admin/admin-api/content";
import {
  AdminApiError,
  MULTIPART_PART_ATTEMPTS,
  MULTIPART_PART_BYTES,
  MULTIPART_CONCURRENCY,
  MULTIPART_THRESHOLD_BYTES,
  getApiBase,
  loopBoundedRun,
  sleep,
  assertAdminScopeEcho,
  assertWorkspaceWrite,
  putBinaryWithProgress,
  req,
  currentWorkspaceSelection,
  scopedAdminPath,
  reqBinary,
} from "@/components/osler/admin/admin-api/transport";
import {
  cohortSelectionFromSearch,
  lastCohortAnswer,
  onCohortEcho,
  type CohortEcho,
} from "@/components/osler/admin/admin-api/cohort";
import {
  parseAssistantStreamLine,
  type AssistantActivity,
  type AssistantPreview,
  type AssistantUndoProposal,
} from "@/components/osler/admin/admin-assistant-protocol";
import { splitLines } from "@/lib/osler/ai-instance-protocol";


// ── Types ────────────────────────────────────────────────────────────────────

export interface AdminUser {
  id: string;
  username: string;
  displayName: string;
  role: "student" | "admin" | "content_admin";
  email: string | null;
  /** The student's cohort, or null when they are on the instance default.
   *  Optional so a Worker that predates the cohort column still parses. */
  cohortId?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** What a cohort move changed, as the Worker computed it. The panel shows this
 *  instead of guessing: a grant the student's own account holds follows them,
 *  a grant their old cohort held does not, and the admin sees which. */
export interface AdminCohortMove {
  planFrom: string | null;
  planTo: string | null;
  packsLost: string[];
  packsGained: string[];
  cohortGrantsDropped: Array<{ kind: "plan" | "pack"; itemKey: string; cohort: string }>;
  cohortGrantsApplied: Array<{ kind: "plan" | "pack"; itemKey: string; cohort: string }>;
}

/** Extra fields returned only by GET /v1/admin/users/:id. */
export interface AdminUserDetail extends AdminUser {
  hasPassword: boolean;
  hasGeminiKey: boolean;
  /** User's preferred Gemini model (non-sensitive). Absent on older Workers. */
  geminiModel?: string | null;
  /** User's Gemini max-wait ms (non-sensitive). Absent on older Workers. */
  geminiMaxWait?: number | null;
  emailVerified: boolean;
  activeSessionCount: number;
  content: Array<{
    id: string;
    title: string | null;
    status: ContentStatus;
    contentType: ContentType;
    updatedAt: number;
  }>;
  /** Latest exam attempts (exams DB; empty list on older Workers). */
  examAttempts?: AdminUserExamAttempt[];
  /** Every live cohort membership, primary first. Absent on older Workers. */
  memberships?: AdminMembership[];
}

/** One live cohort membership, as the checklist reads it. */
export interface AdminMembership {
  cohortId: string;
  label: string;
  kind: string;
  role: "student" | "teacher";
  isPrimary: boolean;
  semesterId: string | null;
  status: string;
}

/** One exam attempt row on the admin user-detail view. */
export interface AdminUserExamAttempt {
  attemptId: string;
  examId: string;
  title: string;
  attemptNumber: number;
  status: "in_progress" | "submitted" | "expired" | "abandoned";
  gradingStatus: "auto" | "pending" | "graded";
  scorePercent: number | null;
  released: boolean;
  startedAt: number;
  submittedAt: number | null;
}

/** Per-sync-kind record counts + last-write timestamps from
 *  GET /v1/admin/users/:id/progress. Keyed by SYNC_KIND — older Workers may
 *  only return qbank/flashcards, so every consumer must tolerate missing
 *  kinds. */
export interface UserProgressSummary {
  [kind: string]: { recordCount: number; updatedAt: number };
}

export interface AdminCapabilities {
  manageUsers: boolean;
  manageContent: boolean;
  approveContent: boolean;
  publishDirect: boolean;
  viewStats: boolean;
  viewAudit: boolean;
  manageSessions: boolean;
  /**
   * Bulk storage operations: adopt-folder, backfill, copy-prefix, gc-orphans,
   * discard-staged, manifest rebuilds. All of these write straight to the
   * content R2 bucket — through the resolved cohort's prefix, so publish
   * tier in a batch is confined to that batch — and 403 for a
   * `content_admin` on the route.
   *
   * Separate from `manageUsers` on purpose — every bulk-storage action in the
   * studio used to be gated on `manageUsers` as a stand-in for "is admin",
   * which reads as a coincidence and breaks silently if the set is ever split.
   * Treated as absent (false) when talking to an older worker.
   */
  bulkStorage?: boolean;
  /**
   * The instance-owner surfaces: audit, analytics, health, email, config,
   * billing plans, AI settings. True for the full admin only; a
   * batch_admin's surfaces (users, tickets, billing grants, pipeline…)
   * gate on `manageUsers` and are confined to their batches server-side.
   *
   * The admin nav gates on this instead of comparing a role string, and falls
   * back to `manageUsers` when talking to a worker that predates it, so an
   * older instance keeps the nav it had.
   */
  manageInstance?: boolean;
}

/** The staff scope behind this session: global instance admin, or the
 *  batches a cohort-bound grant covers. Absent on older Workers. */
export interface AdminScope {
  global: boolean;
  instance: boolean;
  batches: string[];
  grants: Array<{ role: string; cohortId: string | null; semesterId?: string | null }>;
  /** (batch, semester) slices; semesterId null = whole batch. */
  pairs?: Array<{ cohortId: string; semesterId: string | null }>;
  cohort: string | null;
  semester: string | null;
}

export interface AdminIdentity {
  user: AdminUser;
  capabilities: AdminCapabilities;
  scope?: AdminScope;
  /**
   * Staff-only instance facts from `GET /v1/admin/me`. `paidPlan` is the
   * one boolean the panel needs from the admin-only `worker.*` config
   * section (`worker.paidPlan`): the Worker projects just this flag to
   * signed-in staff (admin + content_admin) so deferred admin sections can
   * auto-load on a paid instance; the section itself is never sent to the
   * client, and the public config projection still drops it whole.
   * Absent when talking to an older Worker — treat as free.
   */
  instance?: { paidPlan?: boolean };
}

export interface AdminStats {
  userCount: number;
  /** Local-only guests reporting via /v1/guest/presence (migration 0005).
   *  Absent (older Workers) — treat as 0. */
  guestCount?: number;
  sessionCount: number;
  contentCount: number;
  pendingCount: number;
  publishedCount: number;
  draftCount: number;
  /** Active support tickets (open + in_progress, not deleted) — same
   *  wording the tickets list uses. Absent (older Workers) — treat as 0. */
  ticketCount?: number;
  /** All non-deleted support tickets. Absent (older Workers) — treat as 0. */
  ticketTotalCount?: number;
  /** `MIN(updated_at)` over active tickets — the longest untouched, as a
   *  bare timestamp for the assistant's stale-ticket card. Null when no
   *  ticket is active; absent on older Workers (no card then). */
  stalestActiveTicketAt?: number | null;
  /** Active (startable) exams. Absent (older Workers) — treat as 0. */
  activeExams?: number;
  /** Submitted attempts still awaiting written grading. Absent — 0. */
  pendingGrading?: number;
}

/** A local-only guest session reported via /v1/guest/presence — no account,
 *  counted by device (aid) with the display name the guest picked. */
export interface AdminGuest {
  aid: string;
  displayName: string;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Distinct questions answered (joined from choice respondents on aid). */
  answers: number;
}

export interface AdminUsersPage {
  users: AdminUser[];
  total: number;
  page: number;
  limit: number;
  /** Guests matching the filter (absent on older Workers — treat as []). */
  guests?: AdminGuest[];
  /** Total matching guests across all pages (absent on older Workers). */
  guestTotal?: number;
  /** Guest page echoed by the Worker (absent on older Workers). */
  guestPage?: number;
  guestLimit?: number;
}

/** Server-side attribute filters for GET /v1/admin/users. Every field is
 *  tri-state: `true` = only-with, `false` = only-without, `undefined` =
 *  no constraint. `sort` falls back to `newest` on unknown values. */
export interface AdminUsersFilter {
  role?: "student" | "content_admin" | "admin";
  hasPassword?: boolean;
  hasGoogle?: boolean;
  hasEmail?: boolean;
  hasKey?: boolean;
  verified?: boolean;
  sort?: "newest" | "oldest" | "username" | "name" | "updated";
}

export function buildUsersQuery(page: number, q: string, f: AdminUsersFilter = {}, limit?: number, guestPage?: number, guestsOnly?: boolean): string {
  const params = new URLSearchParams({ page: String(page) });
  if (limit) params.set("limit", String(limit));
  if (guestPage && guestPage > 1) params.set("guestPage", String(guestPage));
  if (limit) params.set("guestLimit", String(limit));
  if (guestsOnly) params.set("guestsOnly", "1");
  if (q.trim()) params.set("q", q.trim());
  if (f.role) params.set("role", f.role);
  if (f.hasPassword !== undefined) params.set("hasPassword", f.hasPassword ? "1" : "0");
  if (f.hasGoogle !== undefined) params.set("hasGoogle", f.hasGoogle ? "1" : "0");
  if (f.hasEmail !== undefined) params.set("hasEmail", f.hasEmail ? "1" : "0");
  if (f.hasKey !== undefined) params.set("hasKey", f.hasKey ? "1" : "0");
  if (f.verified !== undefined) params.set("verified", f.verified ? "1" : "0");
  if (f.sort && f.sort !== "newest") params.set("sort", f.sort);
  return `/v1/admin/users?${params.toString()}`;
}

export interface AdminAuditEntry {
  id: string;
  actorId: string;
  actorUsername: string | null;
  actorDisplayName: string | null;
  action: string;
  targetId: string | null;
  detail: Record<string, unknown> | null;
  createdAt: number;
}

export interface AdminAuditPage {
  items: AdminAuditEntry[];
  total: number;
  page: number;
  limit: number;
}

/** Account info joined server-side from users (admin list only). Absent on
 *  other responses; null when the report was filed by a guest. */
export interface TicketUserInfo {
  displayName: string | null;
  username: string | null;
  email: string | null;
  role: string | null;
  createdAt: number | null;
}

/** A user-reported support ticket (see cloudflare/worker/migrations/0001_schema.sql). */
export interface AdminSupportTicket {
  id: string;
  /** The human-facing ticket number (bare digits), from the Worker's counter. */
  ticketNo?: number | null;
  userId: string | null;
  username: string | null;
  source: TicketSource;
  category: "bug" | "content" | "feature" | "other";
  subject: string;
  message: string;
  threadId?: string;
  version?: number;
  // The shared `TicketContext`, not a copy: this shape used to be restated
  // here and had already drifted (no `engine`, and the flashcard `card` payload
  // added to the client side would have been invisible to the admin UI).
  context: TicketContext | null;
  status: "open" | "in_progress" | "resolved";
  reply: string | null;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  deletedAt: number | null;
  userInfo?: TicketUserInfo | null;
}

export type TicketStatusFilter = "all" | "active" | AdminSupportTicket["status"];
export type TicketSort = "newest" | "oldest" | "updated";

export interface AdminTicketPage {
  items: AdminSupportTicket[];
  total: number;
  openCount: number;
  page: number;
  limit: number;
}

export interface AdminSession {
  id: string;
  expires_at: number;
  created_at: number;
  revoked_at: number | null;
}

export type ContentType = "quiz" | "bank" | "flashcard" | "written" | "mixed" | "osce" | "library" | "video" | "exam";
export type ContentStatus = "draft" | "pending" | "published" | "rejected";

export interface ContentObject {
  id: string;
  r2_key_base: string;
  /** Student-facing R2 key this object last published to (e.g.
   *  "content-files/qbank/cardiology/questions.json"). Set at publish time
   *  when a hybrid copy was written; null for drafts / non-hybrid publishes. */
  published_r2_key?: string | null;
  /** Author's desired student-facing location inside the category (e.g.
   *  "cardiology/acute-coronary"). Stored at creation so MCP and admin
   *  drafts both land in a subfolder, not the category root. */
  target_path?: string | null;
  content_type: ContentType;
  title: string | null;
  language: string;
  status: ContentStatus;
  created_by: string;
  creator_username?: string;
  creator_display_name?: string;
  created_at: number;
  updated_at: number;
  submitted_at: number | null;
  reviewed_by: string | null;
  reviewed_at: number | null;
  rejection_reason: string | null;
  /** Only present from GET /v1/admin/content/:id */
  body?: string | null;
}

/** One bundle entry for POST /v1/admin/content/import (see bundle.ts). */
export interface BundleImportAsset {
  path: string;
  dataUri?: string;
  text?: string;
}

export interface BundleImportPack {
  id?: string;
  contentType?: string;
  title?: string;
  language?: string;
  targetPath?: string | null;
  publishedKey?: string | null;
  status?: string;
  updatedAt?: number | null;
  body: string;
  assets?: BundleImportAsset[];
}

export interface BundleImportItemResult {
  ok: boolean;
  id?: string | null;
  action?: "updated" | "created";
  title?: string;
  valid?: boolean;
  updatedAt?: number | null;
  assetsUploaded?: number;
  failedAssets?: { path: string; error: string }[];
  error?: string;
}

export interface BundleImportResult {
  total: number;
  succeeded: number;
  failed: number;
  dryRun?: boolean;
  results: BundleImportItemResult[];
}

/**
 * Readable text for a caught request error, for a toast description or an
 * `{ error }` placeholder.
 *
 * Lives here, beside the error class that defines its shape: `AdminApiError`
 * already carries the worker's bare message (the status is on `.status`), so
 * this only strips the name prefix and guards against empty/unknown values.
 * Every admin failure path should pass the caught error through this — the
 * worker returns the actionable reason ("Forbidden", "Content storage not
 * configured", "DB write failed for content-files/qbank/x"), and a toast that
 * says only "Save failed" throws it away.
 *
 * `npm run audit:admin-errors` fails if a destructive admin toast stops doing so.
 */
export function errText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^AdminApiError:\s*/, "").trim() || "unknown error";
}

/**
 * The minimal section patch that turns `before` into `after`, in the
 * Worker's PATCH vocabulary (`PATCH /v1/admin/config`): records diff
 * key by key, a removed key is `null` (delete), arrays and scalars
 * replace outright. `undefined` when nothing changed.
 *
 * Panel writers that edit a whole section on screen (the AI providers,
 * the studio's folder order) send this instead of the whole document,
 * so the save names only what the admin actually changed and cannot
 * restore a stale copy of anything else.
 */
export function configSectionPatch(before: unknown, after: unknown): unknown {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) return undefined;
  if (!isRecord(before) || !isRecord(after)) return after === undefined ? null : after;
  const patch: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(key in after) || after[key] === undefined) {
      if (key in before) patch[key] = null;
      continue;
    }
    const delta = configSectionPatch(before[key], after[key]);
    if (delta !== undefined) patch[key] = delta;
  }
  return Object.keys(patch).length ? patch : undefined;
}

// ── Large-file upload ─────────────────────────────────────────────────────────





// ── Public API surface ───────────────────────────────────────────────────────

/** A D1-backed question bank, as the registry stores it. */
export interface QbankAnalysisEstimate {
  itemTotal: number;
  estTokens: number;
  estUsd: number;
}

export interface QbankAnalysisBank {
  id: string;
  slug: string;
  name: string;
  status: string;
  questions: number;
  estimate: QbankAnalysisEstimate;
}

export interface QbankAnalysisRun {
  id: string;
  bankId: string;
  bankSlug: string;
  bankName: string;
  status: "running" | "paused" | "done" | "failed";
  model: string;
  classes: string[];
  thresholds: Record<string, number>;
  itemTotal: number;
  itemDone: number;
  tokensUsed: number;
  estTokens: number | null;
  estUsd: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface QbankAnalysisFlag {
  question_id: string;
  code: string;
  probability: number | null;
  margin: number | null;
  reason: string;
  payload: string | null;
  status: "open" | "agreed" | "ignored";
  updated_at: number;
}

export interface QuestionBankSummary {
  id: string;
  slug: string;
  name: string;
  dbBinding: string;
  tableName: string;
  mediaPrefix: string | null;
  status: "draft" | "open" | "closed";
  /** Pack whose entitlement unlocks this bank; null is open to its cohort. */
  paidPackId: string | null;
  /** Batch the bank belongs to, and the semester inside it (null = whole batch). */
  cohortId?: string;
  semesterId?: string | null;
  createdAt: number;
  updatedAt: number;
  /** Questions in the bank's own table. A missing table reads as 0. */
  questionCount?: number;
  /** False when the bank's binding is not deployed on this instance. */
  bindingAvailable?: boolean;
}

/** A backfill source: a pack already on the instance, or questions handed
 *  in the body - an uploaded bundle file the browser parsed, or the
 *  questions a PDF import review accepted. `fileName`/`format` ride along
 *  for the audit trail. */
export type BackfillRequest =
  | { source: { kind: "pack"; key: string; platform?: string } }
  | {
      source: {
        kind: "questions";
        label?: string;
        platform?: string;
        fileName?: string;
        format?: string;
        questions: unknown[];
      };
    };

export interface BackfillPreview {
  insert: number;
  skipped: number;
  failed: number;
  skippedByReason: Record<string, number>;
  failedByReason: Record<string, number>;
  signature: string;
  sourceBank: string;
  target: {
    id: string;
    name: string;
    tableName: string;
    currentCount: number;
    cohortId?: string;
    semesterId?: string | null;
  };
  sample: { id: string | null; stem: string }[];
  skippedSample: { id: string | null; reason: string }[];
  failedSample: { id: string | null; reason: string }[];
}

/** A question as the editor speaks it. The source fields are read-only: an
 *  edit never rewrites the numbers the source bank published. */
export interface BankQuestion {
  id: string;
  stem: string;
  options: string[];
  correct: number[];
  explanation: string | null;
  tags: string[];
  difficulty: string | null;
  chapter: string | null;
  status: "draft" | "published" | string;
  parentQId: string | null;
  questionType: number;
  itemIndex: number;
  sourceId: string | null;
  sourceBank: string | null;
  sourcePassRate: number | null;
  sourceDifficulty: number | null;
  updatedAt: number;
}

export type BankQuestionInput = {
  stem: string;
  options: string[];
  correct: number[];
  explanation?: string | null;
  tags?: string[];
  difficulty?: string | null;
  chapter?: string | null;
  status?: string;
  parentQId?: string | null;
  questionType?: number;
  itemIndex?: number;
};

// ── Nav badge counts ─────────────────────────────────────────────────────
//
// One counts query (/v1/admin/badges) behind a 45s cache, instead of the
// full pending queue plus a ticket-list page on every navigation. The
// shell still asks on every navigation; within the TTL that is a memory
// read. Mutations that move a count (approve/reject/submit, ticket
// update/delete) invalidate the cache and notify the shell, so the badge
// refreshes immediately rather than at the next navigation.
export interface AdminBadges {
  pendingCount: number;
  openTicketCount: number;
  /** Pending semester-open requests in the caller's scope. Absent on a
   *  Worker that predates the semester-request queue. */
  semesterRequests?: number;
}
export const ADMIN_BADGES_TTL_MS = 45_000;
export const ADMIN_BADGES_STALE_EVENT = "osler:admin-badges-stale";
let badgesCache: { at: number; value: AdminBadges } | null = null;
let badgesInFlight: Promise<AdminBadges> | null = null;

export function invalidateAdminBadges(): void {
  badgesCache = null;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(ADMIN_BADGES_STALE_EVENT));
}

// Mutations in sibling modules (content submit) signal staleness by event
// only, to avoid an import cycle; clear the cache when one lands.
if (typeof window !== "undefined") {
  window.addEventListener(ADMIN_BADGES_STALE_EVENT, () => { badgesCache = null; });
}

function fetchAdminBadges(force: boolean): Promise<AdminBadges> {
  if (!force && badgesCache && Date.now() - badgesCache.at < ADMIN_BADGES_TTL_MS) {
    return Promise.resolve(badgesCache.value);
  }
  badgesInFlight ??= req<AdminBadges>("/v1/admin/badges")
    .catch(async (err: unknown) => {
      // An older Worker has no badges route; fall back to the two list
      // reads this replaced so the counts still show during a rollout.
      if (!(err instanceof AdminApiError) || err.status !== 404) throw err;
      const [pending, tickets] = await Promise.all([
        req<{ items: unknown[] }>("/v1/admin/content/pending"),
        req<{ openCount: number }>("/v1/admin/tickets?page=1&status=open"),
      ]);
      return { pendingCount: pending.items.length, openTicketCount: tickets.openCount, semesterRequests: 0 };
    })
    .then((value) => {
      badgesCache = { at: Date.now(), value };
      return value;
    })
    .finally(() => { badgesInFlight = null; });
  return badgesInFlight;
}

/** The semester-request queue, normalized: the Worker answers the access
 *  queue in snake_case and the cohort registry in camelCase, so this read
 *  accepts either spelling (and either envelope) and hands the panel one
 *  shape. Labels are optional — the panel resolves ids against the cohort
 *  registry it already loaded when the Worker sends ids only. */
function normalizeSemesterRequests(raw: unknown): AdminSemesterRequest[] {
  const rows = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { requests?: unknown })?.requests)
      ? (raw as { requests: unknown[] }).requests
      : Array.isArray((raw as { items?: unknown })?.items)
        ? (raw as { items: unknown[] }).items
        : [];
  const str = (row: Record<string, unknown>, ...keys: string[]): string | null => {
    for (const key of keys) {
      const value = row[key];
      if (typeof value === "string" && value) return value;
    }
    return null;
  };
  const num = (row: Record<string, unknown>, ...keys: string[]): number | null => {
    for (const key of keys) {
      const value = row[key];
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
    return null;
  };
  return rows.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const id = str(row, "id");
    if (!id) return [];
    return [{
      id,
      userId: str(row, "userId", "user_id"),
      username: str(row, "username"),
      displayName: str(row, "displayName", "display_name", "name"),
      email: str(row, "email"),
      cohortId: str(row, "cohortId", "cohort_id"),
      cohortLabel: str(row, "cohortLabel", "cohort_label"),
      semesterId: str(row, "semesterId", "semester_id"),
      semesterLabel: str(row, "semesterLabel", "semester_label"),
      semesterSlug: str(row, "semesterSlug", "semester_slug"),
      status: str(row, "status") ?? "pending",
      createdAt: num(row, "createdAt", "created_at", "requestedAt", "requested_at"),
    }];
  });
}

export const adminApi = {
  ...contentApi,
  // Identity
  me:              ()                            => req<AdminIdentity>("/v1/admin/me"),

  // Question banks (D1 registry). The list also returns the D1 bindings this
  // Worker actually has, so the create form can only offer ones that exist -
  // a row naming a binding the Worker does not have is refused by the API.
  questionBanks:   ()                            => req<{ banks: QuestionBankSummary[]; availableBindings: string[]; cohort?: string }>("/v1/admin/question-banks"),
  // Question-bank analysis: the run is started only after the estimate has been
  // shown, and it advances one batch per step call so a closed tab costs
  // nothing - every question already looked at is recorded server-side.
  qbankAnalysisBanks: () =>
    req<{ banks: QbankAnalysisBank[]; model: string | null; tokensPerItem: number }>("/v1/admin/qbank-analysis/banks"),
  qbankAnalysisStart: (bankId: string, confirm: boolean) =>
    req<{ needsConfirm?: boolean; estimate?: QbankAnalysisEstimate; bank?: { id: string; name: string }; run?: QbankAnalysisRun }>(
      "/v1/admin/qbank-analysis/runs",
      "POST",
      { bankId, confirm },
    ),
  qbankAnalysisRun: (runId: string) =>
    req<{ run: QbankAnalysisRun; counts: { code: string; status: string; n: number }[] }>(
      `/v1/admin/qbank-analysis/runs/${encodeURIComponent(runId)}`,
    ),
  qbankAnalysisStep: (runId: string) =>
    req<{ run?: QbankAnalysisRun; added?: number; checked?: number; remaining?: number; tokensThisStep?: number; error?: string; retryAfterSec?: number }>(
      `/v1/admin/qbank-analysis/runs/${encodeURIComponent(runId)}/step`,
      "POST",
      {},
    ),
  qbankAnalysisFlags: (runId: string, opts: { class?: string; status?: string; cursor?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.class) params.set("class", opts.class);
    if (opts.status) params.set("status", opts.status);
    if (opts.cursor) params.set("cursor", opts.cursor);
    if (opts.limit) params.set("limit", String(opts.limit));
    const qs = params.toString();
    return req<{ flags: QbankAnalysisFlag[]; nextCursor: string | null }>(
      `/v1/admin/qbank-analysis/runs/${encodeURIComponent(runId)}/flags${qs ? `?${qs}` : ""}`,
    );
  },
  qbankAnalysisSetFlag: (runId: string, questionId: string, code: string, status: "open" | "agreed" | "ignored") =>
    req<{ ok: boolean; status: string }>(
      `/v1/admin/qbank-analysis/runs/${encodeURIComponent(runId)}/flags/${encodeURIComponent(questionId)}/${encodeURIComponent(code)}`,
      "PATCH",
      { status },
    ),
  qbankAnalysisPause: (runId: string, action: "pause" | "resume") =>
    req<{ run: QbankAnalysisRun }>(`/v1/admin/qbank-analysis/runs/${encodeURIComponent(runId)}/${action}`, "POST", {}),
  createQuestionBank: (input: { slug: string; name: string; tableName: string; dbBinding?: string; paidPackId?: string | null; semesterId?: string | null }) =>
                                                    req<{ bank: QuestionBankSummary }>("/v1/admin/question-banks", "POST", input),
  updateQuestionBank: (id: string, patch: { status?: QuestionBankSummary["status"]; name?: string; paidPackId?: string | null; semesterId?: string | null }) =>
                                                    req<{ bank: QuestionBankSummary }>(`/v1/admin/question-banks/${encodeURIComponent(id)}`, "PATCH", patch),
  // Backfill: the preview and the apply are the same plan server-side; the
  // apply must send back the signature it was shown.
  questionBankBackfillPreview: (id: string, body: BackfillRequest) =>
                                                    req<{ preview: BackfillPreview }>(`/v1/admin/question-banks/${encodeURIComponent(id)}/backfill/preview`, "POST", body),
  questionBankQuestions: (id: string, opts: { page?: number; limit?: number; q?: string; status?: string } = {}) => {
    const params = new URLSearchParams();
    if (opts.page) params.set("page", String(opts.page));
    if (opts.limit) params.set("limit", String(opts.limit));
    if (opts.q) params.set("q", opts.q);
    if (opts.status) params.set("status", opts.status);
    const qs = params.toString();
    return req<{ questions: BankQuestion[]; total: number; page: number; limit: number }>(
      `/v1/admin/question-banks/${encodeURIComponent(id)}/questions${qs ? `?${qs}` : ""}`,
    );
  },
  questionBankCreateQuestion: (id: string, body: BankQuestionInput) =>
                                                    req<{ question: BankQuestion }>(`/v1/admin/question-banks/${encodeURIComponent(id)}/questions`, "POST", body),
  questionBankUpdateQuestion: (id: string, questionId: string, body: BankQuestionInput) =>
                                                    req<{ question: BankQuestion }>(`/v1/admin/question-banks/${encodeURIComponent(id)}/questions/${encodeURIComponent(questionId)}`, "PATCH", body),
  questionBankBackfillApply: (id: string, body: BackfillRequest & { signature: string }) =>
                                                    req<{ applied: { inserted: number; remaining: number; complete: boolean; rowsWritten: number; skipped: number; failed: number; signature: string } }>(`/v1/admin/question-banks/${encodeURIComponent(id)}/backfill/apply`, "POST", body),

  /** Cohorts this instance knows, and the one this request resolved to.
   *  `current` is the host's cohort - the default the control must start on. */
  cohorts:         ()                            => req<AdminCohortsAnswer>("/v1/admin/cohorts"),
  createCohort:    (input: AdminCohortInput)     => req<{ ok: boolean; cohort: AdminCohort | null }>("/v1/admin/cohorts", "POST", input),
  updateCohort:    (id: string, patch: AdminCohortPatch) => req<{ ok: boolean; cohort: AdminCohort | null }>(`/v1/admin/cohorts/${encodeURIComponent(id)}`, "PATCH", patch),
  createSemester:  (cohortId: string, input: AdminSemesterInput) => req<{ ok: boolean; semester: AdminSemester | null }>(`/v1/admin/cohorts/${encodeURIComponent(cohortId)}/semesters`, "POST", input),
  updateSemester:  (id: string, patch: AdminCohortPatch) => req<{ ok: boolean; semester: AdminSemester | null }>(`/v1/admin/semesters/${encodeURIComponent(id)}`, "PATCH", patch),
  staffGrants:     ()                            => req<{ grants: AdminStaffGrant[]; scope: AdminScope }>("/v1/admin/staff-grants"),
  grantStaff:      (input: { username: string; role: AdminStaffGrant["role"]; cohortId?: string | null; semesterId?: string | null }) =>
                                                    req<{ ok: boolean; grant: AdminStaffGrant }>("/v1/admin/staff-grants", "POST", input),
  revokeStaffGrant:(id: string)                  => req<{ ok: boolean }>(`/v1/admin/staff-grants/${encodeURIComponent(id)}`, "DELETE"),

  // Stats (admin only)
  stats:           ()                            => req<AdminStats>("/v1/admin/stats"),

  // Nav badges (admin only): pending-review + open-ticket counts, cached
  // 45s; pass force after a mutation invalidation (see above).
  badges:          (force = false)               => fetchAdminBadges(force),

  // Audit log (admin only). `q` matches actor username/display name,
  // target id, and action; `from`/`to` are ms-epoch bounds on created_at.
  auditLog:        (page: number, action?: string, limit?: number, filters?: { q?: string; from?: number; to?: number }) => {
                                                    const params = new URLSearchParams({ page: String(page) });
                                                    if (limit) params.set("limit", String(limit));
                                                    if (action) params.set("action", action);
                                                    if (filters?.q) params.set("q", filters.q);
                                                    if (filters?.from) params.set("from", String(filters.from));
                                                    if (filters?.to) params.set("to", String(filters.to));
                                                    return req<AdminAuditPage>(`/v1/admin/audit?${params.toString()}`);
                                                  },

  // User management (admin only)
  users:           (page: number, q: string, f: AdminUsersFilter = {}, limit?: number, guestPage?: number, guestsOnly?: boolean) => req<AdminUsersPage>(buildUsersQuery(page, q, f, limit, guestPage, guestsOnly)),
  getUser:         (id: string)                  => req<AdminUserDetail>(`/v1/admin/users/${id}`),
  /** `cohortId` moves the student; `reason` is recorded in the audit trail
   *  beside the previous cohort. A move the Worker refuses comes back as an
   *  error whose message names the exam blocking it. */
  updateUser:      (id: string, patch: { role?: string; displayName?: string; cohortId?: string | null; reason?: string }) => req<AdminUser & { cohortMove?: AdminCohortMove }>(`/v1/admin/users/${id}`, "PATCH", patch),
  /** The membership checklist: set the student's exact cohort set. The
   *  Worker refuses shared/unknown/archived-new cohorts and a removal
   *  that would strand an in-progress exam attempt. */
  setUserCohorts:  (id: string, input: { cohortIds: string[]; primaryId: string }) =>
    req<{ ok: boolean; cohortId: string; memberships: AdminMembership[]; added: string[]; removed: string[] }>(
      `/v1/admin/users/${id}/cohorts`, "PUT", input),
  resetUserPassword: (id: string, password: string) => req<{ ok: boolean }>(`/v1/admin/users/${id}/reset-password`, "POST", { password }),
  deleteUser:      (id: string)                  => req<{ ok: boolean }>(`/v1/admin/users/${id}`, "DELETE"),
  getUserProgress: (id: string)                  => req<UserProgressSummary>(`/v1/admin/users/${id}/progress`),
  clearUserGeminiKey: (id: string)               => req<{ ok: boolean }>(`/v1/admin/users/${id}/gemini-key`, "DELETE"),
  setUserEmailVerified: (id: string, verified: boolean) => req<{ ok: boolean; emailVerifiedAt: number | null }>(`/v1/admin/users/${id}/email-verification`, "PATCH", { verified }),

  // Session management (admin only)
  userSessions:    (id: string)                  => req<{ sessions: AdminSession[] }>(`/v1/admin/users/${id}/sessions`),
  revokeUserSessions: (id: string)               => req<{ ok: boolean }>(`/v1/admin/users/${id}/sessions`, "DELETE"),

  // Content pipeline (admin only): the dry run, a batch publish, and undo.
  pipelineDryRun:  (keys?: string[])              => req<AdminDryRun>("/v1/admin/content/pipeline/dry-run", "POST", keys?.length ? { keys } : {}),
  publishBatch:    (keys: string[])               => req<AdminPublishBatchResult>("/v1/admin/content/publish-batch", "POST", { keys }),
  listBatches:     ()                             => req<{ batches: AdminPublishBatch[] }>("/v1/admin/content/batches"),
  undoBatch:       (id: string)                   => req<AdminUndoResult>(`/v1/admin/content/batches/${encodeURIComponent(id)}/undo`, "POST", {}),

  // Access: invite-only mode (admin only). The mode itself is a config value
  // (`worker.access.mode`); these calls are everything around it — minting the
  // keys, revoking them, and working the queue of people asking for one.
  // Instance health: dependency status and counts, never content. Read-only,
  // and the worker answers it only for an admin session.
  instanceHealth:  ()                            => req<AdminInstanceHealth>("/v1/admin/health"),
  accessPreview:   ()                            => req<AdminAccessPreview>("/v1/admin/access/preview"),
  listInvites:     ()                            => req<{ invites: AdminInvite[] }>("/v1/admin/invites"),
  createInvite:    (input: { cohortId?: string; semesterId?: string | null; note?: string | null; maxUses?: number; expiresInDays?: number }) => req<AdminInviteMinted>("/v1/admin/invites", "POST", input),
  revokeInvite:    (id: string)                  => req<{ ok: boolean }>("/v1/admin/invites/revoke", "POST", { id }),

  // Paid access (admin only). The plans are what the instance sells; the grants
  // are who has been given it. A hand grant is a money path, so the Worker
  // audits every one of these calls.
  billingPlans:    ()                            => req<{ billing: AdminBilling }>("/v1/admin/billing/plans"),
  saveBillingPlans: (billing: AdminBilling)      => req<{ ok: boolean; billing: AdminBilling }>("/v1/admin/billing/plans", "PUT", billing),
  setPaidPack:     (body: { cohortId: string; packId: string; paid: boolean; priceLabel?: string; protection?: AdminBillingProtection }) =>
    req<{ ok: boolean; billing: AdminBilling }>("/v1/admin/billing/pack", "POST", body),
  userAccess:      (query: { userId?: string; username?: string; cohortId?: string; semesterId?: string; allScopes?: boolean }) => {
    const params = new URLSearchParams();
    if (query.userId) params.set("userId", query.userId);
    if (query.username) params.set("username", query.username);
    if (query.cohortId) params.set("cohortId", query.cohortId);
    if (query.semesterId) params.set("semesterId", query.semesterId);
    // Every live grant with its scope, for the user-detail toggles; the
    // resolved plan/packs still answer for the viewed cohort/semester.
    if (query.allScopes) params.set("allScopes", "1");
    return req<AdminAccessView>(`/v1/admin/billing/access?${params.toString()}`);
  },
  grantEntitlement: (input: { subjectType: "user" | "cohort"; subjectId: string; kind: "plan" | "pack"; planId?: string; packId?: string; cohortId?: string | null; semesterId?: string | null; expiresInDays?: number; note?: string | null }) =>
    req<{ ok: boolean; id: string; extended: boolean }>("/v1/admin/entitlements", "POST", input),
  revokeEntitlement: (id: string) => req<{ ok: boolean }>(`/v1/admin/entitlements/${encodeURIComponent(id)}`, "DELETE"),
  listAccessRequests: (all?: boolean)            => req<{ requests: AdminAccessRequest[] }>(`/v1/admin/access/requests${all ? "?status=all" : ""}`),
  decideAccessRequest: (id: string, decision: "approve" | "deny", target?: { cohortId?: string; semesterId?: string | null }) => req<AdminAccessDecision>("/v1/admin/access/requests/decide", "POST", { id, decision, ...target }),

  // Semester-open requests (scoped admin): a student asks for another
  // semester's content to be opened for them. The Worker scopes the list to
  // the caller's batches, so the panel renders exactly what comes back.
  // Approving opens that semester's content only — it never moves the
  // student to another cohort or semester.
  listSemesterRequests: () => req<unknown>("/v1/admin/semester-requests")
    .then((raw) => ({ requests: normalizeSemesterRequests(raw) })),
  approveSemesterRequest: (id: string) => req<{ ok: boolean }>(`/v1/admin/semester-requests/${encodeURIComponent(id)}/approve`, "POST", {})
    .then((r) => { invalidateAdminBadges(); return r; }),
  rejectSemesterRequest: (id: string) => req<{ ok: boolean }>(`/v1/admin/semester-requests/${encodeURIComponent(id)}/reject`, "POST", {})
    .then((r) => { invalidateAdminBadges(); return r; }),

  // Site config (instance admin only) — `_osler.config.json` in R2.
  // Reads are the full document. Writes from this panel are section
  // PATCHes: the Worker deep-merges the patch onto the current document
  // through a conditional put, so a toggle save cannot restore a stale
  // copy of a section it does not name (the old read-whole/PUT-whole
  // flow silently overwrote a billing, guest or MCP write that landed
  // in between — and the studio's filtered echo dropped the `ai`
  // section outright). `null` in a patch deletes a key. The curriculum
  // has its own doc (`_osler.curriculum.json`) — use
  // getCurriculum/putCurriculum for it. (Whole-document PUT stays a
  // Worker endpoint for the native manager and external tooling; this
  // panel deliberately has no whole-document writer.)
  getSiteConfig:   () => req<Record<string, unknown>>("/v1/admin/config"),
  patchSiteConfig: (patch: Record<string, unknown>) =>
    req<{ ok: boolean; changedKeys: string[] }>("/v1/admin/config", "PATCH", { patch }),

  // Curriculum (admin + content_admin) — the dedicated R2 document.
  getCurriculum:   () => req<{ tracks: unknown[]; tree: unknown[]; courses: unknown[]; updatedAt: number | null; updatedBy: string | null }>("/v1/admin/curriculum"),
  putCurriculum:   (payload: { tracks?: unknown[]; tree: unknown[] }) => req<{ ok: boolean; updatedAt: number | null; lectures: number }>("/v1/admin/curriculum", "PUT", payload),

  // Review (admin only)
  pendingQueue:    ()                            => req<{ items: ContentObject[] }>("/v1/admin/content/pending"),
  getDiff:         (id: string)                  => req<{ pending: string | null; published: string | null }>(`/v1/admin/content/${id}/diff`),
  approveContent:  (id: string, targetPath?: string, opts?: { force?: boolean; silent?: boolean }) =>
                                                    req<{ ok: boolean; status: string; hybridKeys: string[] }>(`/v1/admin/content/${id}/approve`, "POST", { ...(targetPath ? { targetPath } : {}), ...(opts?.force ? { force: true } : {}), ...(opts?.silent ? { silent: true } : {}) })
                                                      .then((r) => { invalidateAdminBadges(); return r; }),
  rejectContent:   (id: string, reason: string)  => req<{ ok: boolean; status: string }>(`/v1/admin/content/${id}/reject`, "POST", { reason })
                                                      .then((r) => { invalidateAdminBadges(); return r; }),

  // Support tickets (admin + content_admin)
  getTicketThread:   (id: string)             => req<{ tickets: AdminSupportTicket[] }>(`/v1/admin/tickets/${encodeURIComponent(id)}/thread`),
  tickets:         (page: number, status: TicketStatusFilter, limit?: number, sort: TicketSort = "newest") =>
                                                   req<AdminTicketPage>(`/v1/admin/tickets?page=${page}${limit ? `&limit=${limit}` : ""}${status !== "all" ? `&status=${status}` : ""}${sort !== "newest" ? `&sort=${sort}` : ""}`),
  updateTicket:    (id: string, patch: { status?: AdminSupportTicket["status"]; reply?: string | null; expectedVersion?: number }) =>
                                                   req<{ ticket: AdminSupportTicket | null }>(`/v1/admin/tickets/${encodeURIComponent(id)}`, "PATCH", patch)
                                                     .then((r) => { invalidateAdminBadges(); return r; }),
  deleteTicket:    (id: string)                  => req<{ ok: boolean }>(`/v1/admin/tickets/${encodeURIComponent(id)}`, "DELETE")
                                                     .then((r) => { invalidateAdminBadges(); return r; }),

  // Exams (admin only) — see cloudflare/worker/src/exams.ts
  listExams:      ()                            => req<{ exams: AdminExam[]; folders?: AdminExamFolder[]; notConfigured?: boolean }>("/v1/admin/exams"),
  /** Folder tree for the exams console (nested organization). */
  examFolders: {
    list:   () => req<{ folders: AdminExamFolder[] }>("/v1/admin/exams/folders"),
    create: (name: string, parentId?: string | null) => req<{ folder: AdminExamFolder }>("/v1/admin/exams/folders", "POST", { name, parentId: parentId == null ? null : parentId }),
    /** Rename and/or move within the tree (parentId: null = top level). */
    update: (id: string, patch: { name?: string; parentId?: string | null }) =>
                                                     req<{ folder: AdminExamFolder }>(`/v1/admin/exams/folders/${encodeURIComponent(id)}`, "PATCH", patch),
    /** Deletes the folder; nested exams move up to its parent. With
     *  cascade=true nested folders disappear too (their exams move as well). */
    delete: (id: string, cascade = false)          => req<{ ok: boolean; movedExams: number; deletedFolders: number }>(`/v1/admin/exams/folders/${encodeURIComponent(id)}?cascade=${cascade ? 1 : 0}`, "DELETE"),
  },
  createExam:     (payload: AdminExamConfig)    => req<{ exam: AdminExam }>("/v1/admin/exams", "POST", payload),
  updateExam:     (id: string, patch: Partial<AdminExamConfig> & { title?: string; refreshQuestionCount?: boolean }) =>
                                                   req<{ exam: AdminExam }>(`/v1/admin/exams/${id}`, "PATCH", patch),
  closeExam:      (id: string)                  => req<{ ok: boolean }>(`/v1/admin/exams/${id}/close`, "POST"),
  releaseExam:    (id: string)                  => req<{ ok: boolean; changed: boolean }>(`/v1/admin/exams/${id}/release`, "POST"),
  examScores:     (id: string)                  => req<AdminExamScores>(`/v1/admin/exams/${id}/scores`),
  examAttempt:    (examId: string, attemptId: string) =>
                                                   req<AdminExamAttemptDetail>(`/v1/admin/exams/${examId}/attempts/${attemptId}`),
  /** Manual grading queue: submitted attempts with written answers pending. */
  examGradingQueue: ()                            => req<{ queue: AdminExamGradingEntry[]; serverTime: number }>("/v1/admin/exams/grading"),
  /** Grade the written parts of one attempt (scores 0–100 + feedback). */
  gradeExamAttempt: (examId: string, attemptId: string, written: Record<string, { score: number; feedback?: string }>) =>
                                                   req<{ ok: boolean; attempt: AdminExamAttemptRow; scorePercent: number; points: number; total: number; stillPending: number }>(`/v1/admin/exams/${examId}/attempts/${attemptId}/grade`, "POST", { written }),
  /** Per-exam scores CSV (server-generated, bearer-authed). */
  examScoresCsv:  (id: string)                  => reqBinary(`/v1/admin/exams/${id}/scores.csv`),
  /** Cross-exam gradebook CSV: one row per student × exam. */
  examGradebookCsv: ()                           => reqBinary("/v1/admin/exams/gradebook.csv"),
  /** Pending written answers as a self-documenting JSON file (offline / LLM
   *   grading). Optional examId filter. */
  examWrittenExport: (examId?: string) =>
                                                   reqBinary(examId ? `/v1/admin/exams/grading/export?examId=${encodeURIComponent(examId)}` : "/v1/admin/exams/grading/export"),
  /** Pending written answers as the Excel grading round-trip CSV — fill
   *   score/feedback in any spreadsheet and re-import the file. */
  examWrittenExportCsv: (examId?: string) =>
                                                   reqBinary(examId ? `/v1/admin/exams/grading/export.csv?examId=${encodeURIComponent(examId)}` : "/v1/admin/exams/grading/export.csv"),
  /** Apply graded written answers in bulk ({grades: [{attemptId,
   *   questionId, score 0–100, feedback?}]}). */
  examGradingImport: (grades: Array<{ attemptId: string; questionId: string; score: number; feedback?: string }>) =>
                                                   req<{ ok: boolean; applied: number; invalid: number; attemptsTouched: number; stillPending: number; truncatedAttempts?: number; errors?: Array<{ attemptId: string; error: string }> }>("/v1/admin/exams/grading/import", "POST", { grades }),
  /** Re-import a filled-in grading CSV (the /grading/export.csv round-trip).
   *   The worker parses the file authoritatively. */
  examGradingImportCsv: (csv: string) =>
                                                   req<{ ok: boolean; applied: number; invalid: number; attemptsTouched: number; stillPending: number; truncatedAttempts?: number; errors?: Array<{ attemptId: string; error: string }> }>("/v1/admin/exams/grading/import", "POST", csv, "text/csv"),
  /** Move pre-v3 exam rows from the core DB into the dedicated exams DB. */
  convertExam:    (id: string, targetType: "quiz" | "bank") =>
                                                   req<{ ok: boolean; contentId: string; contentType: string; nextStep: string }>(`/v1/admin/exams/${id}/convert`, "POST", { targetType }),
  deleteExam:     (id: string)                  => req<{ ok: boolean }>(`/v1/admin/exams/${id}`, "DELETE"),
};

// ── Analytics API (admin only) ──────────────────────────────────────────────
//
// Reads the privacy-preserving performance & usage telemetry collected by the
// AnalyticsProvider and stored in D1 `analytics_events`. See
// `src/lib/osler/analytics.ts` for the collection contract and
// `cloudflare/worker/migrations/0001_schema.sql` for the schema.

export type AnalyticsRange = "24h" | "7d" | "30d";

export interface AnalyticsOverview {
  range: AnalyticsRange;
  totalEvents: number;
  /** Lifetime event count: analytics_daily rollup (survives the 30-day raw
   *  event prune) + today's live events. Absent on older Workers. */
  allTimeEvents?: number;
  totalSessions: number;
  pageViews: number;
  jsErrors: number;
  webVitals: number;
  apiCalls: number;
  routeChanges: number;
  lastEventAt: number | null;
  events24h: number;
  sessions24h: number;
  jsErrors24h: number;
}

export interface AnalyticsTimeseriesPoint {
  ts: number;
  page_view: number;
  web_vital: number;
  js_error: number;
  api_call: number;
  route_change: number;
  /** Distinct visitor sessions in this bucket. Absent on older Workers. */
  visitors?: number;
}

export interface AnalyticsTimeseries {
  range: AnalyticsRange;
  bucketMs: number;
  /** Tabs with telemetry in the last 5 minutes. Absent on older Workers. */
  visitorsNow?: number | null;
  series: AnalyticsTimeseriesPoint[];
}

/** Live-only visitors poll — the `?live=1` variant skips the bucket scan. */
export interface AnalyticsVisitorsLive {
  range: AnalyticsRange;
  visitorsNow: number;
  at: number;
}

export interface AnalyticsWebVitalMetric {
  name: string;
  count: number;
  min: number | null;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  max: number | null;
}

/** Per-route CLS breakdown — the actionable half of the vitals panel. Absent
 *  on Workers older than the Sep 2026 instrumentation change. */
export interface AnalyticsClsRoute {
  path: string;
  count: number;
  p50: number | null;
  p75: number | null;
  max: number | null;
}

/** The elements that actually moved, aggregated over the window. */
export interface AnalyticsShiftSource {
  selector: string;
  count: number;
  total: number;
}

export interface AnalyticsWebVitals {
  range: AnalyticsRange;
  metrics: AnalyticsWebVitalMetric[];
  clsRoutes?: AnalyticsClsRoute[];
  topShiftSources?: AnalyticsShiftSource[];
}

export interface AnalyticsTopPage {
  path: string;
  views: number;
  uniqueSessions: number;
  lastSeen: number;
}

export interface AnalyticsTopPages {
  range: AnalyticsRange;
  items: AnalyticsTopPage[];
}

export interface AnalyticsErrorRow {
  message: string;
  count: number;
  firstSeen: number;
  lastSeen: number;
  affectedPaths: number;
  affectedSessions: number;
}

export interface AnalyticsErrors {
  range: AnalyticsRange;
  items: AnalyticsErrorRow[];
}

export interface AnalyticsApiPerfRow {
  endpoint: string;
  count: number;
  p50: number | null;
  p95: number | null;
  max: number | null;
}

export interface AnalyticsApiPerformance {
  range: AnalyticsRange;
  items: AnalyticsApiPerfRow[];
}

export interface AnalyticsAiModelRow {
  /** Saved model name, or null when the user never picked one (worker default applies). */
  model: string | null;
  users: number;
}

export interface AnalyticsAi {
  range: AnalyticsRange;
  keys: {
    totalUsers: number;
    usersWithKey: number;
    /** Percent of registered users with a server-side key, 0-100 (1 decimal). */
    pct: number;
  };
  models: AnalyticsAiModelRow[];
  usage: {
    proxyCalls: number;
    aiSessions: number;
    activeSessions: number;
    /** Percent of active sessions that proxied at least one AI call, 0-100 (1 decimal). */
    aiSessionPct: number;
  };
}

/** Per-user subtotal inside a content pack. */
export interface ContentUserStat {
  username: string;
  attempts: number;
  correct: number;
  accuracy: number | null;
}

/** One content pack's engagement aggregate. `uid` is the pack UID
 *  (e.g. "qbank/cardiology/questions"); `engine` is a ContentType. */
export interface ContentPackStat {
  uid: string;
  engine: string;
  users: number;
  attempts: number;
  correct: number;
  accuracy: number | null;
  questions: number;
  firstTryRate: number | null;
  avgTimeMs: number | null;
  flagged: number;
  lastSolvedAt: number | null;
  topUsers: ContentUserStat[];
}

export interface ContentUserTotal {
  username: string;
  packs: number;
  attempts: number;
  correct: number;
  accuracy: number | null;
}

export interface ContentEngineStat {
  engine: string;
  packs: number;
  users: number;
  attempts: number;
  correct: number;
  accuracy: number | null;
}

export interface ContentBucketStat {
  bucket: string;
  packs: number;
}

export interface ContentUserTier {
  tier: string;
  users: number;
}

/** "Who solved what, how many times" — aggregated from the per-user
 *  progress documents already stored by the sync pipeline (all-time). */
export interface AnalyticsContent {
  totalPacks: number;
  totalUsers: number;
  totalAttempts: number;
  totalCorrect: number;
  avgAccuracy: number | null;
  totalQuestions: number;
  flaggedQuestions: number;
  firstTryRate: number | null;
  avgTimeMs: number | null;
  byEngine: ContentEngineStat[];
  recencyBuckets: ContentBucketStat[];
  userTiers: ContentUserTier[];
  accuracyBands: ContentBucketStat[];
  packs: ContentPackStat[];
  topUsers: ContentUserTotal[];
  /** Window the server actually applied; absent on workers predating it. */
  windowDays?: number;
}

export interface CloudflareLimitMetric {
  current: number;
  limit: number;
  unit: string;
  percentage: number;
  status: "healthy" | "warning" | "critical" | "exceeded";
  period: "daily" | "monthly" | "storage" | "per_request";
}

export interface CloudflareTableStat {
  table: string;
  /** D1 database that holds the table ("core" | "sync" | "telemetry").
   *  Absent on older Workers — treat as "core". */
  shard?: "core" | "sync" | "telemetry";
  rowCount: number;
  estimatedBytes: number;
  retention: string;
}

export interface CloudflareSafetyThrottle {
  name: string;
  threshold: string;
  status: string;
  protectedQuota: string;
}

export type QuotaSource = "live" | "estimated";

export type QuotaSourceMap = Record<
  "workerRequests" | "d1Writes" | "d1Reads" | "d1Storage" | "r2Storage" | "r2ClassAOps" | "r2ClassBOps" | "workerCpuTime",
  QuotaSource
>;

/**
 * One live probe's verdict. `live` and `empty` are successes; every other
 * value names a DIFFERENT failure with a different fix, which is the point:
 * a missing token, an expired one, one without the scope, a dataset the
 * account's schema does not carry, and a Worker too old to send the field all
 * used to render as the same grey badge.
 */
export type CloudflareSectionState =
  | "live"
  | "missing_token"
  | "bad_account"
  | "unauthorized"
  | "forbidden"
  | "timeout"
  | "http_error"
  | "schema"
  | "not_configured"
  | "empty";

export interface CloudflareSectionBase {
  state: CloudflareSectionState;
  /** HTTP status behind the state, when one came back. */
  status: number | null;
}

/** D1 row metering for today, as Cloudflare bills it (account-wide). */
export interface CloudflareD1Rows extends CloudflareSectionBase {
  rowsRead: number | null;
  rowsWritten: number | null;
  readQueries: number | null;
  writeQueries: number | null;
}

export interface CloudflareWorkerErrors extends CloudflareSectionBase {
  requests: number | null;
  errors: number | null;
  byStatus: Array<{ status: string; requests: number; errors: number }>;
}

export interface CloudflareTurnstile extends CloudflareSectionBase {
  issued: number | null;
  solved: number | null;
  byAction: Array<{ action: string; issued: number; solved: number }>;
  /** Dimension names the schema probe found; empty when it could not read
   *  the beta schema at all. */
  dimensions: string[];
}

export interface CloudflareDeployment {
  id: string;
  environment: string | null;
  stage: string | null;
  createdOn: string | null;
  commitHash: string | null;
  commitMessage: string | null;
  branch: string | null;
  url: string | null;
}

export interface CloudflareDeployments extends CloudflareSectionBase {
  pages: CloudflareDeployment | null;
  pagesState: CloudflareSectionState;
  pagesProject: string | null;
  worker: CloudflareDeployment | null;
  workerState: CloudflareSectionState;
  workerScript: string | null;
}

export interface CloudflareLiveSections {
  d1Rows: CloudflareD1Rows;
  workerErrors: CloudflareWorkerErrors;
  turnstile: CloudflareTurnstile;
  deployments: CloudflareDeployments;
}

export interface CloudflareLimitsData {
  status: "healthy" | "warning" | "critical" | "exceeded";
  resetAt: number;
  timeToResetMs: number;
  /** True when at least one section came from the Cloudflare GraphQL API
   *  (CF_ACCOUNT_ID + CF_ANALYTICS_TOKEN configured on the Worker). */
  connected: boolean;
  /** Isolate timestamp of the cached live payload, or null when estimated. */
  liveAt: number | null;
  /** Per-metric provenance. Absent on older Workers — treat as all-estimated. */
  sources?: QuotaSourceMap;
  /**
   * Why live data is or isn't flowing. Absent on older Workers, in which case
   * the panel falls back to generic connect instructions.
   *
   * `error` is the actionable one: it distinguishes an unset secret from a
   * typo'd account id from a 401 from a token missing the read scope. Those
   * used to be indistinguishable from the outside, which is what made this
   * panel so hard to get off "Estimated".
   */
  diagnostics?: {
    configured: boolean;
    accountConfigured: boolean;
    tokenConfigured: boolean;
    accountIdValid: boolean | null;
    status: number | null;
    error: string | null;
  };
  /**
   * D1 row metering, Worker errors, Turnstile outcomes and deployments, each
   * with its own verdict. Absent on a Worker older than these fields — the
   * panel says "update the Worker" rather than showing an empty section,
   * because an empty section and a missing token are not the same problem.
   */
  sections?: CloudflareLiveSections;
  metrics: {
    workerRequests: CloudflareLimitMetric;
    d1Writes: CloudflareLimitMetric;
    d1Reads: CloudflareLimitMetric;
    d1Storage: CloudflareLimitMetric;
    r2Storage: CloudflareLimitMetric;
    r2ClassAOps: CloudflareLimitMetric;
    r2ClassBOps: CloudflareLimitMetric;
    workerCpuTime: CloudflareLimitMetric;
    workerSubrequests: CloudflareLimitMetric;
  };
  caps: {
    analyticsWriteCap: { current: number; cap: number; percentage: number };
    qstatsWriteCap: { current: number; cap: number; percentage: number };
  };
  executionLatency: {
    p50: number | null;
    p95: number | null;
    max: number | null;
  };
  d1Tables: CloudflareTableStat[];
  totalD1Rows: number;
  totalD1EstimatedBytes: number;
  /** Real summed file size across every D1 database on the account (REST
   *  file_size sum), or null when the token lacks D1 Read and the gauge fell
   *  back to the per-table estimates. Absent on older Workers. */
  d1MeasuredBytes?: number | null;
  /** Measured per-database file sizes with their role in the shard layout
   *  (core / sync / telemetry). Needs D1 Read on the analytics token —
   *  absent on older Workers or without the permission. */
  d1Databases?: Array<{ name: string; role: string; bytes: number }>;
  /** Free-tier storage ceiling per D1 database. */
  d1DatabaseLimitBytes?: number;
  /** Number of bound D1 databases (1 unsharded, 3 fully sharded).
   *  Absent on older Workers — treat as 1. */
  d1Shards?: number;
  safetyThrottles: CloudflareSafetyThrottle[];
}

// ── Email delivery ──────────────────────────────────────────────────────────

export interface EmailLogEntry {
  to: string;
  subject: string;
  provider: string;
  status: "sent" | "failed";
  error: string | null;
  createdAt: number;
}

export interface EmailOverview {
  provider: {
    mode: "cloudflare" | "binding" | "relay" | "resend" | "none";
    binding: boolean;
    relayUrl: string | null;
    resendConfigured: boolean;
    ready: boolean;
  };
  relayHealth: { ok: boolean; status: number } | null;
  stats: { total: number; today: number; failed: number; lastSentAt: number | null };
  log: EmailLogEntry[];
}

export const emailApi = {
  overview: () => req<EmailOverview>("/v1/admin/email"),
  sendTest: (to?: string) =>
    req<{ ok: boolean; providerStatus: number }>("/v1/admin/email/test", "POST", to ? { to } : undefined),
};

export const analyticsApi = {
  overview:        (range: AnalyticsRange = "24h") =>
                                                    req<AnalyticsOverview>(`/v1/admin/analytics/overview?range=${range}`),
  timeseries:      (range: AnalyticsRange = "24h") =>
                                                    req<AnalyticsTimeseries>(`/v1/admin/analytics/timeseries?range=${range}`),
  /** Cheap "visitors now" poll: one 5-minute-window query, no bucket scan. */
  visitorsLive:    ()                              => req<AnalyticsVisitorsLive>("/v1/admin/analytics/timeseries?range=24h&live=1"),
  webVitals:       (range: AnalyticsRange = "24h") =>
                                                    req<AnalyticsWebVitals>(`/v1/admin/analytics/web-vitals?range=${range}`),
  topPages:        (range: AnalyticsRange = "24h", limit = 20) =>
                                                    req<AnalyticsTopPages>(`/v1/admin/analytics/top-pages?range=${range}&limit=${limit}`),
  errors:          (range: AnalyticsRange = "24h", limit = 20) =>
                                                    req<AnalyticsErrors>(`/v1/admin/analytics/errors?range=${range}&limit=${limit}`),
  apiPerformance:  (range: AnalyticsRange = "24h", limit = 20) =>
                                                    req<AnalyticsApiPerformance>(`/v1/admin/analytics/api-performance?range=${range}&limit=${limit}`),
  ai:             (range: AnalyticsRange = "24h") =>
                                                    req<AnalyticsAi>(`/v1/admin/analytics/ai?range=${range}`),
  content:         (limit = 20, windowDays = 0)   => req<AnalyticsContent>(`/v1/admin/analytics/content?limit=${limit}&window=${windowDays}`),
  cloudflareLimits: ()                            => req<CloudflareLimitsData>("/v1/admin/analytics/cloudflare-limits"),
};

/* ── Question choice stats (per-question answer distribution, all-time) ── */

export interface QuestionStatsPack {
  uid: string;
  responses: number;
  questions: number;
}

/** Per-question choice counts — same shape the students' GET returns,
 *  but WITHOUT the minimum-sample gate. */
export type AdminQuestionStatsMap = Record<string, { c: number[]; t: number; oc: number }>;

export interface AdminQuestionStatsPacks {
  packs: QuestionStatsPack[];
}

export interface AdminQuestionStatsDetail {
  pack: string;
  stats: AdminQuestionStatsMap;
}

export const questionStatsApi = {
  packs:   ()            => req<AdminQuestionStatsPacks>("/v1/admin/analytics/question-stats"),
  detail:  (uid: string) => req<AdminQuestionStatsDetail>(`/v1/admin/analytics/question-stats?uid=${encodeURIComponent(uid)}`),
};

/* ── Question quality (per-item difficulty, discrimination, distractors) ──
 * Derived from finished study sessions by the sync path, so these numbers are
 * all-time and update as students study. Every threshold is applied server
 * side; the panel only renders what it is given. */

export interface QuestionQualityPack {
  uid: string;
  items: number;
  attempts: number;
  correct: number;
  skipped: number;
  updatedAt: number;
}

export type QuestionQualitySeverity = "high" | "medium" | "low";
export type QuestionQualityDifficultyBand = "very_hard" | "hard" | "good" | "easy" | "too_easy" | "unknown";
export type QuestionQualityDiscriminationBand =
  | "excellent" | "good" | "marginal" | "weak" | "none" | "negative" | "unknown";

export interface QuestionQualityFlag {
  code: "non_discriminating" | "distractor_beats_key" | "negative_discrimination" | "below_chance" | "avoided" | "disputed";
  severity: QuestionQualitySeverity;
}

export interface QuestionQualityItem {
  packUid: string;
  itemId: string;
  attempts: number;
  correct: number;
  wrong: number;
  skipped: number;
  /** Difficulty index (p-value), 0..1. */
  difficulty: number | null;
  skipRate: number;
  flagRate: number;
  revealRate: number;
  /** Point-biserial discrimination; null under the minimum sample. */
  discrimination: number | null;
  insufficientSample: boolean;
  meanMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  /** Where the timing quantiles came from: Analytics Engine when the learning
   *  flag is on, otherwise the D1 timing histogram. */
  timingSource: "ae" | "d1";
  /** Answers recorded in Analytics Engine in the last 24h, or null when AE
   *  cannot answer. */
  answers24h: number | null;
  options: Array<{ index: number; chosen: number; share: number; upperShare: number }>;
  /** Sum of every cell in the option matrix. */
  optionTotal: number;
  /** True when the matrix records fewer choices than answered attempts, i.e.
   *  the counters and the distribution have diverged. Shown, never hidden. */
  matrixMismatch: boolean;
  flags: QuestionQualityFlag[];
  severity: QuestionQualitySeverity | null;
  difficultyBand: QuestionQualityDifficultyBand;
  discriminationBand: QuestionQualityDiscriminationBand;
}

export const questionQualityApi = {
  packs: () => req<{ packs: QuestionQualityPack[] }>("/v1/admin/analytics/question-quality"),
  items: (pack: string) =>
    req<{ pack: string; timingSource: "ae" | "d1"; items: QuestionQualityItem[] }>(
      `/v1/admin/analytics/question-quality?pack=${encodeURIComponent(pack)}`,
    ),
};

/* ── Suspicious-question flags (auto-flagged low correct rate) ──
 * The rule lives in the worker (question-flags.ts): answered attempts
 * >= the instance minimum, correct rate under the instance threshold,
 * Wilson upper bound below chance, naturally-hard questions suppressed.
 * This client only renders and moves the workflow. */

export type QuestionFlagSource = "tutor" | "exam";
export type QuestionFlagStatus = "open" | "false_positive" | "confirmed" | "fixed";
export type QuestionFlagReason =
  | "low_correct_rate" | "wilson_below_chance" | "negative_discrimination"
  | "weak_discrimination" | "distractor_beats_key" | "top_performers_fail";

export interface QuestionFlagSettings {
  enabled: boolean;
  /** Fraction, 0.10 = 10%. */
  threshold: number;
  minAttempts: number;
}

export interface QuestionFlagRow {
  source: QuestionFlagSource;
  cohortId: string;
  semesterId: string;
  packUid: string;
  packTitle: string | null;
  itemId: string;
  status: QuestionFlagStatus;
  note: string | null;
  attempts: number;
  answered: number;
  correct: number;
  correctRate: number;
  wilsonLow: number;
  wilsonHigh: number;
  discrimination: number | null;
  upperAnswered: number | null;
  upperCorrectRate: number | null;
  reasons: QuestionFlagReason[];
  severity: "high" | "medium";
  options: Array<{ index: number; chosen: number; share: number; upperShare: number }>;
  stillSuspicious: boolean;
  firstSeenAt: number;
  lastSeenAt: number;
  statusChangedAt: number | null;
  statusChangedBy: string | null;
  updatedAt: number;
}

export interface QuestionFlagList {
  settings: QuestionFlagSettings;
  canConfigure: boolean;
  counts: Record<QuestionFlagStatus, number>;
  flags: QuestionFlagRow[];
}

export interface QuestionFlagRecompute {
  ok: boolean;
  disabled: boolean;
  scanned: number;
  created: number;
  reopened: number;
  updated: number;
  suppressedFalsePositive: number;
}

export const questionFlagsApi = {
  list: (status: string) =>
    req<QuestionFlagList>(`/v1/admin/question-flags?status=${encodeURIComponent(status)}`),
  setStatus: (flag: Pick<QuestionFlagRow, "source" | "cohortId" | "semesterId" | "packUid" | "itemId">,
    status: QuestionFlagStatus, note?: string | null) =>
    req<{ ok: boolean; flag: QuestionFlagRow }>("/v1/admin/question-flags/status", "PATCH", {
      source: flag.source, cohortId: flag.cohortId, semesterId: flag.semesterId,
      packUid: flag.packUid, itemId: flag.itemId, status,
      ...(note !== undefined ? { note } : {}),
    }),
  updateSettings: (patch: Partial<QuestionFlagSettings>) =>
    req<{ ok: boolean; settings: QuestionFlagSettings }>("/v1/admin/question-flags/settings", "PUT", patch),
  recompute: () => req<QuestionFlagRecompute>("/v1/admin/question-flags/recompute", "POST", {}),
};

// ── Gemini key management (per-user, stored in D1) ──────────────────────────
//
// These endpoints live on /v1/account/* (not /v1/admin/*) so any signed-in
// user can save their own key. The browser never sees the key after it's
// saved — calls to Gemini are proxied through /v1/account/gemini/proxy.

export interface GeminiKeyInfo {
  apiKey: string | null;
  model: string | null;
  maxWait: number | null;
  hasKey: boolean;
}

async function authedFetch<T>(path: string, method: string = "GET", body?: unknown): Promise<T> {
  // Captured at send time: bound into the seam URL and judged against
  // the echo, so a switch mid-flight cannot relabel this request.
  const selection = currentWorkspaceSelection();
  assertWorkspaceWrite(path, method, selection);
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
  const base = await getApiBase();
  const session = readCloudSession();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await fetch(`${base}${scopedAdminPath(path, selection, method)}`, init);
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (path.startsWith("/v1/admin/")) assertAdminScopeEcho(res.headers.get("x-osler-cohort"), selection, path, method);
  if (!res.ok) throw new AdminApiError(res.status, data.error ?? "Request failed");
  return data;
}

export interface AiProviderStatus {
  binding: boolean;
  reachable?: boolean;
  contract?: number | null;
  keyStore?: boolean;
  gatewayToken?: boolean;
  tokenSet?: boolean;
  instanceProviders?: string[];
  error?: string | null;
}

export interface AiCaps {
  instanceUsdPerDay: number | null;
  instanceUsdPerMonth: number | null;
  studentUsdPerDay: number | null;
}

export interface AiCapsState {
  caps: AiCaps;
  allowance: { tokensPerDay: number; usdPerDay: number } | null;
  spend: { instanceUsdToday: number; instanceUsdThisMonth: number };
  day: string;
  monthStart: string;
  resetsAt: string;
  monthResetsAt: string;
}

export type AiAssistantReply =
  | { kind: "content"; content: string; toolCalls: Array<{ name: string; kind: "read" | "write"; ok: boolean }> }
  | {
      kind: "proposal";
      token: string;
      tool: string;
      args: Record<string, unknown>;
      summary: string;
      call: { name: string; arguments: Record<string, unknown> };
      /** Before/after for the confirmation card. Absent from a worker that
       *  predates it; the card then shows the raw arguments as before. */
      preview?: AssistantPreview;
      toolCalls?: Array<{ name: string; kind: "read" | "write"; ok: boolean }>;
    }
  | { kind: "refused"; reason: string; tool?: string };

/**
 * One assistant turn, streamed so the window can name what is running.
 *
 * The worker answers NDJSON status lines and one closing result line. A
 * worker that predates the stream ignores the flag and answers the result as
 * plain JSON; that answer is accepted as-is, so the panel and the worker can
 * ship in either order and the worst case is the old generic waiting line.
 */
async function assistantTurn(
  messages: Array<{ role: string; content: string }>,
  onActivity?: (activity: AssistantActivity) => void,
): Promise<AiAssistantReply> {
  const selection = currentWorkspaceSelection();
  assertWorkspaceWrite("/v1/admin/ai/assistant", "POST", selection);
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
  const base = await getApiBase();
  const session = readCloudSession();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
  const res = await fetch(`${base}${scopedAdminPath("/v1/admin/ai/assistant", selection, "POST")}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ messages, stream: true }),
  });
  assertAdminScopeEcho(res.headers.get("x-osler-cohort"), selection);
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new AdminApiError(res.status, data.error ?? "Request failed");
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/x-ndjson") || !res.body) {
    return (await res.json()) as AiAssistantReply;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let reply: AiAssistantReply | null = null;
  const take = (line: string) => {
    const frame = parseAssistantStreamLine(line);
    if (!frame) return;
    if (frame.type === "status") onActivity?.(frame.activity);
    else if (frame.type === "result") reply = frame.result as AiAssistantReply;
    else throw new AdminApiError(frame.status ?? 502, frame.error);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const split = splitLines(buffer, decoder.decode(value, { stream: true }));
      buffer = split.rest;
      for (const line of split.lines) take(line);
    }
    if (buffer.trim()) take(buffer);
  } finally {
    reader.releaseLock();
  }
  if (!reply) throw new AdminApiError(502, "The assistant's answer was cut off");
  return reply;
}

export interface AiUsage {
  today: {
    instanceTokens: number;
    ownTokens: number;
    tokens: number;
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    instanceCostUsd: number;
    instanceCalls: number;
    ownCalls: number;
    calls?: number;
  };
  features?: Array<{
    feature: string;
    instanceTokens: number;
    instanceCostUsd: number;
    ownTokens: number;
    allowance: { tokensPerDay: number; usdPerDay: number } | null;
  }>;
  allowance: { tokensPerDay: number; usdPerDay: number } | null;
  caps: AiCaps;
  spend: { studentUsdToday: number; instanceUsdToday: number; instanceUsdThisMonth: number };
  day: string;
  monthStart: string;
  resetsAt: string;
  monthResetsAt: string;
}

/** The AI layer's client. The instance key goes in and never comes back: the
 *  admin routes answer with the provider list, not the key. */
export const aiApi = {
  status: () => authedFetch<AiProviderStatus>("/v1/admin/ai/status"),
  /** `binding: false` is the named no-AI-worker state (200, no providers),
   *  not a failed load — the panel words funding and keys from it. */
  instanceKeys: () =>
    authedFetch<{ providers: string[]; binding?: boolean; code?: string }>("/v1/admin/ai/instance-key"),
  saveInstanceKey: (provider: string, apiKey: string) =>
    authedFetch<{ ok: boolean; provider: string; providers: string[] }>("/v1/admin/ai/instance-key", "PUT", { provider, apiKey }),
  clearInstanceKey: (provider: string) =>
    authedFetch<{ ok: boolean; provider: string; providers: string[] }>(
      `/v1/admin/ai/instance-key?provider=${encodeURIComponent(provider)}`,
      "DELETE",
    ),
  /** The caller's own keys, plus which providers the instance pays for. */
  keys: () =>
    authedFetch<{
      providers: string[];
      instanceProviders: string[];
      studentKeyProviders?: string[];
      providerLabels?: Record<string, string>;
    }>("/v1/ai/keys"),
  saveKey: (provider: string, apiKey: string) =>
    authedFetch<{ ok: boolean; provider: string }>("/v1/ai/keys", "PUT", { provider, apiKey }),
  clearKey: (provider: string) =>
    authedFetch<{ ok: boolean; provider: string }>(`/v1/ai/keys?provider=${encodeURIComponent(provider)}`, "DELETE"),
  usage: () => authedFetch<AiUsage>("/v1/ai/usage"),
  /** The student's own plan and today's usage, resolved server-side. */
  studentPlan: () => authedFetch<StudentPlan>("/v1/me/plan"),
  /** Caps plus what has been spent against them: the panel needs both. */
  caps: () => authedFetch<AiCapsState>("/v1/admin/ai/caps"),
  /** The model catalog, proxied from the AI worker: every model a feature
   *  may select, `kind` separating chat from Decisions grading. No AI
   *  binding answers 200 with `models: []` — the panel falls back to its
   *  built-in list rather than offering nothing. Rows are untrusted wire
   *  data; `normalizeAiCatalog` in ai-instance-protocol shapes them. */
  models: () =>
    authedFetch<{ models: unknown[]; error?: string; binding?: boolean; code?: string }>("/v1/admin/ai/models"),
  /** Ask a custom provider for its model list (the AI worker fetches
   *  `<baseUrl>/models`, with the instance key when one is stored). */
  discover: (providerId: string, baseUrl: string) =>
    authedFetch<{
      binding?: boolean;
      models: Array<{
        model: string;
        label: string;
        priceIn: number;
        priceOut: number;
        priceCachedIn?: number;
        contextTokens?: number;
        maxOutputTokens?: number;
      }>;
      error?: string;
    }>("/v1/admin/ai/discover", "POST", { providerId, baseUrl }),
  /** The live-model catalog and the voice settings, so the panel can turn a
   *  dollar cap into stations without keeping a second price list. */
  voice: () =>
    authedFetch<{
      models: Array<{
        id: string;
        provider: string;
        model: string;
        label: string;
        inputRate: number;
        outputRate: number;
        voices: string[];
        transcripts: "always" | "opt-in";
        priceMicrosPerMin: number | null;
        transport: string;
      }>;
      settings: {
        enabled: boolean;
        model: string;
        maxSecondsPerSession: number;
        minutesPerDayPerStudent: number | null;
        usdPerDayPerStudent: number | null;
        usdPerDay: number | null;
        priceMicrosPerMin: number;
      };
    }>("/v1/admin/ai/voice"),
  /** One assistant turn. Reads run; a write comes back as a proposal.
   *  `onActivity` hears each phase as it starts, so the waiting line can
   *  name the tool that is running. */
  assistant: (
    messages: Array<{ role: string; content: string }>,
    onActivity?: (activity: AssistantActivity) => void,
  ) => assistantTurn(messages, onActivity),
  /** Instance spend per UTC day, from the ledger the caps enforce. */
  usageDaily: (days = 14) =>
    authedFetch<{ days: Array<{ day: string; usd: number; tokens: number; ownTokens?: number }>; capUsdPerDay: number | null }>(
      `/v1/admin/ai/usage/daily?days=${days}`,
    ),
  /** The admin's own conversation, as it was left. */
  assistantConversation: () =>
    authedFetch<{ messages: unknown[]; updatedAt: number | null }>("/v1/admin/ai/assistant/conversation"),
  saveAssistantConversation: (messages: unknown[]) =>
    authedFetch<{ ok: boolean; updatedAt: number }>("/v1/admin/ai/assistant/conversation", "PUT", { messages }),
  clearAssistantConversation: () =>
    authedFetch<{ ok: boolean }>("/v1/admin/ai/assistant/conversation", "DELETE"),
  /** Run the exact call a proposal was signed for. The token is spent once.
   *  When the executed action is safely reversible, the answer also carries
   *  `undo`: a new signed proposal for the inverse call, which runs only if
   *  the admin confirms it through this same endpoint. Null otherwise. */
  assistantConfirm: (token: string) =>
    authedFetch<{
      ok: boolean;
      tool: string;
      summary: string;
      result?: unknown;
      error?: string;
      undo?: AssistantUndoProposal | null;
    }>("/v1/admin/ai/assistant/confirm", "POST", { token }),
  getConfig: () => adminApi.getSiteConfig(),
  patchConfig: (patch: Record<string, unknown>) => adminApi.patchSiteConfig(patch),
};

export interface InstanceVersionState {
  instanceVersion: string | null;
  recordedAt: number | null;
  codeVersion: string | null;
  schemaVersion: string | null;
  schemaMigrations: number;
  upgrades: Array<{
    id: string;
    fromVersion: string | null;
    toVersion: string;
    recordedAt: number;
    actor: string | null;
    status: string;
    detail: string | null;
  }>;
}

export interface ContentBackupState {
  binding: boolean;
  runs: Array<{ runId: string; cohort?: string; startedAt: number; finishedAt: number | null; complete: boolean; objects: number; bytes: number }>;
  /** Cohorts with no complete run, and runs naming a cohort this instance
   *  does not know (a mistyped name, listing as complete). Absent on a
   *  worker that predates the warnings. */
  warnings?: Array<{ code: string; cohort: string; runId?: string; message: string }>;
  setup?: { command: string; config: string; note: string };
}

export const instanceApi = {
  version: () => authedFetch<InstanceVersionState>("/v1/admin/instance/version"),
  contentBackup: () => authedFetch<ContentBackupState>("/v1/admin/instance/content-backup"),
  contentBackupAction: (body: Record<string, unknown>) =>
    authedFetch<Record<string, unknown>>("/v1/admin/instance/content-backup", "POST", body),
};

export const geminiApi = {
  get:    ()                          => authedFetch<GeminiKeyInfo>("/v1/account/gemini-key"),
  save:   (apiKey: string | null, model?: string | null, maxWait?: number | null) =>
                                      authedFetch<{ ok: boolean; hasKey: boolean }>("/v1/account/gemini-key", "PUT", { apiKey, model, maxWait }),
  clear:  ()                          => authedFetch<{ ok: boolean }>("/v1/account/gemini-key", "DELETE"),
  /** Server-side proxy for Gemini API calls — never exposes the key to the
   *  browser network tab. Returns the raw Gemini response text. `endpoint`
   *  is "generateContent" | "streamGenerateContent" | "countTokens" | "models"
   *  (anything else is treated as "models"). */
  proxy:  async (endpoint: string, body: unknown, model?: string): Promise<{ status: number; text: string; contentType: string }> => {
    const enabled = await cloudEnabled();
    if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
    const base = await getApiBase();
    const session = readCloudSession();
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
    const res = await fetch(`${base}/v1/account/gemini/proxy`, {
      method: "POST",
      headers,
      body: JSON.stringify({ endpoint, feature: "admin", body, model }),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = "Gemini proxy request failed";
      try { const j = JSON.parse(text); msg = j.error ?? msg; } catch {}
      throw new AdminApiError(res.status, msg);
    }
    return { status: res.status, text, contentType: res.headers.get("content-type") ?? "application/json" };
  },
  /** Convenience: test that the saved key works by listing models. */
  test:   ()                          => authedFetch<{ models?: Array<{ name: string }> }>("/v1/account/gemini/proxy", "POST", { endpoint: "models" }),
};

// ── API tokens (MCP access for AI agents) ───────────────────────────────────

export interface AdminApiToken {
  id: string;
  name: string;
  prefix: string;
  scope?: "admin" | "content_admin" | "student";
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
  cohortId?: string | null;
  semesterId?: string | null;
  permissions?: string[] | null;
}

export interface McpApproval {
  id: string; tool: string; summary: string;
  cohortId: string | null; semesterId: string | null;
  status: string; createdAt: number; expiresAt: number;
  requestedBy: string | null;
}

export const apiTokens = {
  list: () => req<{ items: AdminApiToken[] }>("/v1/admin/tokens"),
  /** The `token` plaintext is returned exactly once, at creation. */
  create: (name: string, expiresInDays?: number | null, scope?: "admin" | "content_admin" | "student",
           binding?: { cohortId?: string | null; semesterId?: string | null; permissions?: string[] | null }) =>
    req<AdminApiToken & { token: string }>("/v1/admin/tokens", "POST", {
      name, expiresInDays: expiresInDays ?? null, scope: scope ?? "content_admin",
      cohortId: binding?.cohortId ?? null, semesterId: binding?.semesterId ?? null,
      permissions: binding?.permissions ?? null,
    }),
  revoke: (id: string) => req<{ ok: boolean }>(`/v1/admin/tokens/${id}`, "DELETE"),
  approvals: (status = "pending") => req<{ approvals: McpApproval[] }>(`/v1/admin/mcp-approvals?status=${encodeURIComponent(status)}`),
  decideApproval: (id: string, approve: boolean) =>
    req<{ ok: boolean; status: string }>(`/v1/admin/mcp-approvals/${encodeURIComponent(id)}/decide`, "POST", { approve }),
};

/** Self-service MCP tokens for the student Settings surface (any signed-in
 *  user). The mint route hard-forces the student scope server-side, so these
 *  calls are safe regardless of who opens the page. */
export const selfApiTokens = {
  list: () => req<{ items: AdminApiToken[] }>("/v1/account/mcp-tokens"),
  create: (name: string, expiresInDays?: number | null) =>
    req<AdminApiToken & { token: string }>("/v1/account/mcp-tokens", "POST", { name, expiresInDays: expiresInDays ?? null }),
  revoke: (id: string) => req<{ ok: boolean }>(`/v1/account/mcp-tokens/${id}`, "DELETE"),
};

/* ── Exams (admin) ───────────────────────────────────────────────────────────── */

export interface AdminExam {
  id: string;
  contentId: string;
  title: string;
  status: "active" | "closed" | "converted";
  language: string;
  durationMinutes: number;
  attemptsPolicy: "single" | "multiple";
  maxAttempts: number | null;
  availableFrom: number | null;
  availableUntil: number | null;
  releasePolicy: "immediate" | "manual";
  /** Scheduled release instant (manual policy); null = no schedule. */
  releaseAt: number | null;
  /** Send a "results are out" email to participants on release. */
  notifyEmail: boolean;
  showAnswers: "full" | "score_only";
  passingPercent: number | null;
  shuffleQuestions: boolean;
  /** Shuffle the answer options within each question, per attempt. */
  shuffleChoices: boolean;
  questionCount: number;
  releasedAt: number | null;
  closedAt: number | null;
  convertedAt: number | null;
  createdAt: number;
  createdBy: string;
  attempts: number;
  attemptUsers: number;
  submittedAttempts: number;
  inProgressAttempts: number;
  /** Attempts with written answers awaiting manual grading. */
  pendingGradingAttempts: number;
  avgScorePercent: number | null;
  /** Browsable organization (0002). */
  folderId: string | null;
  folderName: string | null;
}

/** One browsable exam folder (nested tree, worker exams 0002). */
export interface AdminExamFolder {
  id: string;
  parentId: string | null;
  name: string;
  position: number;
}

export interface AdminExamConfig {
  contentId: string;
  title?: string;
  durationMinutes: number;
  attemptsPolicy: "single" | "multiple";
  maxAttempts?: number | null;
  availableFrom?: number | null;
  availableUntil?: number | null;
  releasePolicy: "immediate" | "manual";
  releaseAt?: number | null;
  notifyEmail?: boolean;
  showAnswers?: "full" | "score_only";
  passingPercent?: number | null;
  shuffleQuestions?: boolean;
  /** Shuffle the answer options within each question, per attempt. */
  shuffleChoices?: boolean;
  /** Target folder; null/omitted = unfiled. */
  folderId?: string | null;
}

export interface AdminExamAttemptRow {
  id: string;
  examId: string;
  attemptNumber: number;
  status: "in_progress" | "submitted" | "expired" | "abandoned";
  startedAt: number;
  deadlineAt: number;
  submittedAt: number | null;
  timeSpentMs: number | null;
  scorePercent: number | null;
  correctCount: number | null;
  totalQuestions: number | null;
  autoSubmitted: boolean;
  gradingStatus?: "auto" | "pending" | "graded";
  userId: string;
  username: string;
  displayName: string;
}

export type AdminExamItemType = "mcq" | "emq" | "passage" | "written";

export interface AdminExamQuestionStats {
  id: string;
  type: AdminExamItemType;
  index: number;
  stem: string;
  /** Correct option index (null for written items). */
  answer: number | null;
  optionsCount: number;
  attempts: number;
  correct: number;
  wrong: number;
  skipped: number;
  /** Average awarded score across graded attempts (0–100). */
  avgScorePercent: number | null;
  /** Written items: model answer + rubric for context while grading. */
  modelAnswer?: string;
  rubric?: string[];
}

export interface AdminExamScores {
  exam: AdminExam;
  attempts: AdminExamAttemptRow[];
  questions: AdminExamQuestionStats[];
  summary: {
    attemptedUsers: number;
    totalAttempts: number;
    submittedAttempts: number;
    inProgressAttempts: number;
    pendingGradingAttempts: number;
    avgScorePercent: number | null;
    passMark: number | null;
    passedUsers: number | null;
  };
}

/** One written item inside the grading queue, with the answer key. */
export interface AdminGradingWrittenItem {
  id: string;
  prompt: string;
  images?: unknown;
  wordLimit?: number;
  modelAnswer?: string;
  rubric?: string[];
  studentAnswer: string;
  graded: boolean;
  /** Already-awarded score (0–100) when re-grading. */
  score: number | null;
  feedback: string | null;
}

/** One queue entry: a submitted attempt with written answers pending. */
export interface AdminExamGradingEntry {
  attempt: AdminExamAttemptRow;
  exam: { id: string; title: string };
  written: AdminGradingWrittenItem[];
}

/** Full per-item detail of one attempt (admin sees the answer key). */
export interface AdminExamAttemptDetail {
  attempt: AdminExamAttemptRow;
  answers: Record<string, number | string>;
  questionResults: Array<{ id: string; type?: string; chosen: number | string | null; answer: number | null; correct: boolean | null; score: number | null; pending?: boolean; feedback?: string | null }>;
  items?: Array<{
    id: string;
    type: AdminExamItemType;
    question: string;
    images?: unknown;
    passage?: { content: string; images?: unknown };
    emq?: { setId: string; theme: string; instruction?: string; index: number; total: number };
    options?: string[];
    answer?: number;
    explanation?: string;
    modelAnswer?: string;
    rubric?: string[];
    wordLimit?: number | null;
    chosen: number | string | null;
    correct: boolean | null;
    score: number | null;
    pending: boolean;
    feedback: string | null;
  }>;
}

/** Full URL agents should connect to (shown in the admin tokens UI). */
export async function getMcpEndpoint(): Promise<string> {
  return `${await getApiBase()}/v1/mcp`;
}

/** MCP OAuth consent — called by the /admin/mcp-authorize page with the
 *  admin's own session; the worker validates the client + redirect_uri and
 *  mints a single-use authorization code for the connecting MCP client. */
export const mcpOAuth = {
  /** Authoritative consent display (registered client name, first-time
   *  for this client_id) from the worker — never from consent-page
   *  query params, which a hand-built link can spoof. */
  consentInfo: (params: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope: string;
  }) =>
    req<{ client_name: string; first_time: boolean }>("/v1/mcp/oauth/consent-info", "POST", {
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      code_challenge_method: params.codeChallengeMethod,
      ...(params.scope ? { scope: params.scope } : {}),
    }),
  authorize: (params: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope: string;
    /** Typed host confirmation, required by the worker when admin scope is
     *  granted to a redirect host that is not this site. */
    confirmHost?: string;
  }) =>
    req<{ redirect_to: string }>("/v1/mcp/oauth/authorize", "POST", {
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      state: params.state,
      code_challenge: params.codeChallenge,
      code_challenge_method: params.codeChallengeMethod,
      scope: params.scope,
      ...(params.confirmHost ? { confirm_host: params.confirmHost } : {}),
    }),
};


/** A batch and the semesters inside it, as GET /v1/admin/cohorts answers. */
export interface AdminSemester {
  id: string;
  cohortId: string;
  slug: string;
  label: string;
  status: "active" | "archived";
  listed: boolean;
  guestOpen: boolean;
  startsOn: string | null;
  endsOn: string | null;
  sortOrder: number;
}

export interface AdminCohort {
  id: string;
  label: string;
  kind: string;
  parentId: string | null;
  status: "active" | "archived";
  listed: boolean;
  guestOpen: boolean;
  startsOn: string | null;
  endsOn: string | null;
  sortOrder: number;
  memberCount: number;
  semesters: AdminSemester[];
}

export interface AdminCohortsAnswer {
  current: string;
  default: string;
  cohorts: string[];
  registry?: AdminCohort[];
  scope?: AdminScope;
}

/** One cohort-bound staff grant, as GET /v1/admin/staff-grants answers. */
export interface AdminStaffGrant {
  id: string;
  userId: string;
  username: string | null;
  displayName: string | null;
  role: "instance_admin" | "batch_admin" | "content_admin";
  cohortId: string | null;
  /** The one semester the grant is bound to; null = whole batch. */
  semesterId?: string | null;
  note: string | null;
  createdAt: number;
}

export interface AdminCohortInput {
  id: string;
  label?: string;
  kind?: "batch" | "group";
  listed?: boolean;
  guestOpen?: boolean;
  sortOrder?: number;
}

export interface AdminSemesterInput {
  slug: string;
  label?: string;
  listed?: boolean;
  guestOpen?: boolean;
  sortOrder?: number;
}

export interface AdminCohortPatch {
  label?: string;
  status?: "active" | "archived";
  listed?: boolean;
  guestOpen?: boolean;
  sortOrder?: number;
}

/** Invite-only mode, as the admin screens read it. */
export interface AdminInvite {
  id: string;
  /** Last four characters of the code: enough to match a row to the message an
   *  admin sent, never enough to rebuild the code. */
  code_hint: string;
  cohort_id: string;
  semester_id?: string | null;
  note: string | null;
  max_uses: number;
  uses: number;
  expires_at: number | null;
  revoked_at: number | null;
  created_by: string | null;
  created_at: number;
}

export interface AdminInviteMinted extends AdminInvite {
  code: string;
}

export interface AdminAccessRequest {
  id: string;
  name: string;
  email: string;
  note: string | null;
  status: "pending" | "approved" | "denied";
  created_at: number;
  decided_at: number | null;
  invite_id: string | null;
}

export interface AdminAccessDecision {
  ok: boolean;
  decision: "approve" | "deny";
  inviteId?: string;
  code?: string;
}

/** One pending semester-open request, normalized by
 *  `normalizeSemesterRequests`. Every label is nullable: the panel falls
 *  back to the cohort registry, then to the raw id. */
export interface AdminSemesterRequest {
  id: string;
  userId: string | null;
  username: string | null;
  displayName: string | null;
  email: string | null;
  cohortId: string | null;
  cohortLabel: string | null;
  semesterId: string | null;
  semesterLabel: string | null;
  semesterSlug: string | null;
  status: string;
  createdAt: number | null;
}

/** What GET /v1/admin/health answers. Codes and counts only: no content, no
 *  student data. */
export interface AdminInstanceHealth {
  version: string | null;
  database: { ok: boolean; users: number | null; invites: number | null };
  storage: { ok: boolean; bound: boolean };
  /** The exams database against its migrations. Optional: a Worker that
   *  predates the probe omits it, and the panel reads that as unknown.
   *  `checked: false` means no exams database is bound at all. */
  examsSchema?: {
    ok: boolean;
    checked: boolean;
    divergences: Array<{ kind: "table" | "column"; table: string; column?: string; migration: string }>;
    error?: string;
  };
  now: number;
}


/** A tier an operator sells. The price is a label the admin types, not a
 *  number this client ever charges: payments are taken outside the app and an
 *  admin grants the plan by hand. */
export interface AdminBillingPlan {
  id: string;
  name: string;
  priceLabel: string;
  /** The AI promise in the unit the admin types: answers a day. The Worker maps
   *  it to a token budget; this screen never sends one. */
  answersPerDay?: number;
  /** Voice minutes a day the plan includes. Absent means the instance voice
   *  default applies; the Worker only ever raises the ceiling with it. */
  voiceMinutesPerDay?: number;
  aiAllowance?: { tokensPerDay?: number; usdPerDay?: number };
  storageBytes?: number;
  packIds?: string[];
}

/** The four switches a paid page can turn on. None of them stops a screenshot;
 *  they stop casual copying, and the server owns them, not the browser. */
export interface AdminBillingProtection {
  blockCopy: boolean;
  blockPrint: boolean;
  blockSelect: boolean;
  blockContextMenu: boolean;
}

export interface AdminBilling {
  plans: AdminBillingPlan[];
  /** Legacy instance-wide paid packs. New locks are cohort-scoped below. */
  paidPacks: string[];
  /** Packs locked inside one cohort, keyed by cohort id. */
  cohortPaidPacks: Record<string, string[]>;
  /** Price label per pack, keyed `cohortId|packId` (or bare packId legacy). */
  packPrices: Record<string, string>;
  /** Copy-protection switches per pack, same keying as packPrices. */
  packProtection: Record<string, AdminBillingProtection>;
  protection: AdminBillingProtection;
}

/** The paid state of one pack in one cohort, as Content edits it. */
export interface PaidPackState {
  paid: boolean;
  priceLabel: string;
  protection: AdminBillingProtection;
  /** True when the lock is the legacy instance-wide list, not this cohort's. */
  legacy: boolean;
}

export function paidPackState(
  billing: AdminBilling | null | undefined,
  cohortId: string | null | undefined,
  packId: string,
): PaidPackState {
  const fallback: AdminBillingProtection = { blockCopy: true, blockPrint: true, blockSelect: true, blockContextMenu: true };
  if (!billing) return { paid: false, priceLabel: "", protection: fallback, legacy: false };
  const key = cohortId ? `${cohortId}|${packId}` : packId;
  const cohortPaid = cohortId ? (billing.cohortPaidPacks?.[cohortId] ?? []).includes(packId) : false;
  const legacy = billing.paidPacks.includes(packId);
  return {
    paid: cohortPaid || legacy,
    priceLabel: billing.packPrices?.[key] ?? billing.packPrices?.[packId] ?? "",
    protection: billing.packProtection?.[key] ?? billing.packProtection?.[packId] ?? billing.protection ?? fallback,
    legacy: legacy && !cohortPaid,
  };
}

export interface AdminEntitlement {
  id: string;
  subject_type: "user" | "cohort";
  subject_id: string;
  kind: "plan" | "pack";
  item_key: string;
  source: string;
  note: string | null;
  cohort_id?: string | null;
  semester_id?: string | null;
  granted_by: string | null;
  granted_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}

/** What GET /v1/admin/billing/access resolves for one student. The Worker
 *  computes it; the panel only displays it. */

/** What GET /v1/me/plan answers: the student's own plan, resolved on the
 *  server. `plan: null` means this instance sells nothing, and the UI renders
 *  nothing rather than an empty box. */
export interface StudentPlan {
  plan: { id: string; name: string; priceLabel: string; answersPerDay: number; voiceMinutesPerDay: number | null; storageBytes: number | null; expiresAt: number | null } | null;
  ai: {
    answersPerDay: number;
    answersUsedToday: number;
    tokensPerDay: number;
    tokensUsedToday: number;
    usdPerDay: number;
    resetsAt: string;
  } | null;
  storage: { usedBytes: number; limitBytes: number } | null;
  packs: string[];
}

export interface AdminAccessView {
  userId: string;
  username: string;
  cohortId: string | null;
  semesterId?: string | null;
  plan: { id: string; name: string; priceLabel: string; expiresAt: number | null } | null;
  packs: string[];
  entitlements: AdminEntitlement[];
  /** The student's memberships as this actor may see them (a batch_admin
   *  sees only their batches). Absent on older Workers. */
  memberships?: AdminMembership[];
  /** What the actor may flip: global grants are instance-only, a
   *  batch_admin grants only inside `managedCohorts`. Absent on older
   *  Workers — treat as instance (the old gate). */
  actor?: { instanceAdmin: boolean; managedCohorts: string[] };
}

export interface AdminAccessPreview {
  settings: {
    mode: "open" | "invite";
    guestsAllowed: boolean;
    requestsOpen: boolean;
    emailRequired: boolean;
    /** Days a guest device may keep renewing before it has to be re-invited.
     *  null means the Worker's own default applies (DEFAULT_GUEST_RENEWAL_DAYS);
     *  optional so a Worker that predates the setting still parses. */
    guestRenewalDays?: number | null;
  };
  mode: "open" | "invite";
  /** Warning codes, not sentences: the panel writes them in the UI language. */
  warnings: Array<"no_usable_invites" | "guests_closed" | "guests_closed_email_required">;
  counts: { activeInvites: number; pendingRequests: number; registeredUsers: number };
}


/** Content pipeline, as the admin screens read it. Reasons are codes so the
 *  screen can write them in the reader's language. */
export type AdminDryRunBlock = "invalid_key" | "unknown_category" | "invalid_content" | "missing_object";

export interface AdminDryRunItem {
  key: string;
  dstKey: string | null;
  category: string;
  kind: "new" | "changed" | "unchanged" | null;
  block: AdminDryRunBlock | null;
  errors: string[];
}

export interface AdminDryRun {
  ok: boolean;
  checked: number;
  discovered: boolean;
  partial: boolean;
  verdict: "nothing_to_publish" | "blocked_only" | "ready";
  counts: { total: number; publishable: number; blocked: number; new: number; changed: number; unchanged: number };
  items: AdminDryRunItem[];
  blocks: AdminDryRunBlock[];
  categories: string[];
  truncated: boolean;
}

export interface AdminPublishBatchResult {
  ok: boolean;
  batchId: string;
  published: string[];
  failed: number;
  failedKeys: string[];
  skippedKeys: string[];
  remaining: number;
  complete: boolean;
  categories: string[];
  /** The files moved but a category manifest could not be rebuilt.
   *  Optional: a Worker that predates the field omits it. */
  manifestStale?: boolean;
}

export interface AdminPublishBatch {
  id: string;
  actor_id: string | null;
  created_at: number;
  files: number;
  published: number;
  failed: number;
  status: "open" | "undone";
  undone_at: number | null;
}

export interface AdminUndoResult {
  ok: boolean;
  batchId: string;
  verdict: "clean" | "partial_conflict" | "all_conflict" | "nothing_to_undo";
  restored: string[];
  deleted: string[];
  conflicts: Array<{ dstKey: string; reason?: "changed_since_batch" | "missing_now" }>;
  skipped: Array<{ dstKey: string; reason?: "already_undone" | "nothing_published" }>;
  /** Categories whose manifest was rebuilt, and whether a rebuild failed:
   *  the files are back but the tree needs a retry. Optional for an older
   *  Worker. */
  categories?: string[];
  manifestStale?: boolean;
  remaining: number;
  complete: boolean;
}
