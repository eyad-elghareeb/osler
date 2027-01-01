// ---------------------------------------------------------------------------
// The Worker's environment and the row types every module shares.
//
// Types only: no runtime code lives here, so any module may import from this
// file without creating a dependency cycle. `Env` is what wrangler binds; the
// optional members are the ones an instance may or may not have, and every
// reader treats "absent" as a documented degraded mode rather than an error.
// ---------------------------------------------------------------------------

import type { UserSyncHub } from "./realtime-hub";
import type { RateWindow } from "./rate-window";
import type { VoiceRelay } from "./voice-relay";
import type { EmailJob } from "./queue";

export interface Env {
  DB: D1Database;
  /** REQUIRED for exam mode — dedicated exams database holding exams,
   *  exam_attempts and exam_question_stats (see src/exams.ts examDb). When
   *  it is not bound, every /v1/exams* route answers 503
   *  exams_not_configured and the frontend hides exams behind the
   *  engines.exam config flag. Gives exams their own 500 MB free-tier
   *  storage ceiling and keeps hall-burst autosave/grading traffic out of
   *  the core database's path. */
  EXAMS_DB?: D1Database;
  /** Optional sync shard pool — progress_documents is partitioned user-by-user
   *  across up to SYNC_SHARD_COUNT databases; users.sync_shard (core) names the
   *  owner. All six absent ⇒ progress_documents stays in DB (single-database
   *  mode). See wrangler.toml "Optional D1 shards" + `npm run db:shard`. */
  DB_SYNC_1?: D1Database;
  DB_SYNC_2?: D1Database;
  DB_SYNC_3?: D1Database;
  DB_SYNC_4?: D1Database;
  DB_SYNC_5?: D1Database;
  DB_SYNC_6?: D1Database;
  /** Optional telemetry shard — holds analytics_events, question_choice_*,
   *  and daily_counters. Absent ⇒ telemetry stays in DB (single-database
   *  mode). */
  DB_TELEMETRY?: D1Database;
  CONTENT?: R2Bucket;
  /** Static export served by this same Worker (worker-only hosting, see
   *  wrangler.toml `[assets]` and src/static-assets.ts). Absent on instances
   *  that still host the frontend on Pages: the RSC dot-path rewrite and the
   *  HTML 404 page then do nothing and API 404s stay JSON. */
  ASSETS?: Fetcher;
  /** Optional second bucket the content backup copies into. Absent means
   *  content has no second copy, which the admin surface says plainly rather
   *  than reporting a backup that never happened. */
  CONTENT_BACKUP?: R2Bucket;
  /** Optional KV read-through cache for the admin config document. Absent ⇒
   *  config is read from R2 exactly as before. Never used for auth/sessions. */
  CONFIG_CACHE?: KVNamespace;
  /** Optional Analytics Engine sink for client telemetry. D1 stays the
   *  authoritative store for admin panels; this is an additive write path. */
  TELEMETRY_AE?: AnalyticsEngineDataset;
  /** Optional Queue producer for email fan-out. Absent ⇒ inline delivery. */
  EMAIL_QUEUE?: Queue<EmailJob>;
  /** Realtime poke hub (per-user Durable Object). Optional binding: instances
   *  that never applied the DO migration keep working — sync still runs over
   *  plain HTTP (push + foreground pull), just without instant pokes. */
  USER_SYNC_HUB?: DurableObjectNamespace<UserSyncHub>;
  /** Shared burst counter (per bucket+identity Durable Object). Optional for
   *  the same reason as the hub: an instance that has not applied the
   *  migration keeps working, with the in-memory limiter as the only gate —
   *  which is exactly what it has today. */
  RATE_LIMIT_WINDOW?: DurableObjectNamespace<RateWindow>;
  /** Voice relay (per session Durable Object). Optional like the others: an
   *  instance that has not applied the migration still serves chat, and voice
   *  answers 503 rather than handing the browser a session nobody can stop. */
  VOICE_RELAY?: DurableObjectNamespace<VoiceRelay>;
  JWT_SECRET: string;
  /** The version the running bundle was built from, set at deploy time by
   *  the deploy script. Absent on an instance deployed before this existed,
   *  which reads as unknown rather than as an error. */
  BUILD_VERSION?: string;
  /** The git commit the running bundle was deployed from, set at deploy time
   *  by the deploy script when BUILD_COMMIT is in its environment (the fork
   *  push-deploy workflow passes the pushed SHA). /v1/health reports it so a
   *  post-deploy check can prove the pushed commit is the serving commit.
   *  Absent on a manual deploy that did not pass it: health reports null. */
  BUILD_COMMIT?: string;
  AUDIT_HMAC_KEY?: string;
  ALLOWED_ORIGIN: string;
  TURNSTILE_ENABLED?: string;
  /** Opt-in Rust/WASM Arabic folding kernel for BATCH search indexing only
   *  (search-fold-wasm.ts). Exactly "true" enables it; absent or anything
   *  else is the TypeScript fold, which is also the per-document fallback
   *  when the kernel cannot carry an input. Query folding never uses it. */
  SEARCH_INDEX_WASM?: string;
  /** Web Push VAPID keys: secrets, set with `wrangler secret put`,
   *  never in wrangler.toml or the repo. Absent = push disabled. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  /** Exactly "true" enables the hourly push fan-out cron. Manual test
   *  sends work without it; enable only after a real device received
   *  a test push. */
  PUSH_CRON_ENABLED?: string;
  /** Sends one push-cron run may spend before the resumable fan-out
   *  leaves the rest of the queue for the next hourly run. Optional —
   *  absent means 25. Paid instances may raise it (clamped to 1000);
   *  on free the plan subrequest ceiling (40) binds first, so raising
   *  sends alone has no effect without paidPlan/BULK_OP_BUDGET. */
  PUSH_FANOUT_BUDGET_PER_RUN?: string;
  TURNSTILE_SECRET_KEY?: string;
  WORKER_URL: string;
  /** Per-invocation subrequest budget for bulk admin work. Optional — absent
   *  means the free-safe default (see backfill-scope.ts opBudget). Paid
   *  instances (≈1000 subrequests/invocation) should set ~800 so large
   *  imports converge in a handful of runs instead of dozens. */
  BULK_OP_BUDGET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  /** Optional service binding to the Gmail relay worker (same-account
   *  deploys). Preferred over EMAIL_WORKER_URL: traffic rides Cloudflare's
   *  private network and cannot originate from another account. */
  EMAIL?: Fetcher;
  /** Native Cloudflare Email Sending binding (highest precedence). */
  EMAIL_SEND?: { send(message: { to: string; from: string; subject: string; text: string; html: string }): Promise<{ messageId: string }> };
  /** Gmail SMTP relay worker (cloudflare/email-worker) base URL. Takes
   *  precedence over Resend when both are configured. */
  EMAIL_WORKER_URL?: string;
  /** Shared bearer token the relay worker validates (its EMAIL_TOKEN secret). */
  EMAIL_WORKER_TOKEN?: string;
  APP_ORIGIN?: string;
  GEMINI_ENCRYPTION_KEY?: string;
  /** Dedicated key for plugin setting secrets and plugin/admin webhook
   *  signing secrets (core.ts encryptPluginField). Optional and staged:
   *  unset = those fields keep encrypting under JWT_SECRET; set (32+
   *  random bytes, base64url, `wrangler secret put`) = new writes use
   *  it, reads accept either key, and legacy rows re-encrypt
   *  opportunistically. Never remove it once set while rows may sit
   *  under it. */
  PLUGIN_FIELD_ENCRYPTION_KEY?: string;
  CONTENT_ONLY_MANAGED?: string | boolean;
  /** Minimum respondents before students see peer percentages (default 5). */
  QBANK_STATS_MIN_SAMPLE?: string;
  /** Cloudflare account ID (32 hex chars) for live GraphQL usage queries. */
  CF_ACCOUNT_ID?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  /** API token with Account Analytics:Read (a SECRET — set via
   *  `wrangler secret put CF_ANALYTICS_TOKEN`, never in wrangler.toml).
   *  Enables live quota numbers in GET /v1/admin/analytics/cloudflare-limits;
   *  without it the endpoint serves D1-derived estimates. */
  CF_ANALYTICS_TOKEN?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CF_API_TOKEN?: string;
  CLOUDFLARE_ANALYTICS_TOKEN?: string;
  /** Pages project whose deployments the admin panel shows. Optional: when
   *  absent it is read from a `*.pages.dev` ALLOWED_ORIGIN, where the
   *  subdomain is the project name. Needs Cloudflare Pages Read. */
  CF_PAGES_PROJECT?: string;
  /** Worker script whose deployments the admin panel shows (default
   *  "osler-cloud", the name wrangler.toml ships). Needs Workers Scripts
   *  Read. */
  CF_WORKER_SCRIPT?: string;
  /** R2 bucket name for live ops/storage queries (default "osler-content"). */
  CF_R2_BUCKET?: string;
  CLOUDFLARE_R2_BUCKET?: string;
  R2_BUCKET?: string;
  /** The cohort this request belongs to, set once at the top of fetch() by
   *  withCohort(). Absent only on the paths that never resolved one (the
   *  cron handler before it scopes an iteration, tests that build an env by
   *  hand), which read as the default cohort. Never set from a client. */
  COHORT?: string;
  /** The semester this request is scoped to, bound by `withScope` from the
   *  reader's resolved scope. Null means the whole batch. Read by anything that
   *  builds a cache key or a storage prefix, so a semester's entries can never
   *  be answered with another semester's bytes. */
  SEMESTER?: string | null;
  /** The workspace was named in the URL (`/c/<batch>/…` or ?cohort=):
   *  lists/by-id/body confine to that batch even for a super admin. */
  WORKSPACE_NAMED?: boolean;
  /** The semester was named in the URL (`/c/<batch>/s/<semester>/…`),
   *  distinct from SEMESTER falling back to the reader's own pointer:
   *  only this confines the named workspace to one semester slice. */
  WORKSPACE_SEMESTER_NAMED?: boolean;
  /** The named semester id when WORKSPACE_SEMESTER_NAMED, else null.
   *  Kept apart from SEMESTER so rebinding the bucket to a row's own
   *  slice (rebindScope) cannot rewrite which semester was named. */
  WORKSPACE_SEMESTER?: string | null;
  /** The batch-wide view of `CONTENT`, bound only when the request is scoped to
   *  a semester. `CONTENT` is the semester's prefix; this is the batch's. The
   *  manifest builder needs both, because a reader in a semester sees the
   *  batch-wide objects too, and one R2 listing cannot see two prefixes. */
  CONTENT_SHARED?: R2Bucket;
  /** The instance's default cohort — the one the bare host serves and the one
   *  whose storage keys carry no prefix. */
  COHORT_DEFAULT?: string;
}
export interface UserRow {
  id: string;
  username: string;
  email: string | null;
  display_name: string;
  password_hash: string;
  password_salt: string;
  role: string;
  has_password?: number;
  created_at: number;
  updated_at: number;
  gemini_api_key?: string | null;
  gemini_model?: string | null;
  gemini_max_wait?: number | null;
  email_verified_at?: number | null;
  cohort_id?: string | null;
  /** The semester this user is studying in, inside their batch. NULL means the
   *  whole batch (no semester picked yet). `users.semester_id` — the trigger in
   *  migration 0001 refuses a semester that is not in one of the user's live
   *  batches, so this pointer can never leave the batch it names. */
  semester_id?: string | null;
  /** Which sync shard owns this user's progress_documents (1-based).
   *  NULL until `npm run db:shard` assigns it — treated as shard 1. */
  sync_shard?: number | null;
}
export interface SessionRow {
  sessionId: string;
  /** The batch this session is working in (`sessions.active_cohort_id`), which
   *  is the one every per-batch decision must use. `user.cohort_id` is the
   *  account's home batch and does not move when the reader switches; null only
   *  on a schema that predates the column, where callers fall back to it. */
  activeCohortId?: string | null;
  /** The semester this session switched to inside its active cohort
   *  (`sessions.active_semester_id`); null = batch-wide / enrolled. */
  activeSemesterId?: string | null;
  user: UserRow;
}
export type Session = SessionRow;
export interface Logger {
  info: (msg: string, extra?: Record<string, unknown>) => void;
  warn: (msg: string, extra?: Record<string, unknown>) => void;
  error: (msg: string, extra?: Record<string, unknown>) => void;
  requestId: string;
  /** Monotonic-ish ms stamp taken when the request entered `fetch`. Carried on
   *  the logger so any response helper can report how long the WORKER spent,
   *  independently of how long the client waited to receive it. */
  startedAt: number;
}
