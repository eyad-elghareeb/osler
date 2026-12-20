"use client";

import { readCloudSession, cloudEnabled } from "@/lib/osler/cloud";
import { readLocal, writeLocal, removeLocal } from "@/lib/osler/local";
import { getConfig } from "@/lib/osler/config";
import type { TicketContext, TicketSource } from "@/lib/osler/support";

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
   * content R2 bucket and 403 for a `content_admin` on the route.
   *
   * Separate from `manageUsers` on purpose — every bulk-storage action in the
   * studio used to be gated on `manageUsers` as a stand-in for "is admin",
   * which reads as a coincidence and breaks silently if the set is ever split.
   * Treated as absent (false) when talking to an older worker.
   */
  bulkStorage?: boolean;
  /**
   * The instance-owner surfaces: users, audit, billing, access, pipeline,
   * health, email, announcements, exams, tickets, curriculum, analytics. True
   * for the full admin only.
   *
   * The admin nav gates on this instead of comparing a role string, and falls
   * back to `manageUsers` when talking to a worker that predates it, so an
   * older instance keeps the nav it had.
   */
  manageInstance?: boolean;
}

export interface AdminIdentity {
  user: AdminUser;
  capabilities: AdminCapabilities;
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

export function buildUsersQuery(page: number, q: string, f: AdminUsersFilter = {}, limit?: number): string {
  const params = new URLSearchParams({ page: String(page) });
  if (limit) params.set("limit", String(limit));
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

export class AdminApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "AdminApiError";
  }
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

// ── Large-file upload ─────────────────────────────────────────────────────────

/** Part size for the multipart path. R2 requires every part except the last to
 *  be at least 5 MB, so this floor is fixed by the protocol; 8 MB keeps the
 *  round-trip count low (a 100 MB file is 13 parts) while leaving each request
 *  an order of magnitude below the server's per-part ceiling. */
const MULTIPART_PART_BYTES = 8 * 1024 * 1024;
/** Below this size the single-request JSON path wins: one round trip, no part
 *  bookkeeping, no base64 expansion worth worrying about. Above it the old path
 *  cannot work at all — base64 inflates the body by a third and the server caps
 *  it at 30 MB, so ~22 MB was the hard ceiling and a 100 MB upload was
 *  impossible rather than merely slow.
 *
 *  Exported because callers decide whether to read a file into memory at all:
 *  above this line the bytes should stay in the File and go out as parts. */
export const MULTIPART_THRESHOLD_BYTES = 6 * 1024 * 1024;
/** Parts in flight at once. Enough to hide per-request latency without
 *  saturating a phone's uplink, where more concurrency just adds retries. */
const MULTIPART_CONCURRENCY = 3;
/** A dropped part on a long upload is usually a transient blip, not a bad file,
 *  so each part gets a couple of retries before the whole upload is failed. */
const MULTIPART_PART_ATTEMPTS = 3;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** PUT a binary body, reporting real upload progress and returning the parsed
 *  JSON response. `fetch` has no upload-progress API, and an 8 MB part on a slow
 *  link needs to report movement or the button looks hung for the whole part. */
function putBinaryWithProgress<T>(
  url: string,
  blob: Blob,
  headers: Record<string, string>,
  onProgress?: (fraction: number) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
      };
    }
    xhr.onload = () => {
      let data: T & { error?: string };
      try { data = JSON.parse(xhr.responseText || "{}") as T & { error?: string }; }
      catch { data = {} as T & { error?: string }; }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new AdminApiError(xhr.status || 500, data.error ?? `Part upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new AdminApiError(500, "Part upload failed — network error"));
    xhr.onabort = () => reject(new AdminApiError(500, "Part upload cancelled"));
    // A stalled-not-dead connection (mobile radio stall — the common case on
    // the networks admins tether from) fires neither onerror nor onabort, so
    // without this the part hangs forever and the retry loop below never
    // engages: the exact wedged-at-N-of-13 hang the progress UI was built to
    // make visible. 90s comfortably exceeds an 8 MB part on a poor uplink.
    xhr.timeout = 90_000;
    xhr.ontimeout = () => reject(new AdminApiError(504, "Part upload timed out — connection stalled"));
    xhr.send(blob);
  });
}


// ── Internal fetch helper ────────────────────────────────────────────────────

async function getApiBase(): Promise<string> {
  if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_CLOUD_API_URL) {
    return process.env.NEXT_PUBLIC_CLOUD_API_URL.replace(/\/$/, "");
  }
  try {
    const config = getConfig();
    const url = config.cloud?.apiUrl;
    if (url) return url.replace(/\/$/, "");
  } catch {}
  throw new AdminApiError(503, "Cloud backend is not configured");
}

/** In-flight GET dedupe: concurrent identical reads share one fetch so a
 *  re-mount storm (analytics sections, studio trees) never hits D1 twice for
 *  the same URL. Mutations and bodied requests bypass it. */
const inflightGets = new Map<string, Promise<unknown>>();

/* ── Cohort: the panel's selection, and what the worker says it answered for ──
 *
 * Two separate facts, deliberately not merged:
 *
 *   the selection  what the admin asked for, carried in the URL (`?cohort=`)
 *                  so a link keeps its filter and a refresh does not widen it;
 *   the echo       `x-osler-cohort` on the response: the cohort that read
 *                  actually answered for. It is "all" for the cross-cohort
 *                  lists, "instance" for a read with no cohort dimension, and
 *                  absent when the Worker predates the header.
 *
 * The panel renders the echo. Anything else would let a control claim a scope
 * the server never applied.
 */
export type CohortEcho = { path: string; cohort: string; at: number };
let lastCohortEcho: CohortEcho | null = null;
const cohortEchoListeners = new Set<(echo: CohortEcho | null) => void>();

/** The last read's echo, or null when no read has reported one yet. */
export function lastCohortAnswer(): CohortEcho | null {
  return lastCohortEcho;
}

export function onCohortEcho(listener: (echo: CohortEcho | null) => void): () => void {
  cohortEchoListeners.add(listener);
  listener(lastCohortEcho);
  return () => cohortEchoListeners.delete(listener);
}

function recordCohortEcho(path: string, value: string | null): void {
  // No header means the Worker does not report one: clearing the echo is what
  // makes the panel say "unknown" instead of showing a stale answer.
  const next = value ? { path, cohort: value, at: Date.now() } : null;
  lastCohortEcho = next;
  for (const listener of cohortEchoListeners) listener(next);
}

/** Reads that honour `?cohort=`. Nothing else is given the selection, so the
 *  control can never look like it filtered a screen that ignores the parameter.
 *
 *  The lists carry it now too (content, pending review, users, invites, exams):
 *  each returns every cohort's rows when the parameter is absent, so sending
 *  the selection cannot change a default - it only narrows. */
const COHORT_SCOPED_READS = /^\/v1\/admin\/(question-banks|qbank-analysis|content|users|invites|exams)(\/|$|\?)/;

/** The cohort the URL asks for, or null when it asks for none. */
export function cohortSelectionFromSearch(search: string): string | null {
  const value = new URLSearchParams(search).get("cohort");
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : null;
}

function withCohortSelection(path: string): string {
  if (!COHORT_SCOPED_READS.test(path)) return path;
  if (typeof window === "undefined") return path;
  const selected = cohortSelectionFromSearch(window.location.search);
  if (!selected) return path;
  const [base, query] = path.split("?");
  const params = new URLSearchParams(query ?? "");
  if (params.has("cohort")) return path;
  params.set("cohort", selected);
  return `${base}?${params.toString()}`;
}

async function req<T>(path: string, method: string = "GET", body?: unknown, contentType?: string): Promise<T> {
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");

  if (method === "GET" && body === undefined) {
    const pending = inflightGets.get(path);
    if (pending) return pending as Promise<T>;
    const run = reqInner<T>(path, method, body, contentType).finally(() => {
      if (inflightGets.get(path) === run) inflightGets.delete(path);
    });
    inflightGets.set(path, run);
    return run;
  }
  return reqInner<T>(path, method, body, contentType);
}

async function reqInner<T>(path: string, method: string = "GET", body?: unknown, contentType?: string): Promise<T> {
  const base = await getApiBase();
  const session = readCloudSession();
  const headers: Record<string, string> = { "content-type": contentType ?? "application/json" };
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;

  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }

  const requested = withCohortSelection(path);
  const res = await fetch(`${base}${requested}`, init);
  // Every admin response carries this; record it before the status check so a
  // refused read also stops the panel showing the previous answer.
  recordCohortEcho(path, res.headers.get("x-osler-cohort"));
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new AdminApiError(res.status, data.error ?? "Request failed");
  return data;
}

/** Like `req`, but returns the raw response as a Blob (binary bodies). */
async function reqBinary(path: string): Promise<Blob> {
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
  const base = await getApiBase();
  const session = readCloudSession();
  const headers: Record<string, string> = {};
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
  const res = await fetch(`${base}${path}`, { method: "GET", headers });
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { error?: string };
    throw new AdminApiError(res.status, data.error ?? "Request failed");
  }
  return res.blob();
}

/** Fetch every content_object matching a status. The first page reveals the
 *  total; remaining pages fan out 4-at-a-time instead of walking sequentially,
 *  so a thousand-object catalog loads in ~total/4 round trips of latency. */
async function listAllContent(status: string = "all"): Promise<ContentObject[]> {
  const limit = 100;
  const first = await req<{ items: ContentObject[]; total: number }>(`/v1/admin/content?status=${status}&page=1&limit=${limit}`);
  const all: ContentObject[] = [...(first.items || [])];
  const total = first.total || 0;
  if (all.length >= total || (first.items || []).length === 0) return all;
  const pages: number[] = [];
  for (let page = 2; all.length + pages.length * limit < total; page++) pages.push(page);
  for (let i = 0; i < pages.length; i += 4) {
    const batch = await Promise.all(
      pages.slice(i, i + 4).map((page) =>
        req<{ items: ContentObject[]; total: number }>(`/v1/admin/content?status=${status}&page=${page}&limit=${limit}`),
      ),
    );
    for (const res of batch) all.push(...(res.items || []));
  }
  return all;
}

/** Invoke a bounded worker run repeatedly until it reports `complete: true`,
 *  summing a progress field across runs. The free-plan subrequest cap means
 *  multi-hundred-key operations (folder delete/rename, orphan GC) can't finish
 *  in one invocation - the worker bounds each run and the caller re-invokes.
 *
 *  `remaining` and `complete` are returned rather than discarded. A run that
 *  hits `maxRuns` without the worker reporting completion has NOT finished:
 *  the keys are part-moved, and because the worker only regenerates the
 *  manifest on a completed run, the manifest is left stale too. Callers must
 *  report that instead of reporting a clean success. */
async function loopBoundedRun<T>(
  run: () => Promise<T & { complete: boolean; remaining: number; manifestStale?: boolean; skippedLongKeys?: number }>,
  progress: (r: T & { complete: boolean; remaining: number; manifestStale?: boolean; skippedLongKeys?: number }) => number,
  maxRuns = 25
): Promise<{ total: number; runs: number; remaining: number; complete: boolean; manifestStale: boolean; skippedLongKeys: number }> {
  let total = 0;
  let runs = 0;
  let remaining = 0;
  let complete = false;
  let manifestStale = false;
  let skippedLongKeys = 0;
  // A run that makes no progress is not proof that no future run would. The
  // per-invocation budget is spent across BOTH keyspaces, so a run can exhaust
  // it on content-files and reach content-staging with nothing left - the next
  // run, with a fresh budget, then makes real progress. Two consecutive
  // no-progress runs is a reliable signal; one is not. Classified skips count
  // as progress here: a skipped key was examined and deliberately left, not
  // stuck — and for rename the source keys stay listed, so skip-only runs
  // would otherwise read as a stall forever.
  let stalled = 0;
  for (; runs < maxRuns; runs++) {
    const r = await run();
    total += progress(r);
    skippedLongKeys += r.skippedLongKeys ?? 0;
    remaining = r.remaining;
    if (r.manifestStale) manifestStale = true;
    if (r.complete) { complete = true; break; }
    if (progress(r) === 0 && (r.skippedLongKeys ?? 0) === 0) {
      if (++stalled >= 2) break;
    } else {
      stalled = 0;
    }
  }
  return { total, runs, remaining, complete, manifestStale, skippedLongKeys };
}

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
  createdAt: number;
  updatedAt: number;
  /** Questions in the bank's own table. A missing table reads as 0. */
  questionCount?: number;
  /** False when the bank's binding is not deployed on this instance. */
  bindingAvailable?: boolean;
}

/** A backfill source: a pack already on the instance, or the questions a PDF
 *  import review accepted. */
export type BackfillRequest =
  | { source: { kind: "pack"; key: string; platform?: string } }
  | { source: { kind: "questions"; label?: string; platform?: string; questions: unknown[] } };

export interface BackfillPreview {
  insert: number;
  skipped: number;
  failed: number;
  skippedByReason: Record<string, number>;
  failedByReason: Record<string, number>;
  signature: string;
  sourceBank: string;
  target: { id: string; name: string; tableName: string; currentCount: number };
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

export const adminApi = {
  // Identity
  me:              ()                            => req<AdminIdentity>("/v1/admin/me"),

  // Question banks (D1 registry). The list also returns the D1 bindings this
  // Worker actually has, so the create form can only offer ones that exist -
  // a row naming a binding the Worker does not have is refused by the API.
  questionBanks:   ()                            => req<{ banks: QuestionBankSummary[]; availableBindings: string[] }>("/v1/admin/question-banks"),
  // Question-bank analysis: the run is started only after the estimate has been
  // shown, and it advances one batch per step call so a closed tab costs
  // nothing - every question already looked at is recorded server-side.
  qbankAnalysisBanks: () =>
    req<{ banks: QbankAnalysisBank[]; model: string; tokensPerItem: number }>("/v1/admin/qbank-analysis/banks"),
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
  createQuestionBank: (input: { slug: string; name: string; tableName: string; dbBinding?: string }) =>
                                                    req<{ bank: QuestionBankSummary }>("/v1/admin/question-banks", "POST", input),
  updateQuestionBank: (id: string, patch: { status?: QuestionBankSummary["status"]; name?: string }) =>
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
                                                    req<{ applied: { inserted: number; skipped: number; failed: number; signature: string } }>(`/v1/admin/question-banks/${encodeURIComponent(id)}/backfill/apply`, "POST", body),

  /** Cohorts this instance knows, and the one this request resolved to.
   *  `current` is the host's cohort - the default the control must start on. */
  cohorts:         ()                            => req<{ current: string; default: string; cohorts: string[] }>("/v1/admin/cohorts"),

  // Stats (admin only)
  stats:           ()                            => req<AdminStats>("/v1/admin/stats"),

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
  users:           (page: number, q: string, f: AdminUsersFilter = {}, limit?: number) => req<AdminUsersPage>(buildUsersQuery(page, q, f, limit)),
  getUser:         (id: string)                  => req<AdminUserDetail>(`/v1/admin/users/${id}`),
  /** `cohortId` moves the student; `reason` is recorded in the audit trail
   *  beside the previous cohort. A move the Worker refuses comes back as an
   *  error whose message names the exam blocking it. */
  updateUser:      (id: string, patch: { role?: string; displayName?: string; cohortId?: string | null; reason?: string }) => req<AdminUser & { cohortMove?: AdminCohortMove }>(`/v1/admin/users/${id}`, "PATCH", patch),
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
  createInvite:    (input: { cohortId?: string; note?: string | null; maxUses?: number; expiresInDays?: number }) => req<AdminInviteMinted>("/v1/admin/invites", "POST", input),
  revokeInvite:    (id: string)                  => req<{ ok: boolean }>("/v1/admin/invites/revoke", "POST", { id }),

  // Paid access (admin only). The plans are what the instance sells; the grants
  // are who has been given it. A hand grant is a money path, so the Worker
  // audits every one of these calls.
  billingPlans:    ()                            => req<{ billing: AdminBilling }>("/v1/admin/billing/plans"),
  saveBillingPlans: (billing: AdminBilling)      => req<{ ok: boolean; billing: AdminBilling }>("/v1/admin/billing/plans", "PUT", billing),
  userAccess:      (query: { userId?: string; username?: string }) => {
    const params = new URLSearchParams();
    if (query.userId) params.set("userId", query.userId);
    if (query.username) params.set("username", query.username);
    return req<AdminAccessView>(`/v1/admin/billing/access?${params.toString()}`);
  },
  grantEntitlement: (input: { subjectType: "user" | "cohort"; subjectId: string; kind: "plan" | "pack"; planId?: string; packId?: string; expiresInDays?: number; note?: string | null }) =>
    req<{ ok: boolean; id: string; extended: boolean }>("/v1/admin/entitlements", "POST", input),
  revokeEntitlement: (id: string) => req<{ ok: boolean }>(`/v1/admin/entitlements/${encodeURIComponent(id)}`, "DELETE"),
  listAccessRequests: (all?: boolean)            => req<{ requests: AdminAccessRequest[] }>(`/v1/admin/access/requests${all ? "?status=all" : ""}`),
  decideAccessRequest: (id: string, decision: "approve" | "deny") => req<AdminAccessDecision>("/v1/admin/access/requests/decide", "POST", { id, decision }),

  // Site config (admin only) — full-envelope reads and writes of
  // `_osler.config.json` in R2. The Worker validates top-level keys and
  // nesting depth. The curriculum has its own doc (`_osler.curriculum.json`)
  // — use getCurriculum/putCurriculum for it; a `curriculum` section sent
  // through putSiteConfig is forwarded to the doc by the Worker.
  getSiteConfig:   () => req<Record<string, unknown>>("/v1/admin/config"),
  putSiteConfig:   (config: Record<string, unknown>) => req<{ ok: boolean }>("/v1/admin/config", "PUT", config),

  // Curriculum (admin + content_admin) — the dedicated R2 document.
  getCurriculum:   () => req<{ tracks: unknown[]; tree: unknown[]; courses: unknown[]; updatedAt: number | null; updatedBy: string | null }>("/v1/admin/curriculum"),
  putCurriculum:   (payload: { tracks?: unknown[]; tree: unknown[] }) => req<{ ok: boolean; updatedAt: number | null; lectures: number }>("/v1/admin/curriculum", "PUT", payload),

  // Content (admin + content_admin)
  listContent:     (status: string, q?: string, page = 1, limit = 50)  => req<{ items: ContentObject[]; total: number; page: number; limit: number }>(`/v1/admin/content?status=${status}${q ? `&q=${encodeURIComponent(q)}` : ""}&page=${page}&limit=${limit}`),
  listAllContent:  (status = "all") => listAllContent(status),
  getContent:      (id: string, opts?: { slot?: "draft" | "pending" | "published"; skipBinaryArtifactBody?: boolean }) => {
                        const params = new URLSearchParams();
                        if (opts?.slot) params.set("slot", opts.slot);
                        if (opts?.skipBinaryArtifactBody) params.set("skipBinaryArtifactBody", "1");
                        const qs = params.size ? `?${params.toString()}` : "";
                        return req<ContentObject>(`/v1/admin/content/${id}${qs}`);
                      },
  createContent:   (payload: { contentType: ContentType; title: string; language: string; content?: string; targetPath?: string }) =>
                                                    req<{ id: string; r2KeyBase: string; status: string }>("/v1/admin/content", "POST", payload),
  saveDraft:       (id: string, body: string, opts?: { expectedUpdatedAt?: number }) => {
                        const qs = opts?.expectedUpdatedAt !== undefined ? `?expectedUpdatedAt=${encodeURIComponent(String(opts.expectedUpdatedAt))}` : "";
                        return req<{ ok: boolean; updatedAt?: number }>(`/v1/admin/content/${id}/draft${qs}`, "PUT", body);
                      },
  submitForReview: (id: string)                  => req<{ ok: boolean; status: string; updatedAt?: number }>(`/v1/admin/content/${id}/submit`, "POST"),
  /** Direct publish with optional hybrid push to student-facing R2 keyspace.
   *  `targetPath` lets you choose where the content lands inside the category
   *  folder (e.g. "cardiology/acute-coronary/questions.json"). Pass `hybrid:
   *  false` to skip the student-facing copy. */
  publishDirect:   (id: string, opts?: { targetPath?: string; hybrid?: boolean; force?: boolean; silent?: boolean }) =>
                                                    req<{ ok: boolean; status: string; hybridKeys: string[]; moved?: boolean; previousKey?: string | null; publishedKey?: string; updatedAt?: number }>(`/v1/admin/content/${id}/publish`, "POST", opts ?? {}),
  /** Heal a draft that fell behind its live student file: the worker copies
   *  the published bytes into the draft slot. Discards unsaved draft edits
   *  by design — call it only from the divergence dialog. */
  syncFromLive:    (id: string, opts?: { expectedUpdatedAt?: number }) =>
                                                    req<{ ok: boolean; updatedAt: number; bytes: number }>(`/v1/admin/content/${id}/sync-from-live`, "POST", opts ?? {}),
  unpublish:       (id: string)                  => req<{ ok: boolean; status: string }>(`/v1/admin/content/${id}/unpublish`, "POST"),
  /** Re-upload an offline-edited bundle: updates matched packs, creates the
   *  rest. Validates before writing; dryRun previews match + validation. */
  importPacks:     (packs: BundleImportPack[], opts?: { validateFirst?: boolean; dryRun?: boolean }) =>
                                                     req<BundleImportResult>("/v1/admin/content/import", "POST", { packs, validateFirst: opts?.validateFirst, dryRun: opts?.dryRun }),
  deleteContent:   (id: string)                  => req<{ ok: boolean }>(`/v1/admin/content/${id}`, "DELETE"),

  /** Validate a content_object's draft (or supplied body) against the schema. */
  validateContent: (id: string, body?: string)   => req<{ errors: string[] }>(`/v1/admin/content/${id}/validate`, "POST", body ? { body } : {}),
  /** Validate arbitrary content+body without a content_object. */
  validateStandalone: (contentType: ContentType, body: string) =>
                                                    req<{ errors: string[] }>(`/v1/admin/content/validate`, "POST", { contentType, body }),

  /** Raw R2 file upload — same endpoint used by scripts/upload-content-to-r2.js.
   *  `key` is the full R2 key (e.g. "content-files/library/cardiology/asthma.md").
   *  `body` is either text or a data URI ("data:image/png;base64,...") for
   *  binary assets. */
  uploadFile:      (key: string, body: string)   => req<{ ok: boolean; key: string }>("/v1/admin/content/upload-file", "POST", { key, body }),

  /** Upload a file, choosing the transport by size.
   *
   *  Small files keep the original single-request JSON path — one round trip,
   *  no part bookkeeping. Larger files switch to R2 multipart, because the
   *  single-request path base64-encodes the whole file into one JSON body: that
   *  inflates it by a third, the server caps it at 30 MB, and the platform
   *  caps the request at 100 MB, so a 100 MB upload was rejected outright
   *  rather than merely slow.
   *
   *  `smallBody` lets a caller supply the text/data-URI form it already knows
   *  how to produce, so the sub-threshold path keeps its existing encoding
   *  exactly. `onProgress` receives 0–1 across the whole file. */
  uploadFileSmart: async (
    key: string,
    file: Blob,
    opts: { onProgress?: (fraction: number) => void; smallBody?: string } = {},
  ) => {
    const enabled = await cloudEnabled();
    if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");

    if (file.size <= MULTIPART_THRESHOLD_BYTES) {
      const body = opts.smallBody ?? await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error ?? new Error("Could not read file"));
        reader.readAsDataURL(file);
      });
      return req<{ ok: boolean; key: string }>("/v1/admin/content/upload-file", "POST", { key, body });
    }

    const base = await getApiBase();
    const session = readCloudSession();
    const auth: Record<string, string> = session?.token ? { authorization: `Bearer ${session.token}` } : {};
    // Floor: a malformed init (partBytes 0/negative from an old worker) must
    // not produce partSize 0 — Math.ceil(size/0) is Infinity and the upload
    // loop never terminates.
    const sanePartSize = (n: unknown, fallback: number): number => {
      const v = typeof n === "number" && Number.isFinite(n) ? Math.trunc(n) : fallback;
      return Math.max(1024 * 1024, v);
    };
    // Crash-resume ledger (localStorage, NOT the storage singleton: this is
    // ephemeral operational state — part etags for an in-flight upload — that
    // must survive the exact event (tab crash) the singleton's in-memory
    // cache does not. Entries carry the key+size they belong to, expire with
    // the server's 24h MPU sweep, and are deleted on complete/abort, so a
    // stale entry can only ever cause a cheap status probe, never a bad write.
    // The ledger is keyed on key+size+lastModified: same key and same byte
    // size but different bytes (edited file re-uploaded after a crash) must
    // NOT resume parts staged from the old content — complete would assemble a
    // corrupt file from mixed generations. File inputs carry lastModified; a
    // bare Blob has none and keeps the old keying (documented limitation).
    const fileMod = (file as File).lastModified ?? 0;
    const resumeKey = `osler-mpu-resume:${key}:${file.size}:${fileMod}`;
    // One-time migration: entries written before lastModified joined the key
    // (`…:${key}:${size}`) are never read again. Remove them best-effort so a
    // machine that crashed many uploads does not accumulate dead entries.
    try {
      const oldPrefix = `osler-mpu-resume:${key}:${file.size}:`;
      const dead: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("osler-mpu-resume:") && k !== resumeKey && (k === `osler-mpu-resume:${key}:${file.size}` || k.startsWith(oldPrefix))) dead.push(k);
      }
      for (const k of dead) removeLocal(k);
    } catch {}
    const resumeStore = {
      load: (): { uploadId: string; partSize: number; etags: Record<string, string> } | null => {
        try {
          const raw = readLocal(resumeKey);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed.uploadId !== "string" || typeof parsed.partSize !== "number") return null;
          return { uploadId: parsed.uploadId, partSize: parsed.partSize, etags: parsed.etags ?? {} };
        } catch {
          return null;
        }
      },
      save: (s: { uploadId: string; partSize: number; etags: Record<string, string> }) => {
        writeLocal(resumeKey, JSON.stringify(s));
      },
      clear: () => {
        removeLocal(resumeKey);
      },
    };
    let uploadId: string;
    let partSize: number;
    const parts: { partNumber: number; etag: string }[] = [];
    const done = new Set<number>();
    let sentBytes = 0;
    // Resume probe: a previous attempt at this exact key+size may have staged
    // parts before dying. The server is the source of truth for WHAT staged
    // (D1 part rows); the local ledger is the source of truth for the etags
    // `complete` requires (R2 exposes no listParts). A part resumes only when
    // BOTH agree — anything else is re-uploaded (idempotent overwrite).
    const resumed = resumeStore.load();
    if (resumed) {
      try {
        const status = await req<{ ok: boolean; declaredSize: number; partBytes: number; parts: Array<{ partNumber: number; size: number }> }>(
          `/v1/admin/content/upload-multipart/status?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(resumed.uploadId)}`,
        );
        if (status.declaredSize === file.size && status.partBytes === resumed.partSize) {
          uploadId = resumed.uploadId;
          partSize = resumed.partSize;
          for (const p of status.parts) {
            const etag = resumed.etags[String(p.partNumber)];
            if (etag) {
              parts.push({ partNumber: p.partNumber, etag });
              done.add(p.partNumber - 1);
              sentBytes += p.size;
            }
          }
        } else {
          throw new Error("stale resume state");
        }
      } catch {
        // Unknown/expired upload or mismatched state: release the stale
        // server-side upload (if any) so it does not linger to the 24h
        // cron sweep, then fall through to fresh.
        if (resumed) {
          await req("/v1/admin/content/upload-multipart/abort", "POST", { key, uploadId: resumed.uploadId }).catch(() => {});
        }
        resumeStore.clear();
        const init = await req<{ uploadId: string; partBytes?: number; minPartBytes?: number }>(
          "/v1/admin/content/upload-multipart", "POST", { key, size: file.size },
        );
        uploadId = init.uploadId;
        partSize = sanePartSize(Math.max(init.partBytes ?? MULTIPART_PART_BYTES, init.minPartBytes ?? 0), MULTIPART_PART_BYTES);
      }
    } else {
      const init = await req<{ uploadId: string; partBytes?: number; minPartBytes?: number }>(
        "/v1/admin/content/upload-multipart", "POST", { key, size: file.size },
      );
      uploadId = init.uploadId;
      partSize = sanePartSize(Math.max(init.partBytes ?? MULTIPART_PART_BYTES, init.minPartBytes ?? 0), MULTIPART_PART_BYTES);
    }
    const etags: Record<string, string> = {};
    for (const p of parts) etags[String(p.partNumber)] = p.etag;
    resumeStore.save({ uploadId, partSize, etags });
    const partCount = Math.max(1, Math.ceil(file.size / partSize));
    let next = 0;

    const uploadPart = async (index: number): Promise<{ partNumber: number; etag: string }> => {
      const partNumber = index + 1;
      const start = index * partSize;
      const end = Math.min(start + partSize, file.size);
      const chunk = file.slice(start, end);
      const url = `${base}/v1/admin/content/upload-multipart/part?key=${encodeURIComponent(key)}&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`;
      let lastError: unknown;
      for (let attempt = 1; attempt <= MULTIPART_PART_ATTEMPTS; attempt++) {
        try {
          // R2 returns the part's etag, which `complete` requires — a part
          // cannot be acknowledged without it. Validated HERE, not at
          // complete time: an etag-less 200 would otherwise upload every
          // remaining part before R2 rejected the completion.
          const res = await putBinaryWithProgress<{ partNumber: number; etag: string }>(
            url, chunk, { ...auth, "content-type": "application/octet-stream" },
          );
          if (typeof res?.etag !== "string" || !res.etag) {
            throw new AdminApiError(500, `Part ${partNumber} uploaded but returned no etag`);
          }
          return res;
        } catch (err) {
          lastError = err;
          const status = err instanceof AdminApiError ? err.status : 0;
          // A 4xx (other than 429) is a verdict, not a blip: the part will
          // never succeed, so retrying it three times only burns upload
          // budget and delays the real error surfacing. 5xx, 429 and network
          // failures ride the backoff below.
          const retryable = status === 0 || status === 429 || status >= 500;
          if (!retryable || attempt === MULTIPART_PART_ATTEMPTS) throw err;
          if (attempt < MULTIPART_PART_ATTEMPTS) await sleep(400 * attempt);
        }
      }
      throw lastError;
    };

    try {
      await Promise.all(Array.from({ length: Math.min(MULTIPART_CONCURRENCY, partCount) }, async () => {
        while (true) {
          const index = next++;
          if (index >= partCount) return;
          if (done.has(index)) {
            opts.onProgress?.(Math.min(1, sentBytes / file.size));
            continue;
          }
          const start = index * partSize;
          const end = Math.min(start + partSize, file.size);
          const res = await uploadPart(index);
          parts.push(res);
          etags[String(res.partNumber)] = res.etag;
          resumeStore.save({ uploadId, partSize, etags });
          sentBytes += end - start;
          opts.onProgress?.(Math.min(1, sentBytes / file.size));
        }
      }));
    } catch (err) {
      // Do NOT abort here: staged parts are durable and resume-able (see
      // above), and aborting a 200 MB upload over one blip is exactly the
      // failure mode resume exists to prevent. The ledger entry lets the
      // next attempt continue where this one stopped. Abort only on
      // verdict errors (non-retryable 4xx), where retry could never succeed.
      const status = err instanceof AdminApiError ? err.status : 0;
      const verdict = status !== 0 && status !== 429 && status < 500;
      if (verdict) {
        await req("/v1/admin/content/upload-multipart/abort", "POST", { key, uploadId }).catch(() => {});
        resumeStore.clear();
      }
      throw err;
    }

    await req("/v1/admin/content/upload-multipart/complete", "POST", { key, uploadId, parts });
    resumeStore.clear();
    opts.onProgress?.(1);
    return { ok: true, key };
  },

  /** List raw R2 keys under a prefix: content-files/ (default), content-staging/, or content/ (managed draft bases, for the bundle image pass). */
  listR2Keys:      (prefix: string, cursor?: string, scope?: "content-files" | "content-staging" | "content") =>
                                                    req<{ items: Array<{ key: string; size: number; uploaded: string | null }>; cursor: string | null }>(`/v1/admin/content/r2-keys?prefix=${encodeURIComponent(prefix)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}${scope && scope !== "content-files" ? `&scope=${scope}` : ""}`),
  /** Delete an R2 key (content-files/, content-staging/ and content-manifests/ allowed). */
  deleteR2Key:     (key: string)                 => req<{ ok: boolean }>(`/v1/admin/content/r2-key?key=${encodeURIComponent(key)}`, "DELETE"),
  /** Move staged keys (content-staging/) into content-files/ so students can
   *  see them, then rebuild manifests for the affected categories. The worker
   *  bounds each run (free-plan subrequest cap) and reports the remainder —
   *  loop until `complete` for large staged folders. */
  publishStaged:   (keys: string[])            => req<{ ok: boolean; published: string[]; remaining: number; complete: boolean; failed: number; failedKeys?: string[]; skippedKeys?: string[]; manifestStale?: boolean }>("/v1/admin/content/publish-staged", "POST", { keys }),
  /** Delete staged keys (content-staging/) without publishing them. Bounded
   *  per run — loop until `complete`. */
  discardStaged:   (keys: string[])            => req<{ ok: boolean; deleted: number; remaining: number; complete: boolean }>("/v1/admin/content/discard-staged", "POST", { keys }),
  /** Fetch the raw body of an R2 key (content-files/, content-staging/ or
   *  content-manifests/). Admin only — used to preview/edit staged files
   *  that aren't yet served by the public /v1/content/* endpoint. */
  getR2Content:    (key: string)                 => req<{ body: string; contentType: string }>(`/v1/admin/content/r2-content?key=${encodeURIComponent(key)}`),
  /** Fetch an R2 key's bytes as a Blob (uses the worker's `?raw=1` path so
   *  binary assets like staged images preview correctly instead of being
   *  decoded to corrupt text). Admin only. */
  getR2Binary:     (key: string)                 => reqBinary(`/v1/admin/content/r2-content?key=${encodeURIComponent(key)}&raw=1`),
  /** Rename (move) an R2 key inside content-files/. */
  renameR2Key:     (from: string, to: string)    => req<{ ok: boolean; from: string; to: string; manifestStale?: boolean }>("/v1/admin/content/r2-rename", "POST", { from, to }),
  /** Recursively move every key under a content-files/ (and content-staging/)
   *  prefix to a new path (same category), then regenerate the manifest.
   *  `from`/`to` are the folder prefix without the keyspace, e.g.
   *  "library/cardiology" → "library/cardio". The worker bounds each run to
   *  fit the free-plan subrequest cap, so the helper loops until complete. */
  renameR2Folder:  async (from: string, to: string) => {
    const { total, runs, remaining, complete, manifestStale, skippedLongKeys } = await loopBoundedRun(
      () => req<{ ok: boolean; moved: number; remaining: number; complete: boolean; manifestStale?: boolean; skippedLongKeys?: number }>("/v1/admin/content/r2-rename-prefix", "POST", { from, to }),
      (r) => r.moved
    );
    return { ok: true, moved: total, runs, remaining, complete, manifestStale, skippedLongKeys };
  },
  /** Recursively delete every key under a content-files/ (and content-staging/)
   *  prefix, then regenerate the category manifest. `prefix` is the folder
   *  path without the keyspace, e.g. "library/cardiology". The worker bounds
   *  each run to fit the free-plan subrequest cap, so the helper loops until
   *  complete. */
  deleteR2Folder:  async (prefix: string) => {
    const { total, runs, remaining, complete, manifestStale, skippedLongKeys } = await loopBoundedRun(
      () => req<{ ok: boolean; deleted: number; remaining: number; complete: boolean; manifestStale?: boolean; skippedLongKeys?: number }>("/v1/admin/content/r2-delete-prefix", "POST", { prefix }),
      (r) => r.deleted
    );
    return { ok: true, deleted: total, runs, remaining, complete, manifestStale, skippedLongKeys };
  },
  /** Create an "empty folder" by writing a `.keep` placeholder. */
  createR2Folder:  (path: string)                => req<{ ok: boolean; key: string }>("/v1/admin/content/r2-folder", "POST", { path }),
  /** Rebuild the manifest for one category (or "all"). Pass prefix for a
   *  folder-scoped rebuild (rclone-first workflow), e.g.
   *  "content-files/qbank/cardio/". Admin only. */
  regenerateManifest: (category: string, prefix?: string) => req<{ ok: boolean; results?: Record<string, string>; details?: Record<string, { status: "complete" | "partial" | "incomplete" | "error"; staleFolderCount: number; staleFolders: string[] }>; scope?: string; category?: string; result?: unknown; partial?: boolean; listingTruncated?: boolean; staleFolderCount?: number; staleFolders?: string[] }>("/v1/admin/content/regenerate-manifest", "POST", prefix ? { prefix } : { category }),

  /** Read-only preflight for the rclone-first workflow: confirms what an
   *  out-of-band upload landed before backfill. Admin only. */
  verifyPrefix: (prefix: string) => req<{ ok: boolean; scope: string; category: string; keys: number; dataFiles: number; imageFiles: number; adopted: number | null; truncated: boolean; sample: string[] }>("/v1/admin/content/verify-prefix", "POST", { prefix }),

  /** One-shot rclone-first import: verify-list + adopt + folder manifest in a
   *  single bounded run. Re-call until `complete`. Admin only. */
  adoptFolder: (prefix: string, limit?: number, cursor?: string) => req<{ ok: boolean; scope: string; category: string; nextCursor?: string; verified: { keys: number; dataFiles: number; imageFiles: number; truncated: boolean }; backfilled: number; errors: string[]; manifest: unknown; manifestPartial?: boolean; complete: boolean; remaining: number }>("/v1/admin/content/adopt-folder", "POST", { prefix, limit, cursor }),

  /** Auto-looping one-shot adopt: keeps calling adopt-folder until complete
   *  (or maxRuns / cancel). The single-button path — verify, adopt and
   *  manifest happen server-side per run, so one client call usually finishes
   *  a folder. Admin only. */
  adoptFolderAuto: async (
    prefix: string,
    opts?: { limit?: number; maxRuns?: number; onProgress?: (s: { runs: number; backfilled: number; complete: boolean }) => void; shouldCancel?: () => boolean },
  ) => {
    // The cap is a backstop against a server that never reports complete, not a
    // budget: each run is one HTTP round trip, and a Workers Free instance
    // needs far more passes than a paid one for the same folder.
    const maxRuns = Math.min(500, Math.max(1, opts?.maxRuns ?? 200));
    let backfilled = 0;
    let runs = 0;
    let cursor: string | undefined = undefined;
    // No-progress guard: a run that adopts nothing AND changes nothing must
    // not spin to maxRuns (e.g. a file that errors every time still counts
    // as examined — errors surface per run — but zero movement twice in a
    // row means stuck, so stop and report incomplete).
    let stalled = 0;
    let verified: { keys: number; dataFiles: number; imageFiles: number; truncated: boolean } | null = null;
    // The worker reports per-file problems (an unreadable pack, a working copy
    // missing images past the adopt limit). Dropping them meant a successful
    // import could hide a half-copied pack — the operator has no other way to
    // see it, so the toast is the only place it can surface.
    const errors: string[] = [];
    for (; runs < maxRuns; runs++) {
      if (opts?.shouldCancel?.()) break;
      const r = await req<{ ok: boolean; backfilled: number; complete: boolean; nextCursor?: string; manifestPartial?: boolean; errors?: string[]; verified: { keys: number; dataFiles: number; imageFiles: number; truncated: boolean } }>("/v1/admin/content/adopt-folder", "POST", { prefix, limit: opts?.limit ?? 20, cursor });
      backfilled += r.backfilled;
      verified = r.verified;
      if (r.errors?.length) errors.push(...r.errors);
      if (r.backfilled === 0 && !r.manifestPartial) stalled += 1;
      else stalled = 0;
      cursor = r.nextCursor;
      opts?.onProgress?.({ runs: runs + 1, backfilled, complete: r.complete });
      if (r.complete) return { ok: true, backfilled, runs: runs + 1, complete: true as const, verified, errors };
      if (stalled >= 2) break;
      await new Promise((res) => setTimeout(res, 300));
    }
    return { ok: true, backfilled, runs, complete: false as const, verified, errors };
  },

  /** Server-side folder copy (`rclone copy` equivalent): duplicates every key
   *  under one content-files/ folder to another without client bandwidth.
   *  Copies are loose files — run backfill/adopt on the destination after.
   *  Loops on the server cursor until complete. Admin only. */
  copyR2Folder: async (from: string, to: string, shouldCancel?: () => boolean) => {
    let copied = 0;
    let skippedLongKeys = 0;
    let runs = 0;
    let cursor: string | undefined = undefined;
    let manifestStale = false;
    // Backstop only — a free-plan run copies a few keys, a paid one 40.
    for (let run = 0; run < 400; run++) {
      if (shouldCancel?.()) return { ok: true, copied, skippedLongKeys, runs, complete: false as const, manifestStale, cancelled: true as const };
      const r = await req<{ ok: boolean; copied: number; skippedLongKeys?: number; complete: boolean; cursor?: string; manifestStale?: boolean }>("/v1/admin/content/copy-prefix", "POST", { from, to, limit: 40, cursor });
      copied += r.copied;
      skippedLongKeys += r.skippedLongKeys ?? 0;
      runs += 1;
      if (r.manifestStale) manifestStale = true;
      if (r.complete) return { ok: true, copied, skippedLongKeys, runs, complete: true as const, manifestStale, cancelled: false as const };
      // A run that copied AND skipped nothing while claiming work remains is
      // stuck, not slow — resuming from the top would spin until the backstop.
      // Skip-only runs still advance the cursor past the over-long keys.
      if (r.copied === 0 && (r.skippedLongKeys ?? 0) === 0 && run > 2) return { ok: true, copied, skippedLongKeys, runs, complete: false as const, manifestStale, cancelled: false as const };
      cursor = r.cursor;
      await new Promise((res) => setTimeout(res, 300));
    }
    return { ok: true, copied, skippedLongKeys, runs, complete: false as const, manifestStale, cancelled: false as const };
  },

  /** Sweep orphaned managed R2 objects (content/<type>/<uuid>/ keys with no
   *  content_objects row — debris from failed backfill runs). Bounded per
   *  invocation; loops until complete. Returns total deleted + remaining. */
  gcOrphans:       async (opts?: { shouldCancel?: () => boolean; onProgress?: (p: { runs: number; deleted: number }) => void }) => {
    let deleted = 0;
    let runs = 0;
    for (;;) {
      if (opts?.shouldCancel?.()) return { ok: true, deleted, runs, remaining: 0, cancelled: true as const };
      const r = await req<{ ok: boolean; scanned: number; deleted: number; remaining: number; complete: boolean }>("/v1/admin/content/gc-orphans", "POST");
      deleted += r.deleted;
      runs += 1;
      opts?.onProgress?.({ runs, deleted });
      // Already-deleted orphans vanish from the listing, so a run that
      // deletes nothing while claiming work remains is stuck, not slow.
      if (r.complete) return { ok: true, deleted, runs, remaining: 0, cancelled: false as const };
      if (r.deleted === 0 && runs >= 3) return { ok: true, deleted, runs, remaining: r.remaining, cancelled: false as const };
      if (runs >= 200) return { ok: true, deleted, runs, remaining: r.remaining, cancelled: false as const };
      // Same pacing as the other auto-loopers: without it this fired requests
      // as fast as round-trips allowed, and 200 of them is a rate-limit
      // problem rather than a cleanup.
      await new Promise((res) => setTimeout(res, 300));
    }
  },

  /** Look up the content_object (if any) that publishes to the given R2 key
   *  inside content-files/. Returns { found: false } if the key is loose. */
  lookupByR2Key:   (key: string)                 => req<{ found: boolean; object?: ContentObject }>(`/v1/admin/content/by-r2-key?key=${encodeURIComponent(key)}`),

  /** Promote a loose content-files/.../file.json (or .md) into a managed
   *  content_object. Returns the new (or existing) object id. Idempotent —
   *  calling adopt() twice on the same key returns the same id. */
  adoptR2Key:      (key: string, opts?: { contentType?: ContentType; title?: string; language?: string }) =>
                                                    req<{ id: string; r2KeyBase: string; status: string; adopted: boolean; alreadyExisted: boolean }>("/v1/admin/content/adopt", "POST", { key, ...opts }),

  /** Upload a binary or text asset scoped directly to a content object. */
  uploadAsset: async (id: string, path: string, body: Blob | File | string, contentType?: string) => {
    const enabled = await cloudEnabled();
    if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
    const base = await getApiBase();
    const session = readCloudSession();
    const headers: Record<string, string> = {};
    if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
    if (contentType) headers["content-type"] = contentType;
    else if (typeof body !== "string" && (body as any).type) headers["content-type"] = (body as any).type;
    const res = await fetch(`${base}/v1/admin/content/${id}/asset?path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers,
      body,
    });
    const data = (await res.json().catch(() => ({}))) as { ok: boolean; key: string; relPath: string; error?: string };
    if (!res.ok) throw new AdminApiError(res.status, data.error ?? "Asset upload failed");
    return data;
  },

  /** Fetch a draft asset associated with a content object as a Blob. */
  getAssetBlob:    (id: string, path: string) => reqBinary(`/v1/admin/content/${id}/asset?path=${encodeURIComponent(path)}`),

  /** Upload a binary asset with upload-progress callbacks (XHR — fetch has
   *  no upload-progress API). Used for large files such as R2-hosted videos
   *  where a stuck-at-0% button would otherwise look broken. Same endpoint
   *  and auth as `uploadAsset`; `onProgress` receives 0–1 fractions. */
  uploadAssetProgress: (id: string, path: string, file: Blob, contentType?: string, onProgress?: (fraction: number) => void) => {
    return (async () => {
      const enabled = await cloudEnabled();
      if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
      const base = await getApiBase();
      const session = readCloudSession();
      const url = `${base}/v1/admin/content/${id}/asset?path=${encodeURIComponent(path)}`;
      return new Promise<{ ok: boolean; key: string; relPath: string }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("PUT", url);
        if (session?.token) xhr.setRequestHeader("authorization", `Bearer ${session.token}`);
        if (contentType) xhr.setRequestHeader("content-type", contentType);
        else if ((file as File).type) xhr.setRequestHeader("content-type", (file as File).type);
        if (onProgress && xhr.upload) {
          xhr.upload.onprogress = (e) => {
            if (e.lengthComputable && e.total > 0) onProgress(Math.min(1, e.loaded / e.total));
          };
        }
        xhr.onload = () => {
          try {
            const data = JSON.parse(xhr.responseText ?? "{}") as { ok: boolean; key: string; relPath: string; error?: string };
            if (xhr.status >= 200 && xhr.status < 300) resolve(data);
            else reject(new AdminApiError(xhr.status, data.error ?? "Asset upload failed"));
          } catch {
            reject(new AdminApiError(xhr.status || 500, "Asset upload failed"));
          }
        };
        xhr.onerror = () => reject(new AdminApiError(500, "Asset upload failed"));
        xhr.onabort = () => reject(new AdminApiError(500, "Asset upload cancelled"));
        xhr.send(file);
      });
    })();
  },

  /** Batch backfill raw files to managed content_objects. Omit `prefix` for a
   *  whole-bucket run; pass a `content-files/<cat>/…/` prefix to adopt one
   *  folder at a time. The worker bounds each run, so callers loop until
   *  `complete`. Admin only (bulk path — content_admin is refused server-side). */
  backfillContent: (args?: { prefix?: string; limit?: number }) => req<{ ok: boolean; backfilled: number; existing: number; scanned: number; total: number; errors: string[]; complete: boolean; remaining: number; scope: string | null }>("/v1/admin/content/backfill", "POST", args ?? {}),

  /** Auto-looping backfill for the rclone-first workflow: verify → backfill
   *  until complete (or maxRuns / cancel). Reports per-run progress via
   *  onProgress so the UI can render a real progress bar instead of a
   *  toast-only fire-and-forget. Transient 5xx/429/network failures retry
   *  with backoff instead of failing the whole sweep. Admin only. */
  backfillFolderAuto: async (
    prefix: string,
    opts?: { limit?: number; maxRuns?: number; onProgress?: (s: { runs: number; backfilled: number; complete: boolean }) => void; shouldCancel?: () => boolean },
  ) => {
    // Same backstop-not-budget cap as adoptFolderAuto: a free-plan instance
    // adopts a handful of packs per run where a paid plan adopts 40.
    const maxRuns = Math.min(500, Math.max(1, opts?.maxRuns ?? 200));
    let backfilled = 0;
    let runs = 0;
    // Per-file problems the server reported. Dropping them meant a successful
    // sweep could hide half-adopted packs — the toast is the only place an
    // operator will ever see them (same shape as adoptFolderAuto).
    const errors: string[] = [];
    for (; runs < maxRuns; runs++) {
      if (opts?.shouldCancel?.()) break;
      let lastErr: unknown = null;
      let done = false;
      for (let attempt = 1; attempt <= 3 && !done; attempt++) {
        try {
          const r = await adminApi.backfillContent({ prefix, limit: opts?.limit ?? 20 });
          backfilled += r.backfilled;
          if (r.errors?.length) errors.push(...r.errors);
          opts?.onProgress?.({ runs: runs + 1, backfilled, complete: r.complete });
          if (r.complete) return { ok: true, backfilled, runs: runs + 1, complete: true as const, errors };
          done = true;
        } catch (err) {
          lastErr = err;
          const status = err instanceof AdminApiError ? err.status : 0;
          const retryable = status === 0 || status === 429 || status >= 500;
          if (!retryable || attempt === 3) throw err;
          await new Promise((res) => setTimeout(res, 400 * attempt));
        }
      }
      if (!done && lastErr) throw lastErr;
      await new Promise((res) => setTimeout(res, 300));
    }
    return { ok: true, backfilled, runs, complete: false as const, errors };
  },

  // Review (admin only)
  pendingQueue:    ()                            => req<{ items: ContentObject[] }>("/v1/admin/content/pending"),
  getDiff:         (id: string)                  => req<{ pending: string | null; published: string | null }>(`/v1/admin/content/${id}/diff`),
  approveContent:  (id: string, targetPath?: string, opts?: { force?: boolean; silent?: boolean }) =>
                                                    req<{ ok: boolean; status: string; hybridKeys: string[] }>(`/v1/admin/content/${id}/approve`, "POST", { ...(targetPath ? { targetPath } : {}), ...(opts?.force ? { force: true } : {}), ...(opts?.silent ? { silent: true } : {}) }),
  rejectContent:   (id: string, reason: string)  => req<{ ok: boolean; status: string }>(`/v1/admin/content/${id}/reject`, "POST", { reason }),

  // Support tickets (admin + content_admin)
  getTicketThread:   (id: string)             => req<{ tickets: AdminSupportTicket[] }>(`/v1/admin/tickets/${encodeURIComponent(id)}/thread`),
  tickets:         (page: number, status: TicketStatusFilter, limit?: number) =>
                                                   req<AdminTicketPage>(`/v1/admin/tickets?page=${page}${limit ? `&limit=${limit}` : ""}${status !== "all" ? `&status=${status}` : ""}`),
  updateTicket:    (id: string, patch: { status?: AdminSupportTicket["status"]; reply?: string | null; expectedVersion?: number }) =>
                                                   req<{ ticket: AdminSupportTicket | null }>(`/v1/admin/tickets/${encodeURIComponent(id)}`, "PATCH", patch),
  deleteTicket:    (id: string)                  => req<{ ok: boolean }>(`/v1/admin/tickets/${encodeURIComponent(id)}`, "DELETE"),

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
    mode: "cloudflare" | "binding" | "relay" | "resend";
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
  const enabled = await cloudEnabled();
  if (!enabled) throw new AdminApiError(503, "Cloud features are disabled");
  const base = await getApiBase();
  const session = readCloudSession();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await fetch(`${base}${path}`, init);
  const data = await res.json().catch(() => ({})) as T & { error?: string };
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
      toolCalls?: Array<{ name: string; kind: "read" | "write"; ok: boolean }>;
    }
  | { kind: "refused"; reason: string; tool?: string };

export interface AiUsage {
  today: {
    instanceTokens: number;
    ownTokens: number;
    tokens: number;
    instanceCostUsd: number;
    instanceCalls: number;
    ownCalls: number;
  };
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
  instanceKeys: () => authedFetch<{ providers: string[] }>("/v1/admin/ai/instance-key"),
  saveInstanceKey: (provider: string, apiKey: string) =>
    authedFetch<{ ok: boolean; provider: string; providers: string[] }>("/v1/admin/ai/instance-key", "PUT", { provider, apiKey }),
  clearInstanceKey: (provider: string) =>
    authedFetch<{ ok: boolean; provider: string; providers: string[] }>(
      `/v1/admin/ai/instance-key?provider=${encodeURIComponent(provider)}`,
      "DELETE",
    ),
  /** The caller's own keys, plus which providers the instance pays for. */
  keys: () => authedFetch<{ providers: string[]; instanceProviders: string[] }>("/v1/ai/keys"),
  saveKey: (provider: string, apiKey: string) =>
    authedFetch<{ ok: boolean; provider: string }>("/v1/ai/keys", "PUT", { provider, apiKey }),
  clearKey: (provider: string) =>
    authedFetch<{ ok: boolean; provider: string }>(`/v1/ai/keys?provider=${encodeURIComponent(provider)}`, "DELETE"),
  usage: () => authedFetch<AiUsage>("/v1/ai/usage"),
  /** The student's own plan and today's usage, resolved server-side. */
  studentPlan: () => authedFetch<StudentPlan>("/v1/me/plan"),
  /** Caps plus what has been spent against them: the panel needs both. */
  caps: () => authedFetch<AiCapsState>("/v1/admin/ai/caps"),
  /** One assistant turn. Reads run; a write comes back as a proposal. */
  assistant: (messages: Array<{ role: string; content: string }>) =>
    authedFetch<AiAssistantReply>("/v1/admin/ai/assistant", "POST", { messages }),
  /** Instance spend per UTC day, from the ledger the caps enforce. */
  usageDaily: (days = 14) =>
    authedFetch<{ days: Array<{ day: string; usd: number; tokens: number }>; capUsdPerDay: number | null }>(
      `/v1/admin/ai/usage/daily?days=${days}`,
    ),
  /** The admin's own conversation, as it was left. */
  assistantConversation: () =>
    authedFetch<{ messages: unknown[]; updatedAt: number | null }>("/v1/admin/ai/assistant/conversation"),
  saveAssistantConversation: (messages: unknown[]) =>
    authedFetch<{ ok: boolean; updatedAt: number }>("/v1/admin/ai/assistant/conversation", "PUT", { messages }),
  clearAssistantConversation: () =>
    authedFetch<{ ok: boolean }>("/v1/admin/ai/assistant/conversation", "DELETE"),
  /** Run the exact call a proposal was signed for. The token is spent once. */
  assistantConfirm: (token: string) =>
    authedFetch<{ ok: boolean; tool: string; summary: string; result?: unknown; error?: string }>(
      "/v1/admin/ai/assistant/confirm",
      "POST",
      { token },
    ),
  getConfig: () => adminApi.getSiteConfig(),
  putConfig: (config: Record<string, unknown>) => adminApi.putSiteConfig(config),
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
  runs: Array<{ runId: string; startedAt: number; finishedAt: number | null; complete: boolean; objects: number; bytes: number }>;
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
      body: JSON.stringify({ endpoint, body, model }),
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
}

export const apiTokens = {
  list: () => req<{ items: AdminApiToken[] }>("/v1/admin/tokens"),
  /** The `token` plaintext is returned exactly once, at creation. */
  create: (name: string, expiresInDays?: number | null, scope?: "admin" | "content_admin" | "student") =>
    req<AdminApiToken & { token: string }>("/v1/admin/tokens", "POST", { name, expiresInDays: expiresInDays ?? null, scope: scope ?? "content_admin" }),
  revoke: (id: string) => req<{ ok: boolean }>(`/v1/admin/tokens/${id}`, "DELETE"),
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


/** Invite-only mode, as the admin screens read it. */
export interface AdminInvite {
  id: string;
  /** Last four characters of the code: enough to match a row to the message an
   *  admin sent, never enough to rebuild the code. */
  code_hint: string;
  cohort_id: string;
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

/** What GET /v1/admin/health answers. Codes and counts only: no content, no
 *  student data. */
export interface AdminInstanceHealth {
  version: string | null;
  database: { ok: boolean; users: number | null; invites: number | null };
  storage: { ok: boolean; bound: boolean };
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
  paidPacks: string[];
  protection: AdminBillingProtection;
}

export interface AdminEntitlement {
  id: string;
  subject_type: "user" | "cohort";
  subject_id: string;
  kind: "plan" | "pack";
  item_key: string;
  source: string;
  note: string | null;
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
  plan: { id: string; name: string; priceLabel: string; answersPerDay: number; storageBytes: number | null; expiresAt: number | null } | null;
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
  plan: { id: string; name: string; priceLabel: string; expiresAt: number | null } | null;
  packs: string[];
  entitlements: AdminEntitlement[];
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
  skipped: Array<{ dstKey: string; reason?: string }>;
  remaining: number;
  complete: boolean;
}
