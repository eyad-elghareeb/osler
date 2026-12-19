// Osler Cloud Worker — TypeScript
// ---------------------------------------------------------------------------
// Plan: harden the content workflow against the free-plan 1,000-subrequest
// cap (see incident 2026-08-17: backfill 500 emptied the D1 registry and
// left ~2,500 orphaned R2 objects). Changes: (1) add admin gc-orphans
// endpoint so orphaned content/<type>/<uuid>/ objects can be swept in
// bounded runs; (2) bound r2-delete-prefix / r2-rename-prefix per invocation
// (they loop every key across content-files + content-staging and can exceed
// the cap mid-loop, returning a partial 500); (3) DELETE :id also removes the
// managed base's images/ folder (previously orphaned); (4) single DELETE
// r2-key regenerates the category manifest (previously left a stale manifest
// advertising deleted files); (5) publish-staged chunks client-side. All new
// runs return complete/remaining so the admin UI loops like the backfill.
// No restructuring — patch in place.
// ---------------------------------------------------------------------------
// Email/password & Google accounts, role-based authorization
// (`student` | `content_admin` | `admin`), password reset, account management
// (profile updates, password changes, data export, account deletion), admin API
// (user & R2-backed content management with draft/pending/published workflow),
// admin audit log, rate limiting, security headers, and local-first QBank &
// flashcard sync.
//
// Runs entirely on Cloudflare's free tier (Workers + D1 + R2).
//
// SECURITY MODEL
//   * Sessions are HMAC-SHA-256 signed tokens stored server-side in D1.
//   * All admin endpoints require a bearer session token whose role matches.
//   * CORS is restricted to a single ALLOWED_ORIGIN. Empty Origin is only
//     allowed for public endpoints (health, content, content-manifests).
//   * Auth endpoints are rate-limited per IP using an in-memory LRU. The
//     scheduled cron job prunes stale sessions, OAuth states, handoffs, reset
//     tokens, old audit-log entries, and handles content scheduling.
//   * Sensitive responses always include `Cache-Control: no-store`.
//   * Audit log uses HMAC chain for tamper evidence.
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();
import { SYNC_KINDS, RETIRED_SYNC_KINDS, mergeKind, gzipString, gunzipBytes, gunzipBytesBounded, base64ToBytes, MAX_DOCUMENT_BYTES, MAX_STORED_PAYLOAD_BYTES, type SyncKind } from "./sync-docs";
import { instanceHealth } from "./instance-health";
import { readCurriculumDoc, writeCurriculumDoc } from "./curriculum";
import { handleRscAssetRequest, serveNotFoundPage } from "./static-assets";
import { validateContent } from "./content-validation";
import { SEGMENTED_KINDS, splitSegmentKind, baseKindOfRow, packKindSegments, projectUserStorageBytes, unchangedSegmentKinds } from "./sync-orchestrator";
import { ingestSessionItemStats, backfillQuestionItemStats, loadPackAnswerKey, type ItemStatsDeps } from "./question-quality-ingest";
import { itemMetrics, difficultyBand, discriminationBand, type ItemStatsRow } from "./question-quality";
import {
  AE_SAMPLE_AT_RATIO,
  aeAnswersSince,
  aeItemTiming,
  instanceTag,
  learningAeEnabled,
  samplePoints,
  writeLearningPoints,
  type LearningPoint,
} from "./question-quality-ae";
import { sendEmail, sendEmailBatch, passwordResetEmail, verifyEmail, loginCodeEmail, addressChangedEmail, emailProviderReady, emailProviderName, testEmail } from "./email";
import { LOGIN_CODE_TTL_MS, addressProofRefusal, issueLoginCode, normalizeLoginCode, releaseLoginCode, spendLoginCode } from "./login-codes";
import { handleMcpRequest, listApiTokens, mintApiToken, revokeApiToken, type McpHost } from "./mcp";
import { handleAuthorizeGet, handleAuthorizePost, handleProtectedResource, handleRegister, handleServerMetadata, handleToken, type McpOAuthHost } from "./mcp/oauth";
import { handleMcpUploadRequest } from "./mcp/upload-route";
import { UserSyncHub, mintRealtimeTicket, verifyRealtimeTicket, REALTIME_TICKET_TTL_MS } from "./realtime-hub";
import { asTicketSource } from "./support-ticket-sources";
import { planShed, type ShedCandidate } from "./analytics-shed";
import {
  QBANK_STATS_MAX_OPTIONS,
  type ChoiceCountRow,
  type ChoiceCounts,
  groupChoiceRows,
  qstatsMinSample,
  toPercentages,
} from "./question-stats-aggregate";
import { parseHttpRange } from "./http-range";
import { getObjectMeta, setObjectMeta } from "./media-meta";
import { buildAdminUsersListQuery } from "./admin-users";
import { handleExamRoutes, handleExamAdminRoutes, handleExamAssetRequest, sweepExpiredExamAttempts, examAdminStats, examAttemptsForUser, clearExamAssetAccessCache, type ExamRouteCtx } from "./exams";
import { ensureExamSchema, examDb } from "./exams";
import { handleQuestionBankRoutes, type QuestionBankCtx } from "./question-banks";
import { syncPublishedState, resyncFromManifest, refreshCategory, refreshDirtyCategories, publishedPackPaths, searchContent, searchStatus, SEARCH_CATEGORIES } from "./search-index";
import { handleQbankAnalysisRoutes, type AnalysisCtx } from "./qbank-analysis";
import { ACCOUNT_DELETION_ATTEMPTS_DELETED_SQL, ACCOUNT_DELETION_DONE_SQL, PENDING_ACCOUNT_DELETION_SQL, accountDeletionCompletionColumns, accountDeletionIntentAuditDetail, completeAccountDeletion, type AccountDeletionIntent, type AccountDeletionMode, type AccountDeletionOutcome } from "./account-deletion";
import { supportThreadsWithMessages } from "./support-threads";
import { countHeadPayload, summarizeHeadMeta, type HeadMetaRow } from "./sync-head";
import { diffPublishedBodies, recordContentEditEvent, listContentEditEvents } from "./content-edit-events";
import { aggregateClsRoutes, aggregateMetrics, aggregateShiftSources, type VitalRow } from "./web-vitals";
import { parseBackfillScope, parseCopyPrefix, ledgerFrom, opReserve, listingPageCap, copyPageSize, isBackfillCategory, escapeLike, BACKFILL_CATEGORIES, MAX_PREFIX_CHARS, type OpLedger } from "./backfill-scope";
import { checkLiveDivergence, liveDivergenceMessage, sha1Hex, syncDraftFromLive } from "./publish-guard";
import { adoptOneBackfillFile, ADOPT_IMAGE_LIMIT, metadataForDataFile, mergeFileMetas, type FileMeta } from "./backfill-adopt";
import { CATEGORY_TO_DEFAULT_TYPE, CATEGORY_TYPE_MAP, clampInt, guessImageContentType, isArticleMetaFileName, r2KeyTooLong, resolvePublishDestination, assertNoSilentMove, folderNodeTitle, MAX_DRAFT_BODY_BYTES, ROUNDTRIP_MAX_ASSETS, ROUNDTRIP_ASSET_FILE_BYTES, assertImportAssetShape } from "./r2-keys";
import { copyPackAssets, withMissingReferences, type AssetCopyResult } from "./pack-assets";
import {
  contentWriteKeyError,
  planParts,
  readBinaryBody,
  completePartsError,
  manifestPropagationForKey,
  MAX_UPLOAD_BYTES,
  UPLOAD_EXPIRY_MS,
  MULTIPART_DEFAULT_PART_BYTES,
  MULTIPART_MAX_PART_BYTES,
  MULTIPART_MAX_PARTS,
  MULTIPART_MIN_PART_BYTES,
} from "./upload-multipart";
import { claimUploadSlot, findUploadForAdmin } from "./upload-slots";
import { RATE_LIMIT_MAX, type RateLimitBucket } from "./rate-buckets";
import { handleAiRoutes, resetAiKeyCaches, type AiRouteCtx } from "./ai";
import {
  isStagedKey,
  dedupeStagedKeys,
  publishStagedBatch,
  MAX_PUBLISH_PER_RUN,
} from "./publish-staged";
import {
  canonicalCacheKey,
  getCacheFlags,
  invalidateWorkerConfigCache,
  purgePublishedCache,
  readConfigForRequest,
  resetCacheFlags,
  WORKER_CONFIG_KEY,
} from "./caching";
import { telemetryAnalyticsEnabled, writeAeEvents, type AeEvent } from "./telemetry-ae";
import type { EmailJob } from "./queue";
import { turnstileResponseValid } from "./turnstile-check";
import { GUEST_RENEW_GRACE_MS, GUEST_TOKEN_TTL_MS, guestTokenFromRequest, mediaTokenFromRequest, mintGuestToken, mintMediaToken, verifyGuestToken, verifyMediaToken, type GuestIdentity } from "./guest-credential";
import { MAX_PDF_BYTES, extractPdfPages, looksLikePdf } from "./mcp/pdf-text";
import { refreshWorkerPlan, invalidateWorkerPlan, accessSettings, billingSettings, cohortSettings, allowedOrigins, emailProviderChoice } from "./worker-plan";
import { DEFAULT_ALLOWANCE, capWindows } from "./ai-policy";
import { TOKENS_PER_ANSWER, allowanceForPlan, billingEnabled, grantEntitlement, isPaidPack, listEntitlements, packAllowed, packIdFromContentPath, parseBillingSettings, parseGrant, protectionHeaderValue, readEntitlementsForUser, resolveAccess, revokeEntitlement, storageLimitFor } from "./entitlements";
import { DEFAULT_COHORT, admittedOrigin, allowedOriginSet, cohortClaimMatches, cohortForHost, contentSearchCohortScope, hostSetOf, mayMintForCohort, originAllowed, studentCohortAllowed, withCohort } from "./tenant";
import { blockedPacksFor, filterManifestTree, isStaffRole, packAccessFor, paidGuardBucket, readerCoversCohort, requestReader, type ContentReader } from "./pack-access";
import { publicWorkerConfig } from "./public-config";
import {
  accessPreview,
  guestRenewalCapMs,
  claimInviteUse,
  findInviteByCode,
  generateInviteCode,
  inviteCodeHash,
  inviteVerdict,
  normalizeInviteCode,
  parseAccessRequest,
  parseMintInvite,
  googleSignInGate,
  releaseInviteUse,
  emailRequirementRefusal,
  guestsOpen,
  EMAIL_REQUIRED_GUEST_MESSAGE,
  INVITE_REFUSED_MESSAGE,
  type InviteRow,
} from "./access";
import { batchBackupKey, planUndo, undoCategories, type BatchItemFacts } from "./content-batch-undo";
import {
  DRY_RUN_ITEM_LIMIT,
  dryRunContent,
  dryRunVerdict,
  stagedRelative,
  type StagedFacts,
} from "./content-pipeline";
import { planLimits, planName, PLAN_LIMIT_NAMES, FREE_LIMITS, PAID_LIMITS } from "./plan-limits";
import {
  isVersionString,
  readRecordedVersion,
  readSchemaVersion,
  readUpgrades,
  recordVersion,
} from "./instance-version";
import { backupChunk, listContentBackups, restoreContentBackup, startContentBackup, verifyContentBackup } from "./content-backup";
import {
  aeAnalyticsEnabled, aeOverview, aeTimeseries, aeTopPages, aeApiPerformance,
  aeWebVitals, aeErrors, aeAiUsage, aeVisitorsNow, aeActiveSessions,
} from "./ae-analytics";
// Durable Object classes must be reachable from the entry module for the
// wrangler migration to bind them.
export { UserSyncHub };
const PASSWORD_ITERATIONS = 100_000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// After a session token's JWT `exp` passes, it may still be rotated through
/** Live/voice models the app offers (mirrors src/lib/osler/gemini-models.ts). */
const LIVE_VOICE_MODELS = new Set([
  "gemini-4-live",
  "gemini-4-live-translate",
  "gemini-3.8-live",
  "gemini-3.8-live-extended-thinking",
  "gemini-3.1-flash-live-preview",
  "gemini-2.5-flash-native-audio-preview-12-2025",
]);

/** True when `model` is a Live/voice model this app ships. Exported so the
 *  allowlist can be tested without standing up an authenticated session. */
export function isSupportedLiveModel(model: string): boolean {
  return LIVE_VOICE_MODELS.has(model);
}

// /v1/auth/refresh as long as the D1 session row is no older than this grace
// window. Every successful refresh issues a brand-new 7-day session, so an
// active user is never forced to re-enter their password; an abandoned
// session dies out naturally ~GRACE after its last refresh. Kept short: a
// stolen token that expires must not remain a live credential for weeks.
const SESSION_REFRESH_GRACE_MS = 48 * 60 * 60 * 1000;
// Opaque per-device credential. Access-session refreshes extend its idle
// expiry; an inactive device must sign in again after 30 days.
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 30 * 60 * 1000;
// MAX_DOCUMENT_BYTES / MAX_STORED_PAYLOAD_BYTES live in ./sync-docs (shared
// with the segment orchestrator): a segmented kind spreads its merged doc
// across multiple rows, each packing to 85% of the raw ceiling.
// Per-user total raw storage budget across all sync kinds (25MB). The kinds
// each capped at 2MB sum to more than that, so 25MB is the budget the UI
// advertises and the per-kind caps are the practical ceiling.
const MAX_USER_STORAGE_BYTES = 25_600_000;
// Cap on the decompressed size of an incoming gzip request body (sync PUTs).
const MAX_GZIP_BODY_BYTES = 27_000_000;
const OAUTH_TTL_MS = 10 * 60 * 1000;
const HANDOFF_TTL_MS = 5 * 60 * 1000;
// Leeway for clock skew between Google's certs/token timestamps and the
// Worker's clock when validating `exp` on the Google id_token.
const GOOGLE_CLOCK_SKEW_MS = 60 * 1000;

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_BUCKETS = new Map<string, { count: number; expiresAt: number }>();

const MAX_SESSIONS_PER_USER = 12;
const AUDIT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
// Analytics events are pruned after 30 days - every admin analytics panel
// offers at most a 30d range, so 30 days of raw rows keeps every window
// exact. The prune below removes ~one day of inflow per day; tightening this
// constant does NOT smoothly shrink the table: the first prune after a
// tightening deletes the whole excess at once (~16 days x daily inflow for a
// 30->14 change), which bills tens of thousands of rows written in one day
// against the same account budget this module exists to protect. Shorten the
// retention only as a deliberate, chunked backlog cleanup, never by editing
// this constant alone.
const ANALYTICS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// Per-batch caps for /v1/analytics/events POST - bounds worker CPU time
// AND D1 row-write quota. The D1 free tier allows 100,000 rows written
// per day for the ENTIRE database (auth, sync, content, analytics), and
// it bills index maintenance too - an event row costs ~4 billed rows
// (table + PK + 2 secondary indexes) vs 1 for a presence ping. The caps
// below + the daily global cap keep analytics from starving the rest of
// the app. Larger batches cost fewer WORKER
// requests (the free tier's 100K/day request budget) without changing the
// D1 row math - the client flushes in exactly this batch size.
const ANALYTICS_MAX_BATCH = 50;
const ANALYTICS_MAX_PATH_LEN = 255;
const ANALYTICS_MAX_DETAIL_BYTES = 512;
// Global daily write cap for analytics EVENT rows. When exceeded, event rows
// are shed for the rest of the UTC day (presence pings keep flowing on their
// own, cheaper budget). This protects the D1 daily row-write quota (100K/day,
// ACCOUNT-WIDE - sharding does not multiply it) from being exhausted. Sized
// against what a row actually BILLS, not what it stores: D1 counts index
// maintenance in "rows written", so one event insert with a rowid-table PK
// plus two secondary indexes is ~4 billed rows. 12K logical rows/day is
// therefore ~48K billed - roughly 1.5x the current event volume - while
// leaving half the write budget for auth, sync, content, and the prune, which
// are the flows users actually notice. The cap MUST actually stop event
// writes (see planShed): D1 started hard-failing queries on limit breach in
// Sep 2026, so an advisory cap would trade a panel for the whole app.
// Free value 12_000; the effective number comes from plan-limits.ts.

// Per-day cap for `ping` presence writes (its own daily counter). A ping
// never becomes an analytics_events row - it upserts one row in
// analytics_presence, which is 1 billed write instead of ~4. Only IDLE tabs
// ping (any accepted event batch also refreshes the session's presence row),
// at most every HEARTBEAT_MIN_INTERVAL_MS, so this covers ~600 tab-hours/day
// with headroom. At the cap, idle-tab visibility degrades to an undercount in
// "visitors now" while measurements keep flowing.
// Free value 10_000; the effective number comes from plan-limits.ts.

// Per-day sub-cap for `js_error` rows, counted on its own daily counter.
// Errors are the one event type whose volume is driven by a DEFECT rather than
// by user activity: one message thrown on every render, or one rejected
// promise on every navigation, emits a row per occurrence. They are also the most
// expensive to read back — `/v1/admin/analytics/errors` groups by
// json_extract(detail,'$.message'), a per-row function result no index can
// serve, so every stored error is a full blob read on each dashboard load.
// A genuine rare error still lands well inside this budget (it is the top of
// the panel, not the tail), so the cap costs fidelity only for a message that
// has already been reported thousands of times.
// Free value 2_000; the effective number comes from plan-limits.ts.

// Per-question choice stats ("62% of users chose B") — pre-aggregated counters
// in question_choice_stats, one upsert row per answered question per finished
// session. Caps bound the shared D1 write quota independently of analytics.
const QBANK_STATS_MAX_BATCH = 250;
const QBANK_STATS_ID_MAX_LEN = 160;
// Options/min-sample live in the shared pure aggregation module so the cron,
// the student read and the admin read cannot drift.
// Logical rows/day for choice-stats reports, sized in D1's BILLED units: each
// answer writes a stats upsert (PK + updated_at index + row ≈ 2.3) and a
// respondent insert (PK + created_at index + row ≈ 3), so this bound is worth
// ~2.5 billed rows each. At 10K it caps the pair at ~25K billed/day (a quarter
// of the free tier's account-wide 100K), while current traffic sits near 5.5K
// logical (~14K billed) - leaving 2x headroom for a class-sized exam day before
// the cap sheds rather than letting the account limit fail every query.
// Free value 10_000; the effective number comes from plan-limits.ts.

// ── Global guard for UNAUTHENTICATED writes ──
// The pre-auth write routes (guest presence, analytics, qbank stats) each carry
// their own cap, but nothing bounded their SUM: a flood could drain all of them
// and still reach the account-wide 100K rows/day, and D1 hard-fails queries once
// that limit is hit — taking login, sync and content down for everyone. One
// shared counter (`unauth`) is checked before any of the writes that spend it
// and bumped inside their own batch, so the whole unauthenticated write surface
// is bounded as one budget and leaves room for the flows people notice.
//
// It is a BACKSTOP, not the per-caller budget. One credential at 12 requests a
// minute exhausted the old 25K in about 35 minutes, after which every guest's
// presence and stats stopped and signed-in students got a user-visible 429 on
// qstats: a cheap global denial of service. The real ceiling is now per
// credential (see plan-limits.ts), and this number is sized so a single
// caller can never spend it alone. On a free instance it also has to stay under
// the account-wide 100K/day D1 write budget, which is why the paid figure — the
// order of magnitude the backstop wants to be — is only used where the plan
// actually carries that budget. Above the budget the cap protects nothing: D1
// hard-fails the writes it was meant to ration.
// Free value 25_000; the effective number comes from plan-limits.ts.
// Paid value 250_000; the effective number comes from plan-limits.ts.
// Guest presence is one upsert row per device per day, so its own sub-cap is
// far below the shared one: it is the cheapest flow to lose (an admin stat)
// and the cheapest to flood (no account, no form).
// Free value 4_000; the effective number comes from plan-limits.ts.
// Per-credential ceiling on the guest write routes, counted on a counter keyed
// by the credential's contributor id. 3,000 logical rows is roughly 1,500
// answered questions (each answer is a stats upsert plus a respondent row) plus
// a presence report a day — far above any real student's day, and small enough
// that exhausting the shared backstop takes many distinct credentials, each of
// which costs a Turnstile solve to mint.
// Free value 3_000; the effective number comes from plan-limits.ts.

/** The shared unauthenticated-write backstop for this instance's plan. */
function unauthWriteDailyCap(): number {
  return planLimits().unauthWriteDailyCap;
}

/** Slice of the shared backstop that only signed-in callers may spend.
 *
 *  The backstop is one counter for every caller, so a guest flood could spend
 *  the last row of it and the next thing a signed-in student saw was a 429 on
 *  their own stats — a user-visible failure caused entirely by someone else.
 *  Holding a slice back does not raise the ceiling (the total stays the same),
 *  it only decides who meets it first: guests, who are the cheap surface to
 *  flood and the cheap surface to lose. */
const UNAUTH_WRITE_SESSION_RESERVE = 7_000;

/** The backstop as it applies to this caller: signed-in traffic sees the whole
 *  budget, everyone else sees it minus the reserve. */
export function unauthWriteDailyCapFor(signedIn: boolean): number {
  const cap = unauthWriteDailyCap();
  if (signedIn) return cap;
  return Math.max(0, cap - Math.min(UNAUTH_WRITE_SESSION_RESERVE, Math.floor(cap / 3)));
}

/** Daily counter name for one credential's own write budget. Prefixed so it can
 *  never collide with the named caps (`analytics`, `unauth`, …), which are
 *  looked up in the same table. */
function guestWriteCounter(aid: string): string {
  return `guest:${aid}`;
}

/** Minimum gap between `sessions.last_seen_at` heartbeats for one session.
 *  D1 bills the ROW written, not the query, so batching these would save
 *  nothing — only a longer interval does. See the heartbeat in `requireUser`
 *  for the full write-budget argument. */
const SESSION_BEAT_INTERVAL_MS = 5 * 60 * 1000;

// Contributor dedup: each (contributor, question) pair increments the
// aggregate counters exactly once, ever. Respondent rows are pruned after
// this window by the hourly cron.
const QBANK_STATS_RESPONDENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

let googleKeys: { expiresAt: number; keys: JsonWebKey[] } = { expiresAt: 0, keys: [] };

// ─── Env type ────────────────────────────────────────────────────────────────

interface Env {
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
  JWT_SECRET: string;
  /** The version the running bundle was built from, set at deploy time by
   *  the deploy script. Absent on an instance deployed before this existed,
   *  which reads as unknown rather than as an error. */
  BUILD_VERSION?: string;
  AUDIT_HMAC_KEY?: string;
  ALLOWED_ORIGIN: string;
  TURNSTILE_ENABLED?: string;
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
  /** R2 bucket name for live ops/storage queries (default "osler-content"). */
  CF_R2_BUCKET?: string;
  CLOUDFLARE_R2_BUCKET?: string;
  R2_BUCKET?: string;
  /** The cohort this request belongs to, set once at the top of fetch() by
   *  withCohort(). Absent only on the paths that never resolved one (the
   *  cron handler before it scopes an iteration, tests that build an env by
   *  hand), which read as the default cohort. Never set from a client. */
  COHORT?: string;
  /** The instance's default cohort — the one the bare host serves and the one
   *  whose storage keys carry no prefix. */
  COHORT_DEFAULT?: string;
}

// ── D1 shard routing ─────────────────────────────────────────────────────────
//
// The D1 free tier allows 500 MB of storage PER DATABASE, but the read/write
// row quotas (5M reads / 100K writes per day) are ACCOUNT-WIDE — splitting
// into multiple databases multiplies only the storage ceiling. That is still
// decisive: it isolates the tables most likely to fill up fastest from the
// tables users actually care about protecting, and both from the small-but-
// precious auth/content tables. Shard bindings are optional — every accessor
// falls back to the single primary DB, so a deployment without the extra
// databases behaves exactly as before.
//
// The sync pool is partitioned USER-BY-USER, not by table: every kind of a
// given user's progress_documents lives in exactly ONE shard, so a
// per-user read/write is a single-database operation. Ownership is recorded
// on the user row itself (users.sync_shard, core DB) — which every
// authenticated request already loads — and new users are assigned
// deterministically by hash of their id. Six shards × 500 MB free-tier
// ceiling ≈ 2.5 GB of usable sync storage.

/** Number of sync shard databases in the pool. */
const SYNC_SHARD_COUNT = 6;

/** The sync shard bindings actually present in this deployment. */
function boundSyncDbs(env: Env): D1Database[] {
  return [env.DB_SYNC_1, env.DB_SYNC_2, env.DB_SYNC_3, env.DB_SYNC_4, env.DB_SYNC_5, env.DB_SYNC_6]
    .filter((db): db is D1Database => !!db);
}

/** Every sync shard a whole-pool scan must cover (single DB when unsharded). */
function allSyncDbs(env: Env): D1Database[] {
  const bound = boundSyncDbs(env);
  return bound.length ? bound : [env.DB];
}

/** The sync shard database that owns `shard`'s users. Out-of-range or
 *  partial bindings fold into the bound pool rather than failing. */
function syncDb(env: Env, shard: number): D1Database {
  const bound = boundSyncDbs(env);
  if (bound.length === 0) return env.DB;
  const n = Number.isInteger(shard) && shard >= 1 ? shard : 1;
  return bound[(n - 1) % bound.length];
}

/** The shard number recorded on a user row, normalized for pre-backfill
 *  rows (sync_shard is NULL until `npm run db:shard` assigns it). */
function userSyncShard(user: { sync_shard?: number | null }): number {
  const n = Number(user?.sync_shard);
  return Number.isInteger(n) && n >= 1 && n <= SYNC_SHARD_COUNT ? n : 1;
}

/** Deterministic user→shard assignment (djb2 over the user id). MUST stay
 *  in sync with the copy in scripts/shard-d1.mjs — both decide where a
 *  user's rows live. */
function syncShardForUserId(id: string): number {
  let h = 5381;
  for (let i = 0; i < id.length; i++) h = ((h * 33) ^ id.charCodeAt(i)) >>> 0;
  return (h % SYNC_SHARD_COUNT) + 1;
}

/** Telemetry shard: analytics_events, question_choice_* + their daily
 *  write-cap counters (counters are bumped in the same batch as the
 *  telemetry rows they guard, so they must share its database). */
function telemetryDb(env: Env): D1Database {
  return env.DB_TELEMETRY ?? env.DB;
}

/** Free-tier storage ceiling per D1 database. */
const D1_FREE_TIER_DB_BYTES = 500 * 1024 * 1024;

/** Number of D1 databases this deployment binds (1 unsharded, up to 9
 *  fully sharded: core + exams + 6 sync + telemetry). Only the STORAGE
 *  quota scales with this. */
function d1ShardCount(env: Env): number {
  return 1 + (env.EXAMS_DB ? 1 : 0) + boundSyncDbs(env).length + (env.DB_TELEMETRY ? 1 : 0);
}

// ── Shard schema bootstrap ───────────────────────────────────────────────────
//
// A shard binding pointed at a database without its schema (bindings added
// before migrations ran, a recreated database, a restored backup, or plain
// local dev) would turn every sync/telemetry query into a 500. The worker
// therefore bootstraps its own shard schemas: the statements below are
// byte-identical to migrations-sync/ + migrations-telemetry/ (keep both in
// sync), idempotent with them, and run at most once per isolate per shard.
// Migrations remain the source of truth (`npm run db:migrate:shards`) — the
// bootstrap only guarantees the worker never hard-fails on an empty shard.

const SHARD_SCHEMA_SQL: Record<"sync" | "telemetry", string[]> = {
  sync: [
    `CREATE TABLE IF NOT EXISTS progress_documents (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  compressed INTEGER NOT NULL DEFAULT 0,
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
)`,
    `CREATE TABLE IF NOT EXISTS sync_document_snapshots (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
) WITHOUT ROWID`,
  ],
  telemetry: [
    `CREATE TABLE IF NOT EXISTS analytics_events (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL,
  event_type   TEXT NOT NULL CHECK (event_type IN (
    'page_view', 'web_vital', 'js_error', 'api_call', 'route_change', 'ping'
  )),
  path         TEXT,
  metric_name  TEXT,
  value        REAL,
  detail       TEXT,
  browser      TEXT,
  device       TEXT,
  connection   TEXT,
  created_at   INTEGER NOT NULL
)`,
    // D1 bills INDEX MAINTENANCE as rows written, so every secondary index on
    // the highest-insert table costs ~1 billed row per event forever. The
    // two indexes below are the only ones any query actually uses (every
    // panel filters by a time window, most by event type first). The former
    // session / path / (event_type, metric_name) indexes are no longer
    // created here; dropping the ones that still exist on the live table is
    // `npm run drop:analytics-indexes`, a measured operator step — Cloudflare
    // documents DDL write cost as "may contribute a mix of read and write
    // rows", so a bootstrap or migration would spend it blind on whatever day
    // a deploy runs. 2026-10-30 quota audit: those three indexes tripled the
    // account's analytics write bill while no panel needed them (metric_name
    // and path filter inside small typed windows; session_id is only ever
    // COUNT(DISTINCT)-ed over a time window, which the created_at index
    // serves).
    "CREATE INDEX IF NOT EXISTS analytics_events_type_time ON analytics_events(event_type, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS analytics_events_time      ON analytics_events(created_at DESC)",
    // Presence heartbeats live in a compact two-column table instead of
    // becoming analytics_events rows: 1 billed write per ping instead of
    // ~4, a couple hundred live rows for the "visitors now" count, and no
    // extra index maintenance (WITHOUT ROWID + text PK only). Rows are cron
    // pruned after 24h, so the table never grows past one row per
    // tab-session seen that day.
    `CREATE TABLE IF NOT EXISTS analytics_presence (
  session_id TEXT PRIMARY KEY,
  last_seen  INTEGER NOT NULL
) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS question_choice_stats (
  uid           TEXT NOT NULL,
  qid           TEXT NOT NULL,
  choice        INTEGER NOT NULL,
  options_count INTEGER NOT NULL DEFAULT 0,
  count         INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (uid, qid, choice)
)`,
    "CREATE INDEX IF NOT EXISTS question_choice_stats_updated ON question_choice_stats(updated_at)",
    `CREATE TABLE IF NOT EXISTS question_choice_respondents (
  aid        TEXT NOT NULL,
  uid        TEXT NOT NULL,
  qid        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (aid, uid, qid)
)`,
    "CREATE INDEX IF NOT EXISTS question_choice_respondents_created ON question_choice_respondents(created_at)",
    `CREATE TABLE IF NOT EXISTS daily_counters (
  name TEXT NOT NULL,
  day  TEXT NOT NULL,
  n    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (name, day)
)`,
    // Permanent daily rollup of the raw event stream: the cron finalizes
    // closed UTC days into it (earliest ~01:00 after the day ends - ingest
    // clamps client timestamps to the last hour), and raw events prune after
    // 30 days - the rollup is what keeps all-time aggregate statistics alive
    // after the raw rows are gone.
    `CREATE TABLE IF NOT EXISTS analytics_daily (
  day        TEXT NOT NULL,
  event_type TEXT NOT NULL,
  events     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event_type)
)`,
    // One row per UTC day: the day's COUNT(DISTINCT session_id), finalized by
    // the same cron window as analytics_daily. Lets the admin overview total
    // range sessions over ~30 rollup rows instead of a COUNT(DISTINCT) scan
    // of raw events (previously ~100K rows read per 30d call). Days predating
    // this table stay at 0 - meaningfully-priced ranges start when it did.
    `CREATE TABLE IF NOT EXISTS analytics_day_stats (
  day      TEXT NOT NULL PRIMARY KEY,
  sessions INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID`,
    // Rollup progress marker: every day <= last_day is fully reflected in
    // analytics_daily and is never rescanned by the cron.
    `CREATE TABLE IF NOT EXISTS analytics_rollup_state (
  id       INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  last_day TEXT NOT NULL
)`,
    // Precomputed student-facing choice stats. The 12h cron refreshes each
    // pack's JSON blob from question_choice_stats; students read ONLY this
    // table instead of aggregating raw counters on every request.
    `CREATE TABLE IF NOT EXISTS question_choice_stats_cache (
  uid                TEXT NOT NULL PRIMARY KEY,
  stats              TEXT NOT NULL,
  percentages        TEXT NOT NULL,
  computed_at        INTEGER NOT NULL,
  source_max_updated INTEGER NOT NULL,
  min_sample         INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID`,
    // Per-item question quality, derived from finished study sessions (see
    // migrations-telemetry/0008). WITHOUT ROWID + a composite primary key is
    // the only index the panels need, so a counter update bills ONE row
    // written instead of the ~4 a rowid table with two indexes carries.
    `CREATE TABLE IF NOT EXISTS question_item_stats (
  pack_uid       TEXT NOT NULL,
  item_id        TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  correct        INTEGER NOT NULL DEFAULT 0,
  wrong          INTEGER NOT NULL DEFAULT 0,
  skipped        INTEGER NOT NULL DEFAULT 0,
  ms_sum         INTEGER NOT NULL DEFAULT 0,
  ms_count       INTEGER NOT NULL DEFAULT 0,
  flag_count     INTEGER NOT NULL DEFAULT 0,
  revealed_count INTEGER NOT NULL DEFAULT 0,
  options_json   TEXT NOT NULL DEFAULT '[]',
  time_json      TEXT NOT NULL DEFAULT '[]',
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (pack_uid, item_id)
) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS question_item_sources (
  user_id    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  pack_uid   TEXT NOT NULL DEFAULT '',
  items      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, session_id)
) WITHOUT ROWID`,
    "CREATE INDEX IF NOT EXISTS question_item_sources_created ON question_item_sources(created_at)",
    `CREATE TABLE IF NOT EXISTS analytics_job_state (
  name       TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
) WITHOUT ROWID`,
  ],
};

const SHARD_SCHEMA_MIGRATIONS: Record<"sync" | "telemetry", string[]> = {
  // Best-effort ALTERs that bring shard tables created by the CREATE block
  // (or by an older worker build) up to the current shape. SQLite has no
  // `ADD COLUMN IF NOT EXISTS`, so these are run OUTSIDE the main batch with
  // failures swallowed - a "duplicate column" error means the migration
  // already applied (migrations remain the source of truth); any other
  // failure surfaces on the real query. Keep byte-identical with
  // migrations-sync/ + migrations/.
  //
  // The telemetry DROP INDEX statements for the three unserved analytics_events
  // indexes are deliberately NOT here: Cloudflare documents DDL as "may
  // contribute a mix of read and write rows" and does not say how many, so a
  // bootstrap that ran them on a 200K-row table would spend an unknown slice of
  // the account's 100K/day write budget on a deploy. They ship as
  // `npm run drop:analytics-indexes` instead — one statement at a time, with
  // D1's reported rows_written printed after each, so the operator sees the
  // bill before paying the rest.
  sync: ["ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0"],
  telemetry: [],
};

const shardSchemaReady: Partial<Record<string, Promise<void>>> = {};

/** Idempotently create the shard's tables if missing (once per isolate).
 *  Sync bootstrap applies per pool shard (`index`); telemetry is a single
 *  database. Rejects only when the database itself is unreachable — a
 *  missing schema heals here, a dead binding still fails loudly on the
 *  real query. */
function ensureShardSchema(env: Env, kind: "sync" | "telemetry", index = 1): Promise<void> {
  const key = `${kind}:${index}`;
  const cached = shardSchemaReady[key];
  if (cached) return cached;
  const db = kind === "sync" ? syncDb(env, index) : telemetryDb(env);
  const alters = SHARD_SCHEMA_MIGRATIONS[kind].map((sql) =>
    db.prepare(sql).run().catch(() => undefined),
  );
  const run = Promise.all([db.batch(SHARD_SCHEMA_SQL[kind].map((sql) => db.prepare(sql))), ...alters]).then(() => undefined);
  shardSchemaReady[key] = run;
  // A failed bootstrap is never cached — the next request retries, so a
  // transient D1 blip can't wedge the isolate until recycle.
  run.catch(() => { delete shardSchemaReady[key]; });
  return run;
}

function isManagedOnly(env: Env): boolean {
  return env.CONTENT_ONLY_MANAGED === "true" || env.CONTENT_ONLY_MANAGED === "1" || env.CONTENT_ONLY_MANAGED === true;
}

interface UserRow {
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
  /** Which sync shard owns this user's progress_documents (1-based).
   *  NULL until `npm run db:shard` assigns it — treated as shard 1. */
  sync_shard?: number | null;
}

interface SessionRow {
  sessionId: string;
  user: UserRow;
}
type Session = SessionRow;

interface Logger {
  info: (msg: string, extra?: Record<string, unknown>) => void;
  warn: (msg: string, extra?: Record<string, unknown>) => void;
  error: (msg: string, extra?: Record<string, unknown>) => void;
  requestId: string;
  /** Monotonic-ish ms stamp taken when the request entered `fetch`. Carried on
   *  the logger so any response helper can report how long the WORKER spent,
   *  independently of how long the client waited to receive it. */
  startedAt: number;
}

// ─── Utility ─────────────────────────────────────────────────────────────────

const now = () => Date.now();
const id = () => crypto.randomUUID();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = new Uint8Array(bytes);
  let str = "";
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    str += String.fromCharCode.apply(null, [...arr.subarray(i, i + chunk)]);
  }
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function unb64url(value: string): Uint8Array {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4));
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}

async function sha256(value: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function hmac(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

/** Constant-time string comparison (used for HMAC signatures). */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

async function passwordHash(password: string, salt?: string) {
  const s = salt || b64url(crypto.getRandomValues(new Uint8Array(16)));
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64url(s), iterations: PASSWORD_ITERATIONS }, key, 256);
  return { salt: s, hash: b64url(bits) };
}

async function passwordMatches(password: string, salt: string, expected: string): Promise<boolean> {
  const actual = (await passwordHash(password, salt)).hash;
  if (actual.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < actual.length; i += 1) mismatch |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return mismatch === 0;
}

// Uniform timing for login of unknown accounts. The real path runs a ~100ms
// PBKDF2 derive before answering; without this, a missing-username attempt
// returns instantly and leaks whether an account exists over a network link.
// We burn the same derive against a fixed dummy credential so both paths cost
// the same wall-clock time. The dummy entry is lazily derived once.
let dummyPasswordCredentials: { hash: string; salt: string } | null = null;
async function verifyDummyPassword(password: string): Promise<void> {
  if (!dummyPasswordCredentials) dummyPasswordCredentials = await passwordHash("verify-dummy-password");
  await passwordMatches(password, dummyPasswordCredentials.salt, dummyPasswordCredentials.hash);
}

// ─── Field-level encryption (AEAD AES-256-GCM) ───────────────────────────────

async function deriveFieldKey(rawKey: string, salt: Uint8Array): Promise<CryptoKey> {
  const keyBytes = unb64url(rawKey);
  if (keyBytes.length < 32) throw new Error("GEMINI_ENCRYPTION_KEY must be at least 32 bytes (base64url)");
  const baseKey = await crypto.subtle.importKey("raw", keyBytes.slice(0, 32), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("osler-field-encryption-v1") },
    baseKey, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
  );
}

export async function encryptField(plaintext: string, encryptionKey?: string): Promise<string> {
  if (!encryptionKey) throw new Error("GEMINI_ENCRYPTION_KEY is required to encrypt sensitive fields");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveFieldKey(encryptionKey, salt);
  const encoded = encoder.encode(plaintext);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  const combined = new Uint8Array(1 + salt.length + iv.length + ciphertext.byteLength);
  combined[0] = 1;
  combined.set(salt, 1);
  combined.set(iv, 1 + salt.length);
  combined.set(new Uint8Array(ciphertext), 1 + salt.length + iv.length);
  return b64url(combined);
}

async function decryptField(data: string | null | undefined, encryptionKey?: string): Promise<string | null> {
  if (!encryptionKey) return data ?? null;
  if (!data || typeof data !== "string") return data ?? null;
  let raw: Uint8Array;
  try { raw = unb64url(data); } catch { return data; }
  if (raw.length < 1 + 16 + 12 + 1) return data;
  const version = raw[0];
  if (version !== 1) return data;
  const salt = raw.slice(1, 1 + 16);
  const iv = raw.slice(1 + 16, 1 + 16 + 12);
  const ciphertext = raw.slice(1 + 16 + 12);
  const key = await deriveFieldKey(encryptionKey, salt);
  try {
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return decoder.decode(decrypted);
  } catch {
    return null;
  }
}

/** Read a request body as text, transparently decompressing gzip bodies
 *  (sent by the sync client when the payload is large enough to be worth it).
 *  `maxTextBytes` bounds the DECOMPRESSED size. */
export async function requestBodyText(request: Request, maxTextBytes: number): Promise<string> {
  const encoding = request.headers.get("content-encoding") ?? "";
  // Reject oversized bodies on Content-Length BEFORE buffering, so a huge
  // plain request never gets read into memory just to be thrown away. gzip is
  // non-expanding (compressed ≤ decompressed), so the same bound holds.
  const declaredLength = Number(request.headers.get("content-length") || "0");
  if (declaredLength > maxTextBytes) throw new Error("Request body is too large");
  if (encoding.includes("gzip")) {
    // Stream rather than buffer: a chunked upload has no content-length to test
    // up front, and request.arrayBuffer() would pull the whole compressed body
    // into isolate memory before the size check could reject it.
    if (!request.body) return "";
    return await gunzipBytesBounded(request.body, maxTextBytes);
  }
  const body = request.body;
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > maxTextBytes) {
        try { await reader.cancel(); } catch {}
        throw new Error("Request body is too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

async function readJson(request: Request): Promise<any> {
  return readJsonBody(request, 1_000_000);
}
/**
 * Body reader for user-facing routes, which returns null instead of throwing.
 *
 * readJson throws on a malformed body, and a route that lets that escape
 * reaches the top-level catch and answers 500. The user then sees "our servers
 * hiccuped" for what is purely a bad request — one that will fail identically
 * on every retry, which is the worst possible advice to give someone. Used by
 * the auth, account, guest and ticket routes (see audit:body-readers).
 *
 * Callers answer 400. The Google CALLBACK is deliberately not routed through
 * here: it is a browser navigation, so it cannot return a status body and
 * redirects to a failure page instead.
 */
async function readBodyOrNull(request: Request): Promise<any | null> {
  try {
    return await readJson(request);
  } catch {
    return null;
  }
}

/** Like readJson but with an explicit decompressed-size cap. Used by the sync
 *  PUT where gzip'd progress snapshots can legitimately exceed 1MB raw. */
async function readJsonBody(request: Request, maxBytes: number): Promise<any> {
  const text = await requestBodyText(request, maxBytes);
  try { return safeParseJSON(text, 32); } catch { throw new Error("Invalid JSON body"); }
}

/** Like readJson but for large payloads — used by the file-upload endpoint
 *  where base64-encoded binary assets (PDFs, images, audio) routinely exceed
 *  the 1 MB default cap. Bounded by `maxBytes` so the Worker never buffers
 *  unbounded input. */
async function readJsonLarge(request: Request, maxBytes = 30_000_000): Promise<any> {
  const text = await requestBodyText(request, maxBytes);
  try { return safeParseJSON(text, 32); } catch { throw new Error("Invalid JSON body"); }
}

function jsonDepth(text: string): number {
  let depth = 0, max = 0, inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
      if (depth > max) max = depth;
    } else if (ch === '}' || ch === ']') {
      depth--;
    }
  }
  return max;
}

function safeParseJSON(text: string, maxDepth = 32): any {
  if (jsonDepth(text) > maxDepth) throw new Error("JSON is too deeply nested");
  return JSON.parse(text);
}

// ─── Q3: Validation framework ────────────────────────────────────────────────

const s = {
  string: (v: unknown, opts?: { min?: number; max?: number }): v is string =>
    typeof v === "string" && (opts?.min === undefined || v.length >= opts.min) && (opts?.max === undefined || v.length <= opts.max),
  number: (v: unknown, opts?: { min?: number; max?: number }): v is number =>
    typeof v === "number" && !isNaN(v) && (opts?.min === undefined || v >= opts.min) && (opts?.max === undefined || v <= opts.max),
  email: (v: unknown): v is string =>
    typeof v === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 254,
  oneOf: <T>(v: unknown, values: readonly T[]): v is T => values.includes(v as T),
  boolean: (v: unknown): v is boolean => typeof v === "boolean",
};

interface ValidationRule {
  field: string;
  type: "string" | "number" | "email" | "boolean";
  required?: boolean;
  min?: number;
  max?: number;
  oneOf?: readonly unknown[];
}

function validate(body: Record<string, unknown> | null | undefined, rules: ValidationRule[]): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!body || typeof body !== "object") return { valid: false, errors: ["Body must be a JSON object"] };
  for (const rule of rules) {
    const value = body[rule.field];
    if (value === undefined || value === null) {
      if (rule.required) errors.push(`${rule.field}: required`);
      continue;
    }
    if (rule.oneOf) {
      if (!s.oneOf(value, rule.oneOf)) errors.push(`${rule.field}: must be one of [${rule.oneOf.join(", ")}]`);
    } else if (rule.type === "email") {
      if (!s.email(value)) errors.push(`${rule.field}: invalid email`);
    } else if (rule.type === "string") {
      if (!s.string(value, { min: rule.min, max: rule.max })) errors.push(`${rule.field}: invalid string${rule.min !== undefined ? ` (min ${rule.min})` : ""}${rule.max !== undefined ? ` (max ${rule.max})` : ""}`);
    } else if (rule.type === "number") {
      if (!s.number(value, { min: rule.min, max: rule.max })) errors.push(`${rule.field}: invalid number${rule.min !== undefined ? ` (min ${rule.min})` : ""}${rule.max !== undefined ? ` (max ${rule.max})` : ""}`);
    } else if (rule.type === "boolean") {
      if (!s.boolean(value)) errors.push(`${rule.field}: must be a boolean`);
    }
  }
  return { valid: errors.length === 0, errors };
}

// ─── Q4: Structured logging ──────────────────────────────────────────────────

function createLogger(_request?: Request, _ctx?: ExecutionContext): Logger {
  const requestId = crypto.randomUUID().slice(0, 8);
  const logFn = (level: string, msg: string, extra: Record<string, unknown> = {}) => {
    console.log(JSON.stringify({ level, msg, requestId, ...extra, timestamp: Date.now() }));
  };
  return {
    info: (msg, extra) => logFn("info", msg, extra),
    warn: (msg, extra) => logFn("warn", msg, extra),
    error: (msg, extra) => logFn("error", msg, extra),
    requestId,
    startedAt: Date.now(),
  };
}

/**
 * Stamp the Worker's own service time onto a response as `Server-Timing`.
 *
 * The client's own `performance.now()` around `fetch` cannot be trusted on a
 * phone: a backgrounded tab freezes timers, so a request that took 300ms
 * reports 180,000ms when the page is finally restored. That artifact is why
 * every endpoint on the live instance shows a p95 10-100x its p50, and why the
 * API-performance dashboard is unusable for finding real regressions. The
 * server's number has no such failure mode — it is what the dashboard should
 * chart, with the client number kept alongside it as the transport half.
 *
 * Re-wraps rather than mutates: `Response.headers` is immutable, and the body
 * is passed through as a stream so nothing is buffered.
 *
 * `origin`, when given, rewrites `access-control-allow-origin` to the current
 * request's origin. Edge-cache HITs are keyed on URL alone, so a cached entry
 * still carries the ACAO of whichever origin populated it — with a single
 * ALLOWED_ORIGIN that is always the same value, but rebuilding it keeps a
 * dev-origin (localhost) request from serving — or receiving — another
 * origin's header, and keeps a future multi-origin setup correct.
 */
function stampServerTiming(res: Response, startedAt: number | undefined, cacheStatus?: string, origin?: string): Response {
  if (!startedAt && !origin) return res;
  const headers = new Headers(res.headers);
  if (startedAt) headers.set("server-timing", `app;dur=${Date.now() - startedAt}`);
  if (cacheStatus) headers.set("x-osler-cache", cacheStatus);
  if (origin) headers.set("access-control-allow-origin", origin);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
// ─── Response helpers ────────────────────────────────────────────────────────

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  "strict-transport-security": "max-age=31536000; includeSubDomains; preload",
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

/**
 * NOTE on the fourth argument: every call site passes the request's `Logger`,
 * not a plain options bag. That works because `Logger` carries exactly the two
 * fields read here — `requestId` and `startedAt` — so Server-Timing is stamped
 * on every json() response with no per-route wiring. Do not "clean up" a call
 * site by dropping the logger: the response would silently lose both headers.
 */
function json(body: unknown, status = 200, origin = "", options: { cacheControl?: string; csp?: string; requestId?: string; startedAt?: number; retryAfterSec?: number } = {}): Response {
  const headers: Record<string, string> = responseHeaders(origin, options);
  if (options.csp) headers["content-security-policy"] = options.csp;
  return stampServerTiming(
    new Response(JSON.stringify(body), { status, headers }),
    options.startedAt,
  );
}

function responseHeaders(origin: string, options: { cacheControl?: string; requestId?: string; retryAfterSec?: number } = {}): Record<string, string> {
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "cache-control": options.cacheControl ?? "no-store",
    ...cors(origin),
  };
  if (options.requestId) headers["x-request-id"] = options.requestId;
  // Lets well-behaved clients back off with jitter instead of hammering a
  // hot bucket for the rest of the window (exam-herd 429 storms).
  if (options.retryAfterSec != null) headers["retry-after"] = String(Math.max(1, Math.floor(options.retryAfterSec)));
  return headers;
}

// Sync responses are the app's largest payloads (a full reconcile runs to
// megabytes of JSON), so compressing them is tempting. Don't: the Workers
// runtime treats a response carrying `content-encoding` as *unencoded input*
// and gzips it again on the way out, so the client's single decode leaves raw
// gzip bytes behind and JSON.parse fails on every pull. The runtime already
// negotiates brotli/gzip from the client's `accept-encoding` and compresses
// these responses itself, so `json()` is the whole implementation.

function cors(origin: string): Record<string, string> {
  // Derive the per-kind OCC headers from SYNC_KINDS + RETIRED_SYNC_KINDS so a
  // newly added sync kind can never break the CORS preflight again (incident:
  // the hardcoded list missed x-sync-since-videos and every sync PUT carrying
  // it died at preflight, taking the whole sync cycle down with it).
  const allowHeaders = [
    "authorization",
    "content-type",
    "content-encoding",
    "if-none-match",
    "if-unmodified-since",
    "x-osler-realtime-conn",
    // The guest content credential rides as a request header on every
    // cross-origin content fetch (src/lib/osler/guest-credential.ts), and a
    // custom header always triggers a preflight. Missing from this list, the
    // browser refuses the request before it is sent: announcements and
    // notification settings stop working for everyone, and guest presence,
    // analytics and qbank stats silently never arrive. Nothing in the vitest
    // suite can see that, because no test runs a preflight.
    "x-osler-guest",
    "x-support-token",
    ...[...SYNC_KINDS, ...RETIRED_SYNC_KINDS].map((kind) => `x-sync-since-${kind}`),
  ].join(", ");
  return {
    // An empty allow-origin would be a *malformed* header — the browser
    // treats it as absent (it is), but strict tooling flags it and the 403
    // path below is precisely where origin is "". Omit instead of emitting.
    ...(origin ? { "access-control-allow-origin": origin } : {}),
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": allowHeaders,
    "access-control-expose-headers": "x-request-id, content-encoding, content-type, etag, server-timing, x-osler-cache, retry-after",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

// ─── Q5: CORS hardening ──────────────────────────────────────────────────────

/**
 * The origins a request may come from.
 *
 * Normally the deployment's configured set: its primary origin plus any cohort
 * hosts. Before the cached config read has landed in this isolate — and after a
 * failed one — the set is the primary origin alone, which is exactly the
 * single-origin behaviour every instance has had, so no request takes a
 * different branch while the config is still loading.
 */
function requestOrigins(env: Env): Set<string> {
  const allowed = allowedOrigins();
  if (allowed.size) return allowed;
  return allowedOriginSet(env.ALLOWED_ORIGIN, []);
}

function requestOrigin(request: Request, env: Env): string {
  // One rule for every origin check in this file: exact membership of the
  // deployment's own set, no Origin keeps the primary origin, anything else is
  // refused. See admittedOrigin in tenant.ts.
  return admittedOrigin(request.headers.get("origin"), requestOrigins(env), env.ALLOWED_ORIGIN || "");
}

/**
 * A public origin served over plain http is a misconfiguration: the session
 * bearer and the refresh token ride on every request. Refuse to serve until the
 * operator sets an https ALLOWED_ORIGIN. localhost is exempt so `wrangler dev`
 * keeps working.
 */
function originConfigError(env: Env, request: Request): string | null {
  const allowed = (env.ALLOWED_ORIGIN || "").trim();
  if (!allowed) return "ALLOWED_ORIGIN is not set";
  let parsed: URL;
  try { parsed = new URL(allowed); } catch { return "ALLOWED_ORIGIN is not a valid URL"; }
  const host = parsed.hostname;
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host.endsWith(".localhost");
  if (parsed.protocol !== "https:" && !local) return "ALLOWED_ORIGIN must use https for a public host";
  const requestHost = new URL(request.url).hostname;
  const loopbackRequest = requestHost === "localhost" || requestHost === "127.0.0.1" || requestHost === "::1" || requestHost === "[::1]" || requestHost.endsWith(".localhost");
  if (!env.GEMINI_ENCRYPTION_KEY && !loopbackRequest) return "GEMINI_ENCRYPTION_KEY is required outside local development";
  if (env.GEMINI_ENCRYPTION_KEY) {
    try {
      if (unb64url(env.GEMINI_ENCRYPTION_KEY).length < 32) return "GEMINI_ENCRYPTION_KEY must decode to at least 32 bytes";
    } catch {
      return "GEMINI_ENCRYPTION_KEY must be valid base64url";
    }
  }
  return null;
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP")
    || request.headers.get("X-Real-IP")
    || request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim()
    || "0.0.0.0";
}

// ─── Rate limiting ───────────────────────────────────────────────────────────

/** Page size for the admin list endpoints (users, tickets, audit).
 *  Client-selectable via Admin Settings -> Behavior; clamped so a bad or
 *  hostile `limit` can't turn one request into a full-table scan.
 *
 *  Delegates the parse/floor/cap to `clampInt` (r2-keys.ts), which is the one
 *  clamp the worker uses. The one thing it keeps for itself: `0` and negatives
 *  fall back to the default rather than clamping to a single row — for a page
 *  size, asking for none is a mistake, not an intent. */
const ADMIN_PAGE_LIMIT_MAX = 100;
function clampPageSize(raw: string | null, fallback: number): number {
  const n = Number(String(raw ?? "").trim());
  if (!Number.isFinite(n) || n < 1) return fallback;
  return clampInt(n, fallback, ADMIN_PAGE_LIMIT_MAX);
}

/**
 * Which rate-limit bucket an admin request spends.
 *
 * Bulk routes are inherently many requests — an auto-looper re-invokes a
 * budget-bounded run until it reports complete, which is 200+ calls for a large
 * folder on a Workers Free plan. Sharing the interactive `admin` bucket meant a
 * long import ate the operator's own budget and their clicks and page loads
 * started 429ing while a background job ran.
 *
 * Exported and pure so it can be pinned by a test: a regex typo here would
 * silently put every bulk loop back on the interactive budget, which is the
 * exact regression the split exists to prevent, and nothing else would notice.
 */
export function adminRateBucket(path: string): "admin" | "admin:bulk" {
  return /^\/v1\/admin\/content\/(adopt-folder|backfill|copy-prefix|gc-orphans|discard-staged|regenerate-manifest|verify-prefix|r2-delete-prefix|upload-multipart|publish-staged|r2-rename-prefix)(\/|$|\?)/.test(path) ||
    // NOT \b: a hyphen is a non-word character, so `/^\/v1\/mcp\b/` also matches
    // `/v1/mcp-authorize` — the interactive OAuth page — and charged it to the
    // bulk bucket.
    /^\/v1\/mcp(\/|$|\?)/.test(path)
    ? "admin:bulk"
    : "admin";
}

/** Buckets whose ceiling is a security number, not a capacity one: brute-force
 *  resistance for login and registration, bot-check and credential mints, and
 *  the exam hall's per-user budget. A bigger Cloudflare plan does not make
 *  guessing cheaper or make one student's exam traffic safer to allow, so the
 *  plan multiplier leaves these exactly where they are. */
export const PLAN_FIXED_BUCKETS = new Set<RateLimitBucket>([
  "auth:login",
  "auth:register",
  "access:request",
  "auth:reset",
  "auth:code:request",
  "auth:code",
  "auth:google:start",
  "auth:google:consume",
  "auth:refresh",
  "guest",
  "guest:token",
  "media:token",
  "exam_user",
  // AI ceilings stop a loop; they are not capacity, so a paid plan must not
  // widen them. The daily token allowance is the capacity knob.
  "ai:chat",
  "ai:chat:ip",
  "ai:key",
]);

/** The ceiling for one bucket on this instance's plan. */
function bucketCap(bucket: RateLimitBucket): number {
  const base = RATE_LIMIT_MAX[bucket];
  if (PLAN_FIXED_BUCKETS.has(bucket)) return base;
  return base * planLimits().rateMultiplier;
}

function rateLimit(ip: string, bucket: RateLimitBucket): boolean {
  const ipKey = `ip:global:${ip}`;
  const bucketKey = `${bucket}:${ip}`;
  const t = now();
  let ipEntry = RATE_LIMIT_BUCKETS.get(ipKey);
  if (!ipEntry || ipEntry.expiresAt < t) ipEntry = { count: 0, expiresAt: t + RATE_LIMIT_WINDOW_MS };
  // The plan multiplier widens the CAPACITY buckets on a paid instance: those
  // ceilings exist to protect a free account's invocation and row budgets, and
  // a paid instance carries more of both. It never narrows anything, so a wrong
  // flag reading as free is the only failure mode, and that one is safe.
  const planMultiplier = planLimits().rateMultiplier;
  ipEntry.count += 1;
  RATE_LIMIT_BUCKETS.set(ipKey, ipEntry);
  if (ipEntry.count > RATE_LIMIT_MAX["ip:global"] * planMultiplier) return false;
  let entry = RATE_LIMIT_BUCKETS.get(bucketKey);
  if (!entry || entry.expiresAt < t) entry = { count: 0, expiresAt: t + RATE_LIMIT_WINDOW_MS };
  entry.count += 1;
  RATE_LIMIT_BUCKETS.set(bucketKey, entry);
  if (RATE_LIMIT_BUCKETS.size > RATE_LIMIT_MAX_ENTRIES) pruneRateLimitBuckets(t);
  return entry.count <= bucketCap(bucket);
}

/** Per-USER rate limit for authenticated routes. Same window/prune as
 *  rateLimit, but keyed on the user id so a NAT-shared exam hall can't
 *  starve itself: one student's burst never consumes another's budget.
 *  The caller should still apply a loose per-IP check for abuse. */
function rateLimitUser(userId: string, bucket: RateLimitBucket): boolean {
  const key = `user:${bucket}:${userId}`;
  const t = now();
  let entry = RATE_LIMIT_BUCKETS.get(key);
  if (!entry || entry.expiresAt < t) entry = { count: 0, expiresAt: t + RATE_LIMIT_WINDOW_MS };
  entry.count += 1;
  RATE_LIMIT_BUCKETS.set(key, entry);
  if (RATE_LIMIT_BUCKETS.size > RATE_LIMIT_MAX_ENTRIES) pruneRateLimitBuckets(t);
  return entry.count <= bucketCap(bucket);
}

/** Entry ceiling for the in-memory rate-limit table, plus the cheap bounded
 * sweep that keeps it there. (The original sweep sorted the ENTIRE map —
 * O(n log n) — on every request once the table grew past its ceiling, which
 * serialized requests under exactly the burst it was meant to smooth over;
 * it now deletes already-expired buckets in a linear scan with no allocation,
 * falling back to evicting oldest-inserted keys since Map preserves insertion
 * order.)
 *
 * Sized for the shared-NAT target, not for one user. Every authenticated
 * request mints up to THREE entries for one person (ip:global, the route
 * bucket, and a per-user bucket), so a 200-student room behind a single
 * egress IP generates ~600 live entries from the IP and route buckets alone,
 * plus per-user keys. At the old 2000 the table crossed its ceiling on
 * essentially every burst, and the oldest-first fallback then deleted windows
 * that were still INSIDE their 60s, which silently disables rate limiting
 * precisely when a burst is happening. 20000 entries costs a few MB at worst
 * and lets a large cohort's windows expire on their own terms. */
const RATE_LIMIT_MAX_ENTRIES = 20_000;

function pruneRateLimitBuckets(t: number): void {
  if (RATE_LIMIT_BUCKETS.size <= RATE_LIMIT_MAX_ENTRIES) return;
  let removed = 0;
  for (const [key, entry] of RATE_LIMIT_BUCKETS) {
    if (entry.expiresAt < t) {
      RATE_LIMIT_BUCKETS.delete(key);
      removed += 1;
      if (removed >= 2000) break;
    }
  }
  if (RATE_LIMIT_BUCKETS.size > RATE_LIMIT_MAX_ENTRIES) {
    let i = 0;
    for (const key of RATE_LIMIT_BUCKETS.keys()) {
      if (i >= 2000) break;
      RATE_LIMIT_BUCKETS.delete(key);
      i += 1;
    }
  }
}

// ─── Distributed login lockout (D1-backed) ──────────────────────────────────
//
// The per-IP in-memory rate limiter is per-isolate, so it can't stop
// distributed credential stuffing. Login failures are counted per
// identifier+IP in D1 (shared across all isolates); after MAX_LOGIN_FAILURES
// consecutive failures the pair is locked for LOGIN_LOCKOUT_MS even if every
// subsequent password guess is correct. A successful login clears the count.
// When a lockout EXPIRES the failure window resets: the next failure starts a
// fresh count instead of re-locking immediately (failures never decay on
// their own, so without the reset the pair would stay 1-failure-from-locked
// forever).

const MAX_LOGIN_FAILURES = 8;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

async function loginLockoutCheck(env: Env, identifier: string, ip: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT locked_until FROM login_failures WHERE identifier = ? AND ip = ?")
    .bind(identifier.toLowerCase(), ip).first<{ locked_until: number | null }>();
  return !row?.locked_until || row.locked_until <= now();
}

async function loginFailureRecord(env: Env, identifier: string, ip: string): Promise<void> {
  const key = identifier.toLowerCase();
  const t = now();
  await env.DB.prepare(`
    INSERT INTO login_failures (identifier, ip, failures, updated_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT (identifier, ip) DO UPDATE SET
      failures = CASE
        WHEN locked_until IS NOT NULL AND locked_until > ? THEN failures
        WHEN locked_until IS NOT NULL AND locked_until <= ? THEN 1
        ELSE failures + 1 END,
      locked_until = CASE
        WHEN locked_until IS NOT NULL AND locked_until > ? THEN locked_until
        ELSE CASE
          WHEN locked_until IS NOT NULL AND locked_until <= ? THEN NULL
          WHEN failures + 1 >= ? THEN ?
          ELSE NULL END END,
      updated_at = ?
  `).bind(key, ip, t, t, t, t, t, MAX_LOGIN_FAILURES, t + LOGIN_LOCKOUT_MS, t).run();
}

async function loginFailureClear(env: Env, identifier: string, ip: string): Promise<void> {
  await env.DB.prepare("DELETE FROM login_failures WHERE identifier = ? AND ip = ?")
    .bind(identifier.toLowerCase(), ip).run();
}

// ─── Turnstile ───────────────────────────────────────────────────────────────
// Single source of truth for bot verification. Fail-closed: when Turnstile is
// enabled (TURNSTILE_ENABLED === "true") the challenge MUST verify — a missing
// token, a missing secret, or a siteverify non-success all reject. When
// disabled, every call passes and the app is unaffected.

async function verifyTurnstile(token: string | undefined, env: Env, expectedAction?: string): Promise<boolean> {
  if (env.TURNSTILE_ENABLED !== "true") return true;
  if (!token || !env.TURNSTILE_SECRET_KEY) return false;
  const fb = new FormData();
  fb.set("secret", env.TURNSTILE_SECRET_KEY);
  fb.set("response", token);
  // Deliberately no `remoteip`: Cloudflare's siteverify docs warn that IP
  // binding makes legit solves fail behind proxies/VPNs, and Turnstile tokens
  // are single-use — replay across IPs is already impossible.
  // Transport failures fail CLOSED (false → the caller's 400), never escape
  // as a 500: a siteverify outage must read as "verification failed, retry",
  // not "our servers hiccuped".
  try {
    const result = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: fb });
    if (!result.ok) return false;
    const payload = await result.json() as { success?: boolean; action?: unknown; hostname?: unknown };
    // The challenge must have been solved on one of THIS deployment's hosts.
    // A cohort's subdomain is a legitimate host; anything else — including a
    // host that merely contains a listed name — is not, so the check is set
    // membership rather than a suffix comparison. With no configured origins
    // the set is the primary origin alone, which is the check it has always
    // been.
    const hosts = hostSetOf(requestOrigins(env));
    const solvedOn = typeof payload.hostname === "string" ? payload.hostname.toLowerCase() : "";
    // Same rule as before, one hostname per cohort instead of one in total:
    // a payload that names a host has to name one of ours, and a payload that
    // names none is left to the checks that already handle it.
    if (solvedOn && hosts.size && !hosts.has(solvedOn)) return false;
    return turnstileResponseValid(payload, expectedAction, null);
  } catch {
    return false;
  }
}

/**
 * Whether the instance owner has enabled transactional email (password
 * resets + email verification). Reads the worker's own config at the R2
 * root (`_osler.config.json`); a missing or malformed file defaults to
 * enabled, so instances that never configure it keep working.
 */
async function emailEnabled(env: Env): Promise<boolean> {
  try {
    const config = await readConfigForRequest<{ email?: { enabled?: unknown } }>(env);
    return config?.email?.enabled !== false;
  } catch {
    return true;
  }
}

/**
 * Whether the instance actually enforces address verification. Three things
 * must hold: the owner enabled email, a delivery provider is wired, and
 * APP_ORIGIN is set (the verification link is built from it).
 *
 * The login gate must key off THIS rather than `email_verified_at` alone.
 * Gating on the column alone locks out every account that registered with an
 * email address on an instance with no relay worker: issueVerifyEmail
 * silently returns false, the mail is never sent, and the owner can never
 * satisfy a check they have no way to clear. The gate exists as anti-spam for
 * mass-registered bots — with no way to deliver a challenge there is nothing
 * to spam, so skipping it costs nothing.
 */
/**
 * The env the email module should see: the Worker's env plus the provider an
 * operator selected in the instance config, if any.
 *
 * The selection lives in the config document rather than in wrangler, so it can
 * change without a deploy — which is the point, since the alternative is
 * editing `[vars]` and redeploying just to move between two providers. Unset is
 * null, and null is the precedence the module has always used.
 */
function emailEnv(env: Env): Env & { EMAIL_PROVIDER: string | null } {
  return { ...env, EMAIL_PROVIDER: emailProviderChoice() };
}

async function emailVerificationRequired(env: Env): Promise<boolean> {
  return shouldRequireEmailVerification({
    ownerEnabled: await emailEnabled(env),
    providerReady: emailProviderReady(env),
    appOrigin: env.APP_ORIGIN,
  });
}

/**
 * The truth table behind `emailVerificationRequired`, kept pure so it can be
 * tested without a request. `providerReady` covers the relay binding, the
 * relay URL pair, and Resend.
 */
export function shouldRequireEmailVerification(input: {
  ownerEnabled: boolean;
  providerReady: boolean;
  appOrigin?: string;
}): boolean {
  return input.ownerEnabled && input.providerReady && !!input.appOrigin;
}

/**
 * Issue the address-verification mail for a user. Without `forceNew`, an
 * outstanding unexpired token is left alone (the login gate must not keep
 * invalidating links the user is about to click). With `forceNew` a fresh
 * link is mailed and the old token revoked only after delivery succeeds —
 * a relay failure leaves the original link intact. Never throws: callers
 * treat mail as best-effort and must not fail auth on a mail outage.
 */
export async function issueVerifyEmail(env: Env, userId: string, email: string, forceNew = false): Promise<boolean> {
  let issuedTokenId: string | null = null;
  try {
    if (!(await emailEnabled(env)) || !emailProviderReady(env) || !env.APP_ORIGIN) return false;
    const address = email.trim().toLowerCase();
    if (!address) return false;
    // Only a token for THIS address can be reused — a stale token for a
    // previous address must never suppress a fresh link for the current one.
    const existing = await env.DB.prepare("SELECT id FROM email_verify_tokens WHERE user_id = ? AND email = ? AND used_at IS NULL AND expires_at > ?").bind(userId, address, now()).first<any>();
    // A still-valid link is enough for the login gate — don't invalidate it
    // on every attempt. Explicit resends must deliver a fresh link instead.
    if (existing && !forceNew) return true;
    const token = `${id()}${id()}`; const expiresAt = now() + RESET_TTL_MS;
    const newId = id();
    issuedTokenId = newId;
    await env.DB.prepare("INSERT INTO email_verify_tokens (id, user_id, token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(newId, userId, await sha256(token), address, expiresAt, now()).run();
    const link = `${env.APP_ORIGIN.replace(/\/$/, "")}/?verify=${encodeURIComponent(token)}`;
    const { html, text } = verifyEmail(link);
    const sent = await sendEmail(emailEnv(env), env.DB, { to: address, subject: "Verify your Osler email address", text, html });
    if (!sent.ok) {
      // Keep the original link alive when the relay fails — otherwise the
      // user loses the working link and never receives the replacement.
      await env.DB.prepare("DELETE FROM email_verify_tokens WHERE id = ?").bind(newId).run();
      issuedTokenId = null;
      return false;
    }
    // Delivery succeeded: from here on a secondary cleanup failure must NOT
    // delete the link the user is holding in their inbox.
    issuedTokenId = null;
    if (existing) {
      // Revoking the old token is housekeeping, not a delivery outcome — a
      // failure here must not report "could not send" when the link is already
      // sitting in the user's inbox.
      try {
        await env.DB.prepare("UPDATE email_verify_tokens SET used_at = ? WHERE id = ?").bind(now(), existing.id).run();
      } catch { /* best effort */ }
    }
    return true;
  } catch (error) {
    console.error("verify-email send failed:", error);
    // A thrown provider/fetch failure must not leave an undelivered but valid
    // token that the login gate would mistake for a sent link.
    if (issuedTokenId) {
      try {
        await env.DB.prepare("DELETE FROM email_verify_tokens WHERE id = ?").bind(issuedTokenId).run();
      } catch { /* best effort */ }
    }
    return false;
  }
}

// ─── Validation helpers ──────────────────────────────────────────────────────

function validUsername(value: unknown): value is string { return typeof value === "string" && /^[a-zA-Z0-9_.-]{3,32}$/.test(value); }
function validEmail(value: unknown): value is string { return !value || (typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254); }
function validPassword(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 8 || value.length > 200) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(value)).length;
  return classes >= 2;
}

function publicUser(user: UserRow) {
  return { id: user.id, username: user.username, displayName: user.display_name, role: user.role, email: user.email ?? null };
}

// escapeLike lives in backfill-scope.ts (single copy — imported below).

// ─── Session management ──────────────────────────────────────────────────────

async function issueSession(user: UserRow, env: Env, userAgent?: string | null) {
  const sessionId = id();
  const expiresAt = now() + SESSION_TTL_MS;
  const ua = typeof userAgent === "string" && userAgent.trim() ? userAgent.trim().slice(0, 300) : null;
  const payload = b64url(encoder.encode(JSON.stringify({ sub: user.id, sid: sessionId, role: user.role, exp: Math.floor(expiresAt / 1000) })));
  const token = `${payload}.${await hmac(payload, env.JWT_SECRET)}`;
  const tokenHash = await sha256(token);
  const result = await env.DB.prepare(`
    INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, user_agent, last_seen_at)
    SELECT ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?) < ?
  `).bind(sessionId, user.id, tokenHash, expiresAt, now(), ua, now(), user.id, now(), MAX_SESSIONS_PER_USER).run();
  if ((result.meta?.rows_written ?? 1) === 0) {
    await env.DB.batch([
      env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id IN (SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at ASC LIMIT 1)").bind(now(), user.id, now()),
      env.DB.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, user_agent, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(sessionId, user.id, tokenHash, expiresAt, now(), ua, now()),
    ]);
  }
  return { token, expiresAt, user: publicUser(user) };
}

async function requireUser(request: Request, env: Env, ctx?: ExecutionContext): Promise<SessionRow | null> {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token || !env.JWT_SECRET) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature || !timingSafeEqual(signature, await hmac(payload, env.JWT_SECRET))) return null;
  let claims: any;
  try { claims = JSON.parse(decoder.decode(unb64url(payload))); } catch { return null; }
  if (!claims?.sub || !claims?.sid || Number(claims.exp) * 1000 <= now()) return null;
  const row = await env.DB.prepare("SELECT s.id as _sid, s.last_seen_at as _last_seen, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?")
    .bind(claims.sid, await sha256(token), now()).first<Record<string, unknown>>();
  if (!row) return null;
  // Throttled "last seen" heartbeat backing the session/device manager.
  // Advisory only, so it rides `waitUntil` instead of the critical path — a
  // D1 write the response never needed to wait for. A beat lost to a dying
  // isolate only leaves last_seen_at stale until the next request, which
  // re-triggers it; without a context (tests, internal callers) it awaits as
  // before.
  //
  // The interval is SESSION_BEAT_INTERVAL_MS and it is a D1 row-write budget
  // decision, not a freshness one. Every authenticated request costs at most
  // one UPDATE, so the daily write count is bounded by
  // (sessions × 86,400 / interval) — at one minute, 200 students studying 8h
  // spent ~59,000 rows/day on this alone, more than all of analytics, and D1's
  // 100,000 rows/day is ACCOUNT-WIDE (and hard-fails queries since 2026-09-01
  // rather than degrading). Nothing reads this column at minute resolution: the
  // device manager renders it as a human "last active" time and orders devices
  // by it, and the token-refresh path that extends `expires_at` never consults
  // it. Five minutes keeps that UI honest and cuts the write 5x.
  const lastSeen = Number(row._last_seen ?? 0);
  if (!lastSeen || now() - lastSeen > SESSION_BEAT_INTERVAL_MS) {
    const beat = env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?").bind(now(), claims.sid).run();
    if (ctx) ctx.waitUntil(beat.catch(() => undefined));
    else await beat;
  }
  const { _sid, _last_seen, ...userFields } = row;
  return { sessionId: claims.sid, user: userFields as unknown as UserRow };
}

/**
 * Rotate a session through /v1/auth/refresh. Unlike `requireUser`, the JWT
 * `exp` claim is intentionally NOT enforced here — an expired-but-recent
 * token may still be swapped for a fresh session as long as:
 *   * the HMAC signature is valid,
 *   * the D1 session row still exists and is not revoked,
 *   * the row is within `SESSION_REFRESH_GRACE_MS` of its DB expiry.
 *
 * The presented session is revoked and a brand-new one is issued (rotation),
 * so a token that has been refreshed once cannot be replayed. Returns null
 * when the session is genuinely dead (revoked / too old / unknown user).
 */
async function refreshSession(request: Request, env: Env): Promise<{ token: string; expiresAt: number; user: any } | null> {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token || !env.JWT_SECRET) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature || !timingSafeEqual(signature, await hmac(payload, env.JWT_SECRET))) return null;
  let claims: any;
  try { claims = JSON.parse(decoder.decode(unb64url(payload))); } catch { return null; }
  if (!claims?.sub || !claims?.sid) return null;
  const row = await env.DB.prepare(
    "SELECT id FROM sessions WHERE id = ? AND user_id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?"
  ).bind(claims.sid, claims.sub, await sha256(token), now() - SESSION_REFRESH_GRACE_MS).first<{ id: string }>();
  if (!row) return null;
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(claims.sub).first<UserRow>();
  if (!user) return null;
  // Spend the access session exactly once. Two tabs racing with the same
  // bearer must not both mint live sessions.
  const spentAt = now();
  const spent = await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(spentAt, claims.sid).run();
  if ((spent.meta?.changes ?? 0) < 1) return null;
  try {
    const refreshed = await issueSession(user, env, request.headers.get("user-agent"));
    const refreshedClaims = JSON.parse(decoder.decode(unb64url(refreshed.token.split(".")[0]))) as { sid?: string };
    const refreshExpiresAt = now() + REFRESH_TOKEN_TTL_MS;
    let refreshTokenExtended = false;
    if (refreshedClaims.sid) {
      const extended = await env.DB.prepare("UPDATE refresh_tokens SET session_id = ?, last_used_at = ?, expires_at = ? WHERE session_id = ? AND revoked_at IS NULL AND expires_at > ?")
        .bind(refreshedClaims.sid, now(), refreshExpiresAt, claims.sid, now()).run();
      refreshTokenExtended = Number(extended.meta?.changes ?? 0) > 0;
    }
    return { ...refreshed, ...(refreshTokenExtended ? { refreshExpiresAt } : {}) };
  } catch (err) {
    // Compensation: don't strand the user with no usable session if issuance
    // fails after the CAS spend.
    await env.DB.prepare("UPDATE sessions SET revoked_at = NULL WHERE id = ? AND revoked_at = ?")
      .bind(claims.sid, spentAt).run().catch(() => {});
    throw err;
  }
}

/**
 * Mint an opaque long-lived refresh token for the user on this device.
 * Stored as a sha256 hash (a DB leak must not yield usable credentials);
 * the raw token is returned once and never stored. `sessionId` links the
 * token to the session issued alongside it so single-session revocation
 * ("sign out that device") also kills the device's refresh path.
 */
async function issueRefreshToken(env: Env, userId: string, sessionId: string | null, userAgent?: string | null): Promise<{ refreshToken: string; refreshExpiresAt: number }> {
  const refreshToken = `${id()}${id()}`.replace(/-/g, "");
  const refreshExpiresAt = now() + REFRESH_TOKEN_TTL_MS;
  const ua = typeof userAgent === "string" && userAgent.trim() ? userAgent.trim().slice(0, 300) : null;
  // Same LRU cap as sessions: a user with more live devices than
  // MAX_SESSIONS_PER_USER loses the OLDEST device's refresh path first, so
  // the table can't grow unboundedly and evicted devices stay evicted
  // instead of silently re-authenticating behind the cap.
  const active = await env.DB.prepare(
    "SELECT id FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at ASC"
  ).bind(userId, now()).all<{ id: string }>();
  const rows = active.results || [];
  const overflow = rows.length - (MAX_SESSIONS_PER_USER - 1);
  const batch = [];
  for (let i = 0; i < overflow; i++) {
    batch.push(env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE id = ?").bind(now(), rows[i].id));
  }
  batch.push(
    env.DB.prepare(
      "INSERT INTO refresh_tokens (id, user_id, token_hash, session_id, expires_at, created_at, revoked_at, user_agent, last_used_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)"
    ).bind(id(), userId, await sha256(refreshToken), sessionId, refreshExpiresAt, now(), ua, now())
  );
  await env.DB.batch(batch);
  return { refreshToken, refreshExpiresAt };
}

/**
 * Sign-in payload: a short-lived session PLUS the device's refresh token.
 * Every place that creates a session for a device (register, login, Google
 * consume, password change) returns through here so the client can silently
 * re-authenticate within the 30-day refresh-token idle window.
 */
async function issueSessionWithRefresh(user: UserRow, env: Env, userAgent?: string | null) {
  const session = await issueSession(user, env, userAgent);
  const claims = JSON.parse(decoder.decode(unb64url(session.token.split(".")[0]))) as { sid?: string };
  try {
    const refresh = await issueRefreshToken(env, user.id, claims.sid ?? null, userAgent);
    return { ...session, ...refresh };
  } catch (error) {
    // Two sequential writes with nothing between them: if the refresh-token
    // insert fails, the session row is live but was never delivered to anyone.
    // It would sit there as an unreachable session for the full TTL while the
    // user gets a 500 they cannot act on. Drop the orphan and rethrow so the
    // route's own error handling still decides what they see.
    try {
      await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(claims.sid ?? "").run();
    } catch (cleanupError) {
      console.error("orphan session cleanup failed:", cleanupError);
    }
    throw error;
  }
}

/**
 * Spend a refresh token through POST /v1/auth/refresh-token: validate the
 * opaque token, revoke it (single-use rotation — a replayed token 401s, so
 * token theft surfaces as a login prompt on the victim's device instead of
 * a silent takeover), and return a brand-new session + refresh token pair.
 * Refresh tokens expire after 30 days without use; successful access-session
 * refreshes extend that idle window.
 * Returns null when the token is unknown, revoked, or past its TTL — the
 * client must then send the user to the login screen for real.
 */
async function rotateViaRefreshToken(refreshToken: string, env: Env, userAgent?: string | null): Promise<Record<string, unknown> | null> {
  if (typeof refreshToken !== "string" || refreshToken.length < 32 || refreshToken.length > 512) return null;
  // NOTE: rt columns are aliased — a bare `rt.id, u.*` collides on `id`
  // (the driver's object keeps only one), which would revoke nothing and
  // 401 every rotation. Caught by the local lifecycle test.
  const row = await env.DB.prepare(
    "SELECT rt.id AS token_id, u.* FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id WHERE rt.token_hash = ? AND rt.revoked_at IS NULL AND rt.expires_at > ? AND rt.last_used_at > ?"
  ).bind(await sha256(refreshToken), now(), now() - REFRESH_TOKEN_TTL_MS).first<Record<string, unknown> & { token_id: string }>();
  if (!row) return null;
  const { token_id: tokenId, ...userFields } = row;
  // Conditional revoke (compare-and-swap): two tabs racing the same token
  // must not BOTH mint sessions — the loser sees zero changed rows and 401s,
  // and its client retries with the winner's rotated token from storage.
  const spent = await env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(now(), tokenId).run();
  if ((spent.meta?.changes ?? 0) === 0) return null;
  return issueSessionWithRefresh(userFields as unknown as UserRow, env, userAgent);
}

/**
 * Revoke every refresh token of the user EXCEPT the device's own (identified
 * by the raw token the client presents, if any). Used by "sign out other
 * devices" and password change: other devices lose their silent re-auth
 * path and fall back to the login screen, while this device keeps working.
 */
/**
 * Revoke every refresh token of `userId` except the caller's own.
 *
 * The caller's row is kept two ways: by hash when the device sent its raw
 * token, and by the session it is using. The session binding is what makes
 * this safe when the client cannot read its raw token (blocked storage, a
 * device that signed in before the token existed): the old code fell through
 * to a blanket revoke in that case, so "sign out all other devices" also
 * killed this device's silent re-auth and signed the user out of the device
 * they were holding at the next session expiry.
 */
export async function revokeOtherRefreshTokens(
  env: Env,
  userId: string,
  keepRawToken?: string,
  keepSessionId?: string,
): Promise<void> {
  // Empty strings match no row, so an absent hash or session id keeps nothing
  // extra - the password-change path still revokes everything.
  const keepHash = typeof keepRawToken === "string" && keepRawToken.length >= 32 ? await sha256(keepRawToken) : "";
  const keepSid = typeof keepSessionId === "string" ? keepSessionId : "";
  await env.DB.prepare(
    "UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND token_hash != ? AND (session_id IS NULL OR session_id != ?)",
  ).bind(now(), userId, keepHash, keepSid).run();
}

// ─── Sync merging ────────────────────────────────────────────────────────────
// mergeQbank / mergeFlashcards now live in ./sync-docs (pure, unit-tested).
// The sync helpers take the USER ROW, not a bare id: users.sync_shard names
// the owning shard, and the row is already in memory on every authenticated
// request — the partition costs zero extra queries.

/** Minimal user shape the sync helpers need. */
type SyncUser = Pick<UserRow, "id" | "sync_shard">;

async function getDocument(env: Env, user: SyncUser, kind: string): Promise<{ records: Record<string, any>; updatedAt: number }> {
  const shard = userSyncShard(user);
  await ensureShardSchema(env, "sync", shard);
  const db = syncDb(env, shard);
  if (SEGMENTED_KINDS.has(kind)) {
    // Orchestrator read path: assemble every segment row of the kind (plus
    // any pre-segmentation plain row) — records are disjoint across segments,
    // so assembly is a concat and updatedAt is the newest segment. A corrupt
    // segment is skipped rather than voiding the user's whole kind.
    const rows = await db.prepare("SELECT kind, payload, compressed, updated_at FROM progress_documents WHERE user_id = ? AND (kind = ? OR kind LIKE ?)").bind(user.id, kind, `${kind}${":"}%`).all<{ kind: string; payload: string; compressed: number; updated_at: number }>();
    const parts = (rows.results || [])
      .map((row) => ({ row, seg: splitSegmentKind(row.kind)?.index ?? 0 }))
      .sort((a, b) => a.seg - b.seg);
    let records: Record<string, any> = {};
    let updatedAt = 0;
    for (const { row } of parts) {
      try {
        const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
        Object.assign(records, JSON.parse(json));
      } catch { /* skip corrupt segment — contained data loss, not a 500 */ }
      updatedAt = Math.max(updatedAt, Number(row.updated_at) || 0);
    }
    return { records, updatedAt };
  }
  const row = await db.prepare("SELECT payload, compressed, updated_at FROM progress_documents WHERE user_id = ? AND kind = ?").bind(user.id, kind).first<{ payload: string; compressed: number; updated_at: number }>();
  if (!row || !row.payload) return { records: {}, updatedAt: 0 };
  try {
    const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
    return { records: JSON.parse(json), updatedAt: row.updated_at };
  } catch { return { records: {}, updatedAt: 0 }; }
}

type StoredDocumentRow = {
  kind: string;
  payload: string;
  compressed: number;
  raw_bytes: number;
  updated_at: number;
};

/** Read several logical documents with one D1 query. Segmented kinds are
 * assembled in memory in segment order, matching getDocument's behavior.
 * This keeps sync pulls and account exports from issuing one D1 round trip per
 * logical kind.
 *
 * `raw_bytes` rides along in the same SELECT so the caller can report the
 * user's storage total without a second round trip — the quota used to be a
 * separate sequential `SELECT SUM(raw_bytes)` that re-read rows this query had
 * already paid for. Returns that sum on `usedBytes`; the caller decides whether
 * it covers the whole user (it does only when every kind was requested). */
async function getDocumentsBatch(
  env: Env,
  user: SyncUser,
  requestedKinds: readonly string[],
): Promise<{ docs: Record<string, { records: Record<string, any>; updatedAt: number }>; usedBytes: number }> {
  if (requestedKinds.length === 0) return { docs: {}, usedBytes: 0 };
  const shard = userSyncShard(user);
  await ensureShardSchema(env, "sync", shard);
  const db = syncDb(env, shard);
  const requested = new Set(requestedKinds);
  const segmentedKinds = requestedKinds.filter((kind) => SEGMENTED_KINDS.has(kind));
  const plainKinds = requestedKinds.filter((kind) => !SEGMENTED_KINDS.has(kind));
  const clauses = [
    ...plainKinds.map(() => "kind = ?"),
    ...segmentedKinds.flatMap(() => ["kind = ?", "kind LIKE ?"]),
  ];
  const bindings: string[] = [user.id, ...plainKinds, ...segmentedKinds.flatMap((kind) => [kind, `${kind}${":"}%`])];
  const rows = await db
    .prepare(`SELECT kind, payload, compressed, raw_bytes, updated_at FROM progress_documents WHERE user_id = ? AND (${clauses.join(" OR ")})`)
    .bind(...bindings)
    .all<StoredDocumentRow>();
  const usedBytes = (rows.results || []).reduce((sum, row) => sum + (Number(row.raw_bytes) || 0), 0);
  const grouped = new Map<string, StoredDocumentRow[]>();
  for (const row of rows.results || []) {
    const base = baseKindOfRow(row.kind);
    if (!requested.has(base)) continue;
    const group = grouped.get(base) ?? [];
    group.push(row);
    grouped.set(base, group);
  }

  const docs: Record<string, { records: Record<string, any>; updatedAt: number }> = {};
  for (const kind of requestedKinds) {
    const rowsForKind = (grouped.get(kind) ?? []).sort((a, b) =>
      (splitSegmentKind(a.kind)?.index ?? 0) - (splitSegmentKind(b.kind)?.index ?? 0),
    );
    // Preserve getDocument's exact plain-kind behavior: one row is returned
    // as-is, including its parsed value and its own updated_at timestamp.
    if (!SEGMENTED_KINDS.has(kind)) {
      const row = rowsForKind[0];
      if (!row || !row.payload) {
        docs[kind] = { records: {}, updatedAt: 0 };
        continue;
      }
      try {
        const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
        docs[kind] = { records: JSON.parse(json), updatedAt: row.updated_at };
      } catch {
        docs[kind] = { records: {}, updatedAt: 0 };
      }
      continue;
    }

    const records: Record<string, any> = {};
    let updatedAt = 0;
    // Decompress and parse every segment concurrently. The awaits used to run
    // one after another, so a user with many qbank/flashcard segments — those
    // kinds are stored one row per pack — paid their serial gunzip latency on
    // every pull. That is why GET /v1/sync averaged 1168ms against the PUT's
    // 338ms on payloads of about 6KB: the query was already batched, so this
    // loop was the cost. Promise.all keeps segment order (later segments still
    // overwrite earlier ones) and the per-row catch still drops a single
    // corrupt row instead of failing the whole document.
    const parsed = await Promise.all(rowsForKind.map(async (row) => {
      try {
        const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
        return { records: JSON.parse(json) as Record<string, any>, updatedAt: Number(row.updated_at) || 0 };
      } catch {
        return null; // skip corrupt rows without discarding the whole kind
      }
    }));
    for (const entry of parsed) {
      if (!entry) continue;
      Object.assign(records, entry.records);
      updatedAt = Math.max(updatedAt, entry.updatedAt);
    }
    docs[kind] = { records, updatedAt };
  }
  return { docs, usedBytes };
}

async function getAllDocuments(env: Env, user: SyncUser): Promise<{ docs: Record<string, { records: Record<string, any>; updatedAt: number }>; usedBytes: number }> {
  return getDocumentsBatch(env, user, SYNC_KINDS);
}

async function getSelectedDocuments(env: Env, user: SyncUser, kinds: string[]): Promise<{ docs: Record<string, { records: Record<string, any>; updatedAt: number }>; usedBytes: number }> {
  const validKinds = new Set<string>(SYNC_KINDS);
  const kindsToFetch = [...new Set(kinds.filter((kind) => validKinds.has(kind)))];
  return getDocumentsBatch(env, user, kindsToFetch);
}

/** A client-shape rejection from applySyncPush (bad body, OCC conflict,
 *  oversized document, quota exceeded). The HTTP route turns it into its
 *  original JSON response; the student MCP host maps it onto a ToolError. */
export class SyncPushError extends Error {
  constructor(
    readonly status: number,
    readonly payload: Record<string, unknown>,
  ) {
    super(typeof payload.error === "string" ? payload.error : "Sync push refused");
  }
}

/**
 * The /v1/sync PUT write path, shared verbatim by the HTTP route and the
 * student MCP host — agents organizing a student's tracker/notes records must
 * converge with the client's own pushes, so they reuse the exact same merge
 * (sync-docs), segmentation (sync-orchestrator), quota projection, retired-kind
 * cleanup and realtime poke pipeline. The route owns rate limiting, body
 * parsing and the response envelope; this function owns everything after.
 *
 * `sinceByKind` reproduces the per-kind optimistic concurrency headers
 * (x-sync-since-<kind>) — absent keys skip the check, exactly like absent
 * headers. `realtimeConn` mirrors the x-osler-realtime-conn header so a poke
 * can skip the callers' own hub connection.
 */
/**
 * Structural per-kind gate for a sync push body, BEFORE any storage fetch: a
 * kind whose records container is not a plain object is skipped with a
 * per-kind error instead of failing the whole push — one corrupt kind (a
 * stale client build, a hand-built MCP payload) must not take down the other
 * kinds' data. `pushKinds` preserves SYNC_KINDS order; `kindErrors` maps the
 * refused kind to its reason. Callers refuse outright when nothing is valid.
 */
export function splitValidPushKinds(body: any): { pushKinds: SyncKind[]; kindErrors: Record<string, string> } {
  const pushKinds: SyncKind[] = [];
  const kindErrors: Record<string, string> = {};
  for (const kind of SYNC_KINDS) {
    const entry = body[kind];
    if (!entry || typeof entry !== "object") continue;
    const local = entry.records;
    if (local && typeof local === "object" && !Array.isArray(local)) pushKinds.push(kind);
    else kindErrors[kind] = "Invalid progress document: records must be a plain object";
  }
  return { pushKinds, kindErrors };
}

/**
 * The MCP write tools speak "kind → { id: record }"; the worker's push path
 * speaks "kind → { records: { id: record } }" — the same shape the app pushes
 * (storage.exportSyncSnapshot). Without this translation every student write
 * is refused as an invalid progress document (the records container is
 * missing), so the MCP write tools would never land a single row.
 */
export function toSyncPushBody(body: Record<string, Record<string, any>>): Record<string, { records: Record<string, any> }> {
  const out: Record<string, { records: Record<string, any> }> = {};
  for (const [kind, rows] of Object.entries(body ?? {})) {
    if (!rows || typeof rows !== "object" || Array.isArray(rows)) continue;
    out[kind] = { records: rows };
  }
  return out;
}

export async function applySyncPush(
  env: Env,
  user: SyncUser,
  body: any,
  opts: {
    sinceByKind?: Record<string, number>;
    realtimeConn?: string | null;
    waitUntil(promise: Promise<unknown>): void;
  },
): Promise<{ response: Record<string, any>; quota: { usedBytes: number; limitBytes: number } }> {
  const syncShard = userSyncShard(user);
  const limitBytes = await userStorageLimit(env, user);
  await ensureShardSchema(env, "sync", syncShard);
  const statements: any[] = []; const snapshotStatements: D1PreparedStatement[] = []; const snapshotClaims: Array<{ resultIndex: number; kind: string; updatedAt: number; currentUpdatedAt: number }> = []; const changedKinds: string[] = []; const response: Record<string, any> = {};
  const { pushKinds, kindErrors } = splitValidPushKinds(body);
  // Retired kinds (RETIRED_SYNC_KINDS): legacy per-kind docs are dead
  // weight now that session-bound data rides inside the sessions doc.
  // Drop the rows lazily when they appear in a size scan — so they stop
  // counting against the user's storage budget. Constructed up here so the
  // no-op branch's projection and the main path below share one constant.
  const retiredSet = new Set<string>(RETIRED_SYNC_KINDS);
  if (!pushKinds.length) {
    if (Object.keys(kindErrors).length === 0) {
      // A body with no kinds and no per-kind errors carries nothing: converge
      // as a no-op (200 + the storage projection) instead of a 400 the client
      // cannot act on. The machinery below handles zero kinds safely — no
      // statements to write, retired-kind cleanup still self-heals, the
      // response refreshes the caller's quota. This is what older/patched
      // clients converge on, so the refusal must not exist for it.
      const sizeRows = await syncDb(env, syncShard).prepare("SELECT kind, raw_bytes FROM progress_documents WHERE user_id = ?").bind(user.id).all<{ kind: string; raw_bytes: number }>();
      const projected = projectUserStorageBytes({ rows: sizeRows.results || [], pushedKinds: new Set<string>(), retiredKinds: retiredSet, changedKindBytes: new Map() });
      return { response: {}, quota: { usedBytes: projected, limitBytes } };
    }
    // Some kind pushed a structurally invalid records container: refuse so
    // the caller can quarantine its own payload (the 400 keeps kindErrors).
    throw new SyncPushError(400, { error: "Invalid progress document", kindErrors });
  }
  // Fetch the storage budget and every in-flight document in parallel —
  // previously each kind's doc was awaited sequentially inside the loop,
  // stretching a multi-kind push to N round-trips.
  const [sizeRows, ...currentDocs] = await Promise.all([
    syncDb(env, syncShard).prepare("SELECT kind, raw_bytes FROM progress_documents WHERE user_id = ?").bind(user.id).all<{ kind: string; raw_bytes: number }>(),
    ...pushKinds.map((kind) => getDocument(env, user, kind)),
  ]);
  const currentByKind = new Map<string, { records: Record<string, any>; updatedAt: number }>();
  pushKinds.forEach((kind, i) => { currentByKind.set(kind, currentDocs[i]); });
  // All segmented kinds in this push share ONE stored-payload SELECT and
  // one parallel gunzip, built before the merge loop runs. Previously
  // every segmented kind issued its own point-SELECT and gunzipped its
  // rows serially inside the loop — with two segmented kinds that was
  // two round-trips plus N serial decodes standing between the merges
  // and the writes.
  const segmentedInPush = pushKinds.filter((kind) => SEGMENTED_KINDS.has(kind));
  // The trailing .catch keeps a fire-and-forget SELECT (an OCC 409 or an
  // early 400 below) from surfacing as an unhandled rejection; the
  // awaiting site still treats null as "comparison unavailable".
  const storedRowsPromise = segmentedInPush.length
    ? syncDb(env, syncShard).prepare(`SELECT kind, payload, compressed FROM progress_documents WHERE user_id = ? AND (${segmentedInPush.map(() => "kind = ? OR kind LIKE ?").join(" OR ")})`).bind(user.id, ...segmentedInPush.flatMap((kind) => [kind, `${kind}${":"}%`])).all<{ kind: string; payload: string; compressed: number }>().catch(() => null)
    : null;
  // Retired kinds (RETIRED_SYNC_KINDS): legacy per-kind docs are dead
  // weight now that session-bound data rides inside the sessions doc.
  // Drop the rows lazily — the sizeRows scan above already knows whether
  // they exist — so they stop counting against the user's storage budget.
  // (The retiredSet constant itself is constructed above the empty-body gate.)
  const retiredCleanup = (sizeRows.results || []).some((row) => retiredSet.has(row?.kind ?? ""))
    ? [syncDb(env, syncShard).prepare("DELETE FROM progress_documents WHERE user_id = ? AND kind IN ('highlights', 'writtenDrafts')").bind(user.id)]
    : [];
  // Per-user storage budget. Rows being rewritten this request are left
  // out of the baseline and `changedKindBytes` supplies their new size;
  // a pushed kind that turned out to be a no-op keeps its current size.
  const changedKindBytes = new Map<string, number>();
  // The stored segment JSON keyed by physical segment row ("qbank:2"),
  // shared by every segmented kind — keys are globally unique per user
  // so one kind can never see another's rows. Unreadable rows stay
  // absent → always rewritten (self-heal).
  const storedJson = new Map<string, string>();
  if (storedRowsPromise) {
    const storedRows = await storedRowsPromise;
    if (storedRows) {
      const decoded = await Promise.all((storedRows.results || []).map(async (row) => {
        try {
          return row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
        } catch { return null; }
      }));
      (storedRows.results || []).forEach((row, i) => {
        const json = decoded[i];
        if (json !== null) storedJson.set(row.kind, json);
      });
    }
  }
  // Phase-2 encode jobs, in body order: the merge loop (pure CPU) kicks
  // off every kind's gzip concurrently and the validation/statements pass
  // below awaits them all at once, so a plain kind's merge no longer
  // waits on the previous kind's encode and a big segmented re-pack does
  // not stall the kinds behind it.
  const encoder = new TextEncoder();
  const pendingEncodes: Array<{
    kind: string;
    updatedAt: number;
    plain?: { mergedBytes: number; recordCount: number };
    segmented?: { segments: ReturnType<typeof packKindSegments>["segments"]; segmentBytes: number[] };
    encoded: Promise<Array<string | null> | string>;
  }> = [];
  for (const kind of pushKinds) {
    const local = body[kind].records;
    const current = currentByKind.get(kind)!;
    // Per-kind optimistic concurrency: each document compares against
    // the updatedAt snapshot the client saw for THAT kind, so a qbank
    // change doesn't spuriously 409 the flashcards write (and vice versa).
    const since = opts.sinceByKind?.[kind];
    if (since != null && Number.isFinite(since) && current.updatedAt !== since) throw new SyncPushError(409, { error: "Conflict: data has been modified since last fetch", conflict: true, serverUpdatedAt: current.updatedAt, kind });
    const merged = mergeKind(current.records, local, kind);
    // Skip the write entirely when nothing changed — avoids burning a D1
    // write (and bumping updated_at) on every no-op push.
    if (!merged.changed) {
      // The stored row still exists and still occupies space — it was
      // removed from the baseline because its kind is in the push body,
      // and no write follows, so the projection below adds its real
      // bytes back. Omitting it here reported ~0 used bytes after a
      // "Sync Now" that changed nothing, emptying the client's bar.
      response[kind] = { records: current.records, updatedAt: current.updatedAt };
      continue;
    }
    // Keep snapshots strictly increasing even when two writes land in the
    // same millisecond; the winning transaction's claim then fences the loser.
    const updatedAt = Math.max(now(), current.updatedAt + 1);
    const expectedUpdatedAt = since != null && Number.isFinite(since) ? since : current.updatedAt;
    snapshotStatements.push(syncDb(env, syncShard).prepare("INSERT INTO sync_document_snapshots (user_id, kind, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id, kind) DO NOTHING").bind(user.id, kind, expectedUpdatedAt));
    const resultIndex = snapshotStatements.length;
    snapshotStatements.push(syncDb(env, syncShard).prepare("UPDATE sync_document_snapshots SET updated_at = ? WHERE user_id = ? AND kind = ? AND updated_at = ?").bind(updatedAt, user.id, kind, expectedUpdatedAt));
    snapshotClaims.push({ resultIndex, kind, updatedAt, currentUpdatedAt: current.updatedAt });
    response[kind] = { records: merged.records, updatedAt };
    // One poke per LOGICAL kind — segmentation is invisible to the
    // realtime hub, so a multi-segment push never multiplies pokes.
    changedKinds.push(kind);
    if (SEGMENTED_KINDS.has(kind)) {
      // Orchestrator write path: repack the merged kind into sequential
      // segments (a new one starts at 85% occupancy) and write only
      // what changed. Byte-identical segments skip their gzip + write
      // (see unchangedSegmentKinds); surplus rows from a shrunken
      // layout plus the pre-segmentation plain row are deleted, so
      // stale rows can neither serve nor double-count.
      const rowKinds = (sizeRows.results || []).map((row) => row?.kind ?? "");
      const existingSegmentCount = rowKinds.filter((k) => splitSegmentKind(k)?.base === kind).length;
      const hasLegacyPlain = rowKinds.includes(kind);
      const { segments, deleteKinds } = packKindSegments(kind, merged.records, existingSegmentCount);
      // Row READS come from the abundant 5M/day budget; every skipped
      // segment below saves a gzip plus a DELETE+INSERT pair from the
      // binding 100k/day WRITE budget.
      const unchanged = unchangedSegmentKinds(segments, storedJson);
      for (const stale of deleteKinds) {
        statements.push(syncDb(env, syncShard).prepare("DELETE FROM progress_documents WHERE user_id = ? AND kind = ? AND EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?)").bind(user.id, stale, user.id, kind, updatedAt));
      }
      if (hasLegacyPlain) {
        statements.push(syncDb(env, syncShard).prepare("DELETE FROM progress_documents WHERE user_id = ? AND kind = ? AND EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?)").bind(user.id, kind, user.id, kind, updatedAt));
      }
      // Every segment's byte count feeds the quota projection whether it
      // is written or skipped. Changed segments encode immediately but
      // are validated/stored in the phase-2 pass, in body order, below.
      const segmentBytes = segments.map((segment) => encoder.encode(segment.json).length);
      changedKindBytes.set(kind, (changedKindBytes.get(kind) ?? 0) + segmentBytes.reduce((sum, bytes) => sum + bytes, 0));
      pendingEncodes.push({
        kind,
        updatedAt,
        segmented: { segments, segmentBytes },
        encoded: Promise.all(segments.map(async (segment) => {
          if (unchanged.has(segment.kind)) return null;
          return await gzipString(segment.json);
        })),
      });
    } else {
      const mergedBytes = encoder.encode(merged.json).length;
      if (mergedBytes > MAX_DOCUMENT_BYTES) throw new SyncPushError(400, { error: "Progress document is too large after merge" });
      changedKindBytes.set(kind, (changedKindBytes.get(kind) ?? 0) + mergedBytes);
      pendingEncodes.push({ kind, updatedAt, plain: { mergedBytes, recordCount: Object.keys(merged.records).length }, encoded: gzipString(merged.json) });
    }
  }
  // Phase 2: await every encode, then validate and assemble statements
  // in body order. The order reproduces the serial path's FIRST-failing
  // check exactly — same messages, same request outcome — while a
  // re-pack no longer pays other kinds' serial encode latency ahead of
  // its own. Segment STORED-size failures abort the request (nothing is
  // written; the batch has not run), identical to the old mid-loop
  // early return.
  const encodedList = await Promise.all(pendingEncodes.map((pending) => pending.encoded));
  for (let n = 0; n < pendingEncodes.length; n++) {
    const pending = pendingEncodes[n];
    if (pending.segmented) {
      const { segments, segmentBytes } = pending.segmented;
      const compressed = encodedList[n] as Array<string | null>;
      for (let i = 0; i < segments.length; i++) {
        const compressedB64 = compressed[i];
        if (compressedB64 === null) continue;
        if (encoder.encode(compressedB64).length > MAX_STORED_PAYLOAD_BYTES) throw new SyncPushError(400, { error: "Progress document is too large to store" });
        statements.push(syncDb(env, syncShard).prepare("INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, record_count, updated_at) SELECT ?, ?, ?, 1, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?) ON CONFLICT(user_id, kind) DO UPDATE SET payload = excluded.payload, compressed = 1, raw_bytes = excluded.raw_bytes, record_count = excluded.record_count, updated_at = excluded.updated_at WHERE EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?)").bind(user.id, segments[i].kind, compressedB64, segmentBytes[i], Object.keys(segments[i].records).length, pending.updatedAt, user.id, pending.kind, pending.updatedAt, user.id, pending.kind, pending.updatedAt));
      }
    } else {
      const plainInfo = pending.plain!;
      const compressedB64 = encodedList[n] as string;
      // Guard the STORED size too: base64 gzip of a 2MB raw doc stays far
      // under D1's 2MB row limit for compressible progress data, but this
      // check guarantees it even for incompressible (e.g. already-encoded)
      // content that gzip can't shrink.
      if (encoder.encode(compressedB64).length > MAX_STORED_PAYLOAD_BYTES) throw new SyncPushError(400, { error: "Progress document is too large to store" });
      statements.push(syncDb(env, syncShard).prepare("INSERT INTO progress_documents (user_id, kind, payload, compressed, raw_bytes, record_count, updated_at) SELECT ?, ?, ?, 1, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?) ON CONFLICT(user_id, kind) DO UPDATE SET payload = excluded.payload, compressed = 1, raw_bytes = excluded.raw_bytes, record_count = excluded.record_count, updated_at = excluded.updated_at WHERE EXISTS (SELECT 1 FROM sync_document_snapshots WHERE user_id = ? AND kind = ? AND updated_at = ?)").bind(user.id, pending.kind, compressedB64, plainInfo.mergedBytes, plainInfo.recordCount, pending.updatedAt, user.id, pending.kind, pending.updatedAt, user.id, pending.kind, pending.updatedAt));
    }
  }
  // One authoritative total, computed AFTER every kind is known — the
  // old running sum was checked per kind against a baseline that
  // excluded all pushed kinds, so a multi-kind push under-counted by
  // every kind it had not reached yet. Nothing is written before this
  // check, so a 413 still leaves the pool untouched.
  const projectedBytes = projectUserStorageBytes({
    rows: sizeRows.results || [],
    pushedKinds: new Set<string>(pushKinds),
    retiredKinds: retiredSet,
    changedKindBytes,
  });
  if (projectedBytes > limitBytes) throw new SyncPushError(413, { error: `Sync storage limit exceeded (${Math.round(limitBytes / 1_000_000)}MB per user). Remove old progress to free space.`, limit: limitBytes });
  if (snapshotStatements.length || statements.length || retiredCleanup.length) {
    const results = await syncDb(env, syncShard).batch([...snapshotStatements, ...statements, ...retiredCleanup]);
    for (const claim of snapshotClaims) {
      if ((results[claim.resultIndex]?.meta?.changes ?? 0) === 1) continue;
      const latest = await syncDb(env, syncShard).prepare("SELECT updated_at FROM sync_document_snapshots WHERE user_id = ? AND kind = ?").bind(user.id, claim.kind).first<{ updated_at: number }>();
      throw new SyncPushError(409, { error: "Conflict: data has been modified since last fetch", conflict: true, serverUpdatedAt: Number(latest?.updated_at) || claim.currentUpdatedAt, kind: claim.kind });
    }
    // Fire-and-forget poke: the user's other connected devices pull
    // immediately over the realtime hub (clients no longer idle-poll).
    // The pushing
    // connection (x-osler-realtime-conn) is skipped by the hub; a
    // missing binding (unmigrated instance) or hub failure must never
    // fail the sync response itself. Only pokes when a live kind
    // actually changed — a cleanup-only batch needs no fan-out.
    if (changedKinds.length && env.USER_SYNC_HUB) {
      opts.waitUntil(env.USER_SYNC_HUB.getByName(user.id).notify(opts.realtimeConn ?? "", changedKinds).catch(() => {}));
    }
    // Question-quality aggregates for the sessions that just committed.
    // Fire-and-forget: the work reads the pack's answer key from R2 and
    // writes a bounded number of counter rows, so it must never delay or
    // fail the student's sync response. Aggregating from the INCOMING
    // records (not the merged document) keeps a big existing history out of
    // this path.
    const pushedSessions = changedKinds.includes("sessions") ? body?.sessions?.records : null;
    if (pushedSessions && typeof pushedSessions === "object" && Object.keys(pushedSessions).length) {
      opts.waitUntil(recordQuestionQuality(env, user.id, pushedSessions).catch(() => {}));
    }
  }
  // Include the storage budget in the PUT response so push-only sync
  // cycles (which no longer HEAD first) keep the client's quota widget
  // fresh without an extra request. Per-kind structural refusals ride the
  // same envelope ("errors" is never a valid kind name, so no collision).
  return {
    response: Object.keys(kindErrors).length ? { ...response, errors: kindErrors } : response,
    quota: { usedBytes: projectedBytes, limitBytes },
  };
}

async function getSyncHead(env: Env, user: SyncUser): Promise<{ timestamps: Record<string, number>; counts: Record<string, number>; usedBytes: number }> {
  const shard = userSyncShard(user);
  await ensureShardSchema(env, "sync", shard);
  const db = syncDb(env, shard);
  // Phase 1 — metadata only. Payloads can total megabytes per user and the
  // HEAD runs on every reconcile (startup, Sync Now, offline→online, 401/409
  // recovery), so selecting them here would make the cheapest sync call the
  // most expensive one. Timestamps, counts and the storage total all come from
  // narrow columns; payloads are fetched in phase 2 solely for rows whose
  // record_count was never recorded — once per row ever (see sync-head.ts).
  const rows = await db.prepare("SELECT kind, raw_bytes, record_count, updated_at FROM progress_documents WHERE user_id = ?").bind(user.id).all<HeadMetaRow>();
  const { timestamps, counts, usedBytes, backfillKinds } = summarizeHeadMeta(rows.results || []);
  // Phase 2 — lazy backfill: rows written before record_count existed carry 0.
  // Parse once, cache the count in the row; later heads skip this entirely.
  if (backfillKinds.length) {
    const payloadRows = await db.prepare(
      `SELECT kind, payload, compressed FROM progress_documents WHERE user_id = ? AND kind IN (${backfillKinds.map(() => "?").join(",")})`
    ).bind(user.id, ...backfillKinds).all<{ kind: string; payload: string; compressed: number }>();
    const backfills: D1PreparedStatement[] = [];
    for (const row of payloadRows.results || []) {
      try {
        const count = await countHeadPayload(row.payload, row.compressed);
        const base = baseKindOfRow(row.kind ?? "");
        counts[base] = (counts[base] ?? 0) + count;
        backfills.push(db.prepare("UPDATE progress_documents SET record_count = ? WHERE user_id = ? AND kind = ?").bind(count, user.id, row.kind));
      } catch { /* skip corrupt rows without discarding the whole head */ }
    }
    if (backfills.length) await db.batch(backfills);
  }
  return { timestamps, counts, usedBytes };
}

/** Whole-pool progress_documents totals for the quota panel: one COUNT/SUM
 *  per sync shard, reduced to the single-row shape the panel expects.
 *  SUMs are NULL on an empty shard — coerced to 0 here. */
async function syncDbProgressTotals(env: Env): Promise<{ total: number; raw_bytes: number; compressed_bytes: number }> {
  const rows = await Promise.all(
    allSyncDbs(env).map((db) =>
      db.prepare("SELECT COUNT(*) AS total, SUM(raw_bytes) AS raw_bytes, SUM(LENGTH(payload)) AS compressed_bytes FROM progress_documents")
        .first<{ total: number; raw_bytes: number | null; compressed_bytes: number | null }>()
        .catch(() => null),
    ),
  );
  return rows.reduce<{ total: number; raw_bytes: number; compressed_bytes: number }>(
    (acc, r) => ({
      total: acc.total + (Number(r?.total) || 0),
      raw_bytes: acc.raw_bytes + (Number(r?.raw_bytes) || 0),
      compressed_bytes: acc.compressed_bytes + (Number(r?.compressed_bytes) || 0),
    }),
    { total: 0, raw_bytes: 0, compressed_bytes: 0 },
  );
}

// ─── Google OAuth ────────────────────────────────────────────────────────────

function googleReady(env: Env): boolean {
  return !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.WORKER_URL);
}

function workerCallback(env: Env): string {
  return `${env.WORKER_URL.replace(/\/$/, "")}/v1/auth/google/callback`;
}

async function googleSigningKey(kid: string): Promise<any> {
  if (googleKeys.expiresAt < now()) {
    const response = await fetch("https://www.googleapis.com/oauth2/v3/certs");
    if (!response.ok) throw new Error("Could not load Google signing keys");
    const maxAge = response.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1];
    const googleKeysJson: any = await response.json();
    googleKeys = { keys: googleKeysJson.keys ?? [], expiresAt: now() + Number(maxAge ?? 3600) * 1000 };
  }
  return googleKeys.keys.find((key: any) => key.kid === kid);
}

async function verifyGoogleIdToken(token: string, env: Env, nonce: string): Promise<any> {
  const [encodedHeader, encodedPayload, encodedSignature] = String(token ?? "").split(".");
  if (!encodedHeader || !encodedPayload || !encodedSignature) throw new Error("Invalid Google identity token");
  const header = JSON.parse(decoder.decode(unb64url(encodedHeader)));
  const claims = JSON.parse(decoder.decode(unb64url(encodedPayload)));
  if (header.alg !== "RS256") throw new Error("Unexpected Google token algorithm");
  const jwk = await googleSigningKey(header.kid);
  if (!jwk) throw new Error("Unknown Google signing key");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const verified = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, unb64url(encodedSignature), encoder.encode(`${encodedHeader}.${encodedPayload}`));
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  // `exp` gets a skew leeway (a token minted seconds before the exchange must
  // not die mid-callback), and a missing/non-numeric `exp` fails closed.
  if (!verified || !audience.includes(env.GOOGLE_CLIENT_ID) || !["accounts.google.com", "https://accounts.google.com"].includes(claims.iss) || !(Number(claims.exp) * 1000 > now() - GOOGLE_CLOCK_SKEW_MS) || claims.nonce !== nonce || !claims.email_verified || !claims.sub || typeof claims.email !== "string" || !claims.email.trim() || !validEmail(claims.email)) {
    throw new Error("Google identity could not be verified");
  }
  return claims;
}

async function availableGoogleUsername(env: Env, email: string): Promise<string> {
  const seed = (email.split("@")[0].toLowerCase().replace(/[^a-z0-9_.-]/g, "-").replace(/^-+|-+$/g, "") || "google-user").slice(0, 26);
  for (let suffix = 0; suffix < 50; suffix += 1) {
    const candidate = suffix ? `${seed.slice(0, 32 - String(suffix).length - 1)}-${suffix}` : seed;
    const existing = await env.DB.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").bind(candidate).first();
    if (!existing) return candidate;
  }
  return `google-${id().slice(0, 8)}`;
}

/** Whether a Google sign-in for these claims lands on an existing account.
 *  The invite gate only applies to the creation case: someone already inside
 *  the instance signs in as they always did. */
async function googleAccountExists(env: Env, claims: any): Promise<boolean> {
  const identity = await env.DB.prepare("SELECT 1 AS one FROM auth_identities WHERE provider = 'google' AND provider_subject = ?").bind(claims.sub).first<{ one: number }>();
  if (identity) return true;
  const byEmail = await env.DB.prepare("SELECT 1 AS one FROM users WHERE email = ? COLLATE NOCASE").bind(String(claims.email || "").toLowerCase()).first<{ one: number }>();
  return Boolean(byEmail);
}

async function googleUser(env: Env, claims: any, cohortId: string = "default"): Promise<UserRow | null> {
  const existingIdentity = await env.DB.prepare("SELECT u.* FROM auth_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = 'google' AND i.provider_subject = ?").bind(claims.sub).first<UserRow>();
  if (existingIdentity) return existingIdentity;
  let user = await env.DB.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").bind(claims.email.toLowerCase()).first<UserRow>();
  if (user) {
    // Account-jacking guard: a Google identity may only be linked onto an
    // existing account when that account is provably owned by the email's
    // controller — either the email was verified (the owner clicked a link
    // sent to it) or the account has no password (it was itself created by
    // an earlier Google sign-in). Otherwise an attacker could pre-register
    // a victim's email (registration never proves ownership) and then absorb
    // the victim's Google login into the attacker's account. Return null so
    // the caller fails the sign-in instead of linking.
    const isPasswordAccount = Number(user.has_password ?? 1) === 1;
    if (isPasswordAccount && !user.email_verified_at) return null;
  } else {
    const generatedPassword = await passwordHash(`${id()}${id()}`);
    const userId = id();
    try {
      // Google proved ownership of this address — stamp it verified so a
      // later password login isn't gated by the anti-spam check.
      await env.DB.prepare("INSERT INTO users (id, username, email, display_name, password_hash, password_salt, has_password, sync_shard, created_at, updated_at, email_verified_at, cohort_id) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)")
        .bind(userId, await availableGoogleUsername(env, claims.email), claims.email.toLowerCase(), String(claims.name || claims.email.split("@")[0]).slice(0, 80), generatedPassword.hash, generatedPassword.salt, syncShardForUserId(userId), now(), now(), now(), cohortId || "default").run();
    } catch {
      // Lost the race: a concurrent Google callback just created the
      // account for this email (email is UNIQUE). Re-read the winner and
      // apply the same linking guard — a Google-created row is our own
      // race and proceeds; anything else still fails closed.
      const winner = await env.DB.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").bind(claims.email.toLowerCase()).first<UserRow>();
      if (!winner) return null;
      if (Number(winner.has_password ?? 1) === 1 && !winner.email_verified_at) return null;
      user = winner;
    }
    if (!user) {
      user = (await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<UserRow>())!;
    }
  }
  try {
    await env.DB.prepare("INSERT INTO auth_identities (provider, provider_subject, user_id, provider_email, created_at) VALUES ('google', ?, ?, ?, ?)")
      .bind(claims.sub, user.id, claims.email.toLowerCase(), now()).run();
  } catch {
    // Concurrent Google callbacks for the same sub — the identity row already
    // exists and the account is already linked; proceed.
  }
  // Linking proves the user controls this address right now — stamp it so a
  // later password login isn't gated. COALESCE keeps an earlier stamp, and a
  // stamp failure must never fail the sign-in itself.
  await env.DB.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").bind(now(), user.id).run().catch(() => {});
  return user;
}

async function createAuthHandoff(env: Env, userId: string): Promise<string> {
  const ticket = `${id()}${id()}`;
  await env.DB.prepare("INSERT INTO auth_handoffs (id, ticket_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id(), await sha256(ticket), userId, now() + HANDOFF_TTL_MS, now()).run();
  return ticket;
}

async function accountPayload(env: Env, user: UserRow): Promise<{ user: any; providers: string[] }> {
  const identities = await env.DB.prepare("SELECT provider FROM auth_identities WHERE user_id = ? ORDER BY provider").bind(user.id).all<{ provider: string }>();
  return { user: { ...publicUser(user), hasPassword: Number(user.has_password ?? 1) === 1 }, providers: (identities.results || []).map((i: any) => i.provider) };
}

// ─── M6: HMAC-augmented audit logging ────────────────────────────────────────

interface AuditEntry {
  id: string;
  actorId: string;
  action: string;
  targetId: string | null;
  detailJson: string | null;
  prevHash: string;
  rowHash: string;
  createdAt: number;
}

async function makeAuditEntry(env: Env, actorId: string, action: string, targetId: string | null, detail: Record<string, unknown> | null): Promise<AuditEntry> {
  const auditKey = env.AUDIT_HMAC_KEY || env.JWT_SECRET;
  const detailJson = detail ? JSON.stringify(detail) : null;
  // Order by rowid (strict insert order), not created_at — two entries in
  // the same millisecond would otherwise fork the hash chain and trip a
  // false "chain broken" in verifyAuditChain.
  const prev = await env.DB.prepare("SELECT row_hash FROM admin_audit ORDER BY rowid DESC LIMIT 1").first<{ row_hash: string }>();
  const prevHash = prev?.row_hash || "";
  const createdAt = now();
  const rowHash = await hmac(prevHash + action + (targetId || "") + (detailJson || "") + String(createdAt), auditKey);
  return { id: id(), actorId, action, targetId, detailJson, prevHash, rowHash, createdAt };
}

function auditInsert(env: Env, entry: AuditEntry) {
  return env.DB.prepare("INSERT INTO admin_audit (id, actor_id, action, target_id, detail, prev_hash, row_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(entry.id, entry.actorId, entry.action, entry.targetId, entry.detailJson, entry.prevHash, entry.rowHash, entry.createdAt);
}

async function auditLog(env: Env, actorId: string, action: string, targetId: string | null, detail: Record<string, unknown> | null, _log?: Logger): Promise<void> {
  try {
    await auditInsert(env, await makeAuditEntry(env, actorId, action, targetId, detail)).run();
  } catch (error: any) {
    const logger = _log || createLogger();
    logger.error("auditLog write failed", { error: error.message, actorId, action, targetId });
  }
}

async function findAccountDeletionIntent(env: Env, userId: string): Promise<AccountDeletionIntent | null> {
  return env.DB.prepare("SELECT * FROM account_deletion_intents WHERE user_id = ?").bind(userId).first<AccountDeletionIntent>();
}

async function beginAccountDeletion(env: Env, user: UserRow, actorId: string, mode: AccountDeletionMode): Promise<AccountDeletionIntent> {
  const existing = await findAccountDeletionIntent(env, user.id);
  if (existing) return existing;

  const intentId = id();
  const requestedAt = now();
  const syncShard = userSyncShard(user);
  const audit = await makeAuditEntry(env, actorId, mode === "admin" ? "delete_user" : "self_delete_account", user.id, {
    ...accountDeletionIntentAuditDetail({
      intentId,
      mode,
      requestedAt,
      actorId,
      username: user.username,
      examDatabaseBound: Boolean(env.EXAMS_DB),
    }),
  });
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO account_deletion_intents
      (id, user_id, requested_at, actor_id, mode, state, username, email, sync_shard)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)
      ON CONFLICT(user_id) DO NOTHING`)
      .bind(intentId, user.id, requestedAt, actorId, mode, user.username, user.email ?? null, syncShard),
    env.DB.prepare(`INSERT OR IGNORE INTO admin_audit
      (id, actor_id, action, target_id, detail, prev_hash, row_hash, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM account_deletion_intents WHERE id = ? AND user_id = ?)`)
      .bind(audit.id, audit.actorId, audit.action, audit.targetId, audit.detailJson, audit.prevHash, audit.rowHash, audit.createdAt, intentId, user.id),
  ]);
  const intent = await findAccountDeletionIntent(env, user.id);
  if (!intent) throw new Error("Could not persist account deletion intent");
  return intent;
}

async function accountRowExists(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 AS present FROM users WHERE id = ?").bind(userId).first<{ present: number }>();
  return Boolean(row?.present);
}

async function completePersistedAccountDeletion(env: Env, intent: AccountDeletionIntent): Promise<void> {
  try {
    await completePersistedAccountDeletionSteps(env, intent);
  } catch (error) {
    // Everything left once the users row is gone is retryable bookkeeping the
    // reconciler will pick up. The account the caller asked to delete is
    // already deleted, so that must not surface as a 500.
    if (await accountRowExists(env, intent.user_id)) throw error;
    console.error("account deletion bookkeeping failed after the account was deleted", { intentId: intent.id, error: String(error) });
  }
}

async function completePersistedAccountDeletionSteps(env: Env, intent: AccountDeletionIntent): Promise<void> {
  await completeAccountDeletion(intent, {
    ...(env.EXAMS_DB ? { deleteExamAttempts: async ({ user_id }: AccountDeletionIntent) => {
      // Count before deleting: the count is what the intent records as
      // exam_attempts_removed, and a retry that finds nothing left must not
      // overwrite a recorded number with 0.
      const count = await examDb(env).prepare("SELECT COUNT(*) AS count FROM exam_attempts WHERE user_id = ?").bind(user_id).first<{ count: number }>();
      await examDb(env).prepare("DELETE FROM exam_attempts WHERE user_id = ?").bind(user_id).run();
      // A deleted attempt must lose asset access now, not when its per-isolate
      // memo entry expires.
      clearExamAssetAccessCache();
      return Number(count?.count ?? 0);
    } } : {}),
    markAttemptsDeleted: async ({ id }, checkpoint) => {
      await env.DB.prepare(ACCOUNT_DELETION_ATTEMPTS_DELETED_SQL)
        .bind(checkpoint.examStepRan ? 1 : 0, checkpoint.examAttemptsRemoved, id)
        .run();
    },
    deleteAccountAndMark: async (deletion) => {
      const userId = deletion.user_id;
      const actorId = deletion.actor_id;
      const statements = deletion.mode === "admin"
        ? [
            env.DB.prepare("UPDATE content_objects SET created_by = ? WHERE created_by = ?").bind(actorId, userId),
            env.DB.prepare("UPDATE webhooks SET created_by = ? WHERE created_by = ?").bind(actorId, userId),
          ]
        : [
            env.DB.prepare("DELETE FROM webhooks WHERE created_by = ?").bind(userId),
            env.DB.prepare("DELETE FROM content_objects WHERE created_by = ?").bind(userId),
          ];
      statements.push(...[
        env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM refresh_tokens WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM auth_identities WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM auth_handoffs WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM api_tokens WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM login_failures WHERE identifier = ? OR identifier = ?").bind(deletion.username.toLowerCase(), String(deletion.email ?? "").toLowerCase()),
        env.DB.prepare("DELETE FROM support_messages WHERE thread_id IN (SELECT id FROM support_threads WHERE user_id = ?)").bind(userId),
        env.DB.prepare("UPDATE support_threads SET user_id = NULL, username = ?, subject = ?, context = NULL, access_token_hash = NULL, deleted_at = ? WHERE user_id = ?").bind("Deleted user", "[deleted]", now(), userId),
        env.DB.prepare("UPDATE support_tickets SET user_id = NULL, username = ?, subject = ?, message = ?, context = NULL, reply = NULL, access_token_hash = NULL, deleted_at = ? WHERE user_id = ?").bind("Deleted user", "[deleted]", "[deleted]", now(), userId),
        env.DB.prepare("DELETE FROM email_log WHERE to_address = ?").bind(String(deletion.email ?? "").toLowerCase()),
        env.DB.prepare("DELETE FROM email_verify_tokens WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
        env.DB.prepare("UPDATE account_deletion_intents SET state = 'account_deleted' WHERE id = ? AND state = 'attempts_deleted'").bind(deletion.id),
      ]);
      await env.DB.batch(statements);
    },
    deleteSyncData: async ({ user_id, sync_shard }) => {
      await ensureShardSchema(env, "sync", sync_shard);
      await syncDb(env, sync_shard).batch([
        syncDb(env, sync_shard).prepare("DELETE FROM progress_documents WHERE user_id = ?").bind(user_id),
        syncDb(env, sync_shard).prepare("DELETE FROM sync_document_snapshots WHERE user_id = ?").bind(user_id),
      ]);
    },
    markDone: async (deletion, outcome) => {
      // The actor's users row is already gone on a self-deletion, so the
      // outcome goes on the intent row (no foreign key, survives the delete)
      // in the same batch as the terminal state, never into admin_audit,
      // where actor_id's ON DELETE CASCADE would fail the insert and wedge
      // every retry (migration 0023).
      const columns = accountDeletionCompletionColumns(outcome, now());
      await env.DB.batch([
        env.DB.prepare(ACCOUNT_DELETION_DONE_SQL)
          .bind(columns.completed_at, columns.outcome, columns.exam_step_ran, columns.exam_attempts_removed, deletion.id),
      ]);
    },
  });
}

async function reconcileAccountDeletions(env: Env): Promise<void> {
  if (env.EXAMS_DB) await ensureExamSchema(env);
  const pending = await env.DB.prepare(PENDING_ACCOUNT_DELETION_SQL).all<AccountDeletionIntent>();
  for (const intent of pending.results ?? []) {
    try {
      await completePersistedAccountDeletion(env, intent);
    } catch (error) {
      console.error("account deletion reconciliation failed", { intentId: intent.id, error: String(error) });
    }
  }
}

async function verifyAuditChain(env: Env): Promise<{ valid: boolean; totalRows: number; checkedRows: number; firstBreak: number | null }> {
  const auditKey = env.AUDIT_HMAC_KEY || env.JWT_SECRET;
  // rowid order = insert order; created_at ties must not fork the chain.
  const rows = await env.DB.prepare("SELECT id, action, target_id, detail, prev_hash, row_hash, created_at FROM admin_audit ORDER BY rowid ASC").all<any>();
  const all = rows.results || [];
  if (all.length === 0) return { valid: true, totalRows: 0, checkedRows: 0, firstBreak: null };
  // Retention pruning removes older rows, so the surviving suffix starts at
  // an arbitrary prev_hash. Seed from the first survivor rather than "" —
  // otherwise every verify fails one year after the first audit entry.
  let expectedPrev = all[0].prev_hash || "";
  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    if (r.prev_hash !== expectedPrev) return { valid: false, totalRows: all.length, checkedRows: i, firstBreak: i };
    const chainInput = expectedPrev + (r.action || "") + (r.target_id || "") + (r.detail || "") + String(r.created_at);
    const expectedHash = await hmac(chainInput, auditKey);
    if (r.row_hash !== expectedHash) return { valid: false, totalRows: all.length, checkedRows: i, firstBreak: i };
    expectedPrev = r.row_hash;
  }
  return { valid: true, totalRows: all.length, checkedRows: all.length, firstBreak: null };
}

// ─── M7: Webhook dispatcher ──────────────────────────────────────────────────

const WEBHOOK_EVENTS = {
  USER_REGISTERED: "user.registered",
  CONTENT_PUBLISHED: "content.published",
  CONTENT_APPROVED: "content.approved",
  ACCOUNT_DELETED: "account.deleted",
} as const;

/** Webhook delivery URLs are fetched by the Worker, so a stored hook pointing
 *  at a loopback/private address becomes an SSRF primitive. Webhooks are
 *  admin-created, but defense-in-depth: require HTTPS and reject internal
 *  hostnames, RFC1918/link-local/reserved IP literals — in every textual
 *  encoding (decimal/hex/octal integer forms like 2130706433 or 0x7f000001,
 *  dotted variants, and IPv6-mapped IPv4). */
function validWebhookUrl(raw: string): { ok: true } | { ok: false; reason: string } {
  if (raw.length > 2048) return { ok: false, reason: "Webhook URL is too long" };
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, reason: "Webhook URL is invalid" }; }
  if (url.protocol !== "https:") return { ok: false, reason: "Webhook URL must use https" };
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return { ok: false, reason: "Localhost webhooks are not allowed" };
  for (const suffix of [".local", ".internal", ".lan", ".home", ".corp", ".intranet"]) {
    if (host.endsWith(suffix)) return { ok: false, reason: "Internal webhook hostnames are not allowed" };
  }
  // Reject any hostname that is purely digits/hex/dots — decimal ("2130706433"),
  // hex ("0x7f000001"), octal ("0177.0.0.1") and mixed-form IPv4 encodings all
  // slip past a dotted-quad regex and resolve to attacker-chosen addresses.
  // A legitimate webhook host always contains an alpha DNS label.
  const isDottedQuad = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  if (!isDottedQuad && /^[0-9a-fx.:]+$/.test(host) && /\d/.test(host) && !host.includes(":")) {
    return { ok: false, reason: "Numeric IP encodings are not allowed; use a DNS name" };
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1" || host.startsWith("fe80") || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("::ffff:")) {
      return { ok: false, reason: "Private or reserved webhook addresses are not allowed" };
    }
    return { ok: true };
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((o) => o > 255)) return { ok: false, reason: "Invalid webhook address" };
    const [a, b] = octets;
    const privateOrReserved = a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
    if (privateOrReserved) return { ok: false, reason: "Private or reserved webhook addresses are not allowed" };
  }
  return { ok: true };
}

async function dispatchWebhook(env: Env, event: string, payload: Record<string, unknown>, _log?: Logger): Promise<void> {
  try {
    const hooks = await env.DB.prepare("SELECT * FROM webhooks WHERE enabled = 1 AND events LIKE ?").bind(`%${event}%`).all<any>();
    for (const hook of (hooks.results || [])) {
      const wBody = JSON.stringify({ event, payload, deliveredAt: now() });
      const signature = hook.secret ? await hmac(wBody, hook.secret) : "";
      const wHeaders: Record<string, string> = { "content-type": "application/json" };
      if (signature) wHeaders["x-osler-signature"] = signature;
      const doFire = async (attempt: number): Promise<void> => {
        try {
          const res = await fetch(hook.url, { method: "POST", headers: wHeaders, body: wBody });
          if (!res.ok && attempt < 3) {
            await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000));
            return doFire(attempt + 1);
          }
        } catch {
          if (attempt < 3) {
            await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000));
            return doFire(attempt + 1);
          }
        }
      };
      (async () => { try { await doFire(0); } catch {} })();
    }
  } catch (error: any) {
    const logger = _log || createLogger();
    logger.error("dispatchWebhook failed", { error: error.message, event });
  }
}

// ─── Maintenance cron ────────────────────────────────────────────────────────

/** The single configured cron is hourly; the heavy answer-stat precompute
 *  gates on the UTC hour so it runs at 00:00 and 12:00 without a second,
 *  overlapping trigger (which would double-run every other maintenance job). */
const QSTATS_REFRESH_HOURS = new Set([0, 12]);

/**
 * Rebuild the student-facing answer-stat cache from the raw counter table.
 *
 * Uses the updated_at watermark so a run only recomputes packs whose source
 * actually changed — the raw table is never pruned, so a full scan would grow
 * unbounded. Both the grouped counts and the PERCENTAGES the student renders
 * are computed here, with the privacy min-sample gate applied. Admin keeps
 * reading the raw table at minSample=0.
 */
async function refreshQuestionStatsCache(env: Env): Promise<void> {
  await ensureShardSchema(env, "telemetry");
  const db = telemetryDb(env);
  const minSample = qstatsMinSample(env);
  try {
    const [cached, sources] = await Promise.all([
      db.prepare("SELECT uid, source_max_updated FROM question_choice_stats_cache").all<{ uid: string; source_max_updated: number }>(),
      db.prepare(`SELECT s.uid AS uid, MAX(s.updated_at) AS max_updated,
               MAX(COALESCE(c.min_sample, -1)) AS cached_min_sample
        FROM question_choice_stats s
        LEFT JOIN question_choice_stats_cache c ON c.uid = s.uid
        GROUP BY s.uid
        HAVING MAX(s.updated_at) > COALESCE(c.source_max_updated, -1)
           OR COALESCE(c.min_sample, -1) != ?
        ORDER BY (c.uid IS NULL) DESC, COALESCE(c.computed_at, 0) ASC
        LIMIT 500`).bind(minSample).all<{ uid: string; max_updated: number; cached_min_sample: number }>(),
    ]);
    const watermarks = new Map((cached.results ?? []).map((r) => [r.uid, r.source_max_updated]));
    const computedAt = now();
    for (const source of sources.results ?? []) {
      const staleSource = (watermarks.get(source.uid) ?? -1) < source.max_updated;
      const staleGate = (source.cached_min_sample ?? -1) !== minSample;
      if (!staleSource && !staleGate) continue;
      const rows = await db.prepare(
        "SELECT qid, choice, options_count, count FROM question_choice_stats WHERE uid = ?"
      ).bind(source.uid).all<ChoiceCountRow>();
      const stats = groupChoiceRows(rows.results ?? [], minSample);
      await db.prepare(
        `INSERT INTO question_choice_stats_cache (uid, stats, percentages, computed_at, source_max_updated, min_sample)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           stats = excluded.stats, percentages = excluded.percentages,
           computed_at = excluded.computed_at, source_max_updated = excluded.source_max_updated,
            min_sample = excluded.min_sample`
      ).bind(source.uid, JSON.stringify(stats), JSON.stringify(toPercentages(stats)), computedAt, source.max_updated, minSample).run();
    }
  } catch (error) {
    // Cached reads have a live fallback, so a failed precompute is not fatal.
    console.error("[qstats] cache refresh failed:", error);
  }
}

async function cleanupStale(env: Env, _log?: Logger): Promise<void> {
  const log = _log || createLogger();
  try {
    const cutoff = now() - AUDIT_RETENTION_MS;
    const analyticsCutoff = now() - ANALYTICS_RETENTION_MS;
    // No `PRAGMA foreign_keys = ON` statement: D1 enforces declared foreign
    // keys by default, and a PRAGMA inside a batch is transaction-local, so it
    // was a no-op. Leaving it out also removes the one statement that could
    // abort the whole sweep (a failed statement fails the batch, and the catch
    // below only logs — see JOB-01).
    await env.DB.batch([
      env.DB.prepare("DELETE FROM oauth_states WHERE expires_at < ?").bind(now()),
      env.DB.prepare("DELETE FROM auth_handoffs WHERE expires_at < ?").bind(now()),
      env.DB.prepare("DELETE FROM password_reset_tokens WHERE expires_at < ?").bind(now()),
      env.DB.prepare("DELETE FROM email_verify_tokens WHERE expires_at < ?").bind(now()),
      env.DB.prepare("DELETE FROM login_codes WHERE expires_at < ?").bind(now()),
      env.DB.prepare("DELETE FROM sessions WHERE expires_at < ? OR revoked_at IS NOT NULL").bind(now()),
      env.DB.prepare("DELETE FROM refresh_tokens WHERE expires_at < ? OR revoked_at IS NOT NULL").bind(now()),
      // Lockout rows past their lock window are dead weight - drop them.
      env.DB.prepare("DELETE FROM login_failures WHERE locked_until IS NOT NULL AND locked_until < ?").bind(now() - LOGIN_LOCKOUT_MS),
      env.DB.prepare("DELETE FROM admin_audit WHERE created_at < ?").bind(cutoff),
      // Email delivery log: 90 days of accountability, then drop.
      env.DB.prepare("DELETE FROM email_log WHERE created_at < ?").bind(now() - 90 * 24 * 60 * 60 * 1000),
    ]);
    // Abandoned multipart uploads: a crashed tab never calls abort, and the
    // Workers R2 API exposes no listMultipartUploads, so D1-tracked
    // in-flight uploads are the only record of staged parts still billing.
    // Abort whatever is older than UPLOAD_EXPIRY_MS and forget it. Bounded
    // per run; the remainder ages into the next cron.
    if (env.CONTENT) {
      try {
        const stale = await env.DB.prepare(
          "SELECT upload_id, r2_key FROM content_uploads WHERE touched_at < ? LIMIT ?"
        ).bind(now() - UPLOAD_EXPIRY_MS, planLimits().staleUploadAbortLimit).all<{ upload_id: string; r2_key: string }>();
        for (const row of stale.results) {
          try { await env.CONTENT.resumeMultipartUpload(row.r2_key, row.upload_id).abort(); } catch { }
          await env.DB.batch([
            env.DB.prepare("DELETE FROM content_upload_parts WHERE upload_id = ?").bind(row.upload_id),
            env.DB.prepare("DELETE FROM content_uploads WHERE upload_id = ?").bind(row.upload_id),
          ]).catch(() => {});
        }
        if (stale.results.length > 0) log.info(`purged ${stale.results.length} stale multipart uploads`);
      } catch (error: any) {
        log.error("stale upload purge failed", { error: error.message });
      }
    }
    // Telemetry tables live in the telemetry shard when bound (falls back to
    // the primary DB otherwise), so they are pruned in their own batch — a
    // D1 batch cannot span two databases.
    await ensureShardSchema(env, "telemetry");
    const tdb = telemetryDb(env);
    // Incremental daily rollup — replaces the old "recompute the last 2 days
    // every hour" pass (~50k row scans × 24 runs = 1.2M reads/day at the
    // write cap). Days are finalized exactly once: ingest clamps client
    // timestamps to the last hour (see handleAnalyticsEvents), so a closed
    // UTC day can stop receiving events one hour after it ends. Each run
    // recomputes — fully and idempotently — only the days that are not yet
    // final, which in steady state is yesterday for the first cron run past
    // 01:00 and nothing for the remaining 23 runs. A missed run (or an
    // outage) self-heals on the next one, since the window advances from the
    // persisted marker, not from wall-clock recency.
    const t = now();
    const finalizableBeforeIso = utcDateString(t - 3_600_000); // strictly older days only
    const state = await tdb
      .prepare("SELECT last_day FROM analytics_rollup_state WHERE id = 1")
      .first<{ last_day: string }>()
      .catch(() => null);
    // Every day <= last_day is already final; scanning resumes at the next
    // day. No marker yet (fresh install) ⇒ re-verify the last 3 closed days.
    const sinceDay = state?.last_day && Number.isFinite(Date.parse(state.last_day))
      ? state.last_day
      : utcDateString(t - 4 * 86_400_000);
    const windowStart = Date.parse(sinceDay) + 86_400_000;      // first non-final day
    const windowEnd = Date.parse(finalizableBeforeIso);         // first not-yet-finalizable day
    const lastFinalizedIso = utcDateString(Date.parse(finalizableBeforeIso) - 86_400_000);
    await tdb.batch([
      ...(Number.isFinite(windowStart) && Number.isFinite(windowEnd) && windowEnd > windowStart
        ? [
          tdb.prepare(`INSERT INTO analytics_daily (day, event_type, events)
        SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, event_type, COUNT(*) AS events
        FROM analytics_events WHERE created_at >= ? AND created_at < ? GROUP BY day, event_type
        ON CONFLICT(day, event_type) DO UPDATE SET events = excluded.events`).bind(windowStart, windowEnd),
          // Per-day distinct-tab counts: analytics_day_stats carries one row
          // per day so the admin overview can total a range over ~30 tiny
          // rollup rows instead of a COUNT(DISTINCT session_id) scan of
          // every raw event in range (the single largest D1 read the
          // instance made - 100K+ rows per call). Days are only finalized
          // once in this table, so a range spanning pre-rollup days reports
          // those days' sessions as 0 - the counts resume being exact from
          // the day the table was created.
          tdb.prepare(`INSERT INTO analytics_day_stats (day, sessions)
        SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, COUNT(DISTINCT session_id) AS sessions
        FROM analytics_events WHERE created_at >= ? AND created_at < ? GROUP BY day
        ON CONFLICT(day) DO UPDATE SET sessions = excluded.sessions`).bind(windowStart, windowEnd),
        ]
        : []),
      // MAX() keeps the marker monotonic across clock jitter; ISO dates
      // compare correctly as strings.
      tdb.prepare(`INSERT INTO analytics_rollup_state (id, last_day) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET last_day = MAX(last_day, excluded.last_day)`).bind(lastFinalizedIso),
      // Retention prune. DELETEs bill as row writes too (D1 counts the
      // removed rows and the index entries they drop, ~4 per event row), so
      // the prune is BOUNDED rather than one unbounded DELETE. Sized for
      // steady state: the table gains ~8K event rows/day after pings stopped
      // being rows, and each run removes at most 500, so 24 runs/day give
      // ~12K/day of capacity - comfortably above inflow, with a fixed
      // worst-case billing ceiling (~12K rows x ~4) even if a future traffic
      // spike outruns it. A retention SHORTENING is a separate, deliberate
      // operation (see ANALYTICS_RETENTION_MS): the backlog it creates must be
      // drained in planned chunks, because this bound would otherwise sit
      // maxed for weeks and bill the delete path every day.
      tdb.prepare("DELETE FROM analytics_events WHERE id IN (SELECT id FROM analytics_events WHERE created_at < ? LIMIT ?)").bind(analyticsCutoff, planLimits().pruneRowsPerRun),
      // Presence rows expire one day after their last heartbeat: the table
      // only needs to answer "who is live right now" (5-minute window), so
      // this keeps it at one row per tab-session seen today.
      tdb.prepare("DELETE FROM analytics_presence WHERE last_seen < ?").bind(t - 24 * 60 * 60 * 1000),
      // Daily write-cap counters: keep ~90 days for trend debugging, then drop.
      telemetryDb(env).prepare("DELETE FROM daily_counters WHERE day < ?").bind(utcDateString(now() - 90 * 24 * 60 * 60 * 1000)),
      // Choice-stats respondent rows: only needed to dedup contributors;
      // past this window a contributor may legitimately count again. The
      // choice AGGREGATES in question_choice_stats are never pruned.
      // Bounded like the event prune: steady state deletes what the day wrote
      // (~2.6K rows), and a bound keeps a backlog from billing the whole table
      // in one hourly burst.
      telemetryDb(env).prepare("DELETE FROM question_choice_respondents WHERE rowid IN (SELECT rowid FROM question_choice_respondents WHERE created_at < ? LIMIT ?)").bind(now() - QBANK_STATS_RESPONDENT_RETENTION_MS, planLimits().pruneRowsPerRun),
      // Question-quality idempotency ledger: only needed long enough that a
      // device re-pushing an old session cannot double-count. The per-item
      // AGGREGATES it protects are never pruned. WITHOUT ROWID, so the delete
      // targets the composite key rather than a rowid.
      telemetryDb(env).prepare("DELETE FROM question_item_sources WHERE (user_id, session_id) IN (SELECT user_id, session_id FROM question_item_sources WHERE created_at < ? LIMIT ?)").bind(now() - QUESTION_QUALITY_SOURCE_RETENTION_MS, planLimits().pruneRowsPerRun),
    ]);

    // Spent and expired assistant proposals live in the main database, not the
    // telemetry one: the table only has to answer "was this used", so a day
    // past expiry is enough to keep one. Best-effort, like every other prune.
    await env.DB.prepare("DELETE FROM ai_assistant_proposals WHERE expires_at < ?")
      .bind(now() - 24 * 60 * 60 * 1000)
      .run()
      .catch(() => undefined);

    // The admin assistant's conversations go the same way, on the same pass:
    // a row is kept 30 days after its last change, so the history an admin
    // comes back to is the recent one and nothing older lingers in the table.
    await env.DB.prepare("DELETE FROM ai_assistant_conversations WHERE updated_at < ?")
      .bind(now() - 30 * 24 * 60 * 60 * 1000)
      .run()
      .catch(() => undefined);
    log.info("cleanupStale completed");
  } catch (error: any) {
    log.error("cleanupStale failed", { error: error.message });
  }
}

/** Run a per-item cron batch without letting one bad object abort the rest. */
export async function runScheduledBatch<T extends { id?: string }>(
  items: T[],
  label: string,
  run: (item: T) => Promise<void>,
  log: { error(message: string, meta?: Record<string, unknown>): void },
): Promise<void> {
  for (const item of items) {
    try {
      await run(item);
    } catch (error: any) {
      // A missing binding, ownership collision or live divergence on ONE
      // pack must not skip every other scheduled publish/unpublish.
      log.error(`scheduled ${label} failed`, { contentId: item.id, error: error?.message });
    }
  }
}

// M3: Content scheduling — part of the cron handler
async function processScheduledContent(env: Env, _log?: Logger): Promise<void> {
  const log = _log || createLogger();
  try {
    const t = now();
    // Both stamps elapsed: clear them without publishing, otherwise the
    // unpublish pass would flip a manual publish immediately afterwards.
    const elapsed = await env.DB.prepare(
      "SELECT id FROM content_objects WHERE status = 'draft' AND scheduled_publish_at IS NOT NULL AND scheduled_publish_at <= ? " +
      "AND scheduled_unpublish_at IS NOT NULL AND scheduled_unpublish_at <= ?"
    ).bind(t, t).all<{ id: string }>();
    for (const row of elapsed.results || []) {
      await env.DB.prepare("UPDATE content_objects SET scheduled_publish_at = NULL, scheduled_unpublish_at = NULL WHERE id = ?").bind(row.id).run();
    }
    // A window already fully elapsed must not be published at all — the
    // unpublish pass below would immediately revert it, flapping every hour.
    const toPublish = await env.DB.prepare(
      "SELECT * FROM content_objects WHERE scheduled_publish_at IS NOT NULL AND scheduled_publish_at <= ? " +
      "AND (scheduled_unpublish_at IS NULL OR scheduled_unpublish_at > ?) AND status = 'draft'"
    ).bind(t, t).all<any>();
    await runScheduledBatch(toPublish.results || [], "publish", async (obj) => {
      // Bare status updates never reached R2 or the manifest, so students
      // could not see scheduled content. Use the real publish path.
      await publishContentObject(env, obj.id, obj.created_by || "system", null, { silent: true });
      await env.DB.prepare("UPDATE content_objects SET scheduled_publish_at = NULL WHERE id = ?").bind(obj.id).run();
      await auditLog(env, obj.created_by, "scheduled_publish", obj.id, { title: obj.title }, log);
      log.info("scheduled publish", { contentId: obj.id, title: obj.title });
    }, log);
    const toUnpublish = await env.DB.prepare(
      "SELECT * FROM content_objects WHERE scheduled_unpublish_at IS NOT NULL AND scheduled_unpublish_at <= ? AND status = 'published'"
    ).bind(t).all<any>();
    await runScheduledBatch(toUnpublish.results || [], "unpublish", async (obj) => {
      await unpublishContentObject(env, obj.id, obj.created_by || "system");
      await env.DB.prepare("UPDATE content_objects SET scheduled_unpublish_at = NULL WHERE id = ?").bind(obj.id).run();
      await auditLog(env, obj.created_by, "scheduled_unpublish", obj.id, { title: obj.title }, log);
      log.info("scheduled unpublish", { contentId: obj.id, title: obj.title });
    }, log);
  } catch (error: any) {
    log.error("processScheduledContent failed", { error: error.message });
  }
}

// ─── Admin helpers ───────────────────────────────────────────────────────────

const ADMIN_ROLES = new Set(["admin", "content_admin"]);

function isAdmin(session: SessionRow | null): boolean { return session?.user?.role === "admin"; }
function isAdminOrContent(session: SessionRow | null): boolean { return ADMIN_ROLES.has(session?.user?.role ?? ""); }

// ─── Content access (students only) ──────────────────────────────────────────
//
// Course content is for students — the ones who signed in and the ones who
// never made an account. Both must work, so a content request is authorized by
// EITHER a signed guest credential (guest-credential.ts: no D1 row, verified by
// HMAC alone) or a real session bearer.
//
// This check runs BEFORE any cache lookup on every content route. Workers do
// not auto-cache responses, but these routes put bodies in the Cache API by
// hand, and a cache read that happens before authorization would hand a cached
// pack to whoever asked next. Authorizing first makes the cache an
// optimization behind the gate instead of a bypass in front of it. The cache
// KEY stays credential-free on purpose: the bytes are identical for every
// student, so keying per guest would shatter a lecture hall's hit rate (and
// re-bill R2 per device) while protecting nothing.
async function contentAccessGranted(request: Request, env: Env, ctx: ExecutionContext | undefined, url: URL): Promise<boolean> {
  // Which cohort this request is for, and which one is the instance default.
  // A request that never went through withCohort() (a unit test, the cron
  // handler) reads as the default cohort, which is the pre-cohort behaviour.
  const current = env.COHORT ?? DEFAULT_COHORT;
  const instanceDefault = env.COHORT_DEFAULT ?? DEFAULT_COHORT;
  // One identity, resolved once (pack-access.ts): guest credential, then media
  // token, then session bearer — the same order this check has always used,
  // and the same answer the paid verdict and the bucket guard get, so a paid
  // content request pays one session read instead of three.
  try {
    const reader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
    // Staff read across cohorts; a student reads the cohort they belong to;
    // a guest credential belongs to the cohort it was minted for. On the
    // default cohort every student is allowed, exactly as before.
    return readerCoversCohort(reader, current, instanceDefault);
  } catch {
    // A D1 failure must not turn the gate into an open door.
    return false;
  }
}

/* ──────────────────────────── paid access ────────────────────────────────── */

/**
 * The paid-pack verdict for a content request.
 *
 * The decision itself lives in pack-access.ts, because this route is no longer
 * the only door onto a pack: the search index, the MCP tools and the manifests
 * ask the same function. What stays here is the ordering, which is the security
 * property — the verdict runs AFTER the credential and cohort check and BEFORE
 * the cache lookup, so an unentitled reader can neither reach a cached copy nor
 * populate one.
 */
async function paidContentVerdict(
  request: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
  url: URL,
): Promise<{ paidPack: string | null; allowed: boolean; error?: string; code?: string; status?: number }> {
  const billing = billingSettings();
  if (!billing.paidPacks.length) return { paidPack: null, allowed: true };
  let contentPath = url.pathname.slice("/v1/content/".length);
  try {
    contentPath = decodeURIComponent(contentPath);
  } catch {
    return { paidPack: null, allowed: true };
  }
  const reader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
  const verdict = await packAccessFor({ db: env.DB, reader, contentPath, billing });
  if (verdict.allowed) return { paidPack: verdict.paid ? verdict.packId : null, allowed: true };
  return { paidPack: verdict.packId, allowed: false, status: verdict.status, code: verdict.code, error: verdict.error };
}

/**
 * The per-user sync budget, raised by a plan that grants more.
 *
 * No billing configured, or no plan that sets a storage size, means no query:
 * an instance that does not sell storage pays exactly what it paid before this
 * existed. When a plan does set one, this is a single indexed read.
 */
async function userStorageLimit(env: Env, user: { id: string; cohort_id?: string | null }): Promise<number> {
  const billing = billingSettings();
  if (!billing.plans.some((plan) => plan.storageBytes)) return MAX_USER_STORAGE_BYTES;
  const rows = await readEntitlementsForUser(env.DB, user.id, user.cohort_id ?? null);
  return storageLimitFor(MAX_USER_STORAGE_BYTES, resolveAccess(rows, billing, Date.now()));
}

/** The cohort this request's env belongs to (see tenant.ts). Envs built by
 *  hand — tests, the cron handler before it scopes an iteration — read as the
 *  default cohort, which is the pre-cohort behaviour. */
function cohortOf(env: Env): string {
  return env.COHORT ?? DEFAULT_COHORT;
}

function adminPublicUser(user: UserRow) {
  return { id: user.id, username: user.username, displayName: user.display_name, role: user.role, email: user.email ?? null, cohortId: user.cohort_id ?? null, createdAt: user.created_at, updatedAt: user.updated_at ?? user.created_at };
}

/* R2 key helpers */
function r2Draft(base: string)     { return `${base}/draft.json`; }
function r2Pending(base: string)   { return `${base}/pending.json`; }
function r2Published(base: string) { return `${base}/published.json`; }

/** Asset folders a pack can carry: `images/` for card/question images, `media/`
 *  for audio and video. Mirrors the manifest generator's ASSET_FOLDERS. */
const PACK_ASSET_FOLDERS = ["images", "media"] as const;

async function r2Get(env: Env, key: string): Promise<string | null> {
  if (!env.CONTENT) return null;
  const obj = await env.CONTENT.get(key);
  if (!obj) return null;
  return obj.text();
}

async function r2Put(env: Env, key: string, text: string, contentType = "application/json"): Promise<void> {
  if (!env.CONTENT) throw new Error("Content storage not configured");
  await env.CONTENT.put(key, text, { httpMetadata: { contentType } });
}

async function r2Delete(env: Env, key: string): Promise<void> {
  if (!env.CONTENT) return;
  await env.CONTENT.delete(key);
}

/** Write bundle assets into a pack's draft base (import route). Mirrors the
 *  MCP writeImportAssets reporting: per-file failures collect inline instead
 *  of failing the entry whose body already landed. Caps at 50 files / 5 MB
 *  each so one bundle cannot exhaust the invocation. */
async function writeImportAssetsHttp(env: Env, r2Base: string, assets: unknown): Promise<{ uploaded: number; failed: { path: string; error: string }[] }> {
  const list: any[] = Array.isArray(assets) ? assets.slice(0, ROUNDTRIP_MAX_ASSETS) : [];
  const failed: { path: string; error: string }[] = [];
  let uploaded = 0;
  for (const a of list) {
    let rel = "";
    try {
      rel = assertImportAssetShape(a);
      let payload: Uint8Array | string;
      let contentType: string;
      if (typeof a?.dataUri === "string" && a.dataUri) {
        const uri: string = a.dataUri;
        const comma = uri.indexOf(",");
        const meta = uri.startsWith("data:") ? uri.slice(5, comma === -1 ? undefined : comma) : "";
        const bytes = base64ToBytes((comma === -1 ? uri : uri.slice(comma + 1)).replace(/\s+/g, ""));
        if (!bytes.length) throw new Error("Empty asset payload");
        if (bytes.length > ROUNDTRIP_ASSET_FILE_BYTES) throw new Error("Asset larger than 5 MB");
        payload = bytes;
        const mime = meta.split(";")[0];
        contentType = mime && mime !== "application/octet-stream" ? mime : guessImageContentType(rel);
      } else if (typeof a?.text === "string") {
        payload = a.text;
        const guessed = guessImageContentType(rel);
        contentType = guessed === "application/octet-stream" ? "text/plain" : guessed;
      } else {
        throw new Error("asset needs dataUri or text");
      }
      if (!env.CONTENT) throw new Error("Content storage not configured");
      await env.CONTENT.put(`${r2Base}/${rel}`, payload, { httpMetadata: { contentType } });
      uploaded += 1;
    } catch (e: any) {
      failed.push({ path: rel || String(a?.path ?? "?"), error: String(e?.message ?? e) });
    }
  }
  if (Array.isArray(assets) && assets.length > ROUNDTRIP_MAX_ASSETS) {
    failed.push({ path: `…${assets.length - ROUNDTRIP_MAX_ASSETS} more`, error: `At most ${ROUNDTRIP_MAX_ASSETS} assets per pack` });
  }
  return { uploaded, failed };
}

/** Delete every key under a managed base (content/<type>/<uuid>/), including
 *  the doc keys (draft/pending/published) and any images/ — so a delete never
 *  leaves orphaned managed objects behind. Returns the number of keys removed. */
async function deleteManagedBase(env: Env, base: string, log?: OpLedger): Promise<number> {
  if (!env.CONTENT) return 0;
  let deleted = 0;
  let cursor: string | undefined = undefined;
  // Budget-aware: one managed pack is normally a handful of keys, but an
  // unbounded page×delete loop can exceed the invocation cap on a pack that
  // shipped hundreds of images. Stops with the ledger when one is supplied.
  const reserve = log ? opReserve(log.cap) : 0;
  for (let page = 0; page < (log ? listingPageCap(log, reserve) : 10); page++) {
    if (log && log.used >= log.cap - reserve) break;
    if (log) log.used += 1;
    const listed: any = await env.CONTENT.list({ prefix: base + "/", limit: 1000, cursor });
    if (!listed || !listed.objects) break;
    for (const o of listed.objects) {
      await env.CONTENT.delete(o.key);
      if (log) log.used += 1;
      deleted += 1;
      if (log && log.used >= log.cap - reserve) { cursor = undefined; break; }
    }
    if (log && log.used >= log.cap - reserve) break;
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return deleted;
}

/**
 * What the last publish of each object managed to copy into its published
 * folder. The publish already succeeded (the body is live), so the honest
 * signal is this per-object record, which the HTTP response and the audit trail
 * read: a half-copied pack otherwise shows up much later as images randomly
 * 404ing in the student app.
 */
const lastAssetCopyReports = new Map<string, AssetCopyResult>();

/**
 * Guarded registry insert for the adopt paths.
 *
 * Every caller reads the registry first, filters candidates, then writes —
 * which leaves a window where two runs (an MCP agent and a UI click, or two
 * admins) both decide the same raw pack is unadopted. `r2_key_base` is
 * UNIQUE but is derived from a freshly minted id, so it never catches that:
 * both rows land, the Content Studio shows the pack twice, and whichever
 * publishes last silently overwrites the other's student-facing copy.
 *
 * The guard moves the check into the INSERT so SQLite decides atomically —
 * `SELECT … WHERE NOT EXISTS` is part of the same statement. The extra
 * trailing bind is the key the guard matches. A losing run gets
 * `meta.changes === 0`, which callers count so `backfilled` never claims a
 * pack another run adopted.
 */
function adoptInsertStmt(env: Env) {
  return env.DB.prepare(
    "INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, published_r2_key, origin_r2_key, created_by, created_at, updated_at, reviewed_by, reviewed_at, cohort_id) " +
    "SELECT ?, ?, ?, ?, 'en', 'published', ?, ?, ?, ?, ?, ?, ?, ? " +
    "WHERE NOT EXISTS (SELECT 1 FROM content_objects WHERE published_r2_key = ? AND cohort_id = ?)",
  );
}

/** Rows an adopt batch actually inserted — a guarded insert reports 0 when a
 *  concurrent run won the key. */
function countInserted(results: any[] | undefined): { inserted: number; skipped: number } {
  let inserted = 0;
  let skipped = 0;
  for (const r of results ?? []) {
    if (typeof r?.meta?.changes === "number") {
      if (r.meta.changes > 0) inserted += r.meta.changes;
      else skipped += 1;
    } else {
      inserted += 1;
    }
  }
  return { inserted, skipped };
}

const CONTENT_TYPE_TO_CATEGORY: Record<string, string> = {
  quiz: "qbank", bank: "qbank", written: "qbank", mixed: "qbank",
  flashcard: "flashcard", osce: "osce",
  library: "library", video: "videos",
};

/** Reverse of CONTENT_TYPE_TO_CATEGORY — for a given R2 content-files/
 *  category folder, which content_types might publish into it.
 *  Used by the unified browser's /by-r2-key lookup. */
const CATEGORY_TYPE_TO_TYPE: Record<string, string[]> = {
  qbank: ["quiz", "bank", "written", "mixed"],
  flashcard: ["flashcard"],
  osce: ["osce"],
  library: ["library"],
  videos: ["video"],
};

/** Publish-location tables live in r2-keys.ts (resolvePublishDestination). */

export async function hybridPublish(env: Env, obj: any, body: string, targetPath?: string | null, opts?: { allowMove?: boolean; force?: boolean; silent?: boolean }): Promise<{ hybridKeys: string[]; moved: boolean; previousKey: string | null; publishedKey: string; assets: AssetCopyResult }> {
  const category = CONTENT_TYPE_TO_CATEGORY[obj.content_type] ?? obj.content_type;
  // One resolver for derivation, guards, and the write itself — the key the
  // guards check is always the key the publish writes (see r2-keys.ts).
  const dest = resolvePublishDestination(obj, category, targetPath);
  let fileSegment = dest.fileSegment;
  const derived = dest.derived;
  let r2Key = dest.r2Key;
  // Collision hardening: derived slug may clash with an existing published pack
  // (same title). Make it unique by appending short id, then persist the
  // resolved target for future publishes so the location is stable.
  if (derived) {
    try {
      const clash = await env.DB.prepare("SELECT id FROM content_objects WHERE published_r2_key = ? AND id != ? AND cohort_id = ?").bind(r2Key, obj.id, cohortOf(env)).first<any>();
      if (clash) {
        const tail = obj.r2_key_base.split("/").pop() || "x";
        const suffix = tail.slice(0, 8).toLowerCase();
        if (obj.content_type === "library") {
          fileSegment = fileSegment.replace(/\.md$/, `-${suffix}.md`);
        } else {
          const parts = fileSegment.split("/");
          const slugPart = parts[0];
          fileSegment = `${slugPart}-${suffix}/${parts.slice(1).join("/")}`;
        }
        r2Key = `content-files/${category}/${fileSegment}`;
      }
    } catch {}
    const toStore = obj.content_type === "library" ? fileSegment : fileSegment.split("/").slice(0, -1).join("/");
    try {
      await env.DB.prepare("UPDATE content_objects SET target_path = ? WHERE id = ?").bind(toStore, obj.id).run();
      (obj as any).target_path = toStore;
    } catch {}
  }
  if (!env.CONTENT) return { hybridKeys: [], moved: false, previousKey: obj.published_r2_key ?? null, publishedKey: obj.published_r2_key ?? "", assets: { written: [], failed: [], scanned: 0, truncated: false, skipped: [] } };
  // Move guard: publishing follows the target path, so a stale stored target
  // would silently relocate the student-facing file. Refuse unless the move
  // is explicit.
  const { moved, previousKey } = assertNoSilentMove(obj.published_r2_key, r2Key, opts?.allowMove === true);
  // Ownership guard: another live pack already serves from this key. The
  // UNIQUE index below would fail loudly anyway — this names the owner so the
  // caller knows to unpublish it first instead of debugging a constraint.
  try {
    const owner = await env.DB.prepare("SELECT id, title FROM content_objects WHERE published_r2_key = ? AND id != ? AND cohort_id = ?").bind(r2Key, obj.id, cohortOf(env)).first<any>();
    if (owner) {
      throw new Error(`Refusing to publish: "${r2Key}" already serves students from "${owner.title ?? owner.id}". Unpublish that pack first, then publish this one.`);
    }
  } catch (e: any) {
    if (e?.message?.startsWith("Refusing to publish")) throw e;
  }
  // A silent publish skips the edit-event pipeline entirely — that is the
  // resource saving for minor fixes: no old-body read (unless the divergence
  // guard needs it), no per-question hashes, no manifest lookup, no D1 write.
  // Library packs are Markdown, not question JSON, so nothing to diff there.
  // Exam packs carry the answer key and are never published to the public
  // content routes; a diff payload on the public edit-events endpoint would
  // leak question text, so they are excluded here too.
  // Only QBank questions write the progress records the client checks.
  // Flashcards/OSCE/library/video would produce events no student could match.
  const wantsEditEvents = opts?.silent !== true && category === "qbank" && !!env.CONTENT;
  let priorBody: string | null = null;
  if (wantsEditEvents || (opts?.force !== true && (obj as any).published_body_sha1)) {
    try { priorBody = await r2Get(env, r2Key); } catch { priorBody = null; }
  }
  // Live-divergence guard: a hotfix (or any out-of-band write) that landed
  // after the last publish must not be silently reverted by publishing a
  // stale draft. Rows without a recorded baseline (pre-migration, adopted)
  // only record it here. A byte-identical re-publish always passes — there
  // is nothing to lose, which is also what lets publish-after-sync through.
  if (opts?.force !== true && (obj as any).published_body_sha1) {
    const check = await checkLiveDivergence({ storedSha: (obj as any).published_body_sha1, liveBody: priorBody, newBody: body });
    if (check.diverged) throw new Error(liveDivergenceMessage(r2Key, check));
  }
  const ct = obj.content_type === "library" ? "text/markdown" : "application/json";
  await env.CONTENT.put(r2Key, body, { httpMetadata: { contentType: ct } });

  // Remember the student-facing key so the admin UI and adopt() can match
  // this object to its published file even when a custom targetPath was used
  // (the basename match only covers the default "<objectId>.json" shape).
  // Best-effort: a not-yet-migrated DB (missing the column) must not fail
  // the publish itself.
  try {
    await env.DB.prepare("UPDATE content_objects SET published_r2_key = ?, published_body_sha1 = ? WHERE id = ?").bind(r2Key, await sha1Hex(body), obj.id).run();
  } catch (e) {
    console.error("published_r2_key update failed:", e);
    let landed = false;
    try {
      await env.DB.prepare("UPDATE content_objects SET published_r2_key = ? WHERE id = ?").bind(r2Key, obj.id).run();
      landed = true;
    } catch (e2) {
      console.error("published_r2_key update failed twice:", e2);
    }
    if (!landed) {
      // Both writes failed, so the body is live at r2Key and no row claims it.
      // Two things follow from that and both are silent: the ownership guard
      // above only sees published_r2_key, so the next pack whose derived key
      // lands here is told the key is free and overwrites this body; and this
      // object's row still points at the previous key, so the admin panel and
      // the student-side resolver disagree about where the pack lives.
      // Read the row back before believing the error, then fail the publish
      // rather than answer "published" over a half-applied write.
      let recorded: any = null;
      try {
        recorded = await env.DB.prepare("SELECT published_r2_key FROM content_objects WHERE id = ?").bind(obj.id).first<any>();
      } catch (readError) {
        console.error("published_r2_key readback failed:", readError);
      }
      if (recorded?.published_r2_key !== r2Key) {
        throw new Error(
          `Publish half-applied: the body is live at "${r2Key}" but the database did not record it (row still says "${recorded?.published_r2_key ?? previousKey ?? "nothing"}"). ` +
          `The key is now unowned, so another pack may publish over it, and this pack's row points at the old location. Re-publish this pack once the database is writable.`,
        );
      }
    }
  }

  const hybridKeys: string[] = [r2Key];
  // Asset copy report for this publish: what did not reach the published
  // folder. The body is already live by the time this is known, so the honest
  // signal is a per-object record the response and the audit row can read. A
  // half-copied pack otherwise shows up much later as images randomly 404ing
  // in the student app.
  let assetReport: AssetCopyResult = { written: [], failed: [], scanned: 0, truncated: false, skipped: [] };
  // Asset listing + per-asset get/put draw from this one ledger, so a pack
  // with hundreds of images stops with headroom left for the DB writes and
  // manifest rebuild rather than dying on the invocation cap.
  const hybridLog: OpLedger = ledgerFrom(env);

  // ── Copy images (and any other asset files) from the draft's `images/`
  //    and `media/` folders to the published location so they're reachable
  //    from the student-facing article/quiz/video. The student-side resolver
  //    looks images up at `<publishedDir>/images/<name>` (see
  //    src/lib/osler/articles.ts and src/lib/osler/richtext.ts) and R2-hosted
  //    videos at `<publishedDir>/media/<name>` (see src/lib/osler/videos.ts).
  //    Drafts keep their assets at `<r2_key_base>/images/<name>` and
  //    `<r2_key_base>/media/<name>`, so we list those and copy each one to
  //    `content-files/<category>/<publishedDir>images/<name>` (resp. media/).
  //    We don't delete the draft copies — they're needed for re-publishing.
  //    The `media/` pass runs for video packs only — every list() is a billed
  //    subrequest on the free-plan cap, so plain articles/quizzes keep the
  //    original single-prefix behavior.
  //    The listing is the source of truth: whatever sits in the pack's object
  //    store ships, and anything that fails to copy is reported (see
  //    src/pack-assets.ts) instead of dropped behind a successful publish.
  {
    const publishedDir = fileSegment.includes("/")
      ? fileSegment.slice(0, fileSegment.lastIndexOf("/") + 1)
      : "";
    const dstPrefix = `content-files/${category}/${publishedDir}`;
    const assetFolders = obj.content_type === "video" ? ["images", "media"] : ["images"];
    assetReport = await copyPackAssets(env, `${obj.r2_key_base}/`, dstPrefix, assetFolders, hybridLog);
    hybridKeys.push(...assetReport.written);
    if (assetReport.truncated) {
      console.warn("asset copy truncated (invocation budget)", obj.id);
    }
    if (assetReport.failed.length) {
      // Not thrown: the body is published and a retry would rewrite it. The
      // response carries the count and the audit row the keys, so a gap is
      // visible at publish time instead of from a student's 404.
      console.error("asset copy incomplete:", obj.id, assetReport.failed.slice(0, 10));
    }
    // A body that points at an asset the copy never produced is a broken pack
    // even when every listed object copied, so fold those references into the
    // same failure list. Files already at the destination count as produced:
    // the republish path skips them, and counting them here reported a healthy
    // pack as sixteen broken images.
    const failedBefore = assetReport.failed.length;
    assetReport = withMissingReferences(assetReport, body, dstPrefix, assetFolders);
    if (assetReport.failed.length > failedBefore) {
      console.error("published body references assets that are not in the published folder:", obj.id, assetReport.failed.slice(failedBefore, failedBefore + 20));
    }
  }

  try {
    await updateManifestIncremental(env, category, [fileSegment], hybridLog);
  } catch (e) {
    try { await regenerateManifestForCategory(env, category, hybridLog); } catch (e2) { console.error("manifest regen failed:", e2); }
  }
  // Record what changed for students who solved it before this publish.
  // Runs after the manifest write so the leaf uid/title are the ones students
  // actually see, and is best-effort — a diff failure must never fail a publish.
  if (wantsEditEvents && priorBody) {
    try {
      const edits = diffPublishedBodies(priorBody, body);
      if (edits) {
        const fp = fileSegment.includes("/") ? fileSegment.slice(0, fileSegment.lastIndexOf("/")) : "";
        const version = await readContentVersion(env);
        // The client compares version stamps; an empty one would make every
        // edit permanently invisible (Number("") === 0). Skip the event —
        // the publish itself still succeeded.
        if (version) {
          const leaf = await findManifestLeaf(env, category, fp);
          await recordContentEditEvent(env, {
            packUid: leaf?.uid ?? buildUid(CATEGORY_TYPE_MAP[category] ?? obj.content_type, fp ? fp.split("/") : []),
            packTitle: leaf?.title ?? String(obj.title ?? ""),
            category,
            contentVersion: version,
            edits,
            changedTotal: edits.length,
          });
        }
      }
    } catch (e) {
      console.error("content edit event hook failed:", e);
    }
  }
  lastAssetCopyReports.set(obj.id, assetReport);
  return { hybridKeys, moved, previousKey, publishedKey: r2Key, assets: assetReport };
}

/** Helper for publishing a content object from MCP or API. */
async function publishContentObject(env: Env, objectId: string, reviewerId: string, targetPath?: string | null, opts?: { allowMove?: boolean; force?: boolean; silent?: boolean }): Promise<{ ok: boolean; hybridKeys: string[]; moved: boolean; previousKey: string | null; publishedKey: string; assetsCopied: number; assetsFailed: number; assetsTruncated: boolean; assetsSkipped: number; assetsFailedKeys: string[] }> {
  if (!env.CONTENT) throw new Error("Content storage not configured");
  const obj = await env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(objectId).first<any>();
  if (!obj) throw new Error("Content object not found");
  const draft = (await r2Get(env, r2Draft(obj.r2_key_base))) ?? (await r2Get(env, r2Pending(obj.r2_key_base)));
  if (!draft) throw new Error("Draft content is empty");
  if (targetPath) {
    try {
      await env.DB.prepare("UPDATE content_objects SET target_path = ? WHERE id = ?").bind(targetPath, objectId).run();
      obj.target_path = targetPath;
    } catch {}
  }
  const pub = await hybridPublish(env, obj, draft, targetPath, opts);
  // The published slot mirrors the draft only once the student file actually
  // landed — writing it before hybridPublish meant a refused publish (move
  // guard, live-divergence guard) left the slot ahead of the file, and the
  // next editor load showed bytes students never saw.
  await r2Put(env, r2Published(obj.r2_key_base), draft);
  const hybridKeys = pub.hybridKeys;
  await env.DB.prepare("UPDATE content_objects SET status = 'published', reviewed_by = ?, reviewed_at = ?, rejection_reason = NULL, updated_at = ? WHERE id = ?")
    .bind(reviewerId, now(), now(), objectId)
    .run();
  return { ok: true, hybridKeys, moved: pub.moved, previousKey: pub.previousKey, publishedKey: pub.publishedKey, assetsCopied: pub.assets.written.length, assetsFailed: pub.assets.failed.length, assetsTruncated: pub.assets.truncated, assetsSkipped: pub.assets.skipped.length, assetsFailedKeys: pub.assets.failed.map((f) => f.key) };
}

/** Helper for unpublishing a content object from MCP or API. */
async function unpublishContentObject(env: Env, objectId: string, actorId: string): Promise<{ ok: boolean }> {
  const obj = await env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(objectId).first<any>();
  if (!obj) throw new Error("Content object not found");
  const staleKey = obj.published_r2_key;
  if (staleKey && env.CONTENT) {
    try { await env.CONTENT.delete(staleKey); } catch (e) { console.error("unpublish r2 cleanup failed:", e); }
  }
  // published_body_sha1 may not exist on a not-yet-migrated DB — fall back
  // to the pre-migration column set rather than failing the unpublish.
  try {
    await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, published_body_sha1 = NULL, updated_at = ? WHERE id = ?").bind(now(), objectId).run();
  } catch {
    await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = ? WHERE id = ?").bind(now(), objectId).run();
  }
  if (staleKey && staleKey.startsWith("content-files/")) {
    const rel = staleKey.slice("content-files/".length);
    const cat = rel.split("/")[0];
    if (cat && cat in CATEGORY_TYPE_MAP) {
      try { await updateManifestIncremental(env, cat, [rel]); } catch (e) { console.error("manifest regen failed:", e); }
    }
  }
  return { ok: true };
}

/** Helper for deleting a content object from MCP or API. */
async function deleteContentObject(env: Env, objectId: string, actorId: string): Promise<{ ok: boolean }> {
  const obj = await env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(objectId).first<any>();
  if (!obj) throw new Error("Content object not found");
  const pubKey = obj.published_r2_key;
  if (obj.r2_key_base) await deleteManagedBase(env, obj.r2_key_base);
  if (pubKey && env.CONTENT) {
    try { await env.CONTENT.delete(pubKey); } catch (e) { console.error("delete r2 cleanup failed:", e); }
  }
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(objectId).run();
  if (pubKey && pubKey.startsWith("content-files/")) {
    const rel = pubKey.slice("content-files/".length);
    const cat = rel.split("/")[0];
    if (cat && cat in CATEGORY_TYPE_MAP) {
      try { await updateManifestIncremental(env, cat, [rel]); } catch (e) { console.error("manifest regen failed:", e); }
    }
  }
  return { ok: true };
}


const ASSET_FOLDERS = new Set(["images", "assets", "media"]);
// CATEGORY_TYPE_MAP now lives in r2-keys.ts (the single category table).
const FILE_TYPE_KEYS: Record<string, string> = { questions: "quiz", passages: "bank", prompts: "written", cards: "flashcard", videos: "video", stations: "osce" };

function inferTypeFromFileName(files: string[]): string | null {
  for (const f of files) {
    const base = f.replace(/\.[^.]+$/, "");
    if (FILE_TYPE_KEYS[base]) return FILE_TYPE_KEYS[base];
  }
  return null;
}

async function inferTypeFromContent(env: Env, category: string, folderPath: string, files: string[]): Promise<string | null> {
  for (const f of files.filter((n) => n.endsWith(".json"))) {
    try {
      const obj = await env.CONTENT!.get(`content-files/${category}/${folderPath ? `${folderPath}/` : ""}${f}`);
      if (!obj) continue;
      const data = JSON.parse(await obj.text()) as Record<string, any>;
      const hasMcq = (Array.isArray(data.questions) && data.questions.length > 0) ||
        (Array.isArray(data.passages) && data.passages.length > 0) ||
        (Array.isArray(data.emqs) && data.emqs.length > 0);
      const hasWritten = Array.isArray(data.prompts) && data.prompts.length > 0;
      if (hasMcq && hasWritten) return "mixed";
      if (Array.isArray(data.questions) && data.questions.length) return "quiz";
      if (Array.isArray(data.passages) && data.passages.length) return "bank";
      if (Array.isArray(data.emqs) && data.emqs.length) return "quiz";
      if (Array.isArray(data.prompts) && data.prompts.length) return "written";
      if (Array.isArray(data.cards) && data.cards.length) return "flashcard";
      if (Array.isArray(data.stations) && data.stations.length) return "osce";
      if (Array.isArray(data.videos) && data.videos.length) return "video";
    } catch {}
  }
  return null;
}

function sanitizeSeg(s: string): string { return s.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase() || s; }
function buildUid(type: string, segments: string[]): string { return [type, ...segments.map(sanitizeSeg)].filter(Boolean).join("-"); }

/**
 * Resolve the exact manifest leaf a published file belongs to. Reading the
 * manifest (rather than re-deriving the uid) guarantees the edit event uses
 * the same uid the student's progress record was keyed by — qbank node types
 * are inferred from content, so deriving it locally could pick a different
 * prefix. One extra R2 read per non-silent publish.
 */
async function findManifestLeaf(env: Env, category: string, fp: string): Promise<{ uid: string; title: string } | null> {
  if (!env.CONTENT) return null;
  try {
    const obj = await env.CONTENT.get(`content-manifests/${category}/manifest.json`);
    if (!obj) return null;
    const doc = JSON.parse(await obj.text()) as { items?: any[] };
    const target = fp.replace(/\/+$/, "");
    let found: { uid: string; title: string } | null = null;
    const walk = (nodes: any[]) => {
      for (const node of nodes ?? []) {
        const path = typeof node?.path === "string" ? node.path.replace(/\/+$/, "") : "";
        if (path === target && node.uid && Array.isArray(node.items) && node.items.length === 0) {
          found = { uid: String(node.uid), title: String(node.title ?? "") };
          return;
        }
        if (Array.isArray(node?.items)) {
          walk(node.items);
          if (found) return;
        }
      }
    };
    walk(Array.isArray(doc?.items) ? doc.items : []);
    return found;
  } catch {
    return null;
  }
}

/* ── Content versioning ──
 * Every manifest write bumps a tiny version document. Students poll
 * GET /v1/content-version (served no-store, ~40 bytes) and cache-bust their
 * manifest requests with ?v=<version>, so a publish is picked up on the next
 * hub load instead of whenever the old max-age expires. Monotonic per-isolate
 * epoch ms — two writes in the same millisecond collapse to one version,
 * which is harmless because they'd ship near-identical manifests. */
const CONTENT_VERSION_KEY = "content-manifests/version.json";
/** Must match the second expression in wrangler.toml [triggers].crons. */
const DAILY_ROLLUP_CRON = "17 3 * * *";
/** The admin-published broadcast file. Kept in sync with ANNOUNCEMENTS_R2_KEY in
 *  src/lib/osler/notifications.ts — it is the storage key, not a URL. */
const ANNOUNCEMENTS_R2_KEY = "content-files/notifications/announcements.json";
/** Edge TTL for the announcements file. A broadcast is read on focus and
 *  visibility, so a minute of staleness is invisible, while it turns the
 *  refresh loop from "Worker invocation + R2 read" into an edge hit. */
const ANNOUNCEMENTS_EDGE_TTL_MS = 60_000;
/** How long the edge may serve a content-version stamp without re-reading R2.
 *  Deliberately short: the poll cadence is 180s at best (see
 *  content-version.ts), and a publish evicts the entry outright, so this only
 *  has to outlast a burst of polls, never a real staleness window. */
const CONTENT_VERSION_EDGE_TTL_MS = 30_000;
/** Edge TTL for unversioned pack JSON/md (no `?v=`). Fresh boots fetch these
 *  before the version poll resolves, so an exam-start herd is N students of
 *  uncached R2 reads. 60s of staleness is invisible (versioned clients are
 *  unaffected) and turns the herd into one R2 read per URL per PoP per minute. */
const UNVERSIONED_JSON_EDGE_TTL_MS = 60_000;
/** Edge TTL for unversioned manifests (same boot-window story, shorter: a
 *  publish must surface quickly on the next hub load). */
const MANIFEST_UNVERSIONED_EDGE_TTL_MS = 30_000;
/** Negative-cache TTL for content/manifest 404s. Cache-busting junk paths
 *  currently bill one R2 read per request; a short edge-held 404 caps that
 *  to one read per URL per PoP per window while staying invisible after a
 *  real publish lands (worst case 30s of stale 404 on a brand-new file). */
const CONTENT_NOT_FOUND_EDGE_TTL_S = 30;
/** Upper bound on a 206 slice the range path will hold in the edge cache.
 *  Players fetch video in small chunks (typically 1–8 MB per MSE append), so
 *  32 MB covers every legitimate seek-slice while an open-ended `bytes=0-`
 *  against a multi-GB lecture — which parseHttpRange legitimately resolves to
 *  the whole object — can never become one cache entry. Oversized slices are
 *  still SERVED (from R2); they just aren't stored. */
const RANGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let memoryCachedContentVersion: { cohort: string; version: string | null; cachedAt: number } | null = null;

async function readContentVersion(env: Env): Promise<string | null> {
  if (!env.CONTENT) return null;
  const now = Date.now();
  // Keyed by cohort: the stamp lives under the cohort's own prefix, so one
  // memo per isolate would hand 2027 the version 2026 just published.
  const cohort = env.COHORT ?? DEFAULT_COHORT;
  if (memoryCachedContentVersion && memoryCachedContentVersion.cohort === cohort && now - memoryCachedContentVersion.cachedAt < 10_000) {
    return memoryCachedContentVersion.version;
  }
  try {
    const obj = await env.CONTENT.get(CONTENT_VERSION_KEY);
    if (!obj) {
      memoryCachedContentVersion = { cohort, version: null, cachedAt: now };
      return null;
    }
    const parsed = JSON.parse(await obj.text()) as { version?: unknown };
    const ver = typeof parsed.version === "string" ? parsed.version : null;
    memoryCachedContentVersion = { cohort, version: ver, cachedAt: now };
    return ver;
  } catch {
    return null;
  }
}

/** Writes a fresh version stamp and returns it; best-effort, never throws.
 *
 *  Edge keys use a fixed canonical origin (see caching.ts), so the version
 *  stamp and category manifests are evicted here instead of waiting out their
 *  short TTLs. Connected devices also get a realtime poke. TTLs remain as the
 *  safety net when either mechanism is unavailable. */
async function bumpContentVersion(env: Env): Promise<string> {
  const version = `${Date.now()}`;
  memoryCachedContentVersion = { cohort: env.COHORT ?? DEFAULT_COHORT, version, cachedAt: Date.now() };
  if (!env.CONTENT) return version;
  try {
    await env.CONTENT.put(CONTENT_VERSION_KEY, JSON.stringify({ version, updatedAt: Date.now() }), {
      httpMetadata: { contentType: "application/json", cacheControl: "no-store" },
    });
  } catch (e) {
    console.error("content version bump failed:", e);
  }
  return version;
}

/**
 * Propagate a newly written version stamp: evict canonical edge entries and
 * poke connected devices. MUST be called after the new manifest object is in
 * R2 — otherwise poked clients request ?v=<new> while it is still missing and
 * negative-cache the 404 under an immutable key for 30s.
 */
async function propagateContentVersion(env: Env, version: string): Promise<void> {
  try {
    const flags = await getCacheFlags(env);
    if (flags.purgeOnPublish) await purgePublishedCache(Object.keys(CATEGORY_TYPE_MAP), env.COHORT, env.COHORT_DEFAULT);
    if (flags.realtimePoke) await pokeContentVersion(env, version);
  } catch (e) {
    console.warn("content version propagation failed:", e);
  }
}

/** Tell connected devices a new content version is live. Best-effort: guests
 *  have no socket and fall back to the normal 180s version poll. */
async function pokeContentVersion(env: Env, version: string): Promise<void> {
  if (!env.USER_SYNC_HUB || !env.DB) return;
  try {
    const active = await env.DB.prepare(
      "SELECT DISTINCT user_id FROM sessions WHERE revoked_at IS NULL AND expires_at > ? LIMIT 250",
    ).bind(Date.now()).all();
    const ids = (active.results ?? []).map((row: any) => row.user_id).filter((id: unknown): id is string => typeof id === "string" && !!id).slice(0, 250);
    // Bound each stub RPC: allSettled waits for the slowest, so without a
    // timeout one hung Durable Object would stall an admin publish response.
    const timeout = (p: Promise<unknown>) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error("poke timeout")), 1500))]);
    await Promise.allSettled(ids.map((id) => timeout(env.USER_SYNC_HUB!.getByName(id).notifyContent(version))));
  } catch (e) {
    // A poke is a latency optimisation, not a correctness requirement.
    console.warn("content version poke failed:", e);
  }
}

function staleManifestFolders(manifest: any): string[] {
  const stale: string[] = [];
  const visit = (nodes: any[]) => {
    for (const node of nodes) {
      if (node?.countsStale) stale.push(typeof node.path === "string" ? node.path.replace(/\/$/, "") : "");
      if (Array.isArray(node?.items)) visit(node.items);
    }
  };
  if (Array.isArray(manifest?.items)) visit(manifest.items);
  return stale;
}

/** One canonical key shape for every builder and the admin writer: the
 *  category root is `<category>`, not `<category>/`. */
function contentOrderKey(category: string, fp: string): string {
  return fp ? `${category}/${fp}` : category;
}

/**
 * Manual display order for content folders/packs, keyed by
 * `<category>/<relative path>`. Stored in the shared admin config so the
 * Content Studio's reorder controls survive a manifest rebuild. Returns null
 * only when the READ itself failed — distinct from "no order configured" ({}).
 * An incremental writer must preserve existing node.order fields in the former
 * case, or one transient R2 error would silently wipe every admin's ordering.
 */
async function readContentOrder(env: Env): Promise<Record<string, number> | null> {
  try {
    if (!env.CONTENT) return {};
    const cfg = await readConfigForRequest<{ contentOrder?: unknown }>(env);
    if (!cfg) return {};
    const map = cfg?.contentOrder;
    if (!map || typeof map !== "object" || Array.isArray(map)) return {};
    return Object.fromEntries(
      Object.entries(map).filter(([, rank]) => typeof rank === "number" && Number.isFinite(rank)),
    ) as Record<string, number>;
  } catch {
    return null;
  }
}

/** Sibling comparator: an explicit rank wins, alphabetical is the tie-breaker
 *  and is also where unranked nodes land (after every ranked node). */
function compareManifestNodes(a: any, b: any): number {
  // Root-level packs represent the category itself — keep them first in
  // both generators so students see the same order from either source.
  const aRoot = !a?.path || a.path === "/";
  const bRoot = !b?.path || b.path === "/";
  if (aRoot !== bRoot) return aRoot ? -1 : 1;
  const ao = typeof a?.order === "number" ? a.order : undefined;
  const bo = typeof b?.order === "number" ? b.order : undefined;
  if (ao !== undefined && bo !== undefined && ao !== bo) return ao - bo;
  if (ao !== undefined && bo === undefined) return -1;
  if (ao === undefined && bo !== undefined) return 1;
  return String(a?.title ?? "").localeCompare(String(b?.title ?? ""));
}

async function regenerateManifestForCategory(env: Env, category: string, ledger?: OpLedger): Promise<any> {
  const log = ledger ?? ledgerFrom(env);
  const reserve = opReserve(log.cap);
  if (!env.CONTENT) return null;
  // Fresh nodes have no order field, so a failed read (null) is harmless here.
  const contentOrder = await readContentOrder(env);
  log.used += 1; // the config read is a real R2 subrequest
  const prefix = `content-files/${category}/`;
  const objects: any[] = [];
  // list() returns at most 1000 keys per page — a category with more files
  // than that would silently drop entries from the manifest if we only
  // fetched the first page. Page through the keyspace; each page spends from
  // the shared ledger, so a free plan stops listing early (and reports what
  // it saw) instead of dying on the cap.
  let cursor: string | undefined = undefined;
  let listingComplete = false;
  // A truncated listing must NEVER rewrite the tree from a partial scan:
  // folders past the cap are unseen, not deleted (merge mode below).
  let listingTruncated = false;
  for (let page = 0; page < listingPageCap(log, reserve); page++) {
    if (log.used >= log.cap - reserve) { listingTruncated = true; break; }
    log.used += 1;
    const listed: any = await env.CONTENT.list({ prefix, limit: 1000, cursor });
    if (!listed || !Array.isArray(listed.objects)) return null;
    objects.push(...listed.objects);
    if (!listed.truncated) { listingComplete = true; break; }
    if (typeof listed.cursor !== "string" || !listed.cursor || listed.cursor === cursor) {
      listingTruncated = true;
      break;
    }
    cursor = listed.cursor;
    // Deliberately NOT setting listingTruncated here. R2 reporting `truncated`
    // only means "there is a next page" — a scope of 1,001 keys is reported that
    // way on its first page. Setting it made every multi-page scope look
    // incomplete, which switched the merge into upsert-only mode: the stale-node
    // drop never ran, so a renamed or removed folder stayed in the manifest
    // forever and its old title survived every regeneration. It is now set only
    // when we actually STOPPED before the end (page cap, or ledger exhausted).
  }
  if (!listingComplete) listingTruncated = true;
  const folders = new Map<string, { files: string[]; images: string[]; sizes: Record<string, number>; etags: Record<string, string> }>();
  for (const obj of objects) {
    const fullKey: string = obj.key;
    const rel = fullKey.slice(prefix.length);
    if (!rel) continue;
    const parts = rel.split("/");
    const file = parts.pop();
    const folderPath = parts.join("/");
    if (!folders.has(folderPath)) folders.set(folderPath, { files: [], images: [], sizes: {}, etags: {} });
    const f = folders.get(folderPath)!;
    if (file) {
      if (isArticleMetaFileName(file)) {
        // Library article sidecar metadata — merged client-side over
        // frontmatter, never listed as a content data file.
      } else if (file.toLowerCase().endsWith(".json") || file.toLowerCase().endsWith(".md") || file.toLowerCase().endsWith(".html") || file.toLowerCase().endsWith(".pdf") || file.toLowerCase().endsWith(".epub")) {
        f.files.push(file);
        if (typeof obj.size === "number") f.sizes[file] = obj.size;
        if (typeof obj.etag === "string") f.etags[file] = obj.etag;
      } else if (file.match(/\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i)) {
        f.images.push(file);
      }
    }
  }
  for (const path of [...folders.keys()]) {
    const seg = path.split("/").pop();
    if (!seg || !ASSET_FOLDERS.has(seg)) continue;
    // Roll the asset folder's files up into its parent pack so the manifest
    // keeps `images` for packs that ship an `images/` subfolder (mirrors the
    // local generator in scripts/generate-content-manifests.js). Without this,
    // admin-published packs lose their precache URLs. Entries from a `media/`
    // subfolder (uploaded video files) keep their `media/` prefix so the
    // client's precache-URL builder can resolve them against the pack folder
    // instead of `images/`.
    const info = folders.get(path)!;
    const parentPath = path.slice(0, path.length - seg.length - 1);
    const parent = folders.get(parentPath);
    if (parent) parent.images.push(...info.images.map((n) => seg === "media" ? `media/${n}` : n));
    folders.delete(path);
  }
  const parentType = CATEGORY_TYPE_MAP[category] || null;
  // Reuse the previous manifest's per-file metadata cache when present: an
  // unchanged 1000-file category then rebuilds with zero body downloads
  // (listing only), while new/edited files draw from a bounded budget and
  // flag their nodes stale for the next pass.
  const oldNodes = new Map<string, any>();
  try {
    const prev = await env.CONTENT.get(`content-manifests/${category}/manifest.json`);
    log.used += 1;
    if (prev) {
      const parsed = JSON.parse(await prev.text());
      if (parsed && Array.isArray(parsed.items)) {
        const collect = (nodeList: any[]) => {
          for (const n of nodeList) {
            const p = n.path ? n.path.replace(/\/$/, "") : "";
            oldNodes.set(p, n);
            if (Array.isArray(n.items)) collect(n.items);
          }
        };
        collect(parsed.items);
      }
    }
  } catch {}
  const metaBudget: MetaBudget = { used: 0, cap: Math.min(200, Math.max(0, log.cap - log.used - reserve)) };
  const nodes = new Map<string, any>();
  const needsMetadata = (path: string) => {
    const oldNode = oldNodes.get(path);
    return oldNode?.countsStale === true || folders.get(path)!.files.some((file) =>
      file.toLowerCase().endsWith(".json") && !oldNode?.fileMeta?.[file],
    );
  };
  const folderPaths = [...folders.keys()].sort((a, b) => {
    const aStale = needsMetadata(a);
    const bStale = needsMetadata(b);
    return Number(bStale) - Number(aStale) || a.localeCompare(b);
  });
  for (const fp of folderPaths) {
    const info = folders.get(fp)!;
    // Uid = <type>-<segments> (no category prefix) — must match the local
    // manifest generator (scripts/generate-content-manifests.js) and its Rust
    // port (in the Tauri app's `tauri-admin/src/manifest.rs`, removed in 0.6.0) so progress/cache keys stay stable
    // across sources. buildFolderNode derives it from the resolved type.
    const built = await buildFolderNode(env, category, fp, info, { oldNode: oldNodes.get(fp), metaBudget });
    const rank = contentOrder?.[contentOrderKey(category, fp)];
    if (rank !== undefined) built.node.order = rank;
    nodes.set(fp, built.node);
  }
  // Charged ONCE here, for both paths below. This line used to be duplicated
  // after the truncated-merge branch, which double-charged whenever the listing
  // was truncated AND there was no previous manifest to merge into — a first
  // build of a category too large for one listing pass. It only wasted budget,
  // but the duplicated charge was a trap for any later edit that gated work on
  // the ledger.
  log.used += metaBudget.used;
  if (listingTruncated && oldNodes.size > 0) {
    // Partial scan: merge what was seen into the previous tree instead of
    // rewriting from it. Unseen folders stay exactly as they were (possibly
    // stale — they converge on later passes) rather than being deleted.
    for (const [fp, node] of nodes.entries()) oldNodes.set(fp, node);
    for (const fp of [...oldNodes.keys()]) {
      if (!fp) continue;
      const parts = fp.split("/");
      for (let depth = 1; depth < parts.length; depth++) {
        const branchPath = parts.slice(0, depth).join("/");
        if (oldNodes.has(branchPath)) continue;
        oldNodes.set(branchPath, {
          uid: buildUid(parentType || "quiz", parts.slice(0, depth)),
          title: folderNodeTitle(category, branchPath, parts[depth - 1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
          type: parentType || "quiz",
          path: `${branchPath}/`,
          ...(contentOrder?.[contentOrderKey(category, branchPath)] !== undefined
            ? { order: contentOrder?.[contentOrderKey(category, branchPath)] }
            : {}),
          files: [],
          images: [],
          items: [],
        });
      }
    }
    return persistManifestTree(env, category, oldNodes, log, contentOrder);
  }
  if (listingTruncated) return null;
  // Synthesize branch nodes for pure grouping folders. `folders` only records
  // paths that directly contain data files, so an intermediate folder like
  // "medical-board-review" (subfolders only, no direct JSON) would otherwise
  // have no node and its children would flatten to the category root. The
  // local generator (scripts/generate-content-manifests.js) and its Rust port
  // (in the Tauri app's `tauri-admin/src/manifest.rs`, removed in 0.6.0) both emit branch nodes whenever a folder has
  // subfolders — mirror that here so an R2 upload of a nested pack preserves
  // the parent deck.
  for (const fp of [...nodes.keys()]) {
    const parts = fp.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const branchPath = parts.slice(0, depth).join("/");
      if (nodes.has(branchPath)) continue;
      const branchType = parentType || inferTypeFromFileName(folders.get(branchPath)?.files || []) || "quiz";
      nodes.set(branchPath, {
        uid: buildUid(branchType, parts.slice(0, depth)),
        title: folderNodeTitle(category, branchPath, parts[depth - 1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
        type: branchType,
        path: `${branchPath}/`,
        ...(contentOrder?.[contentOrderKey(category, branchPath)] !== undefined
          ? { order: contentOrder?.[contentOrderKey(category, branchPath)] }
          : {}),
        files: [],
        images: [],
        items: [],
      });
    }
  }
  // Full-regeneration path: buildFolderNode carries the previous rank so a
  // failed config read can preserve it. On a SUCCESSFUL read we must also
  // delete ranks the admin removed — otherwise the carried value is written
  // straight back. (The truncated path does this inside persistManifestTree.)
  if (contentOrder) {
    for (const [fp, node] of nodes.entries()) {
      const rank = contentOrder[contentOrderKey(category, fp)];
      if (rank !== undefined) node.order = rank;
      else delete node.order;
    }
  }
  const roots: any[] = [];
  for (const [fp, node] of nodes.entries()) {
    if (!fp) { roots.push(node); continue; }
    const parent = fp.includes("/") ? fp.slice(0, fp.lastIndexOf("/")) : "";
    if (nodes.has(parent)) {
      nodes.get(parent)!.items.push(node);
    } else {
      roots.push(node);
    }
  }
  const summarizeNode = (node: any): { questionCount: number; itemCount: number; packCount: number } => {
    node.items.sort(compareManifestNodes);
    if (node.items.length === 0) return node;
    // Roll up OSCE station-summary fields so a branch folder (e.g. a
    // specialty with multiple OSCE sub-packs) can render a card from the
    // manifest alone — mirrors scripts/generate-content-manifests.js.
    const summary = node.items.reduce(
      (total: { questionCount: number; itemCount: number; packCount: number; stationSummary: any[]; stationSpecialties: Set<string>; stationDifficulties: Set<string>; stationTypes: Set<string>; stationTimeMax: number }, child: any) => {
        const childSummary = summarizeNode(child);
        return {
          questionCount: total.questionCount + childSummary.questionCount,
          itemCount: total.itemCount + childSummary.itemCount,
          packCount: total.packCount + childSummary.packCount,
          stationSummary: total.stationSummary.concat(Array.isArray(child.stationSummary) ? child.stationSummary : []),
          stationSpecialties: new Set([...total.stationSpecialties, ...(child.stationSpecialties ?? [])]),
          stationDifficulties: new Set([...total.stationDifficulties, ...(child.stationDifficulties ?? [])]),
          stationTypes: new Set([...total.stationTypes, ...(child.stationTypes ?? [])]),
          stationTimeMax: Math.max(total.stationTimeMax, child.stationTimeMax ?? 0),
        };
      },
      { questionCount: 0, itemCount: 0, packCount: 0, stationSummary: [], stationSpecialties: new Set<string>(), stationDifficulties: new Set<string>(), stationTypes: new Set<string>(), stationTimeMax: 0 },
    );
    Object.assign(node, summary);
    if (summary.stationSummary.length > 0) {
      node.stationSummary = summary.stationSummary;
      node.stationSpecialties = [...summary.stationSpecialties].sort();
      node.stationDifficulties = [...summary.stationDifficulties].sort();
      node.stationTypes = [...summary.stationTypes].sort();
      if (summary.stationTimeMax > 0) node.stationTimeMax = summary.stationTimeMax;
    }
    return summary;
  };
  for (const root of roots) summarizeNode(root);
  const manifest = {
    type: parentType || (roots.length > 0 ? roots[0].type : "quiz"),
    items: roots.sort(compareManifestNodes),
    version: await bumpContentVersion(env),
  };
  await env.CONTENT.put(`content-manifests/${category}/manifest.json`, JSON.stringify(manifest, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
  // New manifest is durable — now it is safe to evict old entries and poke.
  await propagateContentVersion(env, manifest.version);
  log.used += 3;
  return manifest;
}

/**
 * Smart incremental manifest updater: updates or prunes specific folder nodes in
 * the category manifest without full keyspace re-scanning.
 * Automatically runs after any content mutation so admins never need to manually rebuild.
 */
/** Resolve a touched R2 path to the manifest folder that owns it.
 *  A path with a file in it collapses to its parent; a bare folder path is
 *  already the folder. Strips both keyspaces so a staged key addresses the
 *  same node it will occupy once published. */
function manifestFolderFor(category: string, raw: string): string {
  let clean = raw.trim().replace(/^\/+|\/+$/g, "");
  for (const p of [`content-files/${category}/`, `content-staging/${category}/`]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  for (const p of ["content-files/", "content-staging/"]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  if (clean.startsWith(`${category}/`)) clean = clean.slice(`${category}/`.length);
  // Asset touches belong to the pack folder, not to a phantom
  // "<pack>/images" node: the incremental scan only records images on the
  // pack folder itself. Without this, renaming an image always escalated to
  // a full category rebuild.
  for (const seg of ["/images/", "/assets/", "/media/"]) {
    const idx = clean.indexOf(seg);
    if (idx >= 0) { clean = clean.slice(0, idx); break; }
  }
  if (clean.startsWith("images/") || clean.startsWith("assets/") || clean.startsWith("media/")) {
    clean = "";
  }
  if (clean.includes(".")) {
    const slash = clean.lastIndexOf("/");
    clean = slash >= 0 ? clean.slice(0, slash) : "";
  }
  return clean;
}

/** The file name a touched path contributes, or null for folder-only paths. */
function manifestFileNameFor(raw: string): string | null {
  let clean = raw.trim().replace(/^\/+|\/+$/g, "");
  for (const p of ["content-files/", "content-staging/"]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  const name = clean.split("/").pop();
  if (!name || !name.includes(".")) return null;
  return name;
}

/** Per-run R2 metadata budget shared across folders (one GET per file). */
export interface MetaBudget { used: number; cap: number; }

export interface FolderNodeBuild {
  node: any;
  /** True when some listed file has no metadata yet — the caller marks the
   *  manifest partial and the client re-runs to converge. */
  stale: boolean;
}

/**
 * Build one manifest folder node with bounded R2 cost — the 1000-file
 * enabler. Metadata comes from (in order): preloaded bodies (free, e.g.
 * files adopted earlier in the same adopt-folder run), the previous node's
 * persisted `fileCounts` cache (free, converges across runs), or a budgeted
 * download. Whatever cannot be accounted this run is left out of the counts
 * and the node is flagged `countsStale` — counts never silently pretend to
 * be complete, and the next run resumes where this one stopped because the
 * cache persists in the manifest itself.
 */
async function buildFolderNode(
  env: Env,
  category: string,
  /** Category-relative folder path, e.g. `cardio` (no leading/trailing slash). */
  fp: string,
  info: { files: string[]; images: string[]; sizes?: Record<string, number>; etags?: Record<string, string> },
  opts: {
    oldNode?: any;
    /** fullKey → body text for files already read this run (adopt bodies). */
    preloaded?: Map<string, string>;
    metaBudget?: MetaBudget;
  } = {},
): Promise<FolderNodeBuild> {
  const files = [...info.files].sort();
  const images = [...info.images].sort();
  const parentType = CATEGORY_TYPE_MAP[category] || null;
  const fullKeyOf = (f: string) => `content-files/${category}/${fp ? `${fp}/` : ""}${f}`;
  // Per-file metadata cache persisted in the manifest node itself. Each
  // file's full contribution ({q, i} counts plus tags/description/stations)
  // is stored alongside the R2 size/etag it was computed from, so the folder
  // aggregate is ALWAYS an exact merge of per-file data — never a guess.
  // A content edit changes size/etag and invalidates just that file, which
  // is recomputed (preload/budget) or deferred (stale) below.
  const oldMetas: Record<string, { meta: FileMeta; size?: number; etag?: string }> =
    opts.oldNode && typeof opts.oldNode.fileMeta === "object" && opts.oldNode.fileMeta !== null
      ? opts.oldNode.fileMeta
      : {};
  // Legacy nodes predate fileMeta: they may carry fileCounts ({q,i} only).
  // Honor those counts so the first cached run never regresses numbers it
  // cannot yet recompute exactly.
  const legacyCounts: Record<string, { q: number; i: number }> =
    opts.oldNode && typeof opts.oldNode.fileCounts === "object" && opts.oldNode.fileCounts !== null
      ? opts.oldNode.fileCounts
      : {};
  const freshMetas: Record<string, { meta: FileMeta; size?: number; etag?: string }> = {};
  let stale = false;

  // Type: filename first (free), then preloaded bodies, then the previous
  // node, then a budgeted content sniff — never an unbounded scan.
  let inferredType: string | null = parentType || inferTypeFromFileName(files);
  if (!inferredType && category === "qbank") {
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const pre = opts.preloaded?.get(fullKeyOf(f));
      if (pre === undefined) continue;
      try {
        const j = JSON.parse(pre) as Record<string, any>;
        const hasMcq = (Array.isArray(j.questions) && j.questions.length > 0) ||
          (Array.isArray(j.passages) && j.passages.length > 0) ||
          (Array.isArray(j.emqs) && j.emqs.length > 0);
        const hasWritten = Array.isArray(j.prompts) && j.prompts.length > 0;
        if (hasMcq && hasWritten) { inferredType = "mixed"; break; }
        if (Array.isArray(j.questions) && j.questions.length) { inferredType = "quiz"; break; }
        if (Array.isArray(j.passages) && j.passages.length) { inferredType = "bank"; break; }
        if (Array.isArray(j.emqs) && j.emqs.length) { inferredType = "quiz"; break; }
        if (Array.isArray(j.prompts) && j.prompts.length) { inferredType = "written"; break; }
      } catch {}
    }
  }
  if (!inferredType && typeof opts.oldNode?.type === "string") inferredType = opts.oldNode.type;
  if (!inferredType && category === "qbank" && opts.metaBudget && opts.metaBudget.used < opts.metaBudget.cap) {
    const byContent = await inferTypeFromContent(env, category, fp, files);
    if (byContent) {
      inferredType = byContent;
      opts.metaBudget.used += 1;
    }
  }
  if (!inferredType) { inferredType = "quiz"; stale = files.some((f) => f.endsWith(".json")); }
  const segments = fp ? fp.split("/") : [];
  const uid = buildUid(inferredType, segments);

  for (const f of files) {
    const size = info.sizes?.[f];
    const etag = info.etags?.[f];
    const fingerprint = {
      ...(size !== undefined ? { size } : {}),
      ...(etag !== undefined ? { etag } : {}),
    };
    const pre = opts.preloaded?.get(fullKeyOf(f));
    if (pre !== undefined) {
      const m = metadataForDataFile(f, pre);
      if (m) {
        freshMetas[f] = { meta: m, ...fingerprint };
      } else {
        stale = true;
      }
      continue;
    }
    const cached = oldMetas[f];
    // Cache hit only when the bytes are provably unchanged: the R2 size (and
    // etag when known on both sides) from the listing must match the cached
    // fingerprint. A content edit changes both and invalidates just that
    // file, which is recomputed or deferred below — never stuck.
    if (cached && (size === undefined || cached.size === undefined || cached.size === size) &&
        (etag === undefined || cached.etag === undefined || cached.etag === etag)) {
      freshMetas[f] = cached;
      continue;
    }
    // No usable cache (legacy fileCounts-only nodes carry counts but no
    // per-file metadata): fall through to recompute-or-defer. The bridge
    // below keeps the transition from ever regressing displayed counts.
    if (!f.endsWith(".json")) {
      // Non-JSON data files need no body — always exactly computable.
      const m = metadataForDataFile(f, "");
      if (m) freshMetas[f] = { meta: m, ...fingerprint };
      continue;
    }
    if (opts.metaBudget && opts.metaBudget.used < opts.metaBudget.cap) {
      try {
        opts.metaBudget.used += 1;
        const obj = await env.CONTENT!.get(fullKeyOf(f));
        const m = metadataForDataFile(f, obj ? await obj.text() : null);
        if (m) {
          freshMetas[f] = { meta: m, ...fingerprint };
        } else {
          stale = true;
        }
      } catch {
        stale = true;
      }
      continue;
    }
    stale = true;
  }

  // Aggregate is ALWAYS an exact merge of per-file contributions in sorted
  // file order (first-wins description/lang deterministic). Files with no
  // metadata yet are simply absent: counts undercount and `countsStale`
  // tells the client to run again. Legacy counts bridge the transition —
  // they are replaced file by file as bodies become available, never wiped.
  const orderedMetas = Object.keys(freshMetas).sort().map((f) => freshMetas[f].meta);
  const aggregate = mergeFileMetas(orderedMetas);
  if (stale) {
    let legacyQ = 0;
    let legacyI = 0;
    let legacyFiles = 0;
    for (const f of files) {
      if (!freshMetas[f] && legacyCounts[f]) {
        legacyQ += legacyCounts[f].q;
        legacyI += legacyCounts[f].i;
        legacyFiles += 1;
      }
    }
    if (legacyFiles > 0) {
      // Files we have neither fresh nor carried-over data for would
      // otherwise vanish from the counts mid-migration: bridge with the
      // legacy aggregate instead of showing a regressed number. Converges
      // away as each file's body becomes available.
      aggregate.questionCount += legacyQ;
      aggregate.itemCount += legacyI;
    }
  }
  const node: any = {
    uid,
    title: fp ? folderNodeTitle(category, fp, fp.split("/").pop()!.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())) : category,
    type: inferredType,
    path: fp ? `${fp}/` : "",
    files,
    images,
    items: [],
    packCount: 1,
    fileMeta: freshMetas,
    ...aggregate,
  };
  if (stale) node.countsStale = true;
  if (typeof opts.oldNode?.order === "number") node.order = opts.oldNode.order;
  return { node, stale };
}

async function updateManifestIncremental(env: Env, category: string, touchedPaths?: string[], ledger?: OpLedger): Promise<any> {
  const log = ledger ?? ledgerFrom(env);
  const reserve = opReserve(log.cap);
  if (!env.CONTENT) return null;
  if (!touchedPaths || touchedPaths.length === 0) {
    return regenerateManifestForCategory(env, category, log);
  }
  const manifestKey = `content-manifests/${category}/manifest.json`;
  const existingObj = await env.CONTENT.get(manifestKey);
  log.used += 1;
  if (!existingObj) return regenerateManifestForCategory(env, category, log);
  let manifest: any;
  try {
    manifest = JSON.parse(await existingObj.text());
  } catch {
    return regenerateManifestForCategory(env, category, log);
  }
  if (!manifest || !Array.isArray(manifest.items)) return regenerateManifestForCategory(env, category, log);

  const parentType = CATEGORY_TYPE_MAP[category] || null;

  // Flatten existing tree into a map of path -> node
  const flatNodes = new Map<string, any>();
  const collectNodes = (nodeList: any[]) => {
    for (const n of nodeList) {
      const p = n.path ? n.path.replace(/\/$/, "") : "";
      flatNodes.set(p, n);
      if (Array.isArray(n.items)) collectNodes(n.items);
    }
  };
  collectNodes(manifest.items);

  // Normalize touched folder paths
  const targetFolders = new Set<string>();
  for (const raw of touchedPaths) {
    targetFolders.add(manifestFolderFor(category, raw));
  }

  // One shared metadata budget for the whole incremental pass, sized from
  // the ledger: each touched folder draws from it, so a multi-folder touch
  // cannot blow the cap the way the old per-folder unbounded metadata scan
  // did. Listing pages spend into the shared ledger directly.
  const metaBudget: MetaBudget = { used: 0, cap: Math.min(60, Math.max(0, log.cap - log.used - reserve)) };
  for (const fp of targetFolders) {
    const prefix = fp ? `content-files/${category}/${fp}/` : `content-files/${category}/`;
    // Paginated: a single flat folder can hold 1000+ packs, and a one-page
    // list would rebuild the node from a partial file set.
    const objects: any[] = [];
    {
      let cursor: string | undefined = undefined;
      for (let page = 0; page < listingPageCap(log, reserve); page++) {
        if (log.used >= log.cap - reserve) break;
        log.used += 1;
        const listed: any = await env.CONTENT.list({ prefix, limit: 1000, cursor });
        if (!listed || !listed.objects) break;
        objects.push(...listed.objects);
        if (!listed.truncated) break;
        cursor = listed.cursor;
      }
    }

    const directFiles: string[] = [];
    const directImages: string[] = [];
    const sizes: Record<string, number> = {};
    const etags: Record<string, string> = {};
    for (const o of objects) {
      const k: string = o.key;
      const rel = k.slice(prefix.length);
      if (!rel) continue;
      if (rel.startsWith("images/") || rel.startsWith("assets/")) {
        const imgName = rel.split("/").pop();
        if (imgName) directImages.push(imgName);
      } else if (rel.startsWith("media/")) {
        // Uploaded video files keep their `media/` prefix (mirrors the full
        // regen roll-up above) so precache URLs resolve against the pack
        // folder instead of `images/`.
        directImages.push(rel);
      } else if (!rel.includes("/")) {
        if (!isArticleMetaFileName(rel)) {
          if (rel.match(/\.(json|md|html|htm|pdf|epub)$/i)) {
            directFiles.push(rel);
            if (typeof o.size === "number") sizes[rel] = o.size;
            if (typeof o.etag === "string") etags[rel] = o.etag;
          }
          else if (rel.match(/\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i)) directImages.push(rel);
        }
      }
    }

    if (directFiles.length > 0) {
      // Bounded node build: cached per-file metadata makes the common
      // re-touch free; new/edited files draw from the shared budget and the
      // node is flagged stale when the budget runs out.
      const built = await buildFolderNode(env, category, fp, { files: directFiles, images: directImages, sizes, etags }, { oldNode: flatNodes.get(fp), metaBudget });
      flatNodes.set(fp, built.node);
    } else {
      const existing = flatNodes.get(fp);
      if (existing && (!existing.items || existing.items.length === 0)) {
        flatNodes.delete(fp);
      }
    }
  }

  // Self-check: every touched file must end up represented somewhere in the
  // rebuilt tree. The incremental pass only rescans a folder's DIRECT
  // children, so it can silently drop a change it has no shape for. The
  // canonical case is a root-level library article: `my-article.md` normalizes
  // to folder "", and if every other article lives in a subfolder the folder
  // has no direct files, `flatNodes.get("")` is undefined, and nothing is
  // written at all -- no throw, so the caller's full-regen fallback never
  // fires. The article sits in R2 and in no manifest, forever.
  //
  // Rather than special-case shapes, verify the invariant against R2 and
  // escalate only on a genuine miss.
  //
  // Escalate ONLY when the object is still in R2.
  //
  // A file that is missing from its node is ambiguous on its own: that is
  // exactly what a successful DELETE looks like, because the file is gone and
  // the node correctly stopped listing it. Treating "unrepresented" as failure
  // therefore fired on every delete, turning an O(folder) incremental update
  // into a full O(category) rebuild - and past roughly 48 JSON files in a
  // category that rebuild exceeds the Workers free-tier subrequest cap, where
  // the handler's fallback re-runs the same doomed rebuild and swallows the
  // error, returning ok with a stale manifest.
  //
  // The distinction is only available from R2: escalate when the file still
  // exists on disk but is absent from the manifest. That is the real failure
  // this check exists for. The HEAD costs nothing on the happy path, because
  // a represented file returns before any R2 call is made.
  for (const raw of touchedPaths) {
    const name = manifestFileNameFor(raw);
    if (!name || isArticleMetaFileName(name)) continue;
    const folder = manifestFolderFor(category, raw);
    const node = flatNodes.get(folder);
    if (node && ((node.files || []).includes(name) || (node.images || []).includes(name))) {
      continue;
    }
    if (!env.CONTENT) return;
    const onDisk = await env.CONTENT.head(`content-files/${category}/${folder ? `${folder}/` : ""}${name}`);
    // Gone from R2: the incremental result is already correct. Leave it alone.
    if (!onDisk) continue;
    console.warn(
      `updateManifestIncremental: ${raw} exists in R2 but is absent from the ${category} manifest ` +
        `after the incremental pass; rebuilding its folder subtree`,
    );
    await regenerateManifestForScope(env, category, folder, undefined, log);
    return;
  }

  // Ensure intermediate branch folders exist for all paths
  for (const fp of [...flatNodes.keys()]) {
    if (!fp) continue;
    const parts = fp.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const branchPath = parts.slice(0, depth).join("/");
      if (flatNodes.has(branchPath)) continue;
      const branchType = parentType || "quiz";
      flatNodes.set(branchPath, {
        uid: buildUid(branchType, parts.slice(0, depth)),
        title: folderNodeTitle(category, branchPath, parts[depth - 1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
        type: branchType,
        path: `${branchPath}/`,
        files: [],
        images: [],
        items: [],
      });
    }
  }

  log.used += metaBudget.used;
  return persistManifestTree(env, category, flatNodes, log);
}

/** Rebuild the manifest tree from a flattened path→node map and persist it.
 *  Shared finalize for the incremental updater and the scoped rebuilder: reset
 *  child lists, reattach parents, roll up counts, bump the content version. */
async function persistManifestTree(env: Env, category: string, flatNodes: Map<string, any>, ledger?: OpLedger, contentOrderOverride?: Record<string, number> | null): Promise<any> {
  if (!env.CONTENT) return null;
  const manifestKey = `content-manifests/${category}/manifest.json`;
  const parentType = CATEGORY_TYPE_MAP[category] || null;
  // A full regen has already read the config — reuse it instead of charging a
  // second R2 subrequest for the same map in the same invocation.
  const contentOrder = contentOrderOverride !== undefined ? contentOrderOverride : await readContentOrder(env);
  if (contentOrderOverride === undefined && ledger) ledger.used += 1;
  // Nodes can arrive here from a full scan, an incremental update or a
  // partial merge. Incremental nodes are the SAME objects parsed out of the
  // previous manifest, so a rank REMOVED from config must be deleted
  // explicitly — stamping only when a rank exists would pin stale order.
  // But a failed config read returns null: never wipe ranks in that case.
  if (contentOrder) {
    for (const [fp, node] of flatNodes.entries()) {
      const rank = contentOrder[contentOrderKey(category, fp)];
      if (rank !== undefined) node.order = rank;
      else delete node.order;
    }
  }
  // Rebuild tree
  for (const n of flatNodes.values()) n.items = [];
  const roots: any[] = [];
  for (const [fp, node] of flatNodes.entries()) {
    if (!fp) { roots.push(node); continue; }
    const parent = fp.includes("/") ? fp.slice(0, fp.lastIndexOf("/")) : "";
    if (flatNodes.has(parent)) {
      flatNodes.get(parent)!.items.push(node);
    } else {
      roots.push(node);
    }
  }

  const summarizeNode = (node: any): { questionCount: number; itemCount: number; packCount: number } => {
    node.items.sort(compareManifestNodes);
    if (node.items.length === 0) return node;
    const summary = node.items.reduce(
      (total: any, child: any) => {
        const childSummary = summarizeNode(child);
        return {
          questionCount: total.questionCount + (childSummary.questionCount || 0),
          itemCount: total.itemCount + (childSummary.itemCount || 0),
          packCount: total.packCount + (childSummary.packCount || 0),
          stationSummary: total.stationSummary.concat(Array.isArray(child.stationSummary) ? child.stationSummary : []),
          stationSpecialties: new Set([...total.stationSpecialties, ...(child.stationSpecialties ?? [])]),
          stationDifficulties: new Set([...total.stationDifficulties, ...(child.stationDifficulties ?? [])]),
          stationTypes: new Set([...total.stationTypes, ...(child.stationTypes ?? [])]),
          stationTimeMax: Math.max(total.stationTimeMax, child.stationTimeMax ?? 0),
        };
      },
      { questionCount: 0, itemCount: 0, packCount: 0, stationSummary: [], stationSpecialties: new Set<string>(), stationDifficulties: new Set<string>(), stationTypes: new Set<string>(), stationTimeMax: 0 }
    );
    Object.assign(node, summary);
    if (summary.stationSummary.length > 0) {
      node.stationSummary = summary.stationSummary;
      node.stationSpecialties = [...summary.stationSpecialties].sort();
      node.stationDifficulties = [...summary.stationDifficulties].sort();
      node.stationTypes = [...summary.stationTypes].sort();
      if (summary.stationTimeMax > 0) node.stationTimeMax = summary.stationTimeMax;
    }
    return summary;
  };

  for (const root of roots) summarizeNode(root);
  const updatedManifest = {
    type: parentType || (roots.length > 0 ? roots[0].type : "quiz"),
    items: roots.sort(compareManifestNodes),
    version: await bumpContentVersion(env),
  };
  await env.CONTENT.put(manifestKey, JSON.stringify(updatedManifest, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
  await propagateContentVersion(env, updatedManifest.version);
  // Any manifest change is a content change, and this is the one place every
  // publish, unpublish, rename, delete, adopt and backfill passes through.
  //
  // The tree that was just written is the authoritative answer to "what is
  // published", so it is handed to the search index here: packs the new tree no
  // longer lists have their documents deleted NOW (a withdrawn stem and snippet
  // must stop being searchable immediately), while what was ADDED only marks
  // the category stale and is indexed out of band by the hourly cron. A publish
  // therefore never waits on search and can never be failed by it - the call
  // swallows its own errors, and the version it records is what the query path
  // re-checks before serving anything.
  const publishedUids: string[] = [];
  for (const node of flatNodes.values()) {
    if (Array.isArray(node?.files) && node.files.length && node?.uid) publishedUids.push(String(node.uid));
  }
  await syncPublishedState(env, category, publishedUids, String(updatedManifest.version ?? ""), now()).catch(() => {});
  // Manifest put + version read/write: count the write-side ops so callers
  // sharing this ledger keep an honest wall.
  if (ledger) ledger.used += 3;
  return updatedManifest;
}

/**
 * Scoped subtree rebuild for the rclone-first workflow: rescan ONE folder
 * (including nested subpacks) and merge the result into the existing category
 * manifest. Unlike updateManifestIncremental — which only rescans a folder's
 * DIRECT children and silently misses nested packs — this walks the whole
 * subtree like the full rebuild, but leaves every other branch untouched.
 * Falls back to a full rebuild when no usable manifest exists yet.
 */
async function regenerateManifestForScope(
  env: Env,
  category: string,
  scopeFolder: string,
  /** fullKey → body text for files already read this run (adopt bodies —
   *  metadata for these costs zero R2). */
  preloaded?: Map<string, string>,
  /** Shared invocation ledger — defaults to a fresh free-safe budget when
   *  the caller has none (standalone regen calls). */
  ledger?: OpLedger,
): Promise<{ manifest: any; partial: boolean; staleFolders: string[]; listingTruncated: boolean }> {
  const log = ledger ?? ledgerFrom(env);
  const reserve = opReserve(log.cap);
  const emptyResult = { manifest: null, partial: false, staleFolders: [] as string[], listingTruncated: false };
  if (!env.CONTENT) return emptyResult;
  const clean = scopeFolder.trim().replace(/^\/+|\/+$/g, "");
  // Category root (or empty scope) is just a full rebuild.
  if (!clean) {
    const m = await regenerateManifestForCategory(env, category, log);
    const staleFolders = staleManifestFolders(m);
    return { manifest: m, partial: !m || staleFolders.length > 0, staleFolders, listingTruncated: !m };
  }
  if (clean.includes("..") || clean.includes("\\")) throw new Error("Invalid scope folder");
  const scopePrefix = `content-files/${category}/${clean}/`;
  const objects: any[] = [];
  let cursor: string | undefined = undefined;
  let listingComplete = false;
  // A truncated listing must NEVER prune: folders past the cap are unseen,
  // not deleted. Track it so the merge below goes upsert-only and the scope
  // marker forces another pass.
  let listingTruncated = false;
  for (let page = 0; page < listingPageCap(log, reserve); page++) {
    if (log.used >= log.cap - reserve) { listingTruncated = true; break; }
    log.used += 1;
    const listed: any = await env.CONTENT.list({ prefix: scopePrefix, limit: 1000, cursor });
    if (!listed || !Array.isArray(listed.objects)) { listingTruncated = true; break; }
    objects.push(...listed.objects);
    if (!listed.truncated) { listingComplete = true; break; }
    if (typeof listed.cursor !== "string" || !listed.cursor || listed.cursor === cursor) {
      listingTruncated = true;
      break;
    }
    cursor = listed.cursor;
    // See the note in regenerateManifestForCategory: `truncated` means "another
    // page follows", not "we ran out". Only stopping early counts as truncated.
  }
  if (!listingComplete) listingTruncated = true;
  // Folder map mirrors regenerateManifestForCategory, keyed by
  // category-relative folder path — plus per-file R2 size/etag so the node
  // builder can validate its persisted metadata cache without re-downloading.
  const folders = new Map<string, { files: string[]; images: string[]; sizes: Record<string, number>; etags: Record<string, string> }>();
  for (const obj of objects) {
    const fullKey: string = obj.key;
    const rel = fullKey.slice(scopePrefix.length);
    if (!rel) continue;
    const parts = rel.split("/");
    const file = parts.pop();
    const folderPath = parts.length ? `${clean}/${parts.join("/")}` : clean;
    if (!folders.has(folderPath)) folders.set(folderPath, { files: [], images: [], sizes: {}, etags: {} });
    const f = folders.get(folderPath)!;
    if (file) {
      if (isArticleMetaFileName(file)) {
        // Sidecar metadata — merged client-side, never a content data file.
      } else if (file.toLowerCase().endsWith(".json") || file.toLowerCase().endsWith(".md") || file.toLowerCase().endsWith(".html") || file.toLowerCase().endsWith(".pdf") || file.toLowerCase().endsWith(".epub")) {
        f.files.push(file);
        if (typeof obj.size === "number") f.sizes[file] = obj.size;
        if (typeof obj.etag === "string") f.etags[file] = obj.etag;
      } else if (file.match(/\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i)) {
        f.images.push(file);
      }
    }
  }
  for (const path of [...folders.keys()]) {
    const seg = path.split("/").pop();
    if (!seg || !ASSET_FOLDERS.has(seg)) continue;
    const info = folders.get(path)!;
    const parentPath = path.slice(0, path.length - seg.length - 1);
    const parent = folders.get(parentPath);
    if (parent) parent.images.push(...info.images.map((n) => seg === "media" ? `media/${n}` : n));
    folders.delete(path);
  }
  const manifestKey = `content-manifests/${category}/manifest.json`;
  const existingObj = await env.CONTENT.get(manifestKey);
  log.used += 1;
  if (!existingObj) {
    const m = await regenerateManifestForCategory(env, category, log);
    return { manifest: m, partial: false, staleFolders: [], listingTruncated: false };
  }
  let manifest: any;
  try {
    manifest = JSON.parse(await existingObj.text());
  } catch {
    const m = await regenerateManifestForCategory(env, category, log);
    return { manifest: m, partial: false, staleFolders: [], listingTruncated: false };
  }
  if (!manifest || !Array.isArray(manifest.items)) {
    const m = await regenerateManifestForCategory(env, category, log);
    return { manifest: m, partial: false, staleFolders: [], listingTruncated: false };
  }
  const flatNodes = new Map<string, any>();
  const collectNodes = (nodeList: any[]) => {
    for (const n of nodeList) {
      const p = n.path ? n.path.replace(/\/$/, "") : "";
      flatNodes.set(p, n);
      if (Array.isArray(n.items)) collectNodes(n.items);
    }
  };
  collectNodes(manifest.items);
  // Preserve the old metadata cache before pruning. A scoped rebuild removes
  // stale nodes from the output map, but unchanged packs still need their prior
  // fileMeta so each pass can resume instead of re-reading the same first batch.
  const previousNodes = new Map(flatNodes);
  // Drop every stale node at-or-under the scope, then insert the fresh scan.
  // Skipped when the listing truncated: unseen folders are not deleted
  // folders, and pruning them would permanently unlist live packs.
  if (!listingTruncated) {
    for (const p of [...flatNodes.keys()]) {
      if (p === clean || p.startsWith(`${clean}/`)) flatNodes.delete(p);
    }
  }
  const parentType = CATEGORY_TYPE_MAP[category] || null;
  // One metadata budget for the whole scope, sized from what the shared
  // ledger still has left: folders draw from it in sorted order, so a
  // 1000-file scope converges over runs instead of dying on the cap — and
  // folders whose files are preloaded (adopt bodies) or cached cost nothing
  // at all.
  const metaBudget: MetaBudget = { used: 0, cap: Math.min(60, Math.max(0, log.cap - log.used - reserve)) };
  const staleFolders: string[] = [];
  const scopedNodes = new Map<string, any>();
  for (const fp of [...folders.keys()].sort()) {
    const info = folders.get(fp)!;
    const built = await buildFolderNode(env, category, fp, info, { oldNode: previousNodes.get(fp), preloaded, metaBudget });
    scopedNodes.set(fp, built.node);
    if (built.stale) staleFolders.push(fp);
  }
  log.used += metaBudget.used;
  // Synthesize branch nodes for grouping folders inside the scope (ancestors
  // above the scope root are assumed present; create them too if missing so a
  // fresh upload onto a bare category still attaches).
  for (const fp of [...scopedNodes.keys()]) {
    const parts = fp.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const branchPath = parts.slice(0, depth).join("/");
      if (scopedNodes.has(branchPath) || flatNodes.has(branchPath)) continue;
      const branchType = parentType || inferTypeFromFileName(folders.get(branchPath)?.files || []) || "quiz";
      const branch = {
        uid: buildUid(branchType, parts.slice(0, depth)),
        title: folderNodeTitle(category, branchPath, parts[depth - 1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
        type: branchType,
        path: `${branchPath}/`,
        files: [],
        images: [],
        items: [],
      };
      scopedNodes.set(branchPath, branch);
    }
  }
  if (!scopedNodes.has(clean) && !flatNodes.has(clean) && objects.length === 0) {
    // Scope vanished from R2 entirely (deleted folder): stale nodes are
    // already dropped above, just persist the prune.
  } else if (!scopedNodes.has(clean) && !flatNodes.has(clean)) {
    scopedNodes.set(clean, {
      uid: buildUid(parentType || "quiz", clean.split("/")),
      title: folderNodeTitle(category, clean, clean.split("/").pop()!.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())),
      type: parentType || "quiz",
      path: `${clean}/`,
      files: [],
      images: [],
      items: [],
    });
  }
  for (const [fp, node] of scopedNodes.entries()) flatNodes.set(fp, node);
  const persisted = await persistManifestTree(env, category, flatNodes, log);
  // partial blocks completion (metadata still converging — re-running helps
  // because the per-file cache persists). A truncated listing does NOT block:
  // re-running lists the same head, so it can never converge that way; it is
  // reported for the operator to narrow the prefix instead.
  if (listingTruncated) staleFolders.push(`${clean}/…(listing truncated past 40k keys — narrow the prefix)`);
  const partial = listingTruncated || staleFolders.length > 0;
  return { manifest: persisted, partial, staleFolders, listingTruncated };
}

/* Content validators live in ./content-validation.ts — a pure module with no
 * worker imports, so unit tests exercise the real implementation directly. */

/* validateContent is imported from ./content-validation.ts — see above. */
/* ── Search handler (M8) ── */
async function handleSearch(request: Request, env: Env, session: Session, log: Logger): Promise<Response> {
  const q = (new URL(request.url).searchParams.get("q") || "").trim();
  if (!q || q.length < 2) return json({ error: "Query must be at least 2 characters" }, 400, "", log);
  const types = (new URL(request.url).searchParams.get("types") || "content,users,audit").split(",");
  const results: Record<string, any[]> = {};
  const like = `%${escapeLike(q)}%`;
  const queries: Array<Promise<void>> = [];
  if (types.includes("content")) {
    // Non-admins never see an unpublished pack title here. A draft is staff
    // work in progress; a content admin may find his own (he can already list
    // them), and a student sees only what is published.
    // A student searches the cohort they are reading, not every cohort the
    // deployment holds: a pack title is content. Staff keep the cross-cohort
    // view the Content Studio is built around.
    const cohortScope = contentSearchCohortScope({
      staff: isAdminOrContent(session),
      userCohort: session.user.cohort_id,
      current: env.COHORT ?? DEFAULT_COHORT,
      instanceDefault: env.COHORT_DEFAULT ?? DEFAULT_COHORT,
    });
    const contentScope = isAdmin(session)
      ? { clause: "", params: [] as unknown[] }
      : session.user.role === "content_admin"
        ? { clause: " AND (status = 'published' OR created_by = ?)", params: [session.user.id] as unknown[] }
        : { clause: " AND status = 'published'" + cohortScope.clause, params: cohortScope.params as unknown[] };
    queries.push((async () => {
      const rows = await env.DB.prepare("SELECT id as uid, title, content_type as type, status, updated_at FROM content_objects WHERE (title LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')" + contentScope.clause + " ORDER BY updated_at DESC LIMIT 20").bind(like, like, ...contentScope.params).all();
      results.content = rows.results || [];
    })());
  }
  if (types.includes("users")) {
    queries.push((async () => {
      const rows = await env.DB.prepare("SELECT id, username, display_name, role, created_at FROM users WHERE username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT 20").bind(like, like, like).all();
      results.users = rows.results || [];
    })());
  }
  if (types.includes("audit")) {
    queries.push((async () => {
      const rows = await env.DB.prepare("SELECT a.id, a.action, a.target_id, a.created_at, u.username as actor_username FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id WHERE a.action LIKE ? ESCAPE '\\' OR a.target_id LIKE ? ESCAPE '\\' ORDER BY a.created_at DESC LIMIT 20").bind(like, like).all();
      results.audit = rows.results || [];
    })());
  }
  await Promise.all(queries);
  return json(results, 200, "", log);
}

/* ── Analytics helpers ── */

/** What a caller is told when the credential it presented belongs to another
 *  cohort than the host it is asking. Deliberately the same sentence for a
 *  guest credential and a session: it is not an oracle for which cohort exists
 *  or which one the caller is in. */
const COHORT_CREDENTIAL_REFUSED = "This credential is for a different cohort";

/** What a device is told when its renewal chain has reached the instance's
 *  horizon. One sentence, and it says what to do next. */
const GUEST_CHAIN_EXHAUSTED_MESSAGE = "This device's guest access has expired. Ask for an invite to keep reading.";

const ANALYTICS_VALID_EVENT_TYPES = new Set([
  "page_view", "web_vital", "js_error", "api_call", "route_change", "ping",
]);
/**
 * Shape of the client-minted event id. The client sends a stable uuid per
 * event so a re-queued batch (one whose POST failed after the server had
 * already stored it) is recognised as a repeat and dropped instead of
 * double-counting every panel. Strictly a uuid: a client must not be able to
 * name another session's row.
 */
const ANALYTICS_EVENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANALYTICS_VALID_METRICS = new Set([
  "LCP", "INP", "CLS", "TTFB", "FCP", "FID",
]);
const ANALYTICS_VALID_BROWSERS = new Set([
  "chrome", "firefox", "safari", "edge", "opera", "samsung", "other",
]);
const ANALYTICS_VALID_DEVICES = new Set([
  "mobile", "tablet", "desktop", "other",
]);
const ANALYTICS_VALID_CONNECTIONS = new Set([
  "4g", "3g", "2g", "slow-2g", "unknown",
]);

// ── Global daily write caps (DoS protection for D1 quota) ──
//
// The D1 free tier allows 100,000 rows written per day ACCOUNT-WIDE
// (shared by auth, sync, content, and analytics across every D1 database
// on the account — splitting into shards does not multiply it). Telemetry
// that ignored caps could exhaust this in minutes, taking down auth, sync,
// and content management with it. Two flows are capped per day:
//   analytics — the analytics daily cap (plan-limits.ts)
//   qstats    — the choice-stats daily cap (plan-limits.ts)
// Together with the uncapped-but-bounded sync/auth writes, a ~1000-MAU
// deployment stays inside the budget (see README "Free-tier capacity").
//
// Implementation: a per-day counter row in `daily_counters`, bumped in the
// SAME D1 batch that writes the telemetry rows (1 extra row write per
// ingest), so the guard check itself is a 1-row point read cached 60s per
// isolate — never a COUNT(*) scan over the events table, which at 30-day
// retention would read hundreds of thousands of rows per check and blow
// D1's 5M rows-read/day budget.

let dailyCounterCache: Record<string, { day: string; n: number; checkedAt: number }> = {};
const DAILY_CAP_CACHE_TTL_MS = 60_000;
/** Per-credential counters make this map's key count caller-driven, so it is
 *  bounded: a flood of distinct credentials must not grow isolate memory. A
 *  reset only costs the next check a point read. */
const DAILY_CAP_CACHE_MAX_KEYS = 500;

/** Returns the UTC date string (YYYY-MM-DD) for the given epoch ms. */
function utcDateString(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** True while the named counter is under its daily cap. Point-reads the
 *  counter row, cached per isolate; a DB error allows the write (the
 *  per-IP / per-user rate limits still apply). */
async function dailyWriteCountOk(env: Env, name: string, cap: number): Promise<boolean> {
  const t = now();
  const day = utcDateString(t);
  const cached = dailyCounterCache[name];
  if (cached && cached.day === day && t - cached.checkedAt < DAILY_CAP_CACHE_TTL_MS) {
    return cached.n < cap;
  }
  if (!cached && Object.keys(dailyCounterCache).length > DAILY_CAP_CACHE_MAX_KEYS) dailyCounterCache = {};
  try {
    const row = await telemetryDb(env).prepare("SELECT n FROM daily_counters WHERE name = ? AND day = ?")
      .bind(name, day)
      .first<{ n: number }>();
    dailyCounterCache[name] = { day, n: row?.n ?? 0, checkedAt: t };
    return (row?.n ?? 0) < cap;
  } catch {
    return true;
  }
}

/** Optimistically add `delta` to this isolate's cached counter so
 *  rapid-fire ingests don't re-read D1. The durable bump happens in the
 *  same batch that writes the telemetry rows (see the ingest handlers). */
function bumpCachedDailyCounter(name: string, delta: number): void {
  const cached = dailyCounterCache[name];
  if (cached && cached.day === utcDateString(now())) cached.n += delta;
}

/** Durable counter bump for flows that cannot put it in a batch — the data row
 *  and `daily_counters` live in different D1 bindings on a sharded instance.
 *  Best-effort by contract: a lost bump only under-counts an advisory budget. */
export async function bumpDailyCounter(env: Env, name: string, delta: number): Promise<void> {
  try {
    await dailyCounterBumpStmt(env, name, delta).run();
    bumpCachedDailyCounter(name, delta);
  } catch { /* advisory */ }
}

/** Read today's value of one daily counter. Best-effort by contract, like the
 *  write path: a failed read is zero, and the AI quota check then relies on the
 *  per-request rate limit alone rather than refusing everyone. */
async function readDailyCounter(env: Env, name: string): Promise<number> {
  try {
    const row = await telemetryDb(env)
      .prepare("SELECT n FROM daily_counters WHERE name = ? AND day = ?")
      .bind(name, utcDateString(now()))
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** Sum every daily counter whose name starts with `prefix`, over a closed
 *  range of UTC days. This is how the spending caps read the ledger the usage
 *  counting already writes: one source of truth, summed at read time, so the
 *  number an admin sees and the number enforced cannot drift apart. A failed
 *  read is zero, like readDailyCounter: the per-request rate limit still
 *  stands in the way of a runaway. */
export async function sumDailyCounters(
  env: Env,
  namePrefix: string,
  fromDay: string,
  toDay: string,
): Promise<number> {
  try {
    const row = await telemetryDb(env)
      .prepare("SELECT COALESCE(SUM(n), 0) AS n FROM daily_counters WHERE day >= ? AND day <= ? AND name LIKE ?")
      .bind(fromDay, toDay, `${namePrefix}%`)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** SQL fragment appending a `delta` to the named counter's today-row —
 *  pushed into the ingest batch itself so no extra round-trip is needed. */
function dailyCounterBumpStmt(env: Env, name: string, delta: number): D1PreparedStatement {
  return telemetryDb(env).prepare(
    "INSERT INTO daily_counters (name, day, n) VALUES (?, ?, ?) ON CONFLICT(name, day) DO UPDATE SET n = n + excluded.n"
  ).bind(name, utcDateString(now()), delta);
}

// ── PII scrubbing ──
//
// Even though we don't collect user ids, the `detail` field of js_error
// events can contain arbitrary text from `error.message`. If the app throws
// `new Error("Failed for user john@example.com with token eyJ...")`, that
// PII would be stored in D1. These regexes redact common PII patterns
// BEFORE the detail is persisted.

const PII_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  // Email addresses
  { re: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, replacement: "[redacted:email]" },
  // JWT tokens (three base64 segments separated by dots; header starts with
  // eyJ). The signature segment can be short, so we only require 5+ chars.
  { re: /eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{5,}/g, replacement: "[redacted:jwt]" },
  // Bearer tokens (catches non-JWT bearer tokens like API keys)
  { re: /Bearer\s+[a-zA-Z0-9._-]{20,}/gi, replacement: "Bearer [redacted]" },
  // Long hex strings (API keys, session tokens — 32+ hex chars)
  { re: /\b[a-f0-9]{32,}\b/gi, replacement: "[redacted:token]" },
  // Long base64 strings (40+ chars, could be encoded credentials)
  { re: /\b[A-Za-z0-9+/]{40,}={0,2}\b/g, replacement: "[redacted:b64]" },
];

function scrubPii(text: string): string {
  let out = text;
  for (const { re, replacement } of PII_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/** Strip query/hash, normalize trailing slash, cap length. Returns null if
 *  the resulting path is empty or obviously not a path. Also strips control
 *  characters (0x00-0x1F, 0x7F) that could cause log injection or display
 *  issues. */
function sanitizeAnalyticsPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let p = raw.split("?", 1)[0].split("#", 1)[0];
  // Strip control characters (newline, tab, null byte, etc.) to prevent
  // log injection and display corruption in the admin dashboard.
  p = p.replace(/[\x00-\x1f\x7f]/g, "");
  if (p.length > 512) p = p.slice(0, 512);
  if (!p.startsWith("/")) p = "/" + p;
  // Collapse // runs to keep D1 grouping tidy.
  p = p.replace(/\/{2,}/g, "/");
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  if (p.length === 0) return null;
  return p.slice(0, ANALYTICS_MAX_PATH_LEN);
}

function sanitizeAnalyticsString(raw: unknown, max: number, allowed?: Set<string>): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.slice(0, max);
  if (allowed && !allowed.has(v)) return null;
  return v || null;
}

function sanitizeAnalyticsValue(raw: unknown): number | null {
  if (typeof raw !== "number" || !isFinite(raw)) return null;
  // Clamp to a sane range — CLS is unitless and typically < 1, timings are
  // ms and shouldn't exceed ~5 minutes (a stuck tab). Negative values are
  // invalid.
  if (raw < 0 || raw > 5 * 60 * 1000) return null;
  return raw;
}

function sanitizeAnalyticsDetail(raw: unknown): string | null {
  if (raw == null) return null;
  let json: string;
  try {
    json = typeof raw === "string" ? raw : JSON.stringify(raw);
  } catch {
    return null;
  }
  // Scrub PII (emails, tokens, JWTs) from the detail BEFORE storing.
  // This catches cases where error.message contains user data.
  json = scrubPii(json);
  if (json.length > ANALYTICS_MAX_DETAIL_BYTES) {
    json = json.slice(0, ANALYTICS_MAX_DETAIL_BYTES);
  }
  return json;
}

/* ── Analytics ingest ──
 *
 * POST /v1/analytics/events
 *   Body: { events: AnalyticsEvent[] }
 *
 * Each event:
 *   { type, path?, metric?, value?, detail?, browser?, device?, connection?, ts? }
 *
 * Auth: none required — guests and signed-in users both report (the deployed
 * app runs most sessions as local guests, so gating this on a session would
 * mean collecting nothing). We do NOT log user id, IP, or full UA — only
 * the client-supplied session_id (which the client rotates every 30 min).
 * This is enough to count distinct sessions without identifying anyone.
 * Abuse is bounded by the per-IP rate limit and the global daily write cap.
 */
async function handleAnalyticsIngest(request: Request, env: Env, origin: string, log: Logger, ctx?: ExecutionContext): Promise<Response> {
  await ensureShardSchema(env, "telemetry");
  // Pre-check Content-Length to avoid parsing a huge body that we'll reject
  // anyway. 20 events * ~1KB each ≈ 20KB; reject anything over 100KB to
  // leave headroom for JSON overhead.
  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > 100_000) {
    return json({ error: "Request body too large" }, 413, origin, log);
  }

  // NOTE: the daily write cap is deliberately NOT enforced as an early blanket
  // 429 here. It used to be, before the body was parsed, which made presence
  // pings and real measurements die together — see the ping-dropping logic at
  // the end of this function, which spends the budget on measurements first.
  // Non-throwing read: a malformed beacon is a lost batch, never a 500 that
  // pollutes the error log from the highest-traffic route on the instance.
  const body = await readBodyOrNull(request);
  const events = Array.isArray(body?.events) ? body.events : null;
  if (!events) return json({ error: "Missing events array" }, 400, origin, log);
  if (events.length > ANALYTICS_MAX_BATCH) {
    return json({ error: `Too many events (max ${ANALYTICS_MAX_BATCH} per batch)` }, 413, origin, log);
  }
  if (events.length === 0) return json({ ok: true, accepted: 0 }, 200, origin, log);

  // Privacy: NEVER fall back to session.sessionId (the D1 sessions.id row id).
  // That would let an admin JOIN analytics_events → sessions → users and
  // de-anonymize every event. If the client didn't send a sessionId, we
  // generate a fresh random one for THIS batch only — it can't be linked
  // back to a user. The client is expected to send a rotated per-tab id.
  const clientSessionId = sanitizeAnalyticsString(body?.sessionId, 64) || id();
  const t = now();
  const candidates: ShedCandidate<D1PreparedStatement>[] = [];
  // Parallel metadata for the optional Analytics Engine mirror. Keyed by the
  // prepared statement so only events D1 actually KEPT are mirrored — the two
  // stores must not drift on shed decisions.
  const aeByStatement = new Map<D1PreparedStatement, AeEvent>();
  let jsErrorCount = 0;
  let pingCount = 0;

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const eventType = sanitizeAnalyticsString((ev as any).type, 32, ANALYTICS_VALID_EVENT_TYPES);
    if (!eventType) continue;
    // A ping is pure presence: it never becomes an analytics_events row.
    // It upserts one row into analytics_presence instead - 1 billed write
    // (no index maintenance to pay for) vs ~4 for an event row, and "visitors
    // now" reads a couple hundred live rows rather than scanning raw events.
    if (eventType === "ping") {
      pingCount += 1;
      // Client may send its own ts (epoch ms); clamp to the last hour like
      // real events - MAX() then keeps the presence row monotonic across
      // late-arriving batches.
      const clientTs = typeof (ev as any).ts === "number" && isFinite((ev as any).ts)
        ? Math.min(t, Math.max(t - 60 * 60 * 1000, (ev as any).ts as number))
        : t;
      const pingStmt = telemetryDb(env).prepare(
        `INSERT INTO analytics_presence (session_id, last_seen) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)`
      ).bind(clientSessionId, clientTs);
      aeByStatement.set(pingStmt, {
        eventType: "ping", path: "", metricName: "", value: 0,
        browser: "", device: "", connection: "", detail: "",
        createdAt: clientTs, sessionId: clientSessionId,
      });
      candidates.push({ item: pingStmt, cls: "ping" });
      continue;
    }
    const path = sanitizeAnalyticsPath((ev as any).path);
    // Metric name validation depends on event type:
    //   - web_vital: must be one of the known metrics (LCP, INP, CLS, TTFB, FCP, FID)
    //   - api_call:  free-form endpoint label (e.g. "GET /v1/sync"), up to 80 chars
    //   - others:    not used
    const metricName = eventType === "api_call"
      ? sanitizeAnalyticsString((ev as any).metric, 80)
      : sanitizeAnalyticsString((ev as any).metric, 16, ANALYTICS_VALID_METRICS);
    const value = sanitizeAnalyticsValue((ev as any).value);
    const detail = sanitizeAnalyticsDetail((ev as any).detail);
    const browser = sanitizeAnalyticsString((ev as any).browser, 16, ANALYTICS_VALID_BROWSERS);
    const device = sanitizeAnalyticsString((ev as any).device, 16, ANALYTICS_VALID_DEVICES);
    const connection = sanitizeAnalyticsString((ev as any).connection, 16, ANALYTICS_VALID_CONNECTIONS);
    // Client may send its own ts (epoch ms). We clamp it to the last hour to
    // prevent backfilling the table from a stale tab.
    const clientTs = typeof (ev as any).ts === "number" && isFinite((ev as any).ts)
      ? Math.min(t, Math.max(t - 60 * 60 * 1000, (ev as any).ts as number))
      : t;

    const aeEvent: AeEvent = {
      eventType, path, metricName, value,
      browser, device, connection, detail, createdAt: clientTs, sessionId: clientSessionId,
    };
    const aeStmt = telemetryDb(env).prepare(
      "INSERT OR IGNORE INTO analytics_events (id, session_id, event_type, path, metric_name, value, detail, browser, device, connection, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
        // The client's own id when it sent one, so a re-delivered batch is
        // ignored instead of stored twice. Older clients send no id and fall
        // back to a server-generated one.
        ANALYTICS_EVENT_ID_RE.test(typeof (ev as any).id === "string" ? (ev as any).id : "")
          ? (ev as any).id
          : id(),
        clientSessionId,
        eventType,
        path,
        metricName,
        value,
        detail,
        browser,
        device,
        connection,
        clientTs,
      );
    aeByStatement.set(aeStmt, aeEvent);
    candidates.push({
      item: aeStmt,
      // Ping rows never reach this statement branch - they were routed to
      // analytics_presence above - so the only shed class left here is js_error.
      cls: eventType === "js_error" ? eventType : null,
    });
    if (eventType === "js_error") jsErrorCount += 1;
  }

  if (candidates.length === 0) return json({ ok: true, accepted: 0 }, 200, origin, log);

  // Shed cheapest-information-first so a scarce budget is spent on the panels
  // that actually diagnose regressions. See analytics-shed.ts for the ordering
  // and why arrival order made a positional splice wrong.
  const analyticsAtCap = !(await dailyWriteCountOk(env, "analytics", planLimits().analyticsDailyWriteCap));
  const jsErrorAtCap = !(await dailyWriteCountOk(env, "analytics_js_error", planLimits().analyticsJsErrorDailyWriteCap));
  const presenceAtCap = !(await dailyWriteCountOk(env, "analytics_presence", planLimits().analyticsPresenceDailyWriteCap));
  const { kept, droppedPings, droppedJsErrors, droppedEvents } = planShed(candidates, { analyticsAtCap, jsErrorAtCap, presenceAtCap });

  // Any accepted batch also refreshes this session's presence row, so an
  // ACTIVE tab stays in "visitors now" without spending a heartbeat ping -
  // the client only pings when it has nothing else to send. One extra billed
  // write per batch (batches are far rarer than events), skipped when the
  // presence budget is spent.
  const touchPresence = !presenceAtCap;
  const presenceWrites = pingCount - droppedPings + (touchPresence ? 1 : 0);
  const eventWritten = kept.length - (pingCount - droppedPings);

  if (kept.length === 0 && !touchPresence) {
    // Nothing may be stored. Answer 200 with the shed counts rather than 429:
    // the counters have already proven the budget is gone, and a 429 would
    // make the client retry a batch that cannot ever be accepted today.
    return json({ ok: true, accepted: 0, droppedPings, droppedJsErrors, droppedEvents }, 200, origin, log);
  }

  const stmts = [...kept];
  if (touchPresence) {
    stmts.push(telemetryDb(env).prepare(
      `INSERT INTO analytics_presence (session_id, last_seen) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET last_seen = MAX(last_seen, excluded.last_seen)`
    ).bind(clientSessionId, t));
  }
  // Bump today's write counters in the same batch - no extra round-trip, and
  // the daily cap guards stay 1-row point reads. Event rows and presence rows
  // count against SEPARATE daily counters, so shedding one class can never
  // silently starve the other's budget. A zero delta is skipped: the counter
  // is what proves a cap, so bumping it by 0 would be a write for nothing.
  const jsErrorWritten = jsErrorCount - droppedJsErrors;
  if (eventWritten > 0) stmts.push(dailyCounterBumpStmt(env, "analytics", eventWritten));
  if (jsErrorWritten > 0) stmts.push(dailyCounterBumpStmt(env, "analytics_js_error", jsErrorWritten));
  if (presenceWrites > 0) stmts.push(dailyCounterBumpStmt(env, "analytics_presence", presenceWrites));
  // Every row this route writes draws on its own named counters (above). It is
  // off the shared unauthenticated-write budget on purpose: analytics is the
  // cheapest surface to flood and the one nobody reads mid-exam, so it must not
  // be able to spend the budget presence and qstats check.
  try {
    await telemetryDb(env).batch(stmts);
    if (eventWritten > 0) bumpCachedDailyCounter("analytics", eventWritten);
    if (jsErrorWritten > 0) bumpCachedDailyCounter("analytics_js_error", jsErrorWritten);
    if (presenceWrites > 0) bumpCachedDailyCounter("analytics_presence", presenceWrites);
  } catch (error: any) {
    log.error("analytics ingest failed", { error: error.message, count: stmts.length });
    return json({ error: "Failed to store analytics events" }, 500, origin, log);
  }
  // Optional parallel sink: every row D1 accepted (including pings, so AE can
  // answer visitorsNow). Fire-and-forget after the D1 commit; a failure here
  // cannot affect the response, and every AE read falls back to D1.
  const aeWork = telemetryAnalyticsEnabled(env).then((on) => {
    if (!on) return;
    writeAeEvents(env, kept.map((stmt) => aeByStatement.get(stmt)).filter((e): e is AeEvent => !!e));
  }).catch(() => {});
  if (ctx) ctx.waitUntil(aeWork);
  return json({ ok: true, accepted: eventWritten, droppedPings, droppedJsErrors, droppedEvents }, 200, origin, log);
}

/* ── QBank choice stats ──
 * POST /v1/qbank/stats   — one aggregated report per finished session
 *   Body: { uid, aid?, answers: [[qid, choiceIndex, optionsCount?], ...] }
 * GET  /v1/qbank/stats?uid=… — peer choice percentages for review mode
 *
 * The client reports EVERY answered MCQ of the finished session; the worker
 * counts each contributor exactly once per question via
 * question_choice_respondents, so retakes, repeat sessions, cleared local
 * progress, and extra devices never inflate the aggregates. Signed-in users
 * are keyed by a server-side hash of their account id; guests by the id inside
 * the guest credential the worker issued (never one the client chose).
 *
 * The worker stores ONLY pre-aggregated counters — never who chose what
 * (the respondent table records THAT a question was answered, not the
 * choice). Guests are included because the deployed app runs most sessions
 * as local guests; abuse is bounded by the per-IP / per-user rate limits,
 * the shared unauth backstop and the choice-stats cap (see plan-limits.ts).
 */

function sanitizeStatsId(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const v = raw.slice(0, QBANK_STATS_ID_MAX_LEN);
  if (/[\x00-\x1f\x7f]/.test(v)) return null;
  return v;
}

async function handleQuestionStatsReport(request: Request, env: Env, session: Session | null, guest: GuestIdentity | null, origin: string, log: Logger): Promise<Response> {
  await ensureShardSchema(env, "telemetry");
  if (!session && !guest) return json({ error: "Guest credential required" }, 401, origin, log);
  const contentLength = Number(request.headers.get("content-length") || "0");
  if (contentLength > 100_000) {
    return json({ error: "Request body too large" }, 413, origin, log);
  }
  if (!(await dailyWriteCountOk(env, "qstats", planLimits().qbankStatsDailyWriteCap))
    || !(await dailyWriteCountOk(env, "unauth", unauthWriteDailyCapFor(!!session)))) {
    return json({ error: "Choice stats daily write cap reached" }, 429, origin, log);
  }

  // Non-throwing read: the `!uid || !answers` 400 below already handles the
  // null body a malformed payload produces.
  const body = await readBodyOrNull(request);
  const uid = sanitizeStatsId(body?.uid);
  const answers = Array.isArray(body?.answers) ? body.answers : null;
  if (!uid || !answers) return json({ error: "Missing uid or answers" }, 400, origin, log);

  if (answers.length > QBANK_STATS_MAX_BATCH) {
    return json({ error: `Too many answers (max ${QBANK_STATS_MAX_BATCH} per report)` }, 413, origin, log);
  }
  if (answers.length === 0) return json({ ok: true, accepted: 0 }, 200, origin, log);

  // Contributor id — the dedup key that makes each user count exactly once
  // per question regardless of retakes, cleared progress, or extra devices:
  //   * signed-in → HMAC-style SHA-256(user.id + server secret), computed
  //     server-side so the client never learns a linkable id.
  //   * guest → the random id inside the worker-issued credential. It links to
  //     no account and no device, and because the server issued it a caller
  //     cannot mint a fresh id per report to stuff a question's distribution.
  // Computed only after the payload checks above — rejected or empty reports
  // never pay for the digest.
  let aid: string;
  if (session) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${env.JWT_SECRET}:qstats:${session.user.id}`),
    );
    aid = [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
  } else {
    aid = guest!.aid;
  }

  const t = now();
  // Per-credential budget: a caller can only ever spend its own share, so one
  // credential can no longer exhaust the shared backstop and 429 every other
  // student for the rest of the day.
  const budgetCounter = guestWriteCounter(aid);
  if (!(await dailyWriteCountOk(env, budgetCounter, planLimits().guestWriteDailyCap))) {
    return json({ error: "Choice stats daily write cap reached for this device" }, 429, origin, log);
  }
  const seen = new Set<string>();
  const stmts: D1PreparedStatement[] = [];
  for (const pair of answers) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const qid = sanitizeStatsId(pair[0]);
    const choice = pair[1];
    const optionsCount = typeof pair[2] === "number" && isFinite(pair[2])
      ? Math.max(0, Math.min(QBANK_STATS_MAX_OPTIONS, Math.floor(pair[2])))
      : 0;
    if (!qid || !Number.isInteger(choice) || (choice as number) < 0 || (choice as number) >= QBANK_STATS_MAX_OPTIONS) continue;
    const key = `${qid}:${choice}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Dedup + count in ONE atomic D1 batch. Statement ORDER matters: the
    // counter's NOT EXISTS guard runs BEFORE this batch's respondent insert,
    // so it reads only previously-COMMITTED state — a first-ever answer
    // increments once; any repeat (retake, cleared progress, second device)
    // finds the committed respondent row and becomes a no-op. The batch is
    // a single transaction, so the pair succeeds or fails together.
    stmts.push(
      telemetryDb(env).prepare(
        `INSERT INTO question_choice_stats (uid, qid, choice, options_count, count, updated_at)
         SELECT ?, ?, ?, ?, 1, ?
         WHERE NOT EXISTS (SELECT 1 FROM question_choice_respondents WHERE aid = ? AND uid = ? AND qid = ?)
         ON CONFLICT(uid, qid, choice) DO UPDATE SET count = count + 1, options_count = excluded.options_count, updated_at = excluded.updated_at`
      ).bind(uid, qid, choice, optionsCount, t, aid, uid, qid)
    );
    stmts.push(
      telemetryDb(env).prepare(
        "INSERT INTO question_choice_respondents (aid, uid, qid, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(aid, uid, qid) DO NOTHING"
      ).bind(aid, uid, qid, t)
    );
  }

  if (stmts.length === 0) return json({ ok: true, accepted: 0 }, 200, origin, log);
  // Bump today's write counter in the same batch. Appended LAST so the
  // odd-index "respondent insert" result mapping below is unaffected.
  const dataRowCount = stmts.length;
  stmts.push(dailyCounterBumpStmt(env, "qstats", dataRowCount));
  // The shared unauthenticated-write budget moves with the same rows, and so
  // does this credential's own budget.
  stmts.push(dailyCounterBumpStmt(env, "unauth", dataRowCount));
  stmts.push(dailyCounterBumpStmt(env, budgetCounter, dataRowCount));
  try {
    const results = await telemetryDb(env).batch(stmts);
    // Odd-indexed results are the respondent inserts; changes === 1 means
    // this contributor's first-ever answer to that question was counted.
    const accepted = results.filter((_, i) => i % 2 === 1).reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
    bumpCachedDailyCounter("qstats", dataRowCount);
    bumpCachedDailyCounter("unauth", dataRowCount);
    bumpCachedDailyCounter(budgetCounter, dataRowCount);
    return json({ ok: true, accepted }, 200, origin, log);
  } catch (error: any) {
    log.error("choice stats report failed", { error: error.message, count: stmts.length });
    return json({ error: "Failed to store choice stats" }, 500, origin, log);
  }
}

async function handleQuestionStatsGet(url: URL, env: Env, origin: string, log: Logger): Promise<Response> {
  await ensureShardSchema(env, "telemetry");
  const uid = sanitizeStatsId(url.searchParams.get("uid"));
  if (!uid) return json({ error: "Missing uid" }, 400, origin, log);

  // Preferred path: one primary-key read of the cron-precomputed blob. The
  // payload already carries the privacy gate and the rendered percentages, so
  // no grouping or division happens on the student's request.
  try {
    const cached = await telemetryDb(env).prepare(
      "SELECT stats, percentages, computed_at, min_sample FROM question_choice_stats_cache WHERE uid = ?"
    ).bind(uid).first<{ stats: string; percentages: string; computed_at: number; min_sample: number }>();
    if (cached && (cached.min_sample ?? 0) <= qstatsMinSample(env)) {
      // Re-apply the CURRENT privacy gate. The cron wrote it at its own
      // config, but an operator can raise QBANK_STATS_MIN_SAMPLE and redeploy;
      // serving the older, smaller cohorts for 12h would violate the new rule.
      const minSample = qstatsMinSample(env);
      const allStats = JSON.parse(cached.stats) as Record<string, ChoiceCounts>;
      const allPcts = JSON.parse(cached.percentages) as Record<string, number[]>;
      const stats: Record<string, ChoiceCounts> = {};
      const percentages: Record<string, number[]> = {};
      for (const [qid, stat] of Object.entries(allStats)) {
        if (stat.t < minSample) continue;
        stats[qid] = stat;
        if (allPcts[qid]) percentages[qid] = allPcts[qid];
      }
      return json({ stats, percentages, computedAt: cached.computed_at, source: "cron" }, 200, origin, log);
    }
  } catch (error) {
    log.warn("choice stats cache read failed — falling back to live", { error: String(error) });
  }

  // Fallback for fresh installs / first 12h before the first cron run: the
  // historical live aggregation, still gated by the min-sample rule.
  interface StatsRow { qid: string; choice: number; options_count: number; count: number }
  let rows: StatsRow[];
  try {
    ({ results: rows } = await telemetryDb(env).prepare(
      "SELECT qid, choice, options_count, count FROM question_choice_stats WHERE uid = ?"
    ).bind(uid).all<StatsRow>());
  } catch (error: any) {
    log.error("choice stats read failed", { error: error.message });
    return json({ error: "Failed to read choice stats" }, 500, origin, log);
  }

  const stats = groupChoiceRows(rows || [], qstatsMinSample(env));
  return json({ stats, percentages: toPercentages(stats), source: "live" }, 200, origin, log);
}

/* ── Analytics read (admin only) ──
 *
 * Routes:
 *   GET /v1/admin/analytics/overview?range=24h|7d|30d
 *   GET /v1/admin/analytics/timeseries?range=24h|7d|30d[&live=1]
 *   GET /v1/admin/analytics/web-vitals?range=24h|7d|30d
 *   GET /v1/admin/analytics/top-pages?range=24h|7d|30d&limit=20
 *   GET /v1/admin/analytics/errors?range=24h|7d|30d&limit=20
  *   GET /v1/admin/analytics/api-performance?range=24h|7d|30d&limit=20
  *   GET /v1/admin/analytics/ai?range=24h|7d|30d
  *   GET /v1/admin/analytics/cloudflare-limits
 */
const ANALYTICS_RANGES: Record<string, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d":  7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};
const ANALYTICS_DEFAULT_RANGE = "24h";

function analyticsRangeMs(url: URL): number {
  const r = url.searchParams.get("range") || ANALYTICS_DEFAULT_RANGE;
  return ANALYTICS_RANGES[r] ?? ANALYTICS_RANGES[ANALYTICS_DEFAULT_RANGE];
}

/** Returns the normalized range label ("24h" | "7d" | "30d") actually used
 *  for the query — never the raw user input. Use this in the response body
 *  so the client never sees a echoed-back invalid value like "foo". */
function analyticsRangeLabel(url: URL): string {
  const r = url.searchParams.get("range") || ANALYTICS_DEFAULT_RANGE;
  return ANALYTICS_RANGES[r] ? r : ANALYTICS_DEFAULT_RANGE;
}

/** Compute p50/p75/p95 from a sorted ascending array. */
function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.floor((p / 100) * (sortedAsc.length - 1)));
  return sortedAsc[idx];
}

/* ── Shared edge cache for admin aggregate JSON ─────────────────────────
 * The admin analytics endpoints (content snapshot, quota panel, vitals,
 * api-performance) all return INSTANCE aggregates — identical for every
 * admin — but several of them scan whole tables to compute the answer
 * (contentAnalytics gunzips every user's progress docs; the quota panel
 * runs 15 parallel COUNTs plus an R2 bucket walk). The in-isolate Maps only
 * deduplicate within one isolate, so every isolate still pays full price on
 * each dashboard poll. This L2 shares one computed response per POP across
 * isolates for a short TTL.
 *
 * Safety: every caller runs behind the `isAdmin` gate in handleAdmin, which
 * executes BEFORE any cache match below — an unauthenticated request can
 * never be served a cached aggregate, and the key is the full request URL
 * (range/limit params included) so different panels never collide. TTLs stay
 * short because "today" counters and error lists move: 300s for the all-time
 * content snapshot (the dashboard polls it every 60s, so one compute serves
 * five polls per POP), 60s for everything range-bound.
 */
const CONTENT_ANALYTICS_EDGE_TTL_S = 300;
const ADMIN_ANALYTICS_EDGE_TTL_S = 60;

async function matchCachedAdminJson(request: Request, origin: string, log: Logger): Promise<Response | null> {
  try {
    const hit = await caches.default.match(new Request(request.url, { method: "GET" }));
    if (hit) return stampServerTiming(hit, log.startedAt, "HIT", origin);
  } catch {}
  return null;
}

/** Store an aggregate payload in the edge cache and return it MISS-stamped. */
function putCachedAdminJson(
  request: Request,
  ctx: ExecutionContext,
  origin: string,
  log: Logger,
  ttlSeconds: number,
  data: unknown,
): Response {
  const fresh = json(data, 200, origin, log);
  try {
    const storable = new Response(fresh.body, {
      status: 200,
      headers: { ...Object.fromEntries(fresh.headers.entries()), "cache-control": `public, max-age=${ttlSeconds}` } as any,
    });
    // Clone synchronously: the cached entry must never carry this request's
    // Server-Timing duration (same discipline as the content path).
    ctx.waitUntil(caches.default.put(new Request(request.url, { method: "GET" }), storable.clone()).catch(() => {}));
    return stampServerTiming(storable, log.startedAt, "MISS", origin);
  } catch {
    return fresh;
  }
}

async function serveCachedAdminJson(
  request: Request,
  ctx: ExecutionContext,
  origin: string,
  log: Logger,
  ttlSeconds: number,
  producer: () => Promise<unknown>,
): Promise<Response> {
  return (await matchCachedAdminJson(request, origin, log))
    ?? putCachedAdminJson(request, ctx, origin, log, ttlSeconds, await producer());
}

/* ── Content analytics ─────────────────────────────────────────────────
 * "Who solved what, how many times": aggregates the per-user qbank +
 * flashcards progress documents the sync pipeline already stores, so no
 * new collection path is needed. It is an all-time snapshot — progress
 * docs are cumulative state, not time-bucketed events. The heavy scan is
 * cached in-process for 60s since the admin dashboard polls on a timer.
 */
const CONTENT_ANALYTICS_CACHE_TTL_MS = 60_000;
const contentAnalyticsCache = new Map<string, { at: number; data: unknown }>();

async function contentAnalytics(env: Env, url: URL): Promise<unknown> {
  const limit = clampInt(url.searchParams.get("limit"), 20, 100);
  // Optional activity window for "top monthly learners" cards. 0 (default)
  // keeps the historical all-time panel unchanged.
  // clampInt floors at 1, which would silently turn the default window=0
  // (all-time) into a 1-day snapshot. Parse 0-allowing values ourselves.
  const rawWindow = url.searchParams.get("window");
  const parsedWindow = rawWindow == null ? 0 : Math.trunc(Number(rawWindow));
  const windowDays = Number.isFinite(parsedWindow) ? Math.min(365, Math.max(0, parsedWindow)) : 0;
  const windowFloor = windowDays > 0 ? now() - windowDays * 86_400_000 : 0;
  const cacheKey = `limit:${limit}:window:${windowDays}`;
  const cached = contentAnalyticsCache.get(cacheKey);
  if (cached && now() - cached.at < CONTENT_ANALYTICS_CACHE_TTL_MS) return cached.data;

  // The doc scan fans out across every sync shard — user rows are
  // partitioned one shard each, so the pool scan is N parallel queries.
  const syncPool = allSyncDbs(env);
  await Promise.all(syncPool.map((_db, i) => ensureShardSchema(env, "sync", i + 1)));
  const [userRows, docRows] = await Promise.all([
    env.DB.prepare("SELECT id, username, display_name FROM users").all<{ id: string; username: string | null; display_name: string | null }>(),
    // Segmented kinds store their records across "qbank:N" rows — records
    // are disjoint across segments, so scanning every segment row covers the
    // whole logical kind.
    Promise.all(syncPool.map((db) => db.prepare("SELECT user_id, kind, payload, compressed FROM progress_documents WHERE kind = 'flashcards' OR kind = 'qbank' OR kind LIKE 'qbank:%'").all<{ user_id: string; kind: string; payload: string; compressed: number }>()))
      .then((parts) => ({ results: parts.flatMap((part) => part.results || []) })),
  ]);

  const userNames = new Map<string, string>();
  for (const u of userRows.results || []) userNames.set(u.id, u.username || u.display_name || u.id.slice(0, 8));

  // Per pack uid: aggregate totals + per-user subtotals + quality signals.
  const packs = new Map<string, {
    uid: string; engine: string; attempts: number; correct: number; lastSolvedAt: number;
    questions: Set<string>; firstTryCorrect: number; firstTryTotal: number;
    flagged: number; timeSum: number; timeCount: number;
    perUser: Map<string, { attempts: number; correct: number; lastTs: number }>;
  }>();
  const globalUsers = new Map<string, { packs: Set<string>; attempts: number; correct: number }>();

  for (const row of docRows.results || []) {
    let records: Record<string, any>;
    try {
      const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
      records = JSON.parse(json);
    } catch { continue; }
    const isFlashcard = row.kind === "flashcards";
    for (const [key, rec] of Object.entries(records || {})) {
      if (!rec || typeof rec !== "object") continue;
      let packUid: string | null;
      let attempts: number;
      let correct: number;
      let ts: number;
      if (isFlashcard) {
        // Flashcard keys are `${deckUid}:${cardId}`; the record carries no uid.
        const sep = key.indexOf(":");
        if (sep < 0) continue;
        packUid = key.slice(0, sep);
        attempts = Number(rec.reviewCount) || 0;
        correct = Number(rec.correctCount) || 0;
        ts = Number(rec.lastReviewed) || 0;
      } else {
        // QBank records carry `uid`; fall back to the key prefix.
        packUid = typeof rec.uid === "string" && rec.uid ? rec.uid : key.slice(0, key.indexOf(":") >= 0 ? key.indexOf(":") : key.length);
        attempts = Number(rec.attempts) || 0;
        correct = Number(rec.correctCount) || 0;
        ts = Number(rec.timestamp) || 0;
      }
      if (!packUid || attempts <= 0) continue;
      if (windowFloor > 0 && ts < windowFloor) continue;
      const engine = isFlashcard ? "flashcard" : (typeof rec.engine === "string" ? rec.engine : "quiz");
      // The record key is `${packUid}:${itemId}` — the part after the first
      // colon is the distinct question/card id within the pack.
      const itemId = key.indexOf(":") >= 0 ? key.slice(key.indexOf(":") + 1) : key;
      let p = packs.get(packUid);
      if (!p) {
        p = {
          uid: packUid, engine, attempts: 0, correct: 0, lastSolvedAt: 0,
          questions: new Set(), firstTryCorrect: 0, firstTryTotal: 0,
          flagged: 0, timeSum: 0, timeCount: 0, perUser: new Map(),
        };
        packs.set(packUid, p);
      }
      p.attempts += attempts;
      p.correct += correct;
      if (ts > p.lastSolvedAt) p.lastSolvedAt = ts;
      p.questions.add(itemId);
      if (typeof rec.firstAttemptCorrect === "boolean") {
        p.firstTryTotal += 1;
        if (rec.firstAttemptCorrect) p.firstTryCorrect += 1;
      }
      if (rec.flagged === true) p.flagged += 1;
      const avgTime = Number(rec.avgTimeMs);
      if (Number.isFinite(avgTime) && avgTime > 0) { p.timeSum += avgTime; p.timeCount += 1; }
      const u = p.perUser.get(row.user_id);
      if (u) { u.attempts += attempts; u.correct += correct; if (ts > u.lastTs) u.lastTs = ts; }
      else p.perUser.set(row.user_id, { attempts, correct, lastTs: ts });
      const gu = globalUsers.get(row.user_id);
      if (gu) { gu.packs.add(packUid); gu.attempts += attempts; gu.correct += correct; }
      else globalUsers.set(row.user_id, { packs: new Set([packUid]), attempts, correct });
    }
  }

  const packList = Array.from(packs.values())
    .map((p) => {
      const topUsers = Array.from(p.perUser.entries())
        .map(([userId, s]) => ({
          username: userNames.get(userId) ?? userId.slice(0, 8),
          attempts: s.attempts,
          correct: s.correct,
          accuracy: s.attempts > 0 ? Math.round((s.correct / s.attempts) * 100) : null,
        }))
        .sort((a, b) => b.attempts - a.attempts)
        .slice(0, 5);
      return {
        uid: p.uid, engine: p.engine,
        users: p.perUser.size,
        attempts: p.attempts, correct: p.correct,
        accuracy: p.attempts > 0 ? Math.round((p.correct / p.attempts) * 100) : null,
        questions: p.questions.size,
        firstTryRate: p.firstTryTotal > 0 ? Math.round((p.firstTryCorrect / p.firstTryTotal) * 100) : null,
        avgTimeMs: p.timeCount > 0 ? Math.round(p.timeSum / p.timeCount) : null,
        flagged: p.flagged,
        lastSolvedAt: p.lastSolvedAt || null,
        topUsers,
      };
    })
    .sort((a, b) => b.attempts - a.attempts);

  const topUsers = Array.from(globalUsers.entries())
    .map(([userId, s]) => ({
      username: userNames.get(userId) ?? userId.slice(0, 8),
      packs: s.packs.size,
      attempts: s.attempts, correct: s.correct,
      accuracy: s.attempts > 0 ? Math.round((s.correct / s.attempts) * 100) : null,
    }))
    .sort((a, b) => b.attempts - a.attempts)
    .slice(0, limit);

  // Engine mix — how engagement splits across content types.
  const engineMap = new Map<string, { engine: string; packs: number; users: Set<string>; attempts: number; correct: number }>();
  for (const p of packs.values()) {
    let e = engineMap.get(p.engine);
    if (!e) { e = { engine: p.engine, packs: 0, users: new Set(), attempts: 0, correct: 0 }; engineMap.set(p.engine, e); }
    e.packs += 1;
    for (const userId of p.perUser.keys()) e.users.add(userId);
    e.attempts += p.attempts;
    e.correct += p.correct;
  }
  const byEngine = Array.from(engineMap.values())
    .map((e) => ({
      engine: e.engine,
      packs: e.packs,
      users: e.users.size,
      attempts: e.attempts,
      correct: e.correct,
      accuracy: e.attempts > 0 ? Math.round((e.correct / e.attempts) * 100) : null,
    }))
    .sort((a, b) => b.attempts - a.attempts);

  // Recency — how fresh the engagement is (per pack, from its last solve).
  const nowMs = now();
  const recency = { "24h": 0, "7d": 0, "30d": 0, older: 0 };
  for (const p of packs.values()) {
    const age = p.lastSolvedAt ? nowMs - p.lastSolvedAt : Infinity;
    if (age <= 24 * 60 * 60 * 1000) recency["24h"] += 1;
    else if (age <= 7 * 24 * 60 * 60 * 1000) recency["7d"] += 1;
    else if (age <= 30 * 24 * 60 * 60 * 1000) recency["30d"] += 1;
    else recency.older += 1;
  }
  const recencyBuckets = [
    { bucket: "24h", packs: recency["24h"] },
    { bucket: "7d", packs: recency["7d"] },
    { bucket: "30d", packs: recency["30d"] },
    { bucket: "older", packs: recency.older },
  ];

  // Adoption — how many packs each learner has touched.
  const tiers = { "1": 0, "2to5": 0, "6to10": 0, "11plus": 0 };
  for (const s of globalUsers.values()) {
    const n = s.packs.size;
    if (n <= 1) tiers["1"] += 1;
    else if (n <= 5) tiers["2to5"] += 1;
    else if (n <= 10) tiers["6to10"] += 1;
    else tiers["11plus"] += 1;
  }
  const userTiers = [
    { tier: "1", users: tiers["1"] },
    { tier: "2to5", users: tiers["2to5"] },
    { tier: "6to10", users: tiers["6to10"] },
    { tier: "11plus", users: tiers["11plus"] },
  ];

  // Accuracy bands — how packs distribute across quality zones.
  const bands = { good: 0, warn: 0, bad: 0 };
  for (const p of packList) {
    if (p.accuracy == null) continue;
    if (p.accuracy >= 80) bands.good += 1;
    else if (p.accuracy >= 50) bands.warn += 1;
    else bands.bad += 1;
  }
  const accuracyBands = [
    { bucket: "good", packs: bands.good },
    { bucket: "warn", packs: bands.warn },
    { bucket: "bad", packs: bands.bad },
  ];

  let totalAttempts = 0;
  let totalCorrect = 0;
  let totalQuestions = 0;
  let flaggedQuestions = 0;
  let firstTryCorrect = 0;
  let firstTryTotal = 0;
  let timeSum = 0;
  let timeCount = 0;
  for (const p of packs.values()) {
    totalAttempts += p.attempts;
    totalCorrect += p.correct;
    totalQuestions += p.questions.size;
    flaggedQuestions += p.flagged;
    firstTryCorrect += p.firstTryCorrect;
    firstTryTotal += p.firstTryTotal;
    timeSum += p.timeSum;
    timeCount += p.timeCount;
  }

  const data = {
    totalPacks: packs.size,
    totalUsers: globalUsers.size,
    totalAttempts,
    totalCorrect,
    avgAccuracy: totalAttempts > 0 ? Math.round((totalCorrect / totalAttempts) * 100) : null,
    totalQuestions,
    flaggedQuestions,
    firstTryRate: firstTryTotal > 0 ? Math.round((firstTryCorrect / firstTryTotal) * 100) : null,
    avgTimeMs: timeCount > 0 ? Math.round(timeSum / timeCount) : null,
    byEngine,
    recencyBuckets,
    userTiers,
    accuracyBands,
    packs: packList.slice(0, limit),
    topUsers,
    // Lets clients detect an older worker that ignored `?window=` and would
    // otherwise label all-time leaders as "this month".
    windowDays,
  };
  contentAnalyticsCache.set(cacheKey, { at: now(), data });
  return data;
}

/* ── Question quality (per-item aggregates from finished sessions) ─────── */

/** How long a (user, session) idempotency row is kept. Long enough that a
 *  device re-pushing an old session cannot double-count; the aggregates it
 *  protects are permanent. */
const QUESTION_QUALITY_SOURCE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

/** Daily logical-row budget name for the aggregates. */
const QUESTION_QUALITY_COUNTER = "question_item_stats";

/** Analytics Engine point budget for learning events (Workers Free ceiling).
 *  Reads multiply by _sample_interval, so sampling changes resolution, not the
 *  totals. */
const LEARNING_POINTS_COUNTER = "learning_ae_points";
const AE_DAILY_POINT_BUDGET = 100_000;

/** Build the Analytics Engine sink for learning points, or undefined when the
 *  flag is off. The guard is HERE, before any point exists: an instance that
 *  never set `worker.analytics.learning = "ae"` cannot write one, whatever
 *  else the ingest path does. */
async function learningEmitter(env: Env): Promise<((points: LearningPoint[]) => void) | undefined> {
  if (!(await learningAeEnabled(env))) return undefined;
  const inst = instanceTag(env);
  let sampleInterval = 1;
  try {
    const row = await telemetryDb(env)
      .prepare("SELECT n FROM daily_counters WHERE name = ? AND day = ?")
      .bind(LEARNING_POINTS_COUNTER, utcDateString(now()))
      .first<{ n: number }>();
    const used = Number(row?.n) || 0;
    const ceiling = AE_DAILY_POINT_BUDGET * AE_SAMPLE_AT_RATIO;
    if (used >= ceiling) sampleInterval = Math.max(2, Math.ceil(used / ceiling));
  } catch {
    // Counter unreadable: write unsampled. The per-invocation cap still holds.
  }
  return (points: LearningPoint[]) => {
    try {
      const keep = samplePoints(points, sampleInterval);
      const result = writeLearningPoints(env, inst, keep, { sampleInterval });
      if (result.written > 0) void bumpDailyCounter(env, LEARNING_POINTS_COUNTER, result.written);
    } catch { /* telemetry never fails a sync */ }
  };
}

/** Opt-out switch in the admin config, alongside every other telemetry flag.
 *  Default ON: the numbers are derived from data the instance already stores,
 *  so an operator who never sets the key still gets the panels. Set
 *  `worker.analytics.questionQuality` to false to stop the writes entirely. */
async function questionQualityEnabled(env: Env): Promise<boolean> {
  try {
    const cfg = await readConfigForRequest<{ worker?: { analytics?: { questionQuality?: unknown } } }>(env);
    return cfg?.worker?.analytics?.questionQuality !== false;
  } catch {
    return true;
  }
}

/** Injected dependencies for the aggregation module — it never imports this
 *  file (same shape exams.ts uses to stay acyclic). */
function questionStatsDeps(env: Env): ItemStatsDeps {
  return {
    db: telemetryDb(env),
    resolvePackBase: async (packUid: string) => {
      const row = await env.DB.prepare("SELECT r2_key_base FROM content_objects WHERE id = ?")
        .bind(packUid)
        .first<{ r2_key_base: string }>();
      return row?.r2_key_base ?? null;
    },
    readBody: (key: string) => r2Get(env, key),
    now,
    log: (message, ...args) => console.warn(message, ...args),
  };
}

/** Aggregate the sessions a sync push just committed, inside its daily row
 *  budget. Best-effort by contract: the caller wraps it in `waitUntil` and a
 *  failure only means those sessions are not counted (the backfill retries
 *  them from the stored document). */
async function recordQuestionQuality(env: Env, userId: string, records: Record<string, any>): Promise<void> {
  if (!(await questionQualityEnabled(env))) return;
  if (!(await dailyWriteCountOk(env, QUESTION_QUALITY_COUNTER, planLimits().questionStatsDailyWriteCap))) return;
  const deps = questionStatsDeps(env);
  const emitLearningPoints = await learningEmitter(env);
  if (emitLearningPoints) deps.emitLearningPoints = emitLearningPoints;
  const result = await ingestSessionItemStats(deps, userId, records);
  if (result.items <= 0) return;
  bumpCachedDailyCounter(QUESTION_QUALITY_COUNTER, result.items);
  await bumpDailyCounter(env, QUESTION_QUALITY_COUNTER, result.items);
}

/** One bounded page of stored `sessions` documents across every sync shard,
 *  ordered by user id after the cursor. Reads are the cheap side of D1's
 *  budget; a corrupt document is skipped and retried on the next sweep. */
async function listStoredSessionDocuments(
  env: Env,
  cursor: string | null,
  limit: number,
): Promise<Array<{ user_id: string; payload: Record<string, any> }>> {
  const parts = await Promise.all(allSyncDbs(env).map((db) =>
    db.prepare("SELECT user_id, payload, compressed FROM progress_documents WHERE kind = 'sessions' AND user_id > ? ORDER BY user_id LIMIT ?")
      .bind(cursor ?? "", limit)
      .all<{ user_id: string; payload: string; compressed: number }>()
      .catch(() => null),
  ));
  const page = parts
    .flatMap((part) => part?.results ?? [])
    .sort((a, b) => (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0))
    .slice(0, limit);
  const out: Array<{ user_id: string; payload: Record<string, any> }> = [];
  for (const row of page) {
    try {
      const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
      const parsed = JSON.parse(json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out.push({ user_id: row.user_id, payload: parsed });
    } catch { /* unreadable document: leave it for the next sweep */ }
  }
  return out;
}

/** Daily bounded catch-up for question quality (see the scheduled handler). */
async function backfillStoredSessionQuality(env: Env): Promise<void> {
  if (!(await questionQualityEnabled(env))) return;
  if (!(await dailyWriteCountOk(env, QUESTION_QUALITY_COUNTER, planLimits().questionStatsDailyWriteCap))) return;
  const result = await backfillQuestionItemStats({
    ...questionStatsDeps(env),
    listSessionDocuments: (cursor, limit) => listStoredSessionDocuments(env, cursor, limit),
  }, { limit: 20 });
  // Advisory bump: ~40 counter rows per session. The durable per-session
  // guard already makes a re-run free, so an over-count only sheds a little
  // headroom for the rest of the day.
  if (result.sessions > 0) await bumpDailyCounter(env, QUESTION_QUALITY_COUNTER, result.sessions * 40);
}

async function handleAnalytics(request: Request, env: Env, url: URL, origin: string, log: Logger, ctx: ExecutionContext): Promise<Response | null> {
  // Every branch below reads the sync/telemetry shards (dashboards, choice
  // stats, quota panel) — bootstrap the whole pool once per isolate first.
  await Promise.all([
    ...allSyncDbs(env).map((_db, i) => ensureShardSchema(env, "sync", i + 1)),
    ensureShardSchema(env, "telemetry"),
  ]);
  const path = url.pathname;

  /* ── Overview ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/overview") {
    const overviewHit = await matchCachedAdminJson(request, origin, log);
    if (overviewHit) return overviewHit;
    // Optional AE read path: 90-day retention replaces the permanent D1 rollup
    // here (accepted trade-off). Any failure returns null → D1 fallback below.
    if (await aeAnalyticsEnabled(env)) {
      const ae = await aeOverview(env, now() - analyticsRangeMs(url), now() - 86_400_000);
      if (ae) return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), ...ae });
    }
    const since = now() - analyticsRangeMs(url);
    const since24h = now() - 24 * 60 * 60 * 1000;
    const todayIso = utcDateString(now());
    // Range totals read per-day rollups (events volume from analytics_daily,
    // per-day distinct tabs from analytics_day_stats) for every closed day in
    // range, plus one bounded live count over TODAY's raw rows - no overlap,
    // no double count. That keeps the response independent of the raw window
    // (30 days) even for a longer range, and replaces what used to be the
    // instance's most expensive read: a COUNT(DISTINCT session_id) scan of
    // every raw event in range, ~100K rows per call. Boundary days round to
    // whole UTC days: the first day of the range is included whole (a few
    // events before `since` may enter the sum; sessions across the boundary
    // count once per day they appear).
    const rollupRow = await telemetryDb(env).prepare(
      `SELECT
         COALESCE(SUM(events), 0) AS total_events,
         COALESCE(SUM(CASE WHEN event_type = 'page_view'    THEN events ELSE 0 END), 0) AS page_views,
         COALESCE(SUM(CASE WHEN event_type = 'js_error'     THEN events ELSE 0 END), 0) AS js_errors,
         COALESCE(SUM(CASE WHEN event_type = 'web_vital'    THEN events ELSE 0 END), 0) AS web_vitals,
         COALESCE(SUM(CASE WHEN event_type = 'api_call'     THEN events ELSE 0 END), 0) AS api_calls,
         COALESCE(SUM(CASE WHEN event_type = 'route_change' THEN events ELSE 0 END), 0) AS route_changes
       FROM analytics_daily WHERE day >= ? AND day < ? AND event_type != 'ping'`
    ).bind(utcDateString(since), todayIso).first<any>().catch(() => null);
    const dayStatsRow = await telemetryDb(env).prepare(
      "SELECT COALESCE(SUM(sessions), 0) AS n FROM analytics_day_stats WHERE day >= ? AND day < ?"
    ).bind(utcDateString(since), todayIso).first<{ n: number }>().catch(() => ({ n: 0 }));
    // Live edge of the range: everything that happened today (or inside the
    // last 24h if the range is shorter), scanned once over a bounded window.
    const row = await telemetryDb(env).prepare(
      `SELECT
         SUM(CASE WHEN event_type != 'ping' THEN 1 ELSE 0 END) AS total_events,
         COUNT(DISTINCT session_id) AS total_sessions,
         SUM(CASE WHEN event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views,
         SUM(CASE WHEN event_type = 'js_error' THEN 1 ELSE 0 END) AS js_errors,
         SUM(CASE WHEN event_type = 'web_vital' THEN 1 ELSE 0 END) AS web_vitals,
         SUM(CASE WHEN event_type = 'api_call' THEN 1 ELSE 0 END) AS api_calls,
         SUM(CASE WHEN event_type = 'route_change' THEN 1 ELSE 0 END) AS route_changes,
         MAX(created_at) AS last_event_at
       FROM analytics_events WHERE created_at >= ?`
    ).bind(Math.max(since, Date.parse(todayIso))).first<any>();
    const row24 = await telemetryDb(env).prepare(
      `SELECT
         SUM(CASE WHEN event_type != 'ping' THEN 1 ELSE 0 END) AS events_24h,
         COUNT(DISTINCT session_id) AS sessions_24h,
         SUM(CASE WHEN event_type = 'js_error' THEN 1 ELSE 0 END) AS js_errors_24h
       FROM analytics_events WHERE created_at >= ?`
    ).bind(since24h).first<any>();
    // All-time aggregate: analytics_daily keeps every rolled-up day forever
    // (raw events prune at 14 days; the cron rolls up before pruning), and
    // today's raw events are counted live on top - no overlap, no double count.
    // `ping` heartbeats are presence only: excluded from every volume and
    // session count here (ping rows never reach analytics_events at all -
    // they upsert the analytics_presence table, which is what the live
    // "visitors now" tickers read instead).
    const [allRollupRow, todayCountRow] = await Promise.all([
      telemetryDb(env).prepare("SELECT COALESCE(SUM(events), 0) AS n FROM analytics_daily WHERE day < ? AND event_type != 'ping'").bind(todayIso).first<{ n: number }>().catch(() => ({ n: 0 })),
      telemetryDb(env).prepare("SELECT SUM(CASE WHEN event_type != 'ping' THEN 1 ELSE 0 END) AS n FROM analytics_events WHERE created_at >= ?").bind(Date.parse(todayIso)).first<{ n: number }>().catch(() => ({ n: 0 })),
    ]);
    const allTimeEvents = (Number(allRollupRow?.n) || 0) + (Number(todayCountRow?.n) || 0);
    const payload = {
      range: analyticsRangeLabel(url),
      totalEvents:          (Number(rollupRow?.total_events) || 0) + (Number(row?.total_events) || 0),
      allTimeEvents,
      totalSessions:        (Number(dayStatsRow?.n) || 0) + (Number(row?.total_sessions) || 0),
      pageViews:            (Number(rollupRow?.page_views) || 0) + (Number(row?.page_views) || 0),
      jsErrors:             (Number(rollupRow?.js_errors) || 0) + (Number(row?.js_errors) || 0),
      webVitals:            (Number(rollupRow?.web_vitals) || 0) + (Number(row?.web_vitals) || 0),
      apiCalls:             (Number(rollupRow?.api_calls) || 0) + (Number(row?.api_calls) || 0),
      routeChanges:         (Number(rollupRow?.route_changes) || 0) + (Number(row?.route_changes) || 0),
      lastEventAt:          row?.last_event_at ?? null,
      events24h:            row24?.events_24h ?? 0,
      sessions24h:          row24?.sessions_24h ?? 0,
      jsErrors24h:          row24?.js_errors_24h ?? 0,
    };
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, payload);
  }

  /* ── AI adoption ──
   * No new trackers: key presence comes from the users table (the
   * users_gemini_key_present partial index keeps the count cheap — only
   * IS NOT NULL rows are scanned), model mix from the same rows, and usage
   * from the api_call events the fetch wrapper already emits for
   * POST /v1/account/gemini/proxy. Counts only — no key material or user
   * rows ever leave the database. */
  if (request.method === "GET" && path === "/v1/admin/analytics/ai") {
    const aiHit = await matchCachedAdminJson(request, origin, log);
    if (aiHit) return aiHit;
    const range = analyticsRangeLabel(url);
    const since = now() - analyticsRangeMs(url);
    // Optional AE read path for the event-derived half. Key/model presence
    // still comes from the D1 `users` table (BYOK state, not telemetry).
    const aeAi = await aeAnalyticsEnabled(env) ? await aeAiUsage(env, since) : null;
    if (aeAi) {
      const [keyRow, modelRows] = await Promise.all([
        env.DB.prepare(
          `SELECT COUNT(*) AS total,
             SUM(CASE WHEN gemini_api_key IS NOT NULL THEN 1 ELSE 0 END) AS with_key
           FROM users`
        ).first<any>(),
        env.DB.prepare(
          `SELECT gemini_model AS model, COUNT(*) AS n
           FROM users WHERE gemini_api_key IS NOT NULL
           GROUP BY gemini_model ORDER BY n DESC LIMIT 10`
        ).all<any>(),
      ]);
      const totalUsers = Number(keyRow?.total) || 0;
      const usersWithKey = Number(keyRow?.with_key) || 0;
      const activeSessions = (await aeActiveSessions(env, since)) ?? 0;
      return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, {
        range,
        keys: { totalUsers, usersWithKey, pct: totalUsers > 0 ? Math.round((usersWithKey / totalUsers) * 1000) / 10 : 0 },
        models: (modelRows.results || []).map((r: any) => ({ model: r.model ?? null, users: Number(r.n) || 0 })),
        usage: {
          proxyCalls: aeAi.proxyCalls,
          aiSessions: aeAi.aiSessions,
          activeSessions,
          aiSessionPct: activeSessions > 0 ? Math.round((aeAi.aiSessions / activeSessions) * 1000) / 10 : 0,
        },
      });
    }
    const [keyRow, modelRows, usageRow, sessionsRow, todayRow] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(*) AS total,
           SUM(CASE WHEN gemini_api_key IS NOT NULL THEN 1 ELSE 0 END) AS with_key
         FROM users`
      ).first<any>(),
      env.DB.prepare(
        `SELECT gemini_model AS model, COUNT(*) AS n
         FROM users WHERE gemini_api_key IS NOT NULL
         GROUP BY gemini_model ORDER BY n DESC LIMIT 10`
      ).all<any>(),
      telemetryDb(env).prepare(
        `SELECT COUNT(*) AS calls, COUNT(DISTINCT session_id) AS sessions
         FROM analytics_events
         WHERE event_type = 'api_call' AND metric_name = 'POST /v1/account/gemini/proxy' AND created_at >= ?`
      ).bind(since).first<any>(),
      // Range sessions: sum of per-day distinct tabs (analytics_day_stats,
      // closed days) + today's live distinct - no raw range scan. Tolerates a
      // pre-bootstrap isolate where the table does not exist yet.
      telemetryDb(env).prepare(
        "SELECT COALESCE(SUM(sessions), 0) AS n FROM analytics_day_stats WHERE day >= ? AND day < ?"
      ).bind(utcDateString(since), utcDateString(now())).first<{ n: number }>().catch(() => ({ n: 0 })),
      telemetryDb(env).prepare(
        "SELECT COUNT(DISTINCT session_id) AS n FROM analytics_events WHERE created_at >= ?"
      ).bind(Math.max(since, Date.parse(utcDateString(now())))).first<any>(),
    ]);
    const totalUsers = Number(keyRow?.total) || 0;
    const usersWithKey = Number(keyRow?.with_key) || 0;
    const activeSessions = (Number(sessionsRow?.n) || 0) + (Number(todayRow?.n) || 0);
    const aiSessions = Number(usageRow?.sessions) || 0;
    const payload = {
      range,
      keys: {
        totalUsers,
        usersWithKey,
        pct: totalUsers > 0 ? Math.round((usersWithKey / totalUsers) * 1000) / 10 : 0,
      },
      models: (modelRows.results || []).map((r: any) => ({ model: r.model ?? null, users: Number(r.n) || 0 })),
      usage: {
        proxyCalls: Number(usageRow?.calls) || 0,
        aiSessions,
        activeSessions,
        aiSessionPct: activeSessions > 0 ? Math.round((aiSessions / activeSessions) * 1000) / 10 : 0,
      },
    };
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, payload);
  }

  /* ── Timeseries (+ visitors) ──
   * Carries visitor tracking on the same scan the event-volume chart
   * already pays for — no extra endpoint, no extra full-range query:
   *   - `visitors` per bucket = distinct session ids in that bucket,
   *     computed as one more aggregate over the rows already read.
   *   - `visitorsNow` = rows in the presence table with a heartbeat in the
   *     last 5 minutes. The presence table holds one row per tab session
   *     (cron-pruned after 24h), so this is a tiny full-table count, never
   *     a scan of raw events. (With the optional AE read path, visitorsNow is
   *     instead a distinct-session count over all AE events in the last 5
   *     minutes; the D1 description here is the fallback.)
   *     The session id rotates per tab every 30
   *     minutes and carries no identity, so this counts active tabs -
   *     guests and signed-in alike, one id space, no double count.
   *     Idle-but-open tabs stay visible through `ping` heartbeats (the
   *     client sends at most one every 4 minutes while visible and
   *     otherwise idle; the worker upserts them into analytics_presence
   *     instead of storing event rows). Volume aggregates exclude pings;
   *     the live visitor count is presence-only. Sessions counts from raw
   *     events count tabs that emitted real events; a tab that truly never
   *     navigated shows up only here.
   * `?live=1` skips the heavy bucket scan and returns only
   * `{ range, visitorsNow, at }` - the cheap poll for "visitors now"
   * tickers. */
  if (request.method === "GET" && path === "/v1/admin/analytics/timeseries") {
    const range = analyticsRangeLabel(url);
    const t = now();
    // Live-only poll: no bucket scan, just the presence-table count. Idle
    // tabs prove liveness via pings upserting analytics_presence, so the
    // count reads a couple hundred tiny rows instead of a raw-events scan.
    if (url.searchParams.get("live") === "1") {
      if (await aeAnalyticsEnabled(env)) {
        const visitors = await aeVisitorsNow(env);
        if (visitors !== null) return json({ range, visitorsNow: visitors, at: t }, 200, origin, log);
      }
      const nowRow = await telemetryDb(env).prepare(
        "SELECT COUNT(*) AS n FROM analytics_presence WHERE last_seen >= ?"
      ).bind(t - 5 * 60 * 1000).first<any>();
      return json({ range, visitorsNow: Number(nowRow?.n) ?? 0, at: t }, 200, origin, log);
    }
      // The bucket scan below reads every row in range - share it per POP for
      // 60s. The ?live=1 ticker above stays uncached by design: it exists
      // precisely for freshness ("visitors now"), and it is one tiny
      // presence-table count (analytics_presence is cron-pruned to 24h, so
      // the scanned table is a couple hundred rows).
    const timeseriesHit = await matchCachedAdminJson(request, origin, log);
    if (timeseriesHit) return timeseriesHit;
    if (await aeAnalyticsEnabled(env)) {
      const rangeMsAe = analyticsRangeMs(url);
      const bucketMsAe = range === "24h" ? 3_600_000 : range === "7d" ? 21_600_000 : 86_400_000;
      const seriesAe = await aeTimeseries(env, t - rangeMsAe, bucketMsAe);
      if (seriesAe) {
        const visitorsNowAe = await aeVisitorsNow(env);
        return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range, bucketMs: bucketMsAe, visitorsNow: visitorsNowAe, series: seriesAe });
      }
    }
    const rangeMs = analyticsRangeMs(url);
    const since = t - rangeMs;
    // Bucket: 1h for 24h, 6h for 7d, 1d for 30d. Keeps the chart readable.
    const bucketMs = range === "24h" ? 60 * 60 * 1000 : range === "7d" ? 6 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const [rows, nowRow] = await Promise.all([
      telemetryDb(env).prepare(
        `SELECT
           (created_at / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket,
           event_type,
           COUNT(*) AS count,
           COUNT(DISTINCT session_id) AS visitors
         FROM analytics_events
         WHERE created_at >= ?
         GROUP BY bucket, event_type
         ORDER BY bucket ASC`
      ).bind(bucketMs, bucketMs, since).all<any>(),
      telemetryDb(env).prepare(
        "SELECT COUNT(*) AS n FROM analytics_presence WHERE last_seen >= ?"
      ).bind(t - 5 * 60 * 1000).first<any>(),
    ]);
    const buckets = new Map<number, Record<string, number>>();
    // The distinct-session count repeats on every event_type row of a
    // bucket — keep the max so each bucket reports it exactly once.
    const bucketVisitors = new Map<number, number>();
    for (const r of (rows.results || [])) {
      const b = Number(r.bucket);
      if (!buckets.has(b)) buckets.set(b, {});
      buckets.get(b)![r.event_type] = (buckets.get(b)![r.event_type] ?? 0) + Number(r.count);
      const v = Number(r.visitors);
      if (Number.isFinite(v)) bucketVisitors.set(b, Math.max(bucketVisitors.get(b) ?? 0, v));
    }
    // Fill in missing buckets so the chart has continuous x-axis.
    const series: Array<{ ts: number; page_view: number; web_vital: number; js_error: number; api_call: number; route_change: number; visitors: number }> = [];
    const startBucket = Math.floor(since / bucketMs) * bucketMs;
    const endBucket = Math.floor(t / bucketMs) * bucketMs;
    for (let b = startBucket; b <= endBucket; b += bucketMs) {
      const ev = buckets.get(b) ?? {};
      series.push({
        ts: b,
        page_view: ev["page_view"] ?? 0,
        web_vital: ev["web_vital"] ?? 0,
        js_error: ev["js_error"] ?? 0,
        api_call: ev["api_call"] ?? 0,
        route_change: ev["route_change"] ?? 0,
        visitors: bucketVisitors.get(b) ?? 0,
      });
    }
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range, bucketMs, visitorsNow: Number(nowRow?.n) ?? 0, series });
  }

  /* ── Web Vitals ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/web-vitals") {
    const vitalsHit = await matchCachedAdminJson(request, origin, log);
    if (vitalsHit) return vitalsHit;
    if (await aeAnalyticsEnabled(env)) {
      const rowsAe = await aeWebVitals(env, now() - analyticsRangeMs(url));
      if (rowsAe) {
        const vitals: VitalRow[] = rowsAe.map((r) => ({ metric_name: String(r.metric ?? ""), value: Number.isFinite(Number(r.value)) ? Number(r.value) : null, path: r.path == null ? null : String(r.path), detail: r.detail == null ? null : String(r.detail) }));
        return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, {
          range: analyticsRangeLabel(url),
          metrics: aggregateMetrics(vitals),
          clsRoutes: aggregateClsRoutes(vitals),
          topShiftSources: aggregateShiftSources(vitals),
        });
      }
    }
    const since = now() - analyticsRangeMs(url);
    // Two queries, deliberately. The percentile pass needs only metric+value, and
    // pulling the (up to 512-byte) `detail` column alongside it would drag
    // megabytes of JSON across D1 for every LCP/INP/TTFB row in the window just
    // so the CLS breakdown could use it. The narrow second query is CLS-only and
    // is the only one that pays for `detail`.
    const [all, cls] = await Promise.all([
      telemetryDb(env).prepare(
        "SELECT metric_name, value FROM analytics_events WHERE event_type = 'web_vital' AND value IS NOT NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 10000"
      ).bind(since).all<any>(),
      telemetryDb(env).prepare(
        "SELECT metric_name, value, path, detail FROM analytics_events WHERE event_type = 'web_vital' AND metric_name = 'CLS' AND value IS NOT NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 10000"
      ).bind(since).all<any>(),
    ]);
    const payload = {
      range: analyticsRangeLabel(url),
      metrics: aggregateMetrics((all.results || []) as VitalRow[]),
      clsRoutes: aggregateClsRoutes((cls.results || []) as VitalRow[]),
      topShiftSources: aggregateShiftSources((cls.results || []) as VitalRow[]),
    };
    // Newest-N semantics: the 10k cap keeps this a fresh sample, so as volume
    // grows the window it covers shrinks — the panel shows recent behavior,
    // not the whole range. The 60s edge share above only multiplies that.
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, payload);
  }

  /* ── Top pages ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/top-pages") {
    const pagesHit = await matchCachedAdminJson(request, origin, log);
    if (pagesHit) return pagesHit;
    if (await aeAnalyticsEnabled(env)) {
      const limitAe = clampInt(url.searchParams.get("limit"), 20, 100);
      const itemsAe = await aeTopPages(env, now() - analyticsRangeMs(url), limitAe);
      if (itemsAe) return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items: itemsAe });
    }
    const since = now() - analyticsRangeMs(url);
    const limit = clampInt(url.searchParams.get("limit"), 20, 100);
    const rows = await telemetryDb(env).prepare(
      `SELECT path, COUNT(*) AS views, COUNT(DISTINCT session_id) AS unique_sessions, MAX(created_at) AS last_seen
       FROM analytics_events
       WHERE event_type = 'page_view' AND path IS NOT NULL AND created_at >= ?
       GROUP BY path
       ORDER BY views DESC
       LIMIT ?`
    ).bind(since, limit).all<any>();
    const items = (rows.results || []).map((r: any) => ({
      path: r.path, views: Number(r.views), uniqueSessions: Number(r.unique_sessions), lastSeen: Number(r.last_seen),
    }));
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items });
  }

  /* ── Errors ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/errors") {
    const errorsHit = await matchCachedAdminJson(request, origin, log);
    if (errorsHit) return errorsHit;
    if (await aeAnalyticsEnabled(env)) {
      const limitAe = clampInt(url.searchParams.get("limit"), 20, 100);
      const rowsAe = await aeErrors(env, now() - analyticsRangeMs(url), limitAe);
      if (rowsAe) {
        const itemsAe = rowsAe.map((r) => {
          const raw = String(r.message ?? "");
          let message = raw || "(unknown)";
          try { const parsed = JSON.parse(raw); message = typeof parsed?.message === "string" ? parsed.message : raw; } catch { /* legacy plain-text detail */ }
          return { message: message.slice(0, 500), count: Number(r.n) || 0, firstSeen: Number(r.first_seen) || 0, lastSeen: Number(r.last_seen) || 0, affectedPaths: Number(r.paths) || 0, affectedSessions: Number(r.sessions) || 0 };
        });
        return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items: itemsAe });
      }
    }
    const since = now() - analyticsRangeMs(url);
    const limit = clampInt(url.searchParams.get("limit"), 20, 100);
    // Group by the error message (extracted from JSON detail). Falls back
    // to the raw detail text if json_extract returns null. json_extract
    // THROWS on malformed JSON (rather than returning null), so guard with
    // json_valid first — legacy details may be plain text, not JSON.
    const rows = await telemetryDb(env).prepare(
      `SELECT
         CASE WHEN json_valid(detail)
           THEN COALESCE(json_extract(detail, '$.message'), detail, '(unknown)')
           ELSE detail END AS message,
         COUNT(*) AS count,
         MIN(created_at) AS first_seen,
         MAX(created_at) AS last_seen,
         COUNT(DISTINCT path) AS affected_paths,
         COUNT(DISTINCT session_id) AS affected_sessions
       FROM analytics_events
       WHERE event_type = 'js_error' AND created_at >= ?
       GROUP BY message
       ORDER BY last_seen DESC
       LIMIT ?`
    ).bind(since, limit).all<any>();
    const items = (rows.results || []).map((r: any) => ({
      message: String(r.message).slice(0, 500),
      count: Number(r.count),
      firstSeen: Number(r.first_seen),
      lastSeen: Number(r.last_seen),
      affectedPaths: Number(r.affected_paths),
      affectedSessions: Number(r.affected_sessions),
    }));
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items });
  }

  /* ── API performance ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/api-performance") {
    const apiPerfHit = await matchCachedAdminJson(request, origin, log);
    if (apiPerfHit) return apiPerfHit;
    if (await aeAnalyticsEnabled(env)) {
      const rowsAe = await aeApiPerformance(env, now() - analyticsRangeMs(url));
      if (rowsAe) {
        const itemsAe = rowsAe.map((r) => ({ endpoint: String(r.endpoint ?? "(unknown)"), count: Number(r.n) || 0, p50: Number(r.p50) || null, p95: Number(r.p95) || null, max: Number(r.max) || null }))
          .sort((a, b) => b.count - a.count)
          .slice(0, clampInt(url.searchParams.get("limit"), 20, 100));
        return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items: itemsAe });
      }
    }
    const since = now() - analyticsRangeMs(url);
    const limit = clampInt(url.searchParams.get("limit"), 20, 100);
    // Fetch raw (endpoint, value) pairs and aggregate in JS so we can compute
    // p50/p95 without N+1 queries. ORDER BY keeps the 10k cap a fresh sample
    // (newest first) instead of an arbitrary storage-order prefix.
    const rows = await telemetryDb(env).prepare(
      "SELECT metric_name AS endpoint, value FROM analytics_events WHERE event_type = 'api_call' AND value IS NOT NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 10000"
    ).bind(since).all<any>();
    const byEndpoint: Record<string, number[]> = {};
    for (const r of (rows.results || [])) {
      const ep = r.endpoint || "(unknown)";
      if (!byEndpoint[ep]) byEndpoint[ep] = [];
      byEndpoint[ep].push(Number(r.value));
    }
    const items = Object.entries(byEndpoint)
      .map(([endpoint, vals]) => {
        const sorted = vals.sort((a, b) => a - b);
        return {
          endpoint,
          count: sorted.length,
          p50: percentile(sorted, 50),
          p95: percentile(sorted, 95),
          max: sorted.length ? sorted[sorted.length - 1] : null,
        };
      })
      .sort((a, b) => b.count - a.count)
      .slice(0, limit);
    // Same newest-N note as web-vitals above: the 10k cap is a fresh sample,
    // not the whole range.
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items });
  }

  /* ── Content (who solved what, how many times) ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/content") {
    // Full-pool scan (every user's docs on every shard) shared per POP for
    // 300s — one compute serves ~five dashboard polls instead of one.
    return serveCachedAdminJson(request, ctx, origin, log, CONTENT_ANALYTICS_EDGE_TTL_S, () => contentAnalytics(env, url));
  }

  /* ── Question choice stats (raw aggregates from question_choice_stats) ──
   * No uid → pack rollup. With uid → raw per-question breakdown WITHOUT the
   * student-facing minimum-sample gate (admins may inspect small cohorts). */
  if (request.method === "GET" && path === "/v1/admin/analytics/question-stats") {
    const qstatsHit = await matchCachedAdminJson(request, origin, log);
    if (qstatsHit) return qstatsHit;
    const uid = sanitizeStatsId(url.searchParams.get("uid"));
    if (!uid) {
      const packs = await telemetryDb(env).prepare(
        "SELECT uid, SUM(count) AS responses, COUNT(DISTINCT qid) AS questions FROM question_choice_stats GROUP BY uid ORDER BY responses DESC LIMIT 50"
      ).all<{ uid: string; responses: number; questions: number }>();
      return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, {
        packs: (packs.results || []).map((r) => ({
          uid: r.uid,
          responses: Number(r.responses) || 0,
          questions: Number(r.questions) || 0,
        })),
      });
    }
    interface StatsRow { qid: string; choice: number; options_count: number; count: number }
    const rows = await telemetryDb(env).prepare(
      "SELECT qid, choice, options_count, count FROM question_choice_stats WHERE uid = ?"
    ).bind(uid).all<StatsRow>();
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { pack: uid, stats: groupChoiceRows(rows.results || [], 0) });
  }

  /* ── Question quality (per-item difficulty, discrimination, distractors) ──
   * Reads question_item_stats, which the sync path maintains from finished
   * sessions. Without ?pack= it lists the packs that have data; with ?pack=
   * it returns one row per item with every metric and the problem rule
   * already applied, so the panel never recomputes a threshold client-side. */
  if (request.method === "GET" && path === "/v1/admin/analytics/question-quality") {
    const qqHit = await matchCachedAdminJson(request, origin, log);
    if (qqHit) return qqHit;
    const pack = sanitizeStatsId(url.searchParams.get("pack"));
    if (!pack) {
      const rows = await telemetryDb(env).prepare(
        "SELECT pack_uid, COUNT(*) AS items, SUM(attempts) AS attempts, SUM(correct) AS correct, SUM(skipped) AS skipped, MAX(updated_at) AS updated_at FROM question_item_stats GROUP BY pack_uid ORDER BY attempts DESC LIMIT 50"
      ).all<{ pack_uid: string; items: number; attempts: number; correct: number; skipped: number; updated_at: number }>();
      return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, {
        packs: (rows.results || []).map((r) => ({
          uid: r.pack_uid,
          items: Number(r.items) || 0,
          attempts: Number(r.attempts) || 0,
          correct: Number(r.correct) || 0,
          skipped: Number(r.skipped) || 0,
          updatedAt: Number(r.updated_at) || 0,
        })),
      });
    }
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit")) || 200));
    const rows = await telemetryDb(env).prepare(
      "SELECT * FROM question_item_stats WHERE pack_uid = ? ORDER BY attempts DESC LIMIT ?"
    ).bind(pack, limit).all<ItemStatsRow>();
    const key = await loadPackAnswerKey(questionStatsDeps(env), pack);
    // Analytics Engine adds what the rollup cannot: the real timing
    // distribution and a freshness count. Both return null when the flag is
    // off or AE is unreachable, and the row keeps its D1 values.
    const inst = instanceTag(env);
    const [timing, recent] = await Promise.all([
      aeItemTiming(env, { inst, pack, days: 30 }),
      aeAnswersSince(env, { inst, pack, hours: 24 }),
    ]);
    const items = (rows.results || []).map((row) => {
      const metrics = itemMetrics(row, key?.items.get(row.item_id) ?? null);
      const live = timing?.get(row.item_id);
      return {
        ...metrics,
        // AE's quantiles replace the histogram estimate only when present.
        p50Ms: live?.p50Ms ?? metrics.p50Ms,
        p90Ms: live?.p90Ms ?? metrics.p90Ms,
        timingSource: live ? ("ae" as const) : ("d1" as const),
        answers24h: recent?.get(row.item_id) ?? null,
        difficultyBand: difficultyBand(metrics.difficulty),
        discriminationBand: discriminationBand(metrics.discrimination),
      };
    });
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, {
      pack,
      timingSource: timing ? "ae" : "d1",
      items,
    });
  }

  /* ── Live Cloudflare usage (GraphQL Analytics API) ──
 *
 * The admin quota panel needs REAL account usage, not just D1-derived
 * guesses. When CF_ACCOUNT_ID + CF_ANALYTICS_TOKEN (secret) are configured,
 * fetchCfLiveUsage pulls the same datasets the Cloudflare dashboard uses:
 *   workersInvocationsAdaptive → requests today (+ CPU p50, best effort)
 *   r2OperationsAdaptiveGroups → this month's ops grouped by actionType
 *   r2StorageAdaptiveGroups    → stored bytes (point-in-time gauge)
 * Each query is isolated (own try/catch): a schema drift in one dataset
 * degrades that section to the estimate instead of failing the endpoint.
 * Results are cached in-isolate for 5 minutes; one panel load costs at most
 * 4 GraphQL subrequests + 1 REST GET (D1 file sizes). D1 row metering has
 * no confirmed per-database GraphQL schema, so D1 reads/writes stay
 * estimated from real table counts — check the dashboard (Workers & Pages →
 * D1 → Metrics) for the billed numbers. Full setup: docs/cloudflare-analytics.md.
 */
const CF_GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const CF_LIVE_TTL_MS = 5 * 60 * 1000;
const CF_GRAPHQL_TIMEOUT_MS = 8000;
const CF_R2_LIST_PAGE_CAP = 40;

interface CfLiveUsage {
  connected: boolean;
  /** Isolate timestamp of the (possibly cached) live fetch, null when estimated. */
  at: number | null;
  workersRequestsToday: number | null;
  cpuP50Ms: number | null;
  r2ClassAOpsMonth: number | null;
  r2ClassBOpsMonth: number | null;
  r2Bytes: number | null;
  /** Real per-database file sizes (REST /d1/database list — needs the token
   *  to also carry D1 Read). Null when the query failed or the token lacks
   *  the permission. */
  d1Databases: D1DbUsage[] | null;
}

/**
 * Why the panel is (or is not) showing live numbers.
 *
 * The panel previously had a single boolean, so every distinct cause — a
 * typo in the account id, a missing secret, an expired token, a token
 * without Analytics:Read, a GraphQL error, a timeout — rendered as the same
 * "connect API for live data" badge. This is surfaced to the admin so the
 * next failure is self-diagnosing.
 */
interface CfLiveDiag {
  /** Both CF_ACCOUNT_ID and an API token are present. */
  configured: boolean;
  accountConfigured: boolean;
  tokenConfigured: boolean;
  /** account id is present and the shape Cloudflare expects (32 hex). */
  accountIdValid: boolean | null;
  /** HTTP status from the probe, null when no request was made or it failed
   *  below the HTTP layer (timeout / network). */
  status: number | null;
  /** Human-readable cause, already phrased as the fix. */
  error: string | null;
}

const CF_LIVE_NONE: CfLiveUsage = {
  connected: false, at: null, workersRequestsToday: null, cpuP50Ms: null,
  r2ClassAOpsMonth: null, r2ClassBOpsMonth: null, r2Bytes: null,
  d1Databases: null,
};
let cfLiveCache: { at: number; data: { usage: CfLiveUsage; diag: CfLiveDiag } } | null = null;

/** Result of one Cloudflare API call: the payload plus WHY it failed.
 *  Previously both helpers collapsed every outcome to `null`, so a missing
 *  account id, a bad token (401), a token without the permission (403), a
 *  GraphQL error and a network timeout were indistinguishable. The admin
 *  panel could only say "connect API", leaving no way to tell a typo from
 *  a missing scope. The status/error pair makes the cause reportable. */
interface CfCallResult<T> {
  data: T;
  /** HTTP status when the request completed, null on network/timeout. */
  status: number | null;
  /** Short machine-ish reason, safe to surface to an admin. */
  error: string | null;
}

function cfCallFail<T>(error: string, status: number | null = null): CfCallResult<T> {
  return { data: null as T, status, error };
}

/** POST one GraphQL query. Never throws; reports the failure reason. */
async function cfGraphql(token: string, query: string, variables: Record<string, unknown>): Promise<CfCallResult<any>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CF_GRAPHQL_TIMEOUT_MS);
  try {
    const res = await fetch(CF_GRAPHQL_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const why = cfAuthHint(res.status);
      console.warn(`[cfGraphql] HTTP ${res.status}: ${res.statusText}`);
      return cfCallFail(why, res.status);
    }
    const body = (await res.json()) as { data?: any; errors?: Array<{ message?: string }> };
    if (!body) return cfCallFail("empty response body", res.status);
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      const message = body.errors.map((e) => e?.message).filter(Boolean).join("; ");
      console.warn("[cfGraphql] GraphQL errors:", message);
      // GraphQL can return partial data alongside errors; keep it but still
      // report the error so the panel can explain a half-live section.
      return { data: body.data ?? null, status: res.status, error: message || "graphql error" };
    }
    return { data: body.data ?? null, status: res.status, error: null };
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.warn("[cfGraphql] Fetch error:", msg);
    return cfCallFail(/abort|timeout/i.test(msg) ? "request timed out" : `network error: ${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Turn a Cloudflare auth/permission status into an actionable hint. The
 *  panel shows this verbatim, so it names the fix, not the symptom. */
function cfAuthHint(status: number): string {
  if (status === 401) return "API token is invalid or expired (HTTP 401) - re-issue it";
  if (status === 403) return "API token lacks the required read permission (HTTP 403) - add Account Analytics:Read, and D1:Read for measured storage";
  if (status === 400) return "Cloudflare rejected the request (HTTP 400) - check CF_ACCOUNT_ID is the 32-character account id";
  if (status === 404) return "account not found (HTTP 404) - check CF_ACCOUNT_ID";
  return `Cloudflare API returned HTTP ${status}`;
}

/** Per-database usage as the quota panel displays it. */
interface D1DbUsage { name: string; role: string; bytes: number }

/** Role of a D1 database from its name (this instance's naming scheme:
 *  osler-cloud core, osler-sync-N pool shards, osler-telemetry). */
function d1DbRole(name: string): string {
  if (/-sync-\d+$/.test(name)) return "sync";
  if (/telemetry/.test(name)) return "telemetry";
  return "core";
}

/** Real per-database sizes via the REST API — the same file_size numbers
 *  `wrangler d1 list` shows and the quantity the free-tier per-database
 *  storage ceiling bills. Null when the token lacks D1 Read. */
async function cfD1Databases(token: string, account: string): Promise<CfCallResult<D1DbUsage[]>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CF_GRAPHQL_TIMEOUT_MS);
  try {
    // The free tier caps accounts at 10 D1 databases; per_page=100 covers
    // any realistic account in one request.
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database?per_page=100`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      console.warn(`[cfD1Databases] HTTP ${res.status}: ${res.statusText}`);
      return cfCallFail(cfAuthHint(res.status), res.status);
    }
    const body = await res.json() as { success?: boolean; result?: Array<{ name?: unknown; file_size?: unknown }> };
    if (!body?.success || !Array.isArray(body.result)) {
      return cfCallFail("unexpected response shape from the D1 database list", res.status);
    }
    const databases: D1DbUsage[] = [];
    for (const db of body.result) {
      const size = Number(db?.file_size);
      if (typeof db?.name === "string" && Number.isFinite(size) && size >= 0) {
        databases.push({ name: db.name, role: d1DbRole(db.name), bytes: size });
      }
    }
    if (!databases.length) return cfCallFail("account has no D1 databases", res.status);
    return { data: databases, status: res.status, error: null };
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.warn("[cfD1Databases] Fetch error:", msg);
    return cfCallFail(/abort|timeout/i.test(msg) ? "request timed out" : `network error: ${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Classify an R2 GraphQL actionType into its billed op class. Deletes are
 *  free (excluded from both). Unknown actions land in Class A — the scarcer
 *  quota — so a new action type can only over-alert, never hide usage. */
function r2ActionClass(action: unknown): "A" | "B" | "free" {
  const a = String(action ?? "").toLowerCase();
  if (a.includes("delete")) return "free";
  if (a.startsWith("get") || a.startsWith("head")) return "B";
  if (
    a.startsWith("put") || a.startsWith("post") || a.startsWith("copy") ||
    a.startsWith("upload") || a.startsWith("complete") || a.startsWith("abort") ||
    a.startsWith("list")
  ) return "A";
  return "A";
}


async function fetchCfLiveUsage(
  env: Env,
  dayStartIso: string,
  monthStartIso: string,
  nowIso: string,
): Promise<{ usage: CfLiveUsage; diag: CfLiveDiag }> {
  const token = (
    env.CF_ANALYTICS_TOKEN ??
    env.CLOUDFLARE_API_TOKEN ??
    env.CF_API_TOKEN ??
    env.CLOUDFLARE_ANALYTICS_TOKEN ??
    ""
  ).trim();
  const account = (
    env.CF_ACCOUNT_ID ??
    env.CLOUDFLARE_ACCOUNT_ID ??
    ""
  ).trim();
  // Cloudflare account ids are exactly 32 lowercase hex characters. Checking
  // the shape locally means the most common setup mistake reports as a typo
  // instead of an opaque 400 from the API.
  const accountIdValid = account ? /^[0-9a-f]{32}$/i.test(account) : null;
  if (!token || !account) {
    return {
      usage: CF_LIVE_NONE,
      diag: {
        configured: false,
        accountConfigured: !!account,
        tokenConfigured: !!token,
        accountIdValid,
        status: null,
        error: !account
          ? "CF_ACCOUNT_ID is not set"
          : !token
            ? "CF_ANALYTICS_TOKEN is not set (add it with: wrangler secret put CF_ANALYTICS_TOKEN)"
            : null,
      },
    };
  }
  if (accountIdValid === false) {
    return {
      usage: CF_LIVE_NONE,
      diag: {
        configured: true,
        accountConfigured: true,
        tokenConfigured: true,
        accountIdValid,
        status: null,
        error: "CF_ACCOUNT_ID is not a 32-character hex account id - copy it from the Cloudflare dashboard sidebar",
      },
    };
  }
  const t = now();
  if (cfLiveCache && t - cfLiveCache.at < CF_LIVE_TTL_MS) return cfLiveCache.data;
  const bucket = (
    env.CF_R2_BUCKET ??
    env.CLOUDFLARE_R2_BUCKET ??
    env.R2_BUCKET ??
    ""
  ).trim() || "osler-content";
  const [inv, cpu, ops, stor, d1Dbs] = await Promise.all([
    cfGraphql(token,
      `query W($a: string!, $s: Time, $e: Time){viewer{accounts(filter:{accountTag:$a}){w:workersInvocationsAdaptive(limit:100,filter:{datetime_geq:$s,datetime_leq:$e}){sum{requests errors}}}}}`,
      { a: account, s: dayStartIso, e: nowIso }),
    cfGraphql(token,
      `query C($a: string!, $s: Time, $e: Time){viewer{accounts(filter:{accountTag:$a}){c:workersInvocationsAdaptive(limit:100,filter:{datetime_geq:$s,datetime_leq:$e}){quantiles{cpuTimeP50}}}}}`,
      { a: account, s: dayStartIso, e: nowIso }),
    cfGraphql(token,
      `query R($a: string!, $m: Time, $e: Time, $b: string){viewer{accounts(filter:{accountTag:$a}){r:r2OperationsAdaptiveGroups(limit:10000,filter:{datetime_geq:$m,datetime_leq:$e,bucketName:$b}){sum{requests}dimensions{actionType}}}}}`,
      { a: account, m: monthStartIso, e: nowIso, b: bucket }),
    cfGraphql(token,
      `query S($a: string!, $w: Time, $e: Time, $b: string){viewer{accounts(filter:{accountTag:$a}){s:r2StorageAdaptiveGroups(limit:10000,filter:{datetime_geq:$w,datetime_leq:$e,bucketName:$b}){max{payloadSize}}}}}`,
      { a: account, w: new Date(t - 7 * 24 * 60 * 60 * 1000).toISOString(), e: nowIso, b: bucket }),
    cfD1Databases(token, account),
  ]);
  const out: CfLiveUsage = { ...CF_LIVE_NONE };
  // Every call reports its own failure reason; the first concrete one wins, so
  // a 403 on all four reads as "missing permission" rather than four
  // identical nulls. Order matters: the request-count query is the one an
  // admin is most likely to be missing permission for.
  let diagError: string | null = null;
  let diagStatus: number | null = null;
  // Record a failure even when the call returned partial data. GraphQL can
  // answer with usable numbers *and* an error; the numbers make `acct` truthy,
  // so an else-only check would discard the one diagnostic that explains a
  // half-live section.
  const noteFailure = (res: { status: number | null; error: string | null }) => {
    if (res.error && !diagError) { diagError = res.error; diagStatus = res.status; }
  };
  noteFailure(inv);
  noteFailure(cpu);
  noteFailure(ops);
  noteFailure(stor);
  noteFailure(d1Dbs);
  try {
    const acct = inv.data?.viewer?.accounts?.[0];
    if (acct) {
      out.connected = true;
      const rows = acct.w;
      if (Array.isArray(rows)) {
        if (rows.length === 0) {
          out.workersRequestsToday = 0;
        } else {
          const req = Number(rows[0]?.sum?.requests);
          if (Number.isFinite(req) && req >= 0) {
            out.workersRequestsToday = Math.round(req);
          }
        }
      }
    } else {
      noteFailure(inv);
    }
  } catch { /* estimated fallback */ }
  try {
    const acctC = cpu.data?.viewer?.accounts?.[0];
    if (acctC) {
      out.connected = true;
      const rows = acctC.c;
      if (Array.isArray(rows)) {
        if (rows.length === 0) {
          out.cpuP50Ms = 0;
        } else {
          const q = (rows[0]?.quantiles) ?? {};
          const p50 = Number(q?.cpuTimeP50);
          if (Number.isFinite(p50) && p50 >= 0) {
            out.cpuP50Ms = Math.round(p50 / 10) / 100;
          }
        }
      }
    } else {
      noteFailure(cpu);
    }
  } catch { /* estimated fallback */ }
  try {
    const acctR = ops.data?.viewer?.accounts?.[0];
    if (acctR) {
      out.connected = true;
      const groups = acctR.r;
      if (Array.isArray(groups)) {
        let a = 0, b = 0;
        for (const g of groups) {
          const n = Number(g?.sum?.requests);
          if (!Number.isFinite(n) || n < 0) continue;
          const cls = r2ActionClass(g?.dimensions?.actionType);
          if (cls === "A") a += n; else if (cls === "B") b += n;
        }
        out.r2ClassAOpsMonth = Math.round(a);
        out.r2ClassBOpsMonth = Math.round(b);
      }
    } else {
      // The one live query that had no else, so a failure here (schema drift
      // on r2OperationsAdaptiveGroups, or a bucket that no longer exists)
      // silently downgraded both R2 op counters with no diagnostic at all.
      noteFailure(ops);
    }
  } catch { /* estimated fallback */ }
  try {
    const acctS = stor.data?.viewer?.accounts?.[0];
    if (acctS) {
      out.connected = true;
      const groups = acctS.s;
      if (Array.isArray(groups)) {
        let best: number | null = null;
        for (const g of groups) {
          const v = Number(g?.max?.payloadSize);
          if (Number.isFinite(v) && v >= 0 && (best === null || v > best)) best = v;
        }
        if (best !== null) {
          out.r2Bytes = Math.round(best);
        } else if (groups.length === 0) {
          out.r2Bytes = 0;
        }
      }
    } else {
      noteFailure(stor);
    }
  } catch { /* estimated fallback */ }
  // D1 storage is a REST fetch, not GraphQL — the helper never throws, so a
  // plain null check degrades the section like every other live query.
  if (d1Dbs.data !== null) { out.d1Databases = d1Dbs.data; out.connected = true; }
  else noteFailure(d1Dbs);
  out.at = t;
  const diag: CfLiveDiag = {
    configured: true,
    accountConfigured: true,
    tokenConfigured: true,
    accountIdValid,
    status: diagStatus,
    error: diagError,
  };
  // Cache only a clean fetch. A failure is usually a config or token problem
  // the admin is about to fix, and caching the diagnostic would keep showing
  // the stale reason for the full TTL after they do. Re-probing costs one
  // GraphQL round trip per panel load, which is what a failure already costs.
  if (!diagError) cfLiveCache = { at: t, data: { usage: out, diag } };
  return { usage: out, diag };}

/** Real bucket size via R2 list() (no API token needed). The page walk is
 *  capped so a huge bucket can't blow the free 50-subrequest cap; past the
 *  cap the partial sum is still a real lower bound — better than guessing. */
async function r2BucketBytes(env: Env): Promise<number | null> {
  if (!env.CONTENT) return null;
  try {
    let bytes = 0, cursor: string | undefined = undefined, pages = 0;
    for (;;) {
      const listed = await env.CONTENT.list({ limit: 1000, cursor });
      const objs = (listed as unknown as { objects?: Array<{ size?: unknown }> }).objects;
      if (Array.isArray(objs)) {
        for (const o of objs) {
          const s = Number(o?.size);
          if (Number.isFinite(s) && s > 0) bytes += s;
        }
      }
      pages++;
      const meta = listed as unknown as { truncated?: boolean; cursor?: string };
      if (!meta.truncated || pages >= CF_R2_LIST_PAGE_CAP) break;
      if (!meta.cursor) break;
      cursor = meta.cursor;
    }
    return bytes;
  } catch {
    return null;
  }
}

/* ── Cloudflare Free Tier Analytics & Quota Limits ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/cloudflare-limits") {
    // 15 parallel COUNTs + a 5000-row scan + an R2 bucket walk per load, and
    // the admin dashboard polls on a timer — share one compute per POP for
    // 60s. "Today" counters stay fresh enough at that cadence.
    const limitsHit = await matchCachedAdminJson(request, origin, log);
    if (limitsHit) return limitsHit;
    const t = now();
    const d = new Date(t);
    const startOfToday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const startOfTomorrow = startOfToday + 24 * 60 * 60 * 1000;
    const timeToResetMs = Math.max(0, startOfTomorrow - t);
    const startOfMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);

    // Run parallel queries across D1 tables
    const [
      dailyRollupRow,
      analyticsTodayRow,
      qstatsRow,
      qstatsTodayRow,
      progressRow,
      contentRow,
      auditRow,
      usersRow,
      sessionsRow,
      ticketsRow,
      webhooksRow,
      identitiesRow,
      resetsRow,
      verifiesRow,
      apiPerfRows,
    ] = await Promise.all([
      // Telemetry counters without the old unbounded scan (COUNT(*) over the
      // whole analytics_events table read ~750k rows per dashboard load).
      // All-time / month-to-date / trailing-30d come from the tiny
      // analytics_daily rollup (cron-finalized closed days); today is a
      // 1-row point read of the ingest write-counter, which counts exactly
      // the events accepted today. Bounded drift, self-correcting: the
      // not-yet-finalized yesterday is missing from the rollup only between
      // 00:00 and ~01:00 UTC, and the counter is keyed by ingest day rather
      // than clamped-event day (identical except for events ingested just
      // past midnight with a clamped-into-yesterday ts). All event types
      // (incl. `ping` heartbeats) are counted, matching the old semantics.
      // `day` is an ISO date string — bind ISO strings, not epoch ms.
      telemetryDb(env).prepare(`SELECT
          COALESCE(SUM(CASE WHEN day >= ? THEN events ELSE 0 END), 0) AS month_to_date,
          COALESCE(SUM(CASE WHEN day >= ? THEN events ELSE 0 END), 0) AS last30
        FROM analytics_daily WHERE day < ?`)
        .bind(utcDateString(startOfMonth), utcDateString(startOfToday - 30 * 86_400_000), utcDateString(startOfToday))
        .first<{ month_to_date: number; last30: number }>()
        .catch(() => ({ month_to_date: 0, last30: 0 })),
      telemetryDb(env).prepare("SELECT n FROM daily_counters WHERE name = 'analytics' AND day = ?").bind(utcDateString(startOfToday)).first<{ n: number }>().catch(() => ({ n: 0 })),
      telemetryDb(env).prepare("SELECT COUNT(*) AS total, SUM(count) AS total_responses FROM question_choice_stats").first<{ total: number; total_responses: number }>().catch(() => ({ total: 0, total_responses: 0 })),
      telemetryDb(env).prepare("SELECT COUNT(*) AS n FROM question_choice_stats WHERE updated_at >= ?").bind(startOfToday).first<{ n: number }>().catch(() => ({ n: 0 })),
      syncDbProgressTotals(env),
      env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published, SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS drafts FROM content_objects").first<{ total: number; published: number; drafts: number }>().catch(() => ({ total: 0, published: 0, drafts: 0 })),
      env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today FROM admin_audit").bind(startOfToday).first<{ total: number; today: number }>().catch(() => ({ total: 0, today: 0 })),
      env.DB.prepare("SELECT COUNT(*) AS total FROM users").first<{ total: number }>().catch(() => ({ total: 0 })),
      env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today, SUM(CASE WHEN revoked_at IS NULL AND expires_at > ? THEN 1 ELSE 0 END) AS active FROM sessions").bind(startOfToday, t).first<{ total: number; today: number; active: number }>().catch(() => ({ total: 0, today: 0, active: 0 })),
      env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open FROM support_tickets").first<{ total: number; open: number }>().catch(() => ({ total: 0, open: 0 })),
      env.DB.prepare("SELECT COUNT(*) AS total FROM webhooks").first<{ total: number }>().catch(() => ({ total: 0 })),
      env.DB.prepare("SELECT COUNT(*) AS total FROM auth_identities").first<{ total: number }>().catch(() => ({ total: 0 })),
      env.DB.prepare("SELECT COUNT(*) AS total FROM password_reset_tokens").first<{ total: number }>().catch(() => ({ total: 0 })),
      env.DB.prepare("SELECT COUNT(*) AS total FROM email_verify_tokens").first<{ total: number }>().catch(() => ({ total: 0 })),
      telemetryDb(env).prepare("SELECT value FROM analytics_events WHERE event_type = 'api_call' AND value IS NOT NULL AND created_at >= ? ORDER BY value ASC LIMIT 5000").bind(startOfToday).all<{ value: number }>().catch(() => ({ results: [] })),
    ]);

    const analyticsToday = Number(analyticsTodayRow?.n) || 0;
    const analyticsThisMonth = (Number(dailyRollupRow?.month_to_date) || 0) + analyticsToday;
    const auditToday = Number(auditRow?.today) || 0;
    const sessionsToday = Number(sessionsRow?.today) || 0;
    const qstatsToday = Number(qstatsTodayRow?.n) || 0;

    // Live Cloudflare usage (all-null + connected:false when no API token is
    // configured) and real R2 bucket bytes via list() as the storage fallback
    // chain: GraphQL gauge → list() sum → size estimate.
    const { usage: live, diag: liveDiag } = await fetchCfLiveUsage(env, new Date(startOfToday).toISOString(), new Date(startOfMonth).toISOString(), new Date(t).toISOString());
    const listedR2Bytes = live.r2Bytes !== null ? null : await r2BucketBytes(env);
    // Real D1 storage from the REST API: per-database file sizes for the
    // panel's database table, summed for the storage gauge. Falls back to
    // the per-table estimates when no token is configured or it lacks the
    // D1 Read permission — the same per-section degradation as every other
    // live query.
    const measuredD1Bytes = live.d1Databases
      ? live.d1Databases.reduce((sum, db) => sum + db.bytes, 0)
      : null;

    // Estimate total D1 writes today across all features: the two measured
    // telemetry counters, audit/session activity, plus 15% headroom for
    // sync pushes and misc single-row writes.
    const estimatedD1WritesToday = analyticsToday + qstatsToday + auditToday + sessionsToday + Math.round(analyticsToday * 0.15);

    // Free Tier limits (verified against the pricing docs 2026-09: D1 is
    // 5M reads/day, 100k writes/day, 500 MB storage PER DATABASE; Workers
    // 100k reqs/day, 10ms CPU, 50 subrequests; R2 10 GB-mo, 1M Class A,
    // 10M Class B). Unlike reads/writes, the storage ceiling does NOT pool —
    // each bound D1 database gets its own 500 MB.
    const LIMITS = {
      workerDailyRequests: 100_000,
      d1DailyWrites: 100_000,
      d1DailyReads: 5_000_000,
      d1DatabaseStorageBytes: D1_FREE_TIER_DB_BYTES * d1ShardCount(env), // 500 MB × bound databases
      r2StorageBytes: 10 * 1024 * 1024 * 1024, // 10 GB
      r2MonthlyClassA: 1_000_000,
      r2MonthlyClassB: 10_000_000,
      workerCpuTimeMs: 10,
      workerSubrequests: 50,
      analyticsDailyWriteCap: planLimits().analyticsDailyWriteCap,
      qstatsDailyWriteCap: planLimits().qbankStatsDailyWriteCap,
    };

    // Table stats with estimated byte sizes. `shard` names the D1 database
    // that holds the table ("core" on single-database deployments too — the
    // shards fall back to DB there, so the label is about logical ownership).
    const d1Tables = [
      { table: "analytics_events", shard: "telemetry", rowCount: (Number(dailyRollupRow?.last30) || 0) + analyticsToday, estimatedBytes: ((Number(dailyRollupRow?.last30) || 0) + analyticsToday) * 220, retention: "30 days" },
      { table: "progress_documents", shard: "sync", rowCount: Number(progressRow?.total) || 0, estimatedBytes: Number(progressRow?.compressed_bytes) || (Number(progressRow?.total) || 0) * 1024, retention: "Active" },
      { table: "question_choice_stats", shard: "telemetry", rowCount: Number(qstatsRow?.total) || 0, estimatedBytes: (Number(qstatsRow?.total) || 0) * 128, retention: "90 days" },
      { table: "admin_audit", shard: "core", rowCount: Number(auditRow?.total) || 0, estimatedBytes: (Number(auditRow?.total) || 0) * 280, retention: "365 days" },
      { table: "sessions", shard: "core", rowCount: Number(sessionsRow?.total) || 0, estimatedBytes: (Number(sessionsRow?.total) || 0) * 160, retention: "Active (max 12/user)" },
      { table: "users", shard: "core", rowCount: Number(usersRow?.total) || 0, estimatedBytes: (Number(usersRow?.total) || 0) * 256, retention: "Permanent" },
      { table: "content_objects", shard: "core", rowCount: Number(contentRow?.total) || 0, estimatedBytes: (Number(contentRow?.total) || 0) * 512, retention: "Managed" },
      { table: "support_tickets", shard: "core", rowCount: Number(ticketsRow?.total) || 0, estimatedBytes: (Number(ticketsRow?.total) || 0) * 350, retention: "Active" },
      { table: "auth_identities", shard: "core", rowCount: Number(identitiesRow?.total) || 0, estimatedBytes: (Number(identitiesRow?.total) || 0) * 120, retention: "Permanent" },
      { table: "webhooks", shard: "core", rowCount: Number(webhooksRow?.total) || 0, estimatedBytes: (Number(webhooksRow?.total) || 0) * 180, retention: "Config" },
      { table: "password_reset_tokens", shard: "core", rowCount: Number(resetsRow?.total) || 0, estimatedBytes: (Number(resetsRow?.total) || 0) * 120, retention: "1 hour" },
      { table: "email_verify_tokens", shard: "core", rowCount: Number(verifiesRow?.total) || 0, estimatedBytes: (Number(verifiesRow?.total) || 0) * 120, retention: "1 hour" },
    ];

    const totalD1Rows = d1Tables.reduce((acc, t) => acc + t.rowCount, 0);
    const totalD1EstimatedBytes = d1Tables.reduce((acc, t) => acc + t.estimatedBytes, 0);
    // Storage gauge value: real measured file size when every bound database
    // answered the pragma query, else the per-table row-count estimate.
    const d1StorageCurrent = measuredD1Bytes ?? totalD1EstimatedBytes;

    // Worker requests: live GraphQL sum when connected, else the D1-telemetry
    // heuristic (analytics batches ×2, sessions ×5 — public reads included).
    const estimatedWorkerRequestsToday = Math.max(analyticsToday * 2, sessionsToday * 5, 1);
    const workerRequestsToday = live.workersRequestsToday ?? estimatedWorkerRequestsToday;
    // D1 reads have no confirmed per-database usage API — estimated from
    // telemetry volume (no confirmed schema yet; see block comment above).
    const estimatedD1ReadsToday = Math.max(analyticsToday * 4, sessionsToday * 20, 10);

    // R2 storage: GraphQL gauge → real list() sum → content-object estimate.
    const totalContentObjects = Number(contentRow?.total) || 0;
    const estimatedR2Bytes = totalContentObjects * 120 * 1024 + (Number(progressRow?.total) || 0) * 16 * 1024;
    const r2Bytes = live.r2Bytes ?? listedR2Bytes ?? estimatedR2Bytes;
    const r2ClassA = live.r2ClassAOpsMonth ?? (totalContentObjects * 4 + auditToday + 10);
    const r2ClassB = live.r2ClassBOpsMonth ?? Math.max(analyticsThisMonth * 3, 50);

    // Latency metrics
    const apiLatencies = (apiPerfRows?.results || []).map((r) => Number(r.value)).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    const p50Latency = percentile(apiLatencies, 50) ?? 8;
    const p95Latency = percentile(apiLatencies, 95) ?? 24;
    const maxLatency = apiLatencies.length ? apiLatencies[apiLatencies.length - 1] : 35;

    // CPU time: live p50 when connected. Otherwise we only have CLIENT-measured
    // API latency — never compare that to the 10ms CPU limit (any real network
    // RTT would false-alarm), so the metric reports healthy/0 and the UI shows
    // the latency framing instead (see sources.workerCpuTime).
    const cpuLive = live.cpuP50Ms !== null;
    const cpuCurrent = live.cpuP50Ms ?? p50Latency;

    const calcStatus = (cur: number, lim: number): "healthy" | "warning" | "critical" | "exceeded" => {
      const pct = (cur / lim) * 100;
      if (pct >= 100) return "exceeded";
      if (pct >= 85) return "critical";
      if (pct >= 60) return "warning";
      return "healthy";
    };

    const metrics = {
      workerRequests: {
        current: workerRequestsToday,
        limit: LIMITS.workerDailyRequests,
        unit: "requests/day",
        percentage: Math.min(100, Math.round((workerRequestsToday / LIMITS.workerDailyRequests) * 1000) / 10),
        status: calcStatus(workerRequestsToday, LIMITS.workerDailyRequests),
        period: "daily" as const,
      },
      d1Writes: {
        current: estimatedD1WritesToday,
        limit: LIMITS.d1DailyWrites,
        unit: "writes/day",
        percentage: Math.min(100, Math.round((estimatedD1WritesToday / LIMITS.d1DailyWrites) * 1000) / 10),
        status: calcStatus(estimatedD1WritesToday, LIMITS.d1DailyWrites),
        period: "daily" as const,
      },
      d1Reads: {
        current: estimatedD1ReadsToday,
        limit: LIMITS.d1DailyReads,
        unit: "reads/day",
        percentage: Math.min(100, Math.round((estimatedD1ReadsToday / LIMITS.d1DailyReads) * 1000) / 10),
        status: calcStatus(estimatedD1ReadsToday, LIMITS.d1DailyReads),
        period: "daily" as const,
      },
      d1Storage: {
        current: d1StorageCurrent,
        limit: LIMITS.d1DatabaseStorageBytes,
        unit: "bytes",
        percentage: Math.min(100, Math.round((d1StorageCurrent / LIMITS.d1DatabaseStorageBytes) * 1000) / 10),
        status: calcStatus(d1StorageCurrent, LIMITS.d1DatabaseStorageBytes),
        period: "storage" as const,
      },
      r2Storage: {
        current: r2Bytes,
        limit: LIMITS.r2StorageBytes,
        unit: "bytes",
        percentage: Math.min(100, Math.round((r2Bytes / LIMITS.r2StorageBytes) * 1000) / 10),
        status: calcStatus(r2Bytes, LIMITS.r2StorageBytes),
        period: "storage" as const,
      },
      r2ClassAOps: {
        current: r2ClassA,
        limit: LIMITS.r2MonthlyClassA,
        unit: "ops/month",
        percentage: Math.min(100, Math.round((r2ClassA / LIMITS.r2MonthlyClassA) * 1000) / 10),
        status: calcStatus(r2ClassA, LIMITS.r2MonthlyClassA),
        period: "monthly" as const,
      },
      r2ClassBOps: {
        current: r2ClassB,
        limit: LIMITS.r2MonthlyClassB,
        unit: "ops/month",
        percentage: Math.min(100, Math.round((r2ClassB / LIMITS.r2MonthlyClassB) * 1000) / 10),
        status: calcStatus(r2ClassB, LIMITS.r2MonthlyClassB),
        period: "monthly" as const,
      },
      workerCpuTime: {
        current: cpuCurrent,
        limit: LIMITS.workerCpuTimeMs,
        unit: "ms (p50 / 10ms CPU limit)",
        percentage: cpuLive ? Math.min(100, Math.round((cpuCurrent / LIMITS.workerCpuTimeMs) * 1000) / 10) : 0,
        status: cpuLive ? calcStatus(cpuCurrent, LIMITS.workerCpuTimeMs) : ("healthy" as const),
        period: "per_request" as const,
      },
      workerSubrequests: {
        current: 1,
        limit: LIMITS.workerSubrequests,
        unit: "subrequests/invocation",
        percentage: Math.min(100, Math.round((1 / LIMITS.workerSubrequests) * 1000) / 10),
        status: "healthy" as const,
        period: "per_request" as const,
      },
    };

    const statusWeights: Record<string, number> = { healthy: 0, warning: 1, critical: 2, exceeded: 3 };
    const allStatuses = [
      metrics.workerRequests.status,
      metrics.d1Writes.status,
      metrics.d1Reads.status,
      metrics.d1Storage.status,
      metrics.r2Storage.status,
      metrics.r2ClassAOps.status,
      metrics.r2ClassBOps.status,
      // CPU only counts when it's real: the estimated placeholder is always
      // healthy and must never drive the banner.
      ...(cpuLive ? [metrics.workerCpuTime.status] : []),
    ];
    const highestStatusWeight = Math.max(...allStatuses.map((s) => statusWeights[s] ?? 0));
    const overallStatus = highestStatusWeight >= 3 ? "exceeded" : highestStatusWeight === 2 ? "critical" : highestStatusWeight === 1 ? "warning" : "healthy";

    // Per-section source map, computed ONCE. `connected` is then derived from
    // this same map rather than a second, hand-maintained predicate: the old
    // pair disagreed, because `r2Storage` counted a real R2 list() walk as
    // live while the boolean never checked `listedR2Bytes`. The endpoint could
    // therefore report `connected: false` next to two `"live"` sources, and
    // the client had to re-derive the truth to compensate. One expression
    // means the boolean cannot contradict the map.
    const sources = {
      workerRequests: live.workersRequestsToday !== null ? "live" : "estimated",
      d1Writes: "estimated",
      d1Reads: "estimated",
      d1Storage: live.d1Databases !== null ? "live" : "estimated",
      r2Storage: live.r2Bytes !== null || listedR2Bytes !== null ? "live" : "estimated",
      r2ClassAOps: live.r2ClassAOpsMonth !== null ? "live" : "estimated",
      r2ClassBOps: live.r2ClassBOpsMonth !== null ? "live" : "estimated",
      workerCpuTime: cpuLive ? "live" : "estimated",
    } as const;
    const isLiveConnected = Object.values(sources).some((s) => s === "live");

    const payload = {
      status: overallStatus,
      resetAt: startOfTomorrow,
      timeToResetMs,
      // Live wiring state: the panel shows a Live badge vs the connect-steps
      // banner off this. Older workers omit these fields — the UI treats a
      // missing `sources` as all-estimated.
      connected: isLiveConnected,
      liveAt: isLiveConnected ? (live.at ?? t) : null,
      sources,
      // Why live data is or isn't flowing. Without this every failure — an
      // unset var, a typo'd account id, a 401, a missing scope — rendered as
      // the same "connect API" badge with no way to tell them apart.
      diagnostics: liveDiag,
      metrics,
      caps: {
        analyticsWriteCap: {
          current: analyticsToday,
          cap: LIMITS.analyticsDailyWriteCap,
          percentage: Math.min(100, Math.round((analyticsToday / LIMITS.analyticsDailyWriteCap) * 1000) / 10),
        },
        qstatsWriteCap: {
          current: qstatsToday,
          cap: LIMITS.qstatsDailyWriteCap,
          percentage: Math.min(100, Math.round((qstatsToday / LIMITS.qstatsDailyWriteCap) * 1000) / 10),
        },
      },
      executionLatency: {
        p50: p50Latency,
        p95: p95Latency,
        max: maxLatency,
      },
      d1Tables,
      totalD1Rows,
      totalD1EstimatedBytes,
      d1MeasuredBytes: measuredD1Bytes,
      d1Databases: live.d1Databases ?? undefined,
      d1DatabaseLimitBytes: D1_FREE_TIER_DB_BYTES,
      d1Shards: d1ShardCount(env),
      // The quota these throttles protect depends on the plan the operator
      // declared, so the panel says which one it is protecting instead of
      // always naming the free tier.
      plan: planName(),
      planLimits: PLAN_LIMIT_NAMES.map(({ key, label }) => ({ name: label, free: FREE_LIMITS[key], paid: PAID_LIMITS[key], active: planLimits()[key] })),
      safetyThrottles: [
        { name: "Analytics Daily Write Cap", threshold: `${planLimits().analyticsDailyWriteCap.toLocaleString("en-US")} / day`, status: "active", protectedQuota: planName() === "paid" ? "D1 Database Writes (paid tier)" : "D1 Database Writes (100k/day)" },
        { name: "QBank Choice Stats Write Cap", threshold: `${planLimits().qbankStatsDailyWriteCap.toLocaleString("en-US")} / day`, status: "active", protectedQuota: planName() === "paid" ? "D1 Database Writes (paid tier)" : "D1 Database Writes (100k/day)" },
        { name: "Per-IP Analytics Ingest Rate Limit", threshold: "12 batches / min", status: "active", protectedQuota: "Worker Requests & D1 Writes" },
        { name: "Per-User Analytics Rate Limit", threshold: "12 batches / min", status: "active", protectedQuota: "D1 User Write Quota" },
        { name: "Subrequest Batch Chunking", threshold: `Bounded ≤${planLimits().opBudget} / run`, status: "active", protectedQuota: planName() === "paid" ? "Worker Subrequests (paid cap)" : "Worker Subrequests (50/req free cap)" },
        { name: "Automated Data Pruning Crons", threshold: "30-day analytics / 90-day qstats", status: "active", protectedQuota: "D1 Storage & Row Budgets" },
        { name: "Client PII & Token Redaction", threshold: "6 scrub regexes", status: "active", protectedQuota: "Telemetry Privacy" },
      ],
    };
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, payload);
  }

  return null;
}

/* ── Support tickets ─────────────────────────────────────────────────────
 *
 * Users report problems from Settings, QBank (per-question), Flashcards
 * (per-card) and the Library article reader. Submission is pre-auth (local
 * guests have no account); signed-in reporters get their account attached so
 * admins can identify them. The client generates the ticket id so its local
 * receipt merges cleanly with server status updates later.
 */

/* The accepted `source` values live in ./support-ticket-sources (TICKET_SOURCE_VALUES
 * + asTicketSource), which also carries the note on why that list is duplicated
 * and what a mismatch costs. */
const TICKET_CATEGORIES = new Set(["bug", "content", "feature", "other"]);
const TICKET_STATUSES = new Set(["open", "in_progress", "resolved"]);
/** Hard cap on the ticket request body. A legit filing peaks around ~22KB
 *  (5KB message + 16KB QBank context + envelope); 48KB leaves 2x headroom
 *  while keeping pre-auth abuse bounded. Enforced on the ACTUAL bytes read
 *  (see requestBodyText), not just the Content-Length header, so chunked
 *  bodies with no declared length can't slip through to the 1MB default. */
const TICKET_BODY_MAX_BYTES = 48_000;

function mapTicketRow(r: any) {
  let context: unknown = null;
  try { context = r.context ? JSON.parse(r.context) : null; } catch { context = null; }
  const status = (TICKET_STATUSES as ReadonlySet<string>).has(String(r.status)) ? r.status : "open";
  return {
    id: r.id,
    threadId: r.thread_id ?? (context && typeof context === "object" ? (context as { threadId?: string }).threadId : undefined) ?? r.id,
    version: Number.isFinite(r.version) ? r.version : 1,
    userId: r.user_id ?? null,
    username: r.username ?? null,
    source: r.source,
    category: r.category,
    subject: r.subject,
    message: r.message,
    context,
    status,
    reply: r.reply ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at ?? null,
    deletedAt: r.deleted_at ?? null,
    // Joined account info (admin list only — undefined when not joined).
    userInfo: r.acct_username === undefined ? undefined : r.user_id ? {
      displayName: r.acct_display_name ?? null,
      username: r.acct_username ?? null,
      email: r.acct_email ?? null,
      role: r.acct_role ?? null,
      createdAt: r.acct_created_at ?? null,
    } : null,
  };
}

interface SupportThreadRow {
  id: string;
  userId: string | null;
  source: string;
  category: string;
  subject: string;
  status: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  context: unknown;
}

function mapSupportThreadRow(r: any): SupportThreadRow {
  let context: unknown = null;
  try { context = r.context ? JSON.parse(r.context) : null; } catch { context = null; }
  const status = (TICKET_STATUSES as ReadonlySet<string>).has(String(r.status)) ? r.status : "open";
  return {
    id: r.id,
    userId: r.user_id ?? null,
    source: r.source,
    category: r.category,
    subject: r.subject,
    status,
    version: Number.isFinite(r.version) ? r.version : 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at ?? null,
    context,
  };
}

function mapSupportMessageRow(r: any) {
  return {
    id: r.id,
    threadId: r.thread_id,
    authorType: r.author_type === "admin" ? "admin" : "user",
    authorId: r.author_id ?? null,
    message: r.message,
    createdAt: r.created_at,
    deletedAt: r.deleted_at ?? null,
  };
}

/** Which thread a filed ticket lands in.
 *
 *  A follow-up names the thread it belongs to, and that id decides where the
 *  message row is written — so the id is a LINK, never a write grant. When the
 *  caller cannot already read the named thread (it is not theirs and they hold
 *  no access token for it), the ticket starts its own thread instead of
 *  appending to a stranger's conversation, which the admin would otherwise read
 *  as that student's own words. */
export function ticketThreadIdFor(input: {
  ticketId: string;
  requestedThreadId: string | null;
  callerCanReadThread: boolean;
}): string {
  const { ticketId, requestedThreadId, callerCanReadThread } = input;
  if (!requestedThreadId || requestedThreadId === ticketId) return ticketId;
  return callerCanReadThread ? requestedThreadId : ticketId;
}

async function supportThreadAccess(env: Env, threadId: string, session: Session | null, accessToken?: string): Promise<any | null> {
  const row = await env.DB.prepare("SELECT * FROM support_threads WHERE id = ? AND deleted_at IS NULL").bind(threadId).first<any>();
  if (!row) return null;
  if (session && row.user_id === session.user.id) return row;
  if (accessToken && typeof row.access_token_hash === "string") {
    const candidate = await sha256(accessToken);
    if (timingSafeEqual(candidate, row.access_token_hash)) return row;
  }
  return null;
}

async function handleSupportThreadUpdate(env: Env, threadId: string, status: string, reply: string | null, t: number, expectedVersion?: number): Promise<boolean> {
  const versionClause = expectedVersion == null ? "" : " AND COALESCE(version, 1) = ?";
  const values: unknown[] = [status, t, status === "resolved" ? t : null, threadId];
  if (expectedVersion != null) values.push(expectedVersion);
  const result = await env.DB.prepare(
    `UPDATE support_threads SET status = ?, version = COALESCE(version, 0) + 1, updated_at = ?, resolved_at = ? WHERE id = ? AND deleted_at IS NULL${versionClause}`
  ).bind(...values).run();
  const changed = (result.meta?.changes ?? 0) > 0;
  if (!changed) return false;
  if (reply) {
    // Content-derived id (not timestamp-derived): a client retrying the same
    // PATCH lands on the same id, so INSERT OR IGNORE dedupes it instead of
    // writing a duplicate admin message into the thread.
    const text = reply.slice(0, 2000);
    await env.DB.prepare(
      "INSERT OR IGNORE INTO support_messages (id, thread_id, author_type, author_id, message, created_at) VALUES (?, ?, 'admin', NULL, ?, ?)"
    ).bind(threadId + ":admin:" + await sha1Hex(threadId + "\u0000" + text), threadId, text, t).run();
  }
  return true;
}

async function handleSupportThreadsList(request: Request, env: Env, session: Session | null, origin: string, log: Logger): Promise<Response> {
  const url = new URL(request.url);
  const limit = clampInt(url.searchParams.get("limit"), 20, 50);
  const rawCursor = url.searchParams.get("cursor") || "0";
  const [cursorAtRaw, cursorId = ""] = rawCursor.split(":");
  const cursorAt = Math.max(0, Number(cursorAtRaw) || 0);
  if (session) {
    const rows = await env.DB.prepare(
      "SELECT * FROM support_threads WHERE user_id = ? AND deleted_at IS NULL AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC, id DESC LIMIT ?"
    ).bind(session.user.id, cursorAt, cursorAt, cursorId, limit + 1).all();
    const page = (rows.results || []).slice(0, limit);
    const messages = page.length
      ? await env.DB.prepare(
        `SELECT * FROM support_messages WHERE thread_id IN (${page.map(() => "?").join(",")}) AND deleted_at IS NULL ORDER BY created_at ASC, id ASC`
      ).bind(...page.map((row: any) => row.id)).all()
      : { results: [] as any[] };
    return json({ threads: supportThreadsWithMessages(page.map((row: any) => mapSupportThreadRow(row)), (messages.results || []) as any[], mapSupportMessageRow), nextCursor: page.length === limit ? `${page[page.length - 1].updated_at}:${page[page.length - 1].id}` : null }, 200, origin, log);
  }
  const body = await readJson(request).catch(() => ({}));
  const accessTokens = body?.accessTokens && typeof body.accessTokens === "object" ? body.accessTokens as Record<string, unknown> : {};
  const ids = Object.keys(accessTokens).filter((id) => id.length <= 64).slice(0, limit);
  if (!ids.length) return json({ threads: [], nextCursor: null }, 200, origin, log);
  const placeholders = ids.map(() => "?").join(",");
  const rows = await env.DB.prepare(`SELECT * FROM support_threads WHERE id IN (${placeholders}) AND deleted_at IS NULL`).bind(...ids).all();
  const allowed = (rows.results || []) as any[];
  const verified: any[] = [];
  for (const row of allowed) {
    const token = accessTokens[row.id];
    if (typeof token !== "string") continue;
    const candidate = await sha256(token);
    if (timingSafeEqual(candidate, String(row.access_token_hash ?? ""))) verified.push(row);
  }
  // Only now fetch messages, and only for the threads whose token verified —
  // a guest's list response carries the same shape as a signed-in user's, which
  // is what support.ts reads `messages` off. Returning them empty here silently
  // overwrote each cached ticket's root message and latest admin reply with
  // "" / null on every sync.
  const verifiedIds = verified.map((row: any) => row.id);
  const verifiedMessages = verifiedIds.length
    ? await env.DB.prepare(
      `SELECT * FROM support_messages WHERE thread_id IN (${verifiedIds.map(() => "?").join(",")}) AND deleted_at IS NULL ORDER BY created_at ASC, id ASC`
    ).bind(...verifiedIds).all()
    : { results: [] as any[] };
  return json({ threads: supportThreadsWithMessages(verified.map((row: any) => mapSupportThreadRow(row)), (verifiedMessages.results || []) as any[], mapSupportMessageRow), nextCursor: null }, 200, origin, log);
}

async function handleSupportThreadGet(request: Request, env: Env, session: Session | null, threadId: string, accessToken: string | undefined, origin: string, log: Logger): Promise<Response> {
  const thread = await supportThreadAccess(env, threadId, session, accessToken);
  if (!thread) return json({ error: "Support thread not found" }, 404, origin, log);
  const messages = await env.DB.prepare(
    "SELECT * FROM support_messages WHERE thread_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, id ASC"
  ).bind(threadId).all();
  return json({ thread: mapSupportThreadRow(thread), messages: (messages.results || []).map(mapSupportMessageRow) }, 200, origin, log);
}

async function handleSupportTicketCreate(request: Request, env: Env, session: Session | null, origin: string, log: Logger): Promise<Response> {
  let body: any;
  try {
    body = await readJsonBody(request, TICKET_BODY_MAX_BYTES);
  } catch (error: any) {
    const tooLarge = /too large/i.test(String(error?.message || ""));
    return json(
      { error: tooLarge ? "Request body too large" : "Invalid request" },
      tooLarge ? 413 : 400,
      origin,
      log,
    );
  }
  if (!body || typeof body !== "object") return json({ error: "Invalid request" }, 400, origin, log);
  const tid = typeof body.id === "string" && body.id.length > 0 && body.id.length <= 64 && !/[\x00-\x1f\x7f]/.test(body.id) ? body.id : null;
  const category = typeof body.category === "string" && TICKET_CATEGORIES.has(body.category) ? body.category : null;
  const source = asTicketSource(body.source);
  const subject = typeof body.subject === "string" ? body.subject.trim().slice(0, 200) : "";
  const message = typeof body.message === "string" ? body.message.trim().slice(0, 5000) : "";
  if (!tid || !category || !source || !subject || !message) return json({ error: "Invalid ticket payload" }, 400, origin, log);
  let context: string | null = null;
  if (body.context && typeof body.context === "object") {
    // QBank reports attach the full question (stem + choices + explanation),
    // which can reach a few KB of text — cap generously but bounded.
    try { context = JSON.stringify(body.context).slice(0, 16_000); } catch { context = null; }
  }
  const t = now();
  // A follow-up names its thread; see ticketThreadIdFor. The token is the one
  // the guest already holds for that thread (signed-in callers need none).
  const requestedThreadId = typeof body.context?.threadId === "string" && body.context.threadId.length <= 64 ? body.context.threadId : null;
  const threadAccessToken = typeof body.threadAccessToken === "string" && body.threadAccessToken.length >= 32 && body.threadAccessToken.length <= 256
    ? body.threadAccessToken
    : undefined;
  const callerCanReadThread = requestedThreadId == null || requestedThreadId === tid
    ? true
    : (await supportThreadAccess(env, requestedThreadId, session, threadAccessToken)) != null;
  const threadId = ticketThreadIdFor({ ticketId: tid, requestedThreadId, callerCanReadThread });
  const accessToken = typeof body.accessToken === "string" && body.accessToken.length >= 32 && body.accessToken.length <= 256
    ? body.accessToken
    : session ? null : b64url(crypto.getRandomValues(new Uint8Array(32)));
  const accessTokenHash = accessToken ? await sha256(accessToken) : null;
  try {
    await env.DB.prepare(
      "INSERT INTO support_tickets (id, thread_id, user_id, username, source, category, subject, message, context, status, version, access_token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?)"
    ).bind(tid, threadId, session?.user.id ?? null, session ? String(session.user.display_name || session.user.username || "").slice(0, 80) : null, source, category, subject, message, context, accessTokenHash, t, t).run();
    // Compatibility write: an unmigrated database must still accept reports.
    // The root deploy script applies 0010 first, but never make ticket filing
    // depend on that rollout ordering.
    try {
      await env.DB.batch([
        env.DB.prepare(
          "INSERT OR IGNORE INTO support_threads (id, user_id, username, access_token_hash, source, category, subject, context, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)"
        ).bind(threadId, session?.user.id ?? null, session ? String(session.user.display_name || session.user.username || "").slice(0, 80) : null, accessTokenHash, source, category, subject, context, t, t),
        env.DB.prepare(
          "INSERT OR IGNORE INTO support_messages (id, thread_id, author_type, author_id, message, created_at) VALUES (?, ?, 'user', ?, ?, ?)"
        ).bind(tid + ":user", threadId, session?.user.id ?? null, message, t),
      ]);
    } catch (normalizedError) {
      log.warn("support thread compatibility write skipped", { error: String(normalizedError) });
    }
  } catch (error: any) {
    const msg = String(error?.message || "");
    // A client retry for a ticket that already landed is success, not failure —
    // only a genuine insert error (disk, constraint other than PK) is a 500.
    if (/UNIQUE/i.test(msg)) return json({ ok: true }, 200, origin, log);
    log.error("support ticket insert failed", { error: msg });
    return json({ error: "Could not file the ticket" }, 500, origin, log);
  }
  return json({ ok: true, ...(accessToken ? { accessToken } : {}) }, 200, origin, log);
}

async function handleSupportTicketsMine(env: Env, session: Session, origin: string, log: Logger): Promise<Response> {
  // Explicit columns, not SELECT *: the access_token_hash never leaves the
  // server (mapTicketRow doesn't expose it), so transferring it D1→worker
  // on every list is pure bytes. Bodies stay — the client renders them.
  const rows = await env.DB.prepare(
    "SELECT id, thread_id, version, user_id, username, source, category, subject, message, context, status, reply, created_at, updated_at, resolved_at, deleted_at FROM support_tickets WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 100"
  ).bind(session.user.id).all();
  return json({ tickets: (rows.results || []).map(mapTicketRow) }, 200, origin, log);
}

async function handleSupportTicketsStatus(request: Request, env: Env, session: Session | null, origin: string, log: Logger): Promise<Response> {
  // Non-throwing read: guest receipt-verification on a malformed body is a
  // 400-shape empty request, never a 500 ("our servers hiccuped" for a
  // request that fails identically on every retry).
  const body = await readBodyOrNull(request);
  const ids = Array.isArray(body?.ids)
    ? (body.ids as unknown[]).filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64).slice(0, 200)
    : [];
  if (ids.length === 0) return json({ tickets: [] }, 200, origin, log);
  const placeholders = ids.map(() => "?").join(",");
  const rows = await env.DB.prepare(
    `SELECT * FROM support_tickets WHERE id IN (${placeholders}) AND deleted_at IS NULL`
  ).bind(...ids).all();
  const accessTokens = body?.accessTokens && typeof body.accessTokens === "object" ? body.accessTokens as Record<string, unknown> : {};
  const allowed = new Set<string>();
  for (const row of (rows.results || []) as any[]) {
    let allowedBySession = false;
    if (session) allowedBySession = row.user_id === session.user.id;
    const rawToken = accessTokens[row.id];
    let allowedByToken = false;
    if (typeof rawToken === "string") {
      const candidate = await sha256(rawToken);
      allowedByToken = timingSafeEqual(candidate, String(row.access_token_hash ?? ""));
    }
    if (allowedBySession || allowedByToken) allowed.add(row.id);
  }
  return json({ tickets: ((rows.results || []) as any[]).filter((row) => allowed.has(row.id)).map(mapTicketRow) }, 200, origin, log);
}

/* ── Admin handler ── */
/**
 * Re-point managed records after R2 keys move.
 *
 * Two hazards this handles that a bare `UPDATE ... WHERE published_r2_key = ?`
 * does not:
 *
 * 1. `published_r2_key` carries only a plain (non-unique) index, so duplicates
 *    are reachable - hybridPublish only clash-checks when the target was
 *    derived, and a batch move in the studio publishes two packs that share a
 *    basename to the same destination. An unqualified UPDATE would re-point
 *    every colliding row, leaving two objects claiming one student-facing
 *    file, and `by-r2-key` would then resolve to an arbitrary one. Each key
 *    is therefore re-pointed on a single row (first match wins; colliding
 *    published keys are a data error the publish clash-check prevents going
 *    forward).
 *
 * 2. `target_path` decides where the next publish writes. Left stale, a rename
 *    is silently undone by the next publish, because a set target_path means
 *    the derived path (and its collision check) is bypassed. Both columns move
 *    together, keeping the record self-consistent.
 *
 * Best-effort by design: a not-yet-migrated database must not fail the rename.
 *
 * Budget by design: one SELECT-IN for all rows plus a single batch() of
 * UPDATEs — 2 subrequests no matter how many keys moved. A per-pair
 * SELECT+UPDATE loop would cost 2 per key, pushing a full 12-key rename run
 * (2 lists + 36 R2 ops) over the 50-subrequest free cap before the manifest
 * regen even starts.
 */
async function repointPublishedKeys(
  env: Env,
  pairs: Array<[from: string, to: string]>,
): Promise<void> {
  if (pairs.length === 0) return;
  const rel = (key: string) => {
    const cat = key.slice("content-files/".length).split("/")[0];
    const rest = key.slice(`content-files/${cat}/`.length);
    return cat && rest ? { cat, rest } : null;
  };
  // One lookup for every moved key, then one batch of UPDATEs: 2 subrequests
  // total. A per-pair SELECT+UPDATE loop would cost 2 per key on top of the
  // run's own 2 lists + 36 R2 ops and blow the 50-subrequest free cap.
  let rows: any[];
  try {
    const froms = pairs.map(([from]) => from);
    const placeholders = froms.map(() => "?").join(",");
    const res = await env.DB.prepare(
      `SELECT id, content_type, published_r2_key FROM content_objects
        WHERE published_r2_key IN (${placeholders}) AND cohort_id = ?`
    )
      .bind(...froms, cohortOf(env))
      .all<any>();
    rows = res.results || [];
  } catch (e) {
    console.error("published_r2_key re-point lookup failed:", e);
    return;
  }
  if (rows.length === 0) return;
  // Latest write wins per key; duplicates on one key re-point a single row
  // (ORDER BY updated_at would need per-key queries — the IN query returns an
  // arbitrary one of the colliding rows, and colliding published keys are
  // themselves a data error the publish clash-check prevents going forward).
  const byKey = new Map<string, any>();
  for (const row of rows) {
    if (row?.published_r2_key && !byKey.has(row.published_r2_key)) {
      byKey.set(row.published_r2_key, row);
    }
  }
  const toOf = new Map<string, string>(pairs);
  const stmts = [];
  for (const [from, row] of byKey) {
    const to = toOf.get(from);
    const toRel = to ? rel(to) : null;
    if (!to || !toRel) continue;
    // target_path follows the hybridPublish convention (no category prefix:
    // library stores the file segment, other engines store the directory).
    // Storing "qbank/cardiology" here used to make the next publish build
    // content-files/qbank/qbank/cardiology/… — a silent misplace.
    const isLibrary = row.content_type === "library";
    const targetToStore = isLibrary
      ? toRel.rest
      : toRel.rest.split("/").slice(0, -1).join("/") || null;
    stmts.push(
      env.DB.prepare(
        `UPDATE content_objects
            SET published_r2_key = ?, target_path = ?, updated_at = ?
          WHERE id = ?`
      ).bind(to, targetToStore, now(), row.id)
    );
  }
  if (stmts.length === 0) return;
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    console.error("published_r2_key re-point batch failed:", e);
  }
}

/** Propagate a direct R2 content write (upload-file, multipart complete,
 *  r2-key delete) to students. Without this an overwritten pack sits behind
 *  its old ?v= stamp on immutable edge cache entries forever — the version
 *  only moves when something regenerates a manifest or bumps it, and none
 *  of the direct-write paths did either. Best-effort by design: propagation
 *  must never fail the write itself. */
async function propagateContentWrite(env: Env, key: string): Promise<void> {
  const { regenCategory, bump } = manifestPropagationForKey(key);
  if (!regenCategory && !bump) return;
  // A manifest written or deleted as raw bytes (operator/rclone upload) changes
  // what is published without passing through the admin publish flow, so the
  // search index would not hear about a withdrawal made that way. Reconcile from
  // the manifest itself; best-effort, like everything else in here.
  const manifestCategory = /^content-manifests\/([^/]+)\/manifest\.json$/.exec(key)?.[1];
  if (manifestCategory && manifestCategory in CATEGORY_TYPE_MAP) {
    try {
      await resyncFromManifest(env, manifestCategory);
    } catch (e) {
      console.error("search publication resync failed:", key, e);
    }
  }
  try {
    if (regenCategory && (regenCategory in CATEGORY_TYPE_MAP)) {
      const manifest = await regenerateManifestForCategory(env, regenCategory);
      if (manifest) return; // regen embeds a version bump
    }
  } catch (e) {
    console.error("content propagation regen failed:", key, e);
  }
  if (bump) {
    try {
      const version = await bumpContentVersion(env);
      await propagateContentVersion(env, version);
    } catch (e) { console.error("content propagation bump failed:", key, e); }
  }
}

async function handleAdmin(request: Request, env: Env, session: Session, url: URL, origin: string, log: Logger, ctx: ExecutionContext): Promise<Response | null> {
  const path = url.pathname;

  // Every session-authed admin route funnels through here (content CRUD,
  // review, stats, audit, analytics, tickets, users). One shared `admin`
  // bucket (600/min/IP/isolate, same as /v1/mcp) bounds a runaway client
  // without touching legitimate use: admin UI traffic and the sequential
  // bulk loops (backfill/GC/publish-staged, each awaiting its bounded run
  // before re-invoking) are orders of magnitude below it.
  //
  // Bulk routes are metered on their own bucket (see adminRateBucket).
  // Two buckets for admin traffic: the loop routes draw on their own pool AND
  // on a shared `ip:bulk` allowance, so a scripted bulk import degrades (429,
  // which every auto-looper retries) rather than fully displacing login
  // capacity on the same egress IP.
  const adminBucket = adminRateBucket(path);
  if (!rateLimit(clientIp(request), adminBucket)) {
    return json({ error: "Too many requests" }, 429, origin, log);
  }
  if (adminBucket === "admin:bulk" && !rateLimit(clientIp(request), "ip:bulk")) {
    return json({ error: "Too many requests" }, 429, origin, log);
  }

  /* ── Instance health (admin only): /v1/admin/health ── */
  if (request.method === "GET" && path === "/v1/admin/health") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    // No cache: the point of asking is to see the instance as it is now.
    return json(await instanceHealth(env), 200, origin, { ...log, cacheControl: "no-store" });
  }

  /* ── Question banks (admin only): /v1/admin/question-banks* ──
   * The D1 question-bank registry. Mounted before the generic admin handler so
   * its own namespace is not swallowed. */
  if (path.startsWith("/v1/admin/question-banks")) {
    const bankCtx: QuestionBankCtx = {
      request, env, url, origin, log,
      isAdmin: isAdmin(session),
      userId: session?.user?.id ?? null,
      json, readJson, auditLog, now, r2Get,
      newId: () => id(),
      // A bank belongs to a cohort like the rest of the tenant data, so the
      // registry needs the request's cohort on every call. `?cohort=all` is how
      // staff take the cross-cohort view.
      cohort: env.COHORT ?? DEFAULT_COHORT,
      cohortDefault: env.COHORT_DEFAULT ?? DEFAULT_COHORT,
    };
    const bankResponse = await handleQuestionBankRoutes(bankCtx);
    if (bankResponse) return bankResponse;
    return json({ error: "Not found" }, 404, origin, log);
  }

  /* ── Search index (admin only): /v1/admin/search* ──
   * The index rebuilds itself on the hourly cron from the dirty flag a publish
   * sets. This is the "now" button: it rebuilds one category (or every
   * searchable one) and answers with what actually landed, so an admin can tell
   * "indexed 412 questions" apart from "it quietly did nothing". */
  if (path.startsWith("/v1/admin/search")) {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (request.method === "GET" && path === "/v1/admin/search/status") {
      // The ceiling is the free plan's by default; a paid instance sets
      // D1_SIZE_CEILING_MB so the warning keeps meaning something.
      const ceilingMb = Number.parseInt(String((env as any).D1_SIZE_CEILING_MB ?? ""), 10);
      const ceilingBytes = Number.isFinite(ceilingMb) && ceilingMb > 0 ? ceilingMb * 1024 * 1024 : undefined;
      return json(await searchStatus(env.DB, cohortOf(env), { ceilingBytes }), 200, origin, { ...log, cacheControl: "no-store" });
    }
    if (request.method === "POST" && path === "/v1/admin/search/reindex") {
      const body = await readJson(request).catch(() => ({} as any));
      const requested = typeof body?.category === "string" ? body.category.trim() : "";
      const categories = requested ? [requested] : [...SEARCH_CATEGORIES];
      const results: Array<Record<string, unknown>> = [];
      for (const category of categories) {
        if (!(SEARCH_CATEGORIES as readonly string[]).includes(category)) {
          results.push({ category, error: "not_searchable" });
          continue;
        }
        results.push({ ...(await refreshCategory(env, category)) });
      }
      const documents = results.reduce((n, r) => n + Number(r.documents ?? 0), 0);
      const failed = results.filter((r) => r.error).length;
      await auditLog(env, session!.user.id, "search_reindex", requested || null, { documents, categories, failed }, log);
      return json({ ok: failed === 0, results, documents }, 200, origin, log);
    }
    return json({ error: "Not found" }, 404, origin, log);
  }

  /* ── Question-bank analysis (admin only): /v1/admin/qbank-analysis* ──
   * Reads a D1 bank and the Decision model, nothing else: no content writes, no
   * publishing, no instance reads. The model call reuses the admin's own Gemini
   * key from the users table through the same decrypt path the proxy uses, and
   * the same AI-gateway base, so an instance keeps its logs and limits. */
  if (path.startsWith("/v1/admin/qbank-analysis")) {
    const cfg = await readConfigForRequest<{ worker?: { ai?: { gatewayUrl?: unknown } } }>(env);
    const rawGateway = cfg?.worker?.ai?.gatewayUrl;
    const gatewayBase =
      typeof rawGateway === "string" && rawGateway.trim()
        ? rawGateway.trim().replace(/\/+$/, "")
        : "https://generativelanguage.googleapis.com/v1beta";
    const analysisCtx: AnalysisCtx = {
      request, env, url, origin, log,
      isAdmin: isAdmin(session),
      userId: session?.user?.id ?? null,
      json, readJson, auditLog, now,
      newId: () => id(),
      decryptField,
      gatewayBase,
      // An analysis run belongs to a bank, and a bank belongs to a cohort, so
      // these routes are scoped like the registry's.
      cohort: env.COHORT ?? DEFAULT_COHORT,
      cohortDefault: env.COHORT_DEFAULT ?? DEFAULT_COHORT,
    } as AnalysisCtx;
    const analysisResponse = await handleQbankAnalysisRoutes(analysisCtx);
    if (analysisResponse) return analysisResponse;
    return json({ error: "Not found" }, 404, origin, log);
  }

  /* ── Exam mode (admin only): /v1/admin/exams* ── */
  if (path.startsWith("/v1/admin/exams")) {
    const examCtx: ExamRouteCtx = {
      request, env, session, url, origin, log,
      isAdmin: isAdmin(session),
      json, readJson, r2Get, r2Put, auditLog, id, now,
      rateLimitUser,
      // Release emails outlive the HTTP response (bounded, best-effort).
      waitUntil: (p) => ctx.waitUntil(p),
    };
    const examResponse = await handleExamAdminRoutes(examCtx);
    if (examResponse) return examResponse;
    return json({ error: "Not found" }, 404, origin, log);
  }

  /* ── Analytics (admin only) ── */
  if (path.startsWith("/v1/admin/analytics/")) {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const r = await handleAnalytics(request, env, url, origin, log, ctx);
    if (r) return r;
    return json({ error: "Not found" }, 404, origin, log);
  }

  /* ── Identity ── */
  if (request.method === "GET" && path === "/v1/admin/me") {
    return json({ user: adminPublicUser(session.user), capabilities: {
      manageUsers: isAdmin(session), manageContent: isAdminOrContent(session),
      approveContent: isAdmin(session), publishDirect: isAdmin(session),
      viewStats: isAdmin(session), viewAudit: isAdmin(session), manageSessions: isAdmin(session),
      // Bulk storage: adopt-folder, backfill, copy-prefix, gc-orphans,
      // discard-staged, manifest rebuilds. Every one of these writes straight
      // to the content R2 bucket and is gated behind isAdmin on the route, so
      // the studio needs its own name for it — gating these on `manageUsers`
      // was a proxy that read as a coincidence and would break silently if the
      // capability set were ever split.
      bulkStorage: isAdmin(session),
    }}, 200, origin, log);
  }

  /* ── Instance version (admin only) ──
   *
   * What an instance is running, and the record of how it got here. Three
   * numbers, because they answer three different questions: the recorded
   * version is the release tag that was deployed, the code version is what the
   * running bundle was built from, and the schema version is the last migration
   * wrangler applied. An upgrade needs the first to know what it is moving
   * from, and a disagreement between the first two is worth seeing.
   */
  if (path === "/v1/admin/instance/version") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (request.method === "GET") {
      const [recorded, schema, upgrades] = await Promise.all([
        readRecordedVersion(env.DB).catch(() => null),
        readSchemaVersion(env.DB),
        readUpgrades(env.DB, 10).catch(() => []),
      ]);
      return json({
        instanceVersion: recorded?.version ?? null,
        recordedAt: recorded?.recordedAt ?? null,
        codeVersion: typeof env.BUILD_VERSION === "string" ? env.BUILD_VERSION : null,
        schemaVersion: schema.last,
        schemaMigrations: schema.count,
        upgrades,
      }, 200, origin, log);
    }
    if (request.method === "PUT") {
      const body = await readJson(request);
      if (!isVersionString(body?.version)) {
        return json({ error: "version must be a release tag or a commit id" }, 400, origin, log);
      }
      const note = typeof body?.note === "string" ? body.note.slice(0, 500) : null;
      const result = await recordVersion(env.DB, {
        version: body.version,
        actor: String(session.user.username ?? session.user.id),
        note,
        now: now(),
        id: id(),
      });
      // The version an instance runs is a fact about the instance, so it goes in
      // the audit log beside every other admin action.
      await auditLog(env, String(session.user.id), "instance_version_recorded", null, {
        version: result.version,
        previous: result.previous,
        changed: result.changed,
      }, log);
      return json(result, 200, origin, log);
    }
    return json({ error: "Method not allowed" }, 405, origin, log);
  }

  /* ── Content backup (admin only) ──
   *
   * The content bucket has no Time Travel and no export: if it goes, the packs,
   * the PDFs and the images go with it. This copies it into the backup bucket
   * one page at a time and records a manifest, so the copy can be verified
   * rather than trusted. A chunk returns a cursor and the caller repeats it;
   * one request cannot walk a bucket.
   */
  if (path === "/v1/admin/instance/content-backup" && request.method === "GET") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    // Whether the binding exists is the first thing an admin needs to know: the
    // bucket is his to create, and without it there is no second copy at all.
    const bound = !!env.CONTENT_BACKUP;
    if (!bound) {
      return json({
        ok: true,
        binding: false,
        runs: [],
        setup: {
          command: "npx wrangler r2 bucket create osler-content-backup",
          config: "[[r2_buckets]]\nbinding = \"CONTENT_BACKUP\"\nbucket_name = \"osler-content-backup\"",
          note: "Create the bucket, add that block to cloudflare/worker/wrangler.toml, and redeploy. Until then content has no second copy.",
        },
      }, 200, origin, log);
    }
    const listed = await listContentBackups(env);
    if (!listed.ok) return json({ error: listed.message, reason: listed.reason }, 409, origin, log);
    return json({ ok: true, binding: true, runs: listed.runs }, 200, origin, log);
  }

  if (path === "/v1/admin/instance/content-backup" && request.method === "POST") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const body = await readJson(request);
    const action = typeof body?.action === "string" ? body.action : "start";
    if (action === "start") {
      const runId = id();
      const started = await startContentBackup(env, { runId, now: now() });
      if (!started.ok) return json({ error: started.message, reason: started.reason }, 409, origin, log);
      await auditLog(env, String(session.user.id), "content_backup_started", null, { runId }, log);
      return json({ ok: true, runId, cursor: null, done: false, objects: 0, bytes: 0 }, 200, origin, log);
    }
    if (action === "chunk") {
      const runId = typeof body?.runId === "string" ? body.runId : "";
      if (!runId) return json({ error: "runId is required" }, 400, origin, log);
      const chunk = await backupChunk(env, {
        runId,
        cursor: typeof body?.cursor === "string" ? body.cursor : null,
        limit: typeof body?.limit === "number" ? body.limit : undefined,
        now: now(),
      });
      if (!chunk.ok) return json({ error: chunk.message, reason: chunk.reason }, 409, origin, log);
      if (chunk.done) {
        await auditLog(env, String(session.user.id), "content_backup_finished", null, {
          runId,
          objects: chunk.manifest.objects,
          bytes: chunk.manifest.bytes,
        }, log);
      }
      return json({
        ok: true,
        runId,
        processed: chunk.processed,
        bytes: chunk.bytes,
        cursor: chunk.nextCursor,
        done: chunk.done,
        objects: chunk.manifest.objects,
        totalBytes: chunk.manifest.bytes,
      }, 200, origin, log);
    }
    if (action === "verify") {
      const runId = typeof body?.runId === "string" ? body.runId : "";
      if (!runId) return json({ error: "runId is required" }, 400, origin, log);
      const verified = await verifyContentBackup(env, runId);
      if (!verified.ok) return json({ error: verified.message, reason: verified.reason }, 409, origin, log);
      await auditLog(env, String(session.user.id), "content_backup_verified", null, {
        runId,
        checked: verified.checked,
        missing: verified.missing.length,
        mismatched: verified.mismatched.length,
      }, log);
      return json({ ...verified, ok: true }, 200, origin, log);
    }
    if (action === "restore" || action === "restore-dry-run") {
      const runId = typeof body?.runId === "string" ? body.runId : "";
      if (!runId) return json({ error: "runId is required" }, 400, origin, log);
      const dryRun = action === "restore-dry-run";
      const restored = await restoreContentBackup(env, {
        runId,
        dryRun,
        cursor: typeof body?.cursor === "string" ? body.cursor : null,
        limit: typeof body?.limit === "number" ? body.limit : undefined,
      });
      if (!restored.ok) return json({ error: restored.message, reason: restored.reason }, 409, origin, log);
      // A dry run is a question, not a change: it is not audited as one. A real
      // restore is, before it is reported as done.
      if (!dryRun) {
        await auditLog(env, String(session.user.id), "content_restored", null, {
          runId,
          restored: restored.restored,
          corrupted: restored.corrupted.length,
          skipped: restored.skipped,
        }, log);
      }
      return json({ runId, ...restored }, 200, origin, log);
    }
    return json({ error: "action must be start, chunk, verify, restore or restore-dry-run" }, 400, origin, log);
  }

  /* ── Cloudflare Access email (for the admin shell's "protected" gate) ──
   *
   * Returns the `CF-Access-Authenticated-User-Email` request header if it's
   * present (i.e. the Worker is deployed behind a Cloudflare Zero Trust
   * Access policy). The admin shell uses this to decide whether to render
   * the admin UI or show a "protected" screen.
   *
   * Requires a valid admin/content_admin bearer token (like all /v1/admin/*
   * endpoints). The header itself is set by Cloudflare Access before the
   * request reaches the Worker — the Worker just echoes it back.
   *
   * Returns: `{ email: string | null }`
   */
  if (request.method === "GET" && path === "/v1/admin/access") {
    const email = request.headers.get("CF-Access-Authenticated-User-Email")
      ?? request.headers.get("cf-access-authenticated-user-email");
    return json({ email: email ?? null }, 200, origin, { requestId: log.requestId, cacheControl: "no-store" });
  }

  /* ── Email delivery admin ── */
  if (path === "/v1/admin/email" || path === "/v1/admin/email/test") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);

    // POST /v1/admin/email/test — send a branded test email to an explicit
    // { to } address (e.g. a mail-tester.com diagnostic address), falling
    // back to the acting admin's own address when omitted. The fastest way
    // to verify the Gmail relay or Resend setup end to end. Admin-gated, so
    // an arbitrary recipient is acceptable — but the format is still
    // validated to keep junk payloads out of the delivery log.
    if (request.method === "POST" && path === "/v1/admin/email/test") {
      if (!emailProviderReady(env) || !env.APP_ORIGIN) return json({ error: "Email is not configured" }, 400, origin, log);
      let to: string | null = session.user.email;
      try {
        const body = (await request.json()) as { to?: unknown };
        if (typeof body?.to === "string" && body.to.trim() !== "") {
          const candidate = body.to.trim().toLowerCase();
          if (!/^[^\s@<>,;:"']+@[^\s@<>,;:"']+\.[^\s@<>,;:"']+$/.test(candidate) || candidate.length > 254) {
            return json({ error: "Invalid email address" }, 400, origin, log);
          }
          to = candidate;
        }
      } catch {
        /* empty or non-JSON body → the admin's own address */
      }
      if (!to) return json({ error: "Your account has no email address to send to" }, 400, origin, log);
      try {
        const { html, text } = testEmail(env.APP_ORIGIN);
        const res = await sendEmail(emailEnv(env), env.DB, { to, subject: "Osler test email", text, html });
        return json({ ok: res.ok, providerStatus: res.status }, 200, origin, log);
      } catch (error: any) {
        return json({ error: String(error?.message ?? error).slice(0, 200) }, 502, origin, log);
      }
    }

    // GET /v1/admin/email — provider status, relay health, delivery stats,
    // and the recent delivery log (no bodies/links are stored).
    if (request.method === "GET" && path === "/v1/admin/email") {
      const todayMs = Date.parse(utcDateString(now()));
      const [statsRow, logRows, relayHealth] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, MAX(created_at) AS last_at FROM email_log")
          .bind(todayMs).first<{ total: number; today: number | null; failed: number | null; last_at: number | null }>().catch(() => null),
        env.DB.prepare("SELECT to_address, subject, provider, status, error, created_at FROM email_log ORDER BY created_at DESC LIMIT 50").all().catch(() => ({ results: [] })),
        (async () => {
          try {
            if (env.EMAIL) {
              const r = await env.EMAIL.fetch("https://osler-email/health");
              return { ok: r.ok, status: r.status };
            }
            if (env.EMAIL_WORKER_URL) {
              const r = await fetch(`${env.EMAIL_WORKER_URL.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(5000) });
              return { ok: r.ok, status: r.status };
            }
          } catch {
            return { ok: false, status: 0 };
          }
          return null;
        })(),
      ]);
      return json({
        provider: {
          mode: emailProviderName(env),
          binding: !!env.EMAIL,
          relayUrl: env.EMAIL_WORKER_URL ?? null,
          resendConfigured: !!(env.RESEND_API_KEY && env.EMAIL_FROM),
          ready: emailProviderReady(env),
        },
        relayHealth,
        stats: {
          total: Number(statsRow?.total) || 0,
          today: Number(statsRow?.today) || 0,
          failed: Number(statsRow?.failed) || 0,
          lastSentAt: statsRow?.last_at ? Number(statsRow.last_at) : null,
        },
        log: (logRows.results || []).map((r: any) => ({
          to: r.to_address,
          subject: r.subject,
          provider: r.provider,
          status: r.status,
          error: r.error ?? null,
          createdAt: Number(r.created_at),
        })),
      }, 200, origin, log);
    }
  }

  /* ── Stats ── */
  if (request.method === "GET" && path === "/v1/admin/stats") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const [userCount, sessionCount, contentCount, pendingCount, publishedCount, draftCount] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) as n FROM users").first(),
      env.DB.prepare("SELECT COUNT(*) as n FROM sessions WHERE revoked_at IS NULL AND expires_at > ?").bind(now()).first(),
      env.DB.prepare("SELECT COUNT(*) as n FROM content_objects").first(),
      env.DB.prepare("SELECT COUNT(*) as n FROM content_objects WHERE status = 'pending'").first(),
      env.DB.prepare("SELECT COUNT(*) as n FROM content_objects WHERE status = 'published'").first(),
      env.DB.prepare("SELECT COUNT(*) as n FROM content_objects WHERE status = 'draft'").first(),
    ]);
    // Guests (local-only sessions reporting via /v1/guest/presence). Missing
    // table (migration 0005 pending) reads as zero, never a 500.
    const guestCount = ((await env.DB.prepare("SELECT COUNT(*) as n FROM guest_presence").first<{ n: number }>().catch(() => ({ n: 0 }))) as { n: number } | null)?.n ?? 0;
    // Support tickets: active (open+in_progress — same wording the tickets
    // list uses) and non-deleted total. Table is in the 0001 baseline, so
    // these run unconditionally like the users/sessions/content counts.
    const [ticketCount, ticketTotalCount] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) as n FROM support_tickets WHERE deleted_at IS NULL AND status IN ('open', 'in_progress')").first<{ n: number }>(),
      env.DB.prepare("SELECT COUNT(*) as n FROM support_tickets WHERE deleted_at IS NULL").first<{ n: number }>(),
    ]);
    // Exam counters come from the exams DB (or core fallback) and degrade
    // to zero when the tables are absent — an older Worker keeps working.
    const exams = await examAdminStats(env);
    return json({ userCount: (userCount as any)?.n ?? 0, sessionCount: (sessionCount as any)?.n ?? 0, contentCount: (contentCount as any)?.n ?? 0, pendingCount: (pendingCount as any)?.n ?? 0, publishedCount: (publishedCount as any)?.n ?? 0, draftCount: (draftCount as any)?.n ?? 0, guestCount, ticketCount: (ticketCount as any)?.n ?? 0, ticketTotalCount: (ticketTotalCount as any)?.n ?? 0, activeExams: exams.activeExams, pendingGrading: exams.pendingGrading }, 200, origin, log);
  }

  /* ── Audit log ── */
  if (request.method === "GET" && path === "/v1/admin/audit") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const page = clampInt(url.searchParams.get("page"), 1, 100000);
    const action = (url.searchParams.get("action") || "").trim();
    // Actor/target search + date range. `q` matches actor username, actor
    // display name, target id, and action via LIKE; `from`/`to` are ms-epoch
    // bounds on created_at (same unit the audit writer stores).
    const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
    const fromRaw = Number(url.searchParams.get("from") || 0);
    const toRaw = Number(url.searchParams.get("to") || 0);
    const from = Number.isFinite(fromRaw) && fromRaw > 0 ? Math.floor(fromRaw) : 0;
    const to = Number.isFinite(toRaw) && toRaw > 0 ? Math.floor(toRaw) : 0;
    // Page size is client-selectable (Admin Settings → Behavior). Defaults to
    // the previous hardcoded 50 so existing links are unchanged.
    const limit = clampPageSize(url.searchParams.get("limit"), 50);
    const offset = (page - 1) * limit;
    const conds: string[] = [];
    const args: (string | number)[] = [];
    if (action) {
      conds.push("a.action = ?");
      args.push(action);
    }
    if (q) {
      const like = `%${escapeLike(q)}%`;
      conds.push("(u.username LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\' OR a.target_id LIKE ? ESCAPE '\\' OR a.action LIKE ? ESCAPE '\\')");
      args.push(like, like, like, like);
    }
    if (from > 0) {
      conds.push("a.created_at >= ?");
      args.push(from);
    }
    if (to > 0) {
      conds.push("a.created_at <= ?");
      args.push(to);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const [rows, total] = await Promise.all([
      env.DB.prepare(`SELECT a.*, u.username as actor_username, u.display_name as actor_display_name FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id ${where} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`).bind(...args, limit, offset).all(),
      env.DB.prepare(`SELECT COUNT(*) as n FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id ${where}`).bind(...args).first(),
    ]);
    return json({ items: (rows.results || []).map((r: any) => ({ id: r.id, actorId: r.actor_id, actorUsername: r.actor_username ?? null, actorDisplayName: r.actor_display_name ?? null, action: r.action, targetId: r.target_id ?? null, detail: parseAuditDetail(r.detail), createdAt: r.created_at })), total: (total as any)?.n ?? 0, page, limit }, 200, origin, log);
  }

  /* ── Audit verify (M6 HMAC chain) ── */
  if (request.method === "GET" && path === "/v1/admin/audit/verify") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const result = await verifyAuditChain(env);
    return json(result, 200, origin, log);
  }

/** One malformed audit row must not 500 the whole list. */
function parseAuditDetail(raw: unknown): unknown {
  if (!raw || typeof raw !== "string") return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

/* ── Support tickets ── */
  if (path.startsWith("/v1/admin/tickets")) {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const ticketPatch = path.match(/^\/v1\/admin\/tickets\/([^/]+)$/);
    const ticketThread = path.match(/^\/v1\/admin\/tickets\/([^/]+)\/thread$/);
    if (request.method === "GET" && ticketThread) {
      const tid = decodeURIComponent(ticketThread[1]);
      const rows = await env.DB.prepare(
        "SELECT * FROM support_tickets WHERE (thread_id = ? OR id = ?) AND deleted_at IS NULL ORDER BY created_at ASC"
      ).bind(tid, tid).all();
      return json({ tickets: (rows.results || []).map(mapTicketRow) }, 200, origin, log);
    }
    if (request.method === "PATCH" && ticketPatch) {
      const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
      if (!Number.isInteger(body.expectedVersion)) return json({ error: "expectedVersion is required" }, 400, origin, log);
      const expectedVersion = body.expectedVersion as number;
      const status = typeof body.status === "string" && TICKET_STATUSES.has(body.status) ? body.status : null;
      const reply = body.reply === null || body.reply === undefined ? null : typeof body.reply === "string" ? body.reply.trim().slice(0, 2000) || null : undefined;
      if (!status && reply === undefined) return json({ error: "Nothing to update" }, 400, origin, log);
      const tid = decodeURIComponent(ticketPatch[1]);
      const existing = await env.DB.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(tid).first<any>();
      if (!existing || existing.deleted_at) return json({ error: "Ticket not found" }, 404, origin, log);
      if (expectedVersion !== Number(existing.version ?? 1)) {
        return json({ error: "Ticket changed; reload before saving" }, 409, origin, log);
      }
      const nextStatus = status ?? existing.status;
      const nextReply = reply === undefined ? existing.reply ?? null : reply;
      const t = now();
      const update = await env.DB.prepare(
        "UPDATE support_tickets SET status = ?, reply = ?, updated_at = ?, resolved_at = ?, version = COALESCE(version, 0) + 1 WHERE id = ? AND COALESCE(version, 1) = ?"
      ).bind(nextStatus, nextReply, t, nextStatus === "resolved" ? t : null, tid, expectedVersion).run();
      if ((update.meta?.changes ?? 0) === 0) return json({ error: "Ticket changed; reload before saving" }, 409, origin, log);
      try {
        const normalizedUpdated = await handleSupportThreadUpdate(env, existing.thread_id ?? tid, nextStatus, nextReply, t);
        if (!normalizedUpdated && existing.thread_id) log.warn("support thread update skipped", { threadId: existing.thread_id });
      } catch (normalizedError) {
        log.warn("support thread compatibility update skipped", { error: String(normalizedError) });
      }
      if (existing.user_id && env.USER_SYNC_HUB) {
        const threadId = existing.thread_id ?? tid;
        void env.USER_SYNC_HUB.getByName(existing.user_id).notifySupport("", threadId).catch(() => {});
      }
      await auditLog(env, session.user.id, "ticket.update", ticketPatch[1], { status: nextStatus, replied: nextReply != null });
      const joined = await env.DB.prepare(
        `SELECT t.*, u.username AS acct_username, u.display_name AS acct_display_name, u.email AS acct_email, u.role AS acct_role, u.created_at AS acct_created_at
         FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = ?`
      ).bind(tid).first<any>();
      return json({ ticket: mapTicketRow(joined ? { ...joined, status: nextStatus, reply: nextReply, updated_at: t, resolved_at: nextStatus === "resolved" ? t : null } : { ...existing, status: nextStatus, reply: nextReply, updated_at: t }) }, 200, origin, log);
    }
    if (request.method === "DELETE" && ticketPatch) {
      // Only resolved tickets may be deleted — an open report is actionable.
      const tid = decodeURIComponent(ticketPatch[1]);
      const existing = await env.DB.prepare("SELECT status, thread_id, deleted_at FROM support_tickets WHERE id = ?").bind(tid).first<{ status: string; thread_id: string | null; deleted_at: number | null }>();
      if (!existing || existing.deleted_at) return json({ error: "Ticket not found" }, 404, origin, log);
      const existingThreadId = existing.thread_id ?? tid;
      if (existing.status !== "resolved") return json({ error: "Only resolved tickets can be deleted" }, 409, origin, log);
      const t = now();
      await env.DB.prepare(
        "UPDATE support_tickets SET deleted_at = ?, updated_at = ?, version = COALESCE(version, 0) + 1 WHERE id = ?"
      ).bind(t, t, tid).run();
      try {
        await env.DB.prepare("UPDATE support_threads SET deleted_at = ?, updated_at = ? WHERE id = ?").bind(t, t, existingThreadId).run();
      } catch (normalizedError) {
        log.warn("support thread compatibility delete skipped", { error: String(normalizedError) });
      }
      await auditLog(env, session.user.id, "ticket.delete", ticketPatch[1], null);
      return json({ ok: true }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/admin/tickets") {
      const page = clampInt(url.searchParams.get("page"), 1, 100000);
      const statusParam = url.searchParams.get("status") || "";
      const limit = clampPageSize(url.searchParams.get("limit"), 25);
      const offset = (page - 1) * limit;
      const activeOnly = statusParam === "active";
      const where = activeOnly
        ? "WHERE t.status IN ('open', 'in_progress') AND t.deleted_at IS NULL"
        : TICKET_STATUSES.has(statusParam) ? "WHERE t.status = ? AND t.deleted_at IS NULL" : "WHERE t.deleted_at IS NULL";
      const binds: unknown[] = !activeOnly && TICKET_STATUSES.has(statusParam) ? [statusParam] : [];
      const [rows, total, openCount] = await Promise.all([
        env.DB.prepare(
          `SELECT t.*, u.username AS acct_username, u.display_name AS acct_display_name, u.email AS acct_email, u.role AS acct_role, u.created_at AS acct_created_at
           FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id ${where} ORDER BY t.created_at DESC LIMIT ? OFFSET ?`
        ).bind(...binds, limit, offset).all(),
        env.DB.prepare(`SELECT COUNT(*) as n FROM support_tickets WHERE deleted_at IS NULL ${activeOnly ? "AND status IN ('open', 'in_progress')" : TICKET_STATUSES.has(statusParam) ? "AND status = ?" : ""}`).bind(...binds).first(),
        env.DB.prepare("SELECT COUNT(*) as n FROM support_tickets WHERE status = 'open' AND deleted_at IS NULL").first(),
      ]);
      return json({
        items: (rows.results || []).map(mapTicketRow),
        total: (total as any)?.n ?? 0,
        openCount: (openCount as any)?.n ?? 0,
        page,
        limit,
      }, 200, origin, log);
    }
  }


  /* ── Users ── */
  if (path.startsWith("/v1/admin/users")) {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (request.method === "GET" && path === "/v1/admin/users") {
      const page = clampInt(url.searchParams.get("page"), 1, 100000);
      const limit = clampPageSize(url.searchParams.get("limit"), 25);
      const offset = (page - 1) * limit;
      // Attribute filters + sort live in admin-users.ts (pure, unit-tested).
      // Every filter is tri-state ("1" / "0" / absent); unknown role/sort
      // values fall back to no-constraint / default order (never 500).
      const { where, binds, orderBy } = buildAdminUsersListQuery({
        q: url.searchParams.get("q"),
        role: url.searchParams.get("role"),
        hasPassword: url.searchParams.get("hasPassword"),
        hasGoogle: url.searchParams.get("hasGoogle"),
        hasEmail: url.searchParams.get("hasEmail"),
        hasKey: url.searchParams.get("hasKey"),
        verified: url.searchParams.get("verified"),
        sort: url.searchParams.get("sort"),
      });
      const [rows, total] = await Promise.all([
        env.DB.prepare(`SELECT * FROM users ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`).bind(...binds, limit, offset).all(),
        env.DB.prepare(`SELECT COUNT(*) as n FROM users ${where}`).bind(...binds).first(),
      ]);
      // Guests (local-only sessions, reported via /v1/guest/presence) ride
      // along so the admin Users section shows every learner by name.
      // guest_presence lives in core; each guest's answered-question count
      // joins respondents on aid in the telemetry shard (core when
      // unsharded) — two queries because D1 can't join across databases.
      // Missing table (migration 0005 pending) yields an empty list, never
      // a 500.
      let guests: Array<{ aid: string; displayName: string; firstSeenAt: number; lastSeenAt: number; answers: number }> = [];
      let guestTotal = 0;
      try {
        const guestQ = (url.searchParams.get("q") || "").trim();
        const like = guestQ ? `%${escapeLike(guestQ)}%` : null;
        const where = like ? "WHERE display_name LIKE ? ESCAPE '\\' " : "";
        const binds: unknown[] = like ? [like] : [];
        const [grows, gtotal] = await Promise.all([
          env.DB.prepare(`SELECT aid, display_name, first_seen_at, last_seen_at FROM guest_presence ${where}ORDER BY last_seen_at DESC LIMIT 100`).bind(...binds).all(),
          env.DB.prepare(`SELECT COUNT(*) as n FROM guest_presence ${where}`).bind(...binds).first<{ n: number }>(),
        ]);
        const growsResults = ((grows as any).results || []) as Array<{ aid: string; display_name: string; first_seen_at: number; last_seen_at: number }>;
        guestTotal = (gtotal as { n: number } | null)?.n ?? 0;
        const answerCounts = new Map<string, number>();
        if (growsResults.length > 0) {
          const placeholders = growsResults.map(() => "?").join(",");
          const aidBinds = growsResults.map((g) => g.aid);
          const answered = await telemetryDb(env).prepare(
            `SELECT aid, COUNT(*) as c FROM question_choice_respondents WHERE aid IN (${placeholders}) GROUP BY aid`
          ).bind(...aidBinds).all().catch(() => ({ results: [] as Array<{ aid: string; c: number }> }));
          for (const row of ((answered as any).results || []) as Array<{ aid: string; c: number }>) {
            answerCounts.set(row.aid, row.c ?? 0);
          }
        }
        guests = growsResults.map((g) => ({ aid: g.aid, displayName: g.display_name, firstSeenAt: g.first_seen_at, lastSeenAt: g.last_seen_at, answers: answerCounts.get(g.aid) ?? 0 }));
      } catch {
        // migration 0005 not applied yet — guests stay empty
      }
      return json({ users: ((rows.results as any[]) || []).map(adminPublicUser), total: (total as any)?.n ?? 0, page, limit, guests, guestTotal }, 200, origin, log);
    }
    const sessionsMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/sessions$/);
    if (sessionsMatch && request.method === "GET") {
      const targetId = sessionsMatch[1];
      const user = await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(targetId).first();
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      const rows = await env.DB.prepare("SELECT id, expires_at, created_at, revoked_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").bind(targetId).all();
      return json({ sessions: rows.results || [] }, 200, origin, log);
    }
    if (sessionsMatch && request.method === "DELETE") {
      const targetId = sessionsMatch[1];
      const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<any>();
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), targetId).run();
      await env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), targetId).run();
      await auditLog(env, session.user.id, "revoke_sessions", targetId, { username: user.username }, log);
      return json({ ok: true }, 200, origin, log);
    }
    const progressMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/progress$/);
    if (progressMatch && request.method === "GET") {
      const targetId = progressMatch[1];
      const targetUser = await env.DB.prepare("SELECT id, sync_shard FROM users WHERE id = ?").bind(targetId).first<SyncUser>();
      if (!targetUser) return json({ error: "User not found" }, 404, origin, log);
      const { docs } = await getAllDocuments(env, targetUser);
      const summary: Record<string, { recordCount: number; updatedAt: number }> = {};
      for (const kind of SYNC_KINDS) summary[kind] = { recordCount: Object.keys(docs[kind].records).length, updatedAt: docs[kind].updatedAt };
      return json(summary, 200, origin, log);
    }
    const userIdMatch = path.match(/^\/v1\/admin\/users\/([^/]+)$/);
    const resetPasswordMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/reset-password$/);
    const geminiKeyMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/gemini-key$/);
    const emailVerifyMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/email-verification$/);
    if (userIdMatch) {
      const targetId = userIdMatch[1];
      if (request.method === "GET") {
        const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<any>();
        if (!user) return json({ error: "User not found" }, 404, origin, log);
        const [sessions, content] = await Promise.all([
          env.DB.prepare("SELECT COUNT(*) as n FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?").bind(targetId, now()).first(),
          env.DB.prepare("SELECT id, title, status, content_type, updated_at FROM content_objects WHERE created_by = ? ORDER BY updated_at DESC LIMIT 25").bind(targetId).all(),
        ]);
        // Latest exam attempts (exams DB; empty list on older Workers or
        // missing tables — never a 500 on the user detail view).
        const examAttempts = await examAttemptsForUser(env, targetId, 10);
        return json({ ...adminPublicUser(user), hasPassword: !!user.has_password, hasGeminiKey: !!user.gemini_api_key, geminiModel: user.gemini_model ?? null, geminiMaxWait: user.gemini_max_wait ?? null, emailVerified: !!user.email_verified_at && user.email_verified_at > 0, activeSessionCount: (sessions as any)?.n ?? 0, content: (content.results || []).map((c: any) => ({ id: c.id, title: c.title, status: c.status, contentType: c.content_type, updatedAt: c.updated_at })), examAttempts }, 200, origin, log);
      }
      if (request.method === "PATCH") {
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<any>();
        if (!user) return json({ error: "User not found" }, 404, origin, log);
        const validRoles = new Set(["student", "admin", "content_admin"]);
        if (targetId === session.user.id && body.role && body.role !== "admin") return json({ error: "You cannot demote yourself" }, 400, origin, log);
        const newRole = body.role && validRoles.has(body.role) ? body.role : user.role;
        const newName = typeof body.displayName === "string" ? body.displayName.trim().slice(0, 80) || user.display_name : user.display_name;
        let cohortId = user.cohort_id?.trim() || "default";
        if (body.cohortId !== undefined) {
          if (body.cohortId === null) cohortId = "default";
          else if (typeof body.cohortId === "string" && body.cohortId.trim().length > 0 && body.cohortId.trim().length <= 80) cohortId = body.cohortId.trim();
          else return json({ error: "cohortId must be null or contain 1–80 characters" }, 400, origin, log);
        }
        await env.DB.prepare("UPDATE users SET role = ?, display_name = ?, cohort_id = ?, updated_at = ? WHERE id = ?").bind(newRole, newName, cohortId, now(), targetId).run();
        await auditLog(env, session.user.id, "change_role", targetId, { from: user.role, to: newRole, displayName: newName, cohortId }, log);
        const updated = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<any>();
        return json(adminPublicUser(updated), 200, origin, log);
      }
      if (request.method === "DELETE") {
        if (targetId === session.user.id) return json({ error: "Cannot delete your own account" }, 400, origin, log);
        if (env.EXAMS_DB) await ensureExamSchema(env);
        let intent = await findAccountDeletionIntent(env, targetId);
        if (!intent) {
          const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<UserRow>();
          if (!user) return json({ error: "User not found" }, 404, origin, log);
          intent = await beginAccountDeletion(env, user, session.user.id, "admin");
        }
        await completePersistedAccountDeletion(env, intent);
        return json({ ok: true }, 200, origin, log);
      }
    }
    if (resetPasswordMatch && request.method === "POST") {
      const targetId = resetPasswordMatch[1];
      const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
      const password = typeof body.password === "string" && validPassword(body.password) ? body.password : null;
      if (!password) return json({ error: "Password must be at least 8 characters with 2 character classes" }, 400, origin, log);
      const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<any>();
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      const hashed = await passwordHash(password);
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ?, has_password = 1, updated_at = ? WHERE id = ?").bind(hashed.hash, hashed.salt, now(), targetId),
        env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), targetId),
        env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), targetId),
      ]);
      await auditLog(env, session.user.id, "reset_password", targetId, { username: user.username }, log);
      return json({ ok: true }, 200, origin, log);
    }
    if (geminiKeyMatch && request.method === "DELETE") {
      const targetId = geminiKeyMatch[1];
      const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<any>();
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      if (!user.gemini_api_key) return json({ error: "User has no Gemini API key stored" }, 404, origin, log);
      await env.DB.prepare("UPDATE users SET gemini_api_key = NULL, gemini_model = NULL, gemini_max_wait = NULL, updated_at = ? WHERE id = ?").bind(now(), targetId).run();
      await auditLog(env, session.user.id, "clear_gemini_key", targetId, { username: user.username }, log);
      return json({ ok: true }, 200, origin, log);
    }
    // Manual email-verification flip. The operator vouches for the address —
    // for instances without a transactional email provider (Resend) there is
    // no other way to mark an address verified, and an unverified email
    // blocks Google sign-in linking (anti-account-jacking guard).
    if (emailVerifyMatch && request.method === "PATCH") {
      const targetId = emailVerifyMatch[1];
      const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
      if (typeof body.verified !== "boolean") return json({ error: "verified boolean required" }, 400, origin, log);
      const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<any>();
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      if (!user.email && body.verified) return json({ error: "User has no email address to verify" }, 400, origin, log);
      const verifiedAt = body.verified ? now() : null;
      await env.DB.prepare("UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?").bind(verifiedAt, now(), targetId).run();
      await auditLog(env, session.user.id, body.verified ? "verify_email" : "unverify_email", targetId, { username: user.username, email: user.email }, log);
      return json({ ok: true, emailVerifiedAt: verifiedAt }, 200, origin, log);
    }
  }

  /* ── Content ── */
  if (path.startsWith("/v1/admin/content")) {
    if (!isAdminOrContent(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (request.method === "POST" && path === "/v1/admin/content/upload-file") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      // readJsonLarge (not readJson): base64 data-URI bodies for binary files
      // (PDFs, images, audio) far exceed the 1 MB cap that readJson enforces,
      // and hitting that cap previously surfaced as a 500 instead of a 400.
      const body = await readJsonLarge(request);
      const key = typeof body.key === "string" ? body.key.trim() : "";
      const raw = typeof body.body === "string" ? body.body : "";
      if (!raw) return json({ error: "body required" }, 400, origin, log);
      const keyError = contentWriteKeyError(key);
      if (keyError) return json({ error: keyError }, 400, origin, log);
      let content: any; let ct: string;
      if (raw.startsWith("data:")) {
        // Strip any line-wrapping whitespace — atob throws on newlines, and
        // pasted or script-generated base64 is not guaranteed to be single-line.
        const b64 = (raw.split(",")[1] ?? "").replace(/\s+/g, "");
        // Fill the Uint8Array with a plain loop instead of
        // Uint8Array.from(atob(...), charCodeAt) — the iterator+callback form
        // allocates a second large array and is CPU-heavy enough to trip the
        // free-plan CPU time limit on multi-megabyte uploads.
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        content = bytes;
        ct = raw.slice(5, raw.indexOf(";")) || "application/octet-stream";
      } else { content = raw; ct = guessImageContentType(key); }
      await env.CONTENT.put(key, content, { httpMetadata: { contentType: ct } });
      // An overwritten pack must move the content version — otherwise it sits
      // behind its old ?v= stamp on immutable edge entries indefinitely.
      await propagateContentWrite(env, key);
      // Every other content write on this panel leaves a trail; this one did
      // not. A single PUT can replace a published asset, which is exactly the
      // change someone later asks "what happened to that file?" about.
      const writtenBytes = typeof content === "string" ? content.length : (content as Uint8Array).length;
      await auditLog(env, session.user.id, "content_upload_file", null, { key, bytes: writtenBytes }, log);
      return json({ ok: true, key }, 200, origin, log);
    }

    // ── Multipart upload ────────────────────────────────────────────────
    // The single-request path above cannot carry a large file, and not for one
    // reason but three stacked: the body is base64, so it inflates by ~33%; it
    // is then capped at 30 MB by readJsonLarge; and Cloudflare's own
    // request-body ceiling is 100 MB. A 100 MB upload therefore became a 133 MB
    // body and could never land at any size — the practical limit was ~22 MB.
    // R2 multipart splits the object into parts sent as raw binary: no base64
    // (which also keeps atob() off the Worker's CPU budget), no single request
    // anywhere near a limit, and the ceiling becomes R2's 5 GB object size.
    if (path.startsWith("/v1/admin/content/upload-multipart")) {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const action = path.slice("/v1/admin/content/upload-multipart".length);

      if (action === "" && request.method === "POST") {
        let body: any;
        try { body = await readJson(request); } catch { return json({ error: "Invalid JSON body" }, 400, origin, log); }
        const key = typeof body.key === "string" ? body.key.trim() : "";
        const keyError = contentWriteKeyError(key);
        if (keyError) return json({ error: keyError }, 400, origin, log);
        // Refuse an upload that cannot be completed before any part is staged,
        // rather than letting R2 reject it at `complete` after the whole file
        // has already been uploaded.
        const size = Number(body.size);
        const planError = planParts(size, MULTIPART_DEFAULT_PART_BYTES);
        if (planError) return json({ error: planError }, 400, origin, log);
        // The declared size is advisory (the client can lie) — but refusing an
        // absurd declaration up front is free, and the staged-bytes accounting
        // below enforces the real total at complete time.
        if (size > MAX_UPLOAD_BYTES) return json({ error: "upload exceeds the size limit" }, 413, origin, log);
        // Bound concurrent in-flight uploads per admin: init is cheap and the
        // admin bucket is generous, so without this a looping client mints
        // unbounded R2 multipart uploads, each billing staged parts until
        // aborted.
        const created = await env.CONTENT.createMultipartUpload(key, {
          httpMetadata: { contentType: guessImageContentType(key) },
        });
        let claimed: boolean;
        try {
          claimed = await claimUploadSlot(env.DB, {
            uploadId: created.uploadId,
            key,
            adminUserId: session.user.id,
            declaredSize: Number.isFinite(size) ? Math.floor(size) : 0,
            now: now(),
          });
        } catch {
          // Fail closed: an upload we cannot track is an upload whose parts
          // we can never sweep. Release the MPU rather than staging into it
          // blind (covers a missing migration as well as a D1 outage).
          try { await env.CONTENT.resumeMultipartUpload(key, created.uploadId).abort(); } catch { }
          return json({ error: "upload tracking unavailable" }, 503, origin, log);
        }
        if (!claimed) {
          // The cap is enforced inside the insert, so two init calls racing for
          // the last slot cannot both win. Release the MPU the loser just
          // minted instead of leaving it billing staged parts.
          try { await env.CONTENT.resumeMultipartUpload(key, created.uploadId).abort(); } catch { }
          return json({ error: "too many in-flight uploads" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        return json({ ok: true, key, uploadId: created.uploadId, partBytes: MULTIPART_DEFAULT_PART_BYTES, minPartBytes: MULTIPART_MIN_PART_BYTES, maxParts: MULTIPART_MAX_PARTS }, 200, origin, log);
      }

      if (action === "/part" && request.method === "PUT") {
        const key = (url.searchParams.get("key") || "").trim();
        // uploadId travels in the query (it is not secret — knowledge of it
        // without an admin session is useless), with an x-upload-id header
        // accepted as well so it never has to appear in access logs.
        const uploadId = (url.searchParams.get("uploadId") || request.headers.get("x-upload-id") || "").trim();
        const partNumber = Number(url.searchParams.get("partNumber"));
        const keyError = contentWriteKeyError(key);
        if (keyError) return json({ error: keyError }, 400, origin, log);
        if (!uploadId) return json({ error: "uploadId required" }, 400, origin, log);
        if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MULTIPART_MAX_PARTS) {
          return json({ error: "partNumber must be an integer between 1 and " + MULTIPART_MAX_PARTS }, 400, origin, log);
        }
        // The upload must be one this server is tracking: an unknown uploadId
        // used to fall through to R2 and surface as a 500. The row also binds
        // the upload to its key, so staging under one key and completing under
        // another fails here instead of deep inside R2.
        const tracked = await findUploadForAdmin(env.DB, uploadId, session.user.id).catch(() => null);
        if (!tracked) return json({ error: "unknown upload" }, 404, origin, log);
        if (tracked.r2_key !== key) return json({ error: "upload does not match key" }, 400, origin, log);
        let bytes: Uint8Array;
        try {
          bytes = await readBinaryBody(request, MULTIPART_MAX_PART_BYTES);
        } catch {
          return json({ error: "Part body exceeds the per-request limit" }, 413, origin, log);
        }
        if (bytes.byteLength === 0) return json({ error: "empty part" }, 400, origin, log);
        // Incremental total: the complete leg enforces the ceiling against the
        // staged sum, but a violator could otherwise stage hundreds of 64 MB
        // parts and only learn at the end. The replaced part number is
        // excluded so idempotent retries (same number, new bytes) are not
        // double-counted.
        const stagedSoFar = await env.DB.prepare(
          "SELECT COALESCE(SUM(size_bytes), 0) AS s FROM content_upload_parts WHERE upload_id = ? AND part_number != ?"
        ).bind(uploadId, partNumber).first<{ s: number }>().catch(() => null);
        if (stagedSoFar && stagedSoFar.s + bytes.byteLength > MAX_UPLOAD_BYTES) {
          return json({ error: "upload exceeds the size limit" }, 413, origin, log);
        }
        const part = await env.CONTENT.resumeMultipartUpload(key, uploadId).uploadPart(partNumber, bytes);
        // Record the server-observed size, upserting so a retried part
        // replaces its row instead of inflating the staged total. A tracking
        // failure fails the part (the client retries it) rather than leaving
        // staged bytes the complete leg cannot see.
        try {
          await env.DB.batch([
            env.DB.prepare(
              "INSERT INTO content_upload_parts (upload_id, part_number, size_bytes, touched_at) VALUES (?, ?, ?, ?) ON CONFLICT(upload_id, part_number) DO UPDATE SET size_bytes = excluded.size_bytes, touched_at = excluded.touched_at"
            ).bind(uploadId, partNumber, bytes.byteLength, now()),
            env.DB.prepare("UPDATE content_uploads SET touched_at = ? WHERE upload_id = ?").bind(now(), uploadId),
          ]);
        } catch {
          return json({ error: "part tracking failed" }, 500, origin, log);
        }
        return json({ ok: true, partNumber: part.partNumber, etag: part.etag }, 200, origin, log);
      }

      // Resume probe: which parts did the server durably stage for this
      // upload? A crashed tab re-reads this (plus its own persisted etags)
      // and uploads only the missing parts instead of restarting a 200 MB+
      // transfer from zero. Read-only, same admin gate as the block above.
      if (action === "/status" && request.method === "GET") {
        const key = (url.searchParams.get("key") || "").trim();
        const uploadId = (url.searchParams.get("uploadId") || "").trim();
        const keyError = contentWriteKeyError(key);
        if (keyError) return json({ error: keyError }, 400, origin, log);
        if (!uploadId) return json({ error: "uploadId required" }, 400, origin, log);
        const tracked = await findUploadForAdmin(env.DB, uploadId, session.user.id).catch(() => null);
        if (!tracked) return json({ error: "unknown upload" }, 404, origin, log);
        if (tracked.r2_key !== key) return json({ error: "upload does not match key" }, 400, origin, log);
        const parts = await env.DB.prepare(
          "SELECT part_number AS partNumber, size_bytes AS size FROM content_upload_parts WHERE upload_id = ? ORDER BY part_number ASC"
        ).bind(uploadId).all<{ partNumber: number; size: number }>().catch(() => ({ results: [] }));
        return json({
          ok: true,
          key,
          uploadId,
          declaredSize: tracked.declared_size,
          partBytes: MULTIPART_DEFAULT_PART_BYTES,
          minPartBytes: MULTIPART_MIN_PART_BYTES,
          maxParts: MULTIPART_MAX_PARTS,
          parts: parts.results || [],
        }, 200, origin, log);
      }

      if (action === "/complete" && request.method === "POST") {
        let body: any;
        try { body = await readJson(request); } catch { return json({ error: "Invalid JSON body" }, 400, origin, log); }
        const key = typeof body.key === "string" ? body.key.trim() : "";
        const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
        const keyError = contentWriteKeyError(key);
        if (keyError) return json({ error: keyError }, 400, origin, log);
        if (!uploadId) return json({ error: "uploadId required" }, 400, origin, log);
        const parts = Array.isArray(body.parts) ? body.parts : [];
        if (parts.length === 0) return json({ error: "at least one part is required" }, 400, origin, log);
        if (parts.length > MULTIPART_MAX_PARTS) return json({ error: "too many parts" }, 400, origin, log);
        // R2 rejects the whole completion if any part number/etag is malformed,
        // and it needs them ordered by part number.
        const normalized = parts
          .map((p: any) => ({ partNumber: Number(p?.partNumber), etag: String(p?.etag ?? "") }))
          .sort((a: any, b: any) => a.partNumber - b.partNumber);
        if (normalized.some((p: any) => !Number.isInteger(p.partNumber) || p.partNumber < 1 || !p.etag)) {
          return json({ error: "invalid parts payload" }, 400, origin, log);
        }
        const trackedComplete = await findUploadForAdmin(env.DB, uploadId, session.user.id).catch(() => null);
        if (!trackedComplete) return json({ error: "unknown upload" }, 404, origin, log);
        if (trackedComplete.r2_key !== key) return json({ error: "upload does not match key" }, 400, origin, log);
        const stagedRows = await env.DB.prepare(
          "SELECT part_number, size_bytes FROM content_upload_parts WHERE upload_id = ?"
        ).bind(uploadId).all<{ part_number: number; size_bytes: number }>().catch(() => null);
        if (!stagedRows) return json({ error: "upload tracking unavailable" }, 503, origin, log);
        // Validate against server-observed staged sizes — not client claims —
        // so floor, equality and total violations fail here with a named 400
        // instead of deep inside R2 after the whole transfer.
        const completeError = completePartsError(
          normalized,
          stagedRows.results.map((r) => ({ partNumber: r.part_number, sizeBytes: r.size_bytes })),
        );
        if (completeError) return json({ error: completeError }, 400, origin, log);
        const deleteTracking = () => env.DB.batch([
          env.DB.prepare("DELETE FROM content_upload_parts WHERE upload_id = ?").bind(uploadId),
          env.DB.prepare("DELETE FROM content_uploads WHERE upload_id = ?").bind(uploadId),
        ]).catch(() => {});
        try {
          await env.CONTENT.resumeMultipartUpload(key, uploadId).complete(normalized);
        } catch {
          // It can never complete (or R2 is down) — either way release the
          // staged parts now rather than billing them until the cron sweep,
          // and forget the tracking so a retry starts a fresh upload.
          try { await env.CONTENT.resumeMultipartUpload(key, uploadId).abort(); } catch { }
          await deleteTracking();
          return json({ error: "could not complete upload" }, 500, origin, log);
        }
        await deleteTracking();
        // Same staleness contract as the single-request path: the assembled
        // bytes must move the content version.
        await propagateContentWrite(env, key);
        await auditLog(env, session.user.id, "content_upload_file", null, { key, parts: normalized.length, multipart: true }, log);
        return json({ ok: true, key }, 200, origin, log);
      }

      if (action === "/abort" && request.method === "POST") {
        let body: any;
        try { body = await readJson(request); } catch { return json({ error: "Invalid JSON body" }, 400, origin, log); }
        const key = typeof body.key === "string" ? body.key.trim() : "";
        const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
        const keyError = contentWriteKeyError(key);
        if (keyError) return json({ error: keyError }, 400, origin, log);
        if (!uploadId) return json({ error: "uploadId required" }, 400, origin, log);
        // Only the admin who minted the upload may drop its tracking. Abort
        // stays idempotent (an upload that is already gone answers ok), but an
        // id that belongs to another admin is a no-op: deleting their row would
        // orphan parts the cron sweep can no longer find, so they would bill
        // until R2's own lifecycle, and it would quietly free a slot the other
        // admin is still using.
        const trackedAbort = await findUploadForAdmin(env.DB, uploadId, session.user.id).catch(() => null);
        if (trackedAbort) {
          // Forget the tracking alongside the R2 abort: an aborted upload must
          // not count against the per-admin in-flight cap, and must not be
          // completable afterwards.
          await env.DB.batch([
            env.DB.prepare("DELETE FROM content_upload_parts WHERE upload_id = ?").bind(uploadId),
            env.DB.prepare("DELETE FROM content_uploads WHERE upload_id = ? AND admin_user_id = ?").bind(uploadId, session.user.id),
          ]).catch(() => {});
          // Aborting is best-effort: the point is to release the staged parts,
          // and a failure here must not mask the original upload error.
          try { await env.CONTENT.resumeMultipartUpload(key, uploadId).abort(); } catch { }
        }
        return json({ ok: true }, 200, origin, log);
      }

      // Unknown action or method under /upload-multipart/*: explicit 404
      // rather than falling through to the generic handler.
      return json({ error: "Not found" }, 404, origin, log);
    }

    if (request.method === "GET" && path === "/v1/admin/content/r2-keys") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const category = (url.searchParams.get("prefix") || "").trim();
      const scopeParam = url.searchParams.get("scope") || "content-files";
      // "content" lists managed draft bases (content/<type>/<uuid>/…) for
      // the bundle export's image pass — read-only like the other scopes.
      const scope = scopeParam === "content-staging" ? "content-staging" : scopeParam === "content" ? "content" : "content-files";
      if (category.includes("..") || category.includes("\\")) return json({ error: "Invalid prefix" }, 400, origin, log);
      const listed = await env.CONTENT.list({ prefix: scope + "/" + category, limit: 1000, cursor: url.searchParams.get("cursor") || undefined });
      return json({ items: (listed.objects || []).map((o: any) => ({ key: o.key, size: o.size, uploaded: o.uploaded?.toISOString?.() ?? null })), cursor: listed.truncated ? listed.cursor : null }, 200, origin, log);
    }
    if (request.method === "DELETE" && path === "/v1/admin/content/r2-key") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const key = (url.searchParams.get("key") || "").trim();
      if (!key) return json({ error: "key required" }, 400, origin, log);
      if (!key.startsWith("content-files/") && !key.startsWith("content-manifests/") && !key.startsWith("content-staging/")) return json({ error: "Only content-files/, content-staging/ and content-manifests/ keys" }, 400, origin, log);
      await env.CONTENT.delete(key);
      // Deletes propagate like writes: a removed pack must move the version
      // (and refresh the manifest) or clients keep serving it from cache.
      // Manifest-key deletes bump without regenerating, preserving the
      // operator's bytes while still moving every cache.
      await propagateContentWrite(env, key);
      await auditLog(env, session.user.id, "delete_r2_key", null, { key }, log);
      return json({ ok: true }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/admin/content/r2-content") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const key = (url.searchParams.get("key") || "").trim();
      if (!key || (!key.startsWith("content-files/") && !key.startsWith("content-staging/") && !key.startsWith("content-manifests/"))) return json({ error: "Invalid key" }, 400, origin, log);
      const obj = await env.CONTENT.get(key);
      if (!obj) return json({ error: "Not found" }, 404, origin, log);
      // `?raw=1` returns the object's bytes as-is (with its real content
      // type) instead of decoding to text — used by the admin content browser
      // to preview staged binary assets like images, which would otherwise
      // come back as corrupted text via the JSON wrapper.
      if (url.searchParams.get("raw") === "1") {
        // Streamed, not buffered: a staged video preview can be hundreds of
        // megabytes the worker could never hold in memory.
        if (!obj.body) return json({ error: "Empty object" }, 404, origin, log);
        return new Response(obj.body, {
          status: 200,
          headers: {
            "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
            "cache-control": "no-store",
            ...cors(origin),
            ...SECURITY_HEADERS,
          } as any,
        });
      }
      // The raw path above streams; this one buffers the whole object as text.
      // A misclick on a hundreds-of-MB staged file would otherwise pull it all
      // into isolate memory. Refuse up front — size is free metadata.
      if ((obj.size ?? 0) > 10_000_000) {
        return json({ error: "File too large to preview as text — download it instead" }, 413, origin, log);
      }
      const body = await obj.text();
      return json({ body, contentType: obj.httpMetadata?.contentType ?? "application/octet-stream" }, 200, origin, log);
    }
    // Content pipeline, first step: the dry run. Reads what is staged, compares
    // it with what is published, validates the packs, and reports what a batch
    // publish would change and what it would refuse — without writing anything.
    // Same ledger as the publish itself, so a free instance checks a few files
    // per run and the screen says how many it managed.
    if (request.method === "POST" && path === "/v1/admin/content/pipeline/dry-run") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request).catch(() => null);
      const ledger: OpLedger = ledgerFrom(env);
      // Two heads per key (staged + published) and one body read for a JSON
      // pack, so three subrequests a key with headroom left for the response.
      const maxKeys = Math.max(1, Math.min(DRY_RUN_ITEM_LIMIT, Math.floor((ledger.cap - opReserve(ledger.cap) - 6) / 3)));
      let keys: string[] = Array.isArray(body?.keys)
        ? body.keys.filter((k: unknown): k is string => typeof k === "string").slice(0, maxKeys)
        : [];
      let discovered = false;
      if (!keys.length) {
        const listed = await env.CONTENT.list({ prefix: "content-staging/", limit: Math.min(maxKeys, 1000) });
        keys = (listed.objects ?? []).map((o) => o.key).slice(0, maxKeys);
        discovered = true;
      }
      const facts: StagedFacts[] = [];
      for (const key of keys) {
        const rel = stagedRelative(key);
        if (!rel) {
          facts.push({ key, category: "", dstKey: null, exists: false, identical: false, missing: false, errors: [] });
          continue;
        }
        const category = rel.split("/")[0];
        const dstKey = `content-files/${rel}`;
        const staged = await env.CONTENT.head(key);
        const published = await env.CONTENT.head(dstKey);
        let errors: string[] = [];
        const contentType = CATEGORY_TYPE_MAP[category];
        // Only JSON packs are parsed here: an image or a video has nothing to
        // validate, and reading one to prove it would cost the whole budget.
        if (staged && rel.endsWith(".json") && contentType && contentType !== "library" && (staged.size ?? 0) <= 2 * 1024 * 1024) {
          try {
            const obj = await env.CONTENT.get(key);
            const parsed = obj ? JSON.parse(await obj.text()) : null;
            errors = validateContent(contentType, parsed);
          } catch (e: any) {
            errors = [`Invalid JSON: ${String(e?.message ?? e).slice(0, 160)}`];
          }
        }
        facts.push({
          key,
          category,
          dstKey,
          exists: Boolean(published),
          // An etag we could not compare counts as changed: publishing it is
          // harmless, and calling it unchanged could hide a real change.
          identical: Boolean(
            published && staged && published.etag && staged.etag &&
            published.etag === staged.etag && published.size === staged.size,
          ),
          missing: !staged,
          errors,
        });
      }
      const report = dryRunContent(facts, (cat) => cat in CATEGORY_TYPE_MAP);
      await auditLog(env, session.user.id, "content_dry_run", null, { checked: keys.length, publishable: report.counts.publishable, blocked: report.counts.blocked }, log);
      return json({
        ok: true,
        checked: keys.length,
        discovered,
        // True when the ledger stopped the run short: the screen says so rather
        // than implying the tree was checked whole.
        partial: keys.length >= maxKeys,
        verdict: dryRunVerdict(report),
        ...report,
      }, 200, origin, log);
    }
    // ── Publish batches: publish a set of staged files, and undo it ──
    //
    // The dry run says what would change; this is what makes acting on it
    // reversible. Every file records the published object that was there before
    // (and, when there was one, a copy of its bytes under
    // content-batch-backup/<batch>/), so an undo can put the previous state
    // back. The copy happens BEFORE the overwrite: an etag cannot be turned
    // back into an object.
    if (request.method === "POST" && path === "/v1/admin/content/publish-batch") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const requested = Array.isArray(body.keys) ? body.keys.filter(isStagedKey) : [];
      const keys = dedupeStagedKeys(requested);
      if (!keys.length) return json({ error: "keys required" }, 400, origin, log);
      const batchLedger: OpLedger = ledgerFrom(env);
      // Per key: a head, a backup copy (2 ops, only when a published object
      // exists), the publish copy itself, and a head to record what landed.
      const maxKeys = Math.min(MAX_PUBLISH_PER_RUN, Math.max(1, Math.floor((batchLedger.cap - opReserve(batchLedger.cap) - 10) / 6)));
      const head = keys.slice(0, maxKeys);
      const batchId = id();
      await env.DB.prepare("INSERT INTO content_publish_batches (id, actor_id, created_at, files, published, failed, status) VALUES (?, ?, ?, ?, 0, 0, 'open')")
        .bind(batchId, session.user.id, now(), head.length)
        .run();
      for (const key of head) {
        const rel = stagedRelative(key);
        if (!rel) continue;
        const dstKey = `content-files/${rel}`;
        const before = await env.CONTENT.head(dstKey);
        let backupKey: string | null = null;
        if (before) {
          // Park the bytes this batch is about to overwrite.
          backupKey = batchBackupKey(batchId, rel);
          const prior = await env.CONTENT.get(dstKey);
          if (prior?.body) await env.CONTENT.put(backupKey, prior.body, { httpMetadata: { contentType: guessImageContentType(rel) } });
        }
        const itemId = id();
        await env.DB.prepare("INSERT INTO content_publish_batch_items (id, batch_id, staged_key, dst_key, prior_etag, prior_size, backup_key, new_etag, new_size, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', ?)")
          .bind(itemId, batchId, key, dstKey, before?.etag ?? null, before?.size ?? null, backupKey, now())
          .run();
      }
      const outcome = await publishStagedBatch(env.CONTENT, head, {
        maxPerRun: maxKeys,
        isCategory: (cat) => cat in CATEGORY_TYPE_MAP,
        contentTypeFor: (rel) => guessImageContentType(rel),
        onError: (key, e) => console.error("publish-batch copy failed:", key, e),
      });
      // Record what the batch actually put there, so an undo can prove the file
      // is still this batch's before it touches it.
      for (const dstKey of outcome.published) {
        const after = await env.CONTENT.head(dstKey);
        await env.DB.prepare("UPDATE content_publish_batch_items SET status = 'published', new_etag = ?, new_size = ? WHERE batch_id = ? AND dst_key = ?")
          .bind(after?.etag ?? null, after?.size ?? null, batchId, dstKey)
          .run();
      }
      for (const key of outcome.failedKeys) {
        await env.DB.prepare("UPDATE content_publish_batch_items SET status = 'failed' WHERE batch_id = ? AND staged_key = ?").bind(batchId, key).run();
      }
      for (const key of outcome.skippedKeys) {
        await env.DB.prepare("UPDATE content_publish_batch_items SET status = 'skipped' WHERE batch_id = ? AND staged_key = ?").bind(batchId, key).run();
      }
      for (const cat of outcome.categories) {
        try { await regenerateManifestForCategory(env, cat, batchLedger); } catch (e) { console.error("manifest regen failed:", e); }
      }
      await env.DB.prepare("UPDATE content_publish_batches SET published = ?, failed = ? WHERE id = ?")
        .bind(outcome.published.length, outcome.failed, batchId)
        .run();
      await auditLog(env, session.user.id, "publish_batch", batchId, { keys: head.length, published: outcome.published.length, failed: outcome.failed }, log);
      return json({
        ok: true,
        batchId,
        published: outcome.published,
        failed: outcome.failed,
        failedKeys: outcome.failedKeys,
        skippedKeys: outcome.skippedKeys,
        remaining: Math.max(0, keys.length - head.length) + outcome.remaining,
        complete: outcome.complete && keys.length <= head.length,
        categories: outcome.categories,
      }, 200, origin, log);
    }

    {
      const undoMatch = /^\/v1\/admin\/content\/batches\/([A-Za-z0-9_-]{1,64})\/undo$/.exec(path);
      if (undoMatch && request.method === "POST") {
        if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
        if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const batchId = undoMatch[1];
        const batch = await env.DB.prepare("SELECT * FROM content_publish_batches WHERE id = ?").bind(batchId).first<any>();
        if (!batch) return json({ error: "No such batch" }, 404, origin, log);
        if (batch.status === "undone") return json({ error: "That batch is already undone" }, 409, origin, log);
        const rows = await env.DB.prepare("SELECT * FROM content_publish_batch_items WHERE batch_id = ?").bind(batchId).all<any>();
        const items = rows.results ?? [];
        const undoLedger: OpLedger = ledgerFrom(env);
        const undoMax = Math.max(1, Math.min(items.length, Math.floor((undoLedger.cap - opReserve(undoLedger.cap) - 6) / 3)));
        const facts: Array<{ item: BatchItemFacts; current: { exists: boolean; etag: string | null } }> = [];
        for (const row of items.slice(0, undoMax)) {
          const headNow = await env.CONTENT.head(row.dst_key);
          facts.push({
            item: {
              dstKey: row.dst_key,
              newEtag: row.new_etag ?? null,
              backupKey: row.backup_key ?? null,
              alreadyUndone: row.status === "undone",
            },
            current: { exists: Boolean(headNow), etag: headNow?.etag ?? null },
          });
        }
        const plan = planUndo(facts);
        for (const entry of plan.restore) {
          const backup = await env.CONTENT.get(entry.backupKey!);
          if (!backup?.body) continue;
          await env.CONTENT.put(entry.dstKey, backup.body, { httpMetadata: { contentType: guessImageContentType(entry.dstKey) } });
          await env.CONTENT.delete(entry.backupKey!);
        }
        for (const entry of plan.delete) await env.CONTENT.delete(entry.dstKey);
        for (const entry of [...plan.restore, ...plan.delete]) {
          await env.DB.prepare("UPDATE content_publish_batch_items SET status = 'undone' WHERE batch_id = ? AND dst_key = ?").bind(batchId, entry.dstKey).run();
        }
        // An undo is a publish in reverse, so it goes through the same funnel:
        // the category manifest is what says which files exist, and the search
        // index is synced from it. Without this the tree still lists a file
        // this undo deleted (a client requests it and gets nothing) and search
        // still answers with a stem that is gone. Categories come from the keys
        // the undo actually changed, so a batch spanning two categories
        // rebuilds both and an untouched one rebuilds neither.
        const touchedCategories = undoCategories([...plan.restore, ...plan.delete]);
        let manifestStale = false;
        for (const category of touchedCategories) {
          try {
            await regenerateManifestForCategory(env, category, undoLedger);
          } catch (e) {
            // Reported, not thrown: the bytes are already back, and a retried
            // undo would find every item marked done. The next publish in that
            // category rebuilds the tree anyway.
            console.error("manifest regen after undo failed", { batchId, category, error: String(e) });
            manifestStale = true;
          }
        }
        const remaining = Math.max(0, items.length - undoMax);
        if (remaining === 0 && plan.nothingToDo !== true) {
          await env.DB.prepare("UPDATE content_publish_batches SET status = 'undone', undone_at = ? WHERE id = ?").bind(now(), batchId).run();
        }
        await auditLog(env, session.user.id, "undo_publish_batch", batchId, { restored: plan.restore.length, deleted: plan.delete.length, conflicts: plan.conflicts.length }, log);
        return json({
          ok: true,
          batchId,
          verdict: plan.verdict,
          restored: plan.restore.map((i) => i.dstKey),
          deleted: plan.delete.map((i) => i.dstKey),
          // A conflict is another admin's publish. Reported, never reverted.
          conflicts: plan.conflicts.map((i) => ({ dstKey: i.dstKey, reason: i.reason })),
          skipped: plan.skipped.map((i) => ({ dstKey: i.dstKey, reason: i.reason })),
          // The categories whose tree was rebuilt, and whether any rebuild
          // failed: the same shape publish-staged reports, so the panel can say
          // "the files are back, the tree needs a retry" rather than guess.
          categories: touchedCategories,
          manifestStale,
          remaining,
          complete: remaining === 0,
        }, 200, origin, log);
      }
    }

    if (request.method === "GET" && path === "/v1/admin/content/batches") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      const rows = await env.DB.prepare("SELECT id, actor_id, created_at, files, published, failed, status, undone_at FROM content_publish_batches ORDER BY created_at DESC LIMIT 20").all<any>();
      return json({ batches: rows.results ?? [] }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/publish-staged") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const keys = Array.isArray(body.keys) ? body.keys.filter(isStagedKey) : [];
      if (!keys.length) return json({ error: "keys required" }, 400, origin, log);
      // Head-batch sized from the invocation ledger (3 R2 ops per key):
      // free-safe runs move a few keys and converge via pending-only
      // re-sends; the manifest regen below shares the same ledger.
      const pubLedger: OpLedger = ledgerFrom(env);
      const pubReserve = opReserve(pubLedger.cap);
      const outcome = await publishStagedBatch(env.CONTENT, keys, {
        maxPerRun: Math.min(MAX_PUBLISH_PER_RUN, Math.max(1, Math.floor((pubLedger.cap - pubReserve - 12) / 3))),
        isCategory: (cat) => cat in CATEGORY_TYPE_MAP,
        contentTypeFor: (rel) => guessImageContentType(rel),
        onError: (key, e) => console.error("publish-staged copy failed:", key, e),
      });
      pubLedger.used += (outcome.published.length + outcome.failedKeys.length) * 3 + outcome.skippedKeys.length;
      let manifestStale = false;
      for (const cat of outcome.categories) {
        try { await regenerateManifestForCategory(env, cat, pubLedger); } catch (e) { console.error("manifest regen failed:", e); manifestStale = true; }
      }
      await auditLog(env, session.user.id, "publish_staged", null, { keys: dedupeStagedKeys(keys).length, published: outcome.published.length, failed: outcome.failed }, log);
      return json({ ok: true, published: outcome.published, remaining: outcome.remaining, complete: outcome.complete, failed: outcome.failed, failedKeys: outcome.failedKeys, skippedKeys: outcome.skippedKeys, manifestStale }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/discard-staged") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const keys: string[] = Array.isArray(body.keys) ? body.keys.filter((k: any): k is string => typeof k === "string" && k.startsWith("content-staging/") && !k.includes("..") && !k.includes("\\")) : [];
      if (!keys.length) return json({ error: "keys required" }, 400, origin, log);
      // One delete subrequest per key — sized from the invocation ledger
      // (free-safe by default) with the remainder reported for re-invoke.
      const disLedger: OpLedger = ledgerFrom(env);
      const MAX_DISCARD_PER_RUN = Math.min(40, Math.max(1, disLedger.cap - opReserve(disLedger.cap) - 4));
      let deleted = 0;
      for (const key of [...new Set(keys)].slice(0, MAX_DISCARD_PER_RUN)) {
        await env.CONTENT.delete(key);
        deleted += 1;
      }
      const discardRemaining = Math.max(0, keys.length - deleted);
      await auditLog(env, session.user.id, "discard_staged", null, { keys: keys.length, deleted }, log);
      return json({ ok: true, deleted, remaining: discardRemaining, complete: discardRemaining === 0 }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/r2-rename") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const from = typeof body.from === "string" ? body.from.trim() : "";
      const to = typeof body.to === "string" ? body.to.trim() : "";
      if (!from || !to) return json({ error: "from and to required" }, 400, origin, log);
      // Renaming a key to itself would PUT then DELETE the same key, leaving
      // nothing behind. r2-rename-prefix already early-returns here.
      if (from === to) return json({ ok: true, from, to }, 200, origin, log);
      if (!from.startsWith("content-files/") || !to.startsWith("content-files/")) return json({ error: "Only content-files/ keys" }, 400, origin, log);
      if (from.includes("..") || from.includes("\\") || to.includes("..") || to.includes("\\")) return json({ error: "Invalid key" }, 400, origin, log);
      const src = await env.CONTENT.get(from);
      if (!src || !src.body) return json({ error: "Source key not found" }, 404, origin, log);
      const ct2 = guessImageContentType(to);
      // Streamed copy — a rename must work on 200 MB+ packs, not just images.
      await env.CONTENT.put(to, src.body, { httpMetadata: { contentType: ct2 } });
      await env.CONTENT.delete(from);
      // Re-point the managed record whose published copy lived at `from`.
      // Without this, R2 and D1 desynchronize: the manifest follows the file,
      // but content_objects.published_r2_key still names the old key, so the
      // next publish re-derives its target from a path that no longer exists
      // and the studio's Student path shows a 404.
      await repointPublishedKeys(env, [[from, to]]);
      // Regenerate the manifest for both the source and destination category.
      // A rename crosses folders, so the old path must stop being advertised
      // and the new one must start. This handler previously returned without
      // touching the manifest, which left it listing the pre-rename key: a
      // 404 for any student who followed it. The Content Studio papered over
      // this with its own client-side rebuild, so the gap was invisible from
      // the UI but hit every other caller (MCP, direct API).
      const cats = new Set<string>();
      for (const key of [from, to]) {
        const seg = key.slice("content-files/".length).split("/")[0];
        if (seg) cats.add(seg);
      }
      let manifestStale = false;
      for (const cat of cats) {
        try {
          await updateManifestIncremental(env, cat, [from, to]);
        } catch (e) {
          console.error("manifest regen failed after rename:", e);
          manifestStale = true;
        }
      }
      await auditLog(env, session.user.id, "rename_r2_key", null, { from, to }, log);
      return json({ ok: true, from, to, manifestStale }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/r2-folder") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const pathArg = typeof body.path === "string" ? body.path.trim().replace(/^\/+|\/+$/g, "") : "";
      if (!pathArg || !pathArg.startsWith("content-files/")) return json({ error: "path must start with content-files/" }, 400, origin, log);
      if (pathArg.includes("..") || pathArg.includes("\\")) return json({ error: "Invalid path" }, 400, origin, log);
      await env.CONTENT.put(pathArg + "/.keep", "", { httpMetadata: { contentType: "text/plain" } });
      await auditLog(env, session.user.id, "create_r2_folder", null, { path: pathArg }, log);
      return json({ ok: true, key: pathArg + "/.keep" }, 200, origin, log);
    }
    /* ── Recursive R2 folder operations ──
     *
     * Folders are just key prefixes, so "delete folder" / "rename folder"
     * list every key under a prefix (in BOTH content-files/ and
     * content-staging/) and operate on each. The category manifest is
     * regenerated afterwards so the student app stops serving removed keys
     * and picks up the new paths.
     */
    const listUnderPrefix = async (prefix: string, ledger?: OpLedger): Promise<string[]> => {
      if (!env.CONTENT) return [];
      const keys: string[] = [];
      let cursor: string | undefined = undefined;
      const reserve = ledger ? opReserve(ledger.cap) : 0;
      for (let page = 0; page < (ledger ? listingPageCap(ledger, reserve) : 10); page++) {
        if (ledger && ledger.used >= ledger.cap - reserve) break;
        if (ledger) ledger.used += 1;
        const listed: any = await env.CONTENT.list({ prefix, limit: 1000, cursor });
        if (!listed || !listed.objects) break;
        keys.push(...listed.objects.map((o: any) => o.key));
        if (!listed.truncated) break;
        cursor = listed.cursor;
      }
      return keys;
    };
    if (request.method === "POST" && path === "/v1/admin/content/r2-delete-prefix") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const prefix = typeof body.prefix === "string" ? body.prefix.trim().replace(/^\/+|\/+$/g, "") : "";
      if (!prefix || prefix.includes("..") || prefix.includes("\\")) return json({ error: "Invalid prefix" }, 400, origin, log);
      const cat = prefix.split("/")[0];
      if (!cat || !(cat in CATEGORY_TYPE_MAP)) return json({ error: "Invalid prefix" }, 400, origin, log);
      // Each delete is one subrequest; the invocation ledger caps the run
      // (free-safe by default) and the caller re-invokes until complete —
      // already-deleted keys vanish from the list, so resuming is
      // idempotent. The manifest regenerates (sharing the ledger) only once
      // the run completes.
      const runLedger: OpLedger = ledgerFrom(env);
      const runReserve = opReserve(runLedger.cap);
      const MAX_DELETE_PER_RUN = Math.min(35, Math.max(0, runLedger.cap - runReserve - 12));
      let deleted = 0;
      let remaining = 0;
      for (const scope of ["content-files", "content-staging"]) {
        const keys = await listUnderPrefix(`${scope}/${prefix}/`, runLedger);
        const budget = Math.max(0, MAX_DELETE_PER_RUN - deleted);
        for (const key of keys.slice(0, budget)) {
          await env.CONTENT.delete(key);
          runLedger.used += 1;
          deleted += 1;
        }
        remaining += Math.max(0, keys.length - budget);
      }
      // Cascade to managed objects whose student-facing copy lived under
      // this folder — otherwise they survive as orphaned drafts and reappear
      // in the tree after reload. Bounded like the R2 deletes above.
      const fullPrefix = `content-files/${prefix}`;
      let cascadeFailed = false;
      try {
        // The prefix is operator-typed: without escapeLike a folder named
        // `100%` matches `100-anything` too, and the cascade deletes rows for
        // packs outside the folder (same class as the registry guard).
        const rows = await env.DB.prepare("SELECT id, r2_key_base, published_r2_key FROM content_objects WHERE published_r2_key LIKE ? ESCAPE '\\' AND cohort_id = ?").bind(escapeLike(fullPrefix) + "/%", cohortOf(env)).all<any>();
        const doomed = (rows.results || []).slice(0, Math.max(0, MAX_DELETE_PER_RUN - deleted));
        remaining += Math.max(0, (rows.results || []).length - doomed.length);
        for (const row of doomed) {
          if (row.r2_key_base) await deleteManagedBase(env, row.r2_key_base, runLedger);
          await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(row.id).run();
          await auditLog(env, session.user.id, "delete_content", row.id, { cascadeOf: fullPrefix }, log);
        }
      } catch (e) {
        // origin/published columns may predate migration — best-effort.
        console.error("folder-delete managed cascade failed:", e);
        // ...but never reported as complete: the R2 files are gone while the
        // rows still point at them, so claiming completion strands orphan rows
        // that reappear in the tree pointing at nothing. Re-running retries it.
        cascadeFailed = true;
      }
      const complete = remaining === 0 && !cascadeFailed;
      let manifestStale = false;
      if (complete) {
        try { await regenerateManifestForCategory(env, cat, runLedger); } catch (e) { console.error("manifest regen failed:", e); manifestStale = true; }
      }
      // Audit every productive run, not just completed ones (same rationale as
      // the rename path above).
      if (deleted > 0 || complete) {
        await auditLog(env, session.user.id, "delete_r2_folder", null, { prefix, deleted, remaining, complete }, log);
      }
      return json({ ok: true, deleted, remaining, complete, manifestStale }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/r2-rename-prefix") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const from = typeof body.from === "string" ? body.from.trim().replace(/^\/+|\/+$/g, "") : "";
      const to = typeof body.to === "string" ? body.to.trim().replace(/^\/+|\/+$/g, "") : "";
      if (!from || !to) return json({ error: "from and to required" }, 400, origin, log);
      if (from === to) return json({ ok: true, moved: 0, remaining: 0, complete: true }, 200, origin, log);
      if (to.startsWith(from + "/")) return json({ error: "Cannot move a folder inside itself" }, 400, origin, log);
      if (from.includes("..") || from.includes("\\") || to.includes("..") || to.includes("\\")) return json({ error: "Invalid key" }, 400, origin, log);
      const cat = from.split("/")[0];
      if (!cat || !(cat in CATEGORY_TYPE_MAP)) return json({ error: "Invalid prefix" }, 400, origin, log);
      const toCat = to.split("/")[0];
      if (toCat !== cat) return json({ error: "Cannot move across categories" }, 400, origin, log);
      // The destination grows by every source relative path appended to it, so
      // an over-long `to` fails every key at PUT time — refuse it up front
      // instead of running a full listing pass that moves nothing.
      if (to.length > MAX_PREFIX_CHARS) return json({ error: "Destination path is too long" }, 400, origin, log);
      // Each rename costs 3 subrequests (get, put, delete); the invocation
      // ledger caps the run (free-safe by default) and the caller re-invokes
      // until complete. Moved keys leave the source prefix, so resuming is
      // idempotent. The manifest regenerates (sharing the ledger) only once
      // the run completes.
      const runLedger: OpLedger = ledgerFrom(env);
      const runReserve = opReserve(runLedger.cap);
      const MAX_RENAME_PER_RUN = Math.min(12, Math.max(0, Math.floor((runLedger.cap - runReserve - 12) / 3)));
      let moved = 0;
      let skippedLongKeys = 0;
      let remaining = 0;
      /** [oldKey, newKey] for the D1 re-point, collected per run. */
      const movedPairs: Array<[string, string]> = [];
      for (const scope of ["content-files", "content-staging"]) {
        const prefix = `${scope}/${from}/`;
        const keys = await listUnderPrefix(prefix, runLedger);
        const budget = Math.max(0, MAX_RENAME_PER_RUN - moved);
        for (const key of keys.slice(0, budget)) {
          const rel = key.slice(prefix.length);
          if (!rel) continue;
          const dstKey = `${scope}/${to}/${rel}`;
          // Same overflow class as copy-prefix: a long source relative path
          // can push the destination past R2's 1024-byte key limit. Skipping
          // loudly beats failing at PUT — and unlike copy the source keys
          // stay listed, so an unreported skip would ALSO read as a stall.
          if (r2KeyTooLong(dstKey)) { skippedLongKeys += 1; continue; }
          const src = await env.CONTENT.get(key);
          // Streamed copy — folder renames must survive 200 MB+ packs.
          if (!src || !src.body) continue;
          await env.CONTENT.put(dstKey, src.body, { httpMetadata: { contentType: guessImageContentType(dstKey) } });
          await env.CONTENT.delete(key);
          runLedger.used += 3;
          moved += 1;
          // Keep D1 in step with the move. This handler never wrote to
          // content_objects at all, so every published key under a renamed
          // folder kept naming its old path - the next publish then wrote back
          // to the pre-rename location, silently undoing the move. A folder
          // delete was cascaded, so the asymmetry was delete-syncs / rename-
          // does-not.
          if (scope === "content-files") movedPairs.push([key, dstKey]);
        }
        remaining += Math.max(0, keys.length - budget);
      }
      if (movedPairs.length) await repointPublishedKeys(env, movedPairs);
      const complete = remaining === 0;
      let manifestStale = false;
      if (complete) {
        try { await regenerateManifestForCategory(env, cat, runLedger); } catch (e) { console.error("manifest regen failed:", e); manifestStale = true; }
      }
      // Audit every productive run — not just completed ones. A bounded
      // partial run that relocated files and stopped is a material state
      // change with no trail otherwise. No-op resumptions stay quiet.
      if (moved > 0 || complete) {
        await auditLog(env, session.user.id, "rename_r2_folder", null, { from, to, moved, skippedLongKeys, remaining, complete }, log);
      }
      return json({ ok: true, moved, skippedLongKeys, remaining, complete, manifestStale }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/backfill") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);

      // Optional folder scope: { prefix: "content-files/qbank/cardio/", limit: 20 }.
      // The library outgrew whole-bucket sweeps — every full run re-lists all
      // five categories from scratch, so adopting one exploded folder at a
      // time is the only way to make progress without burning the invocation
      // budget on listing. The frontend loops until `complete`.
      let scope: string | null = null;
      let scopeCat = "";
      let maxFilesThisRun = 8;
      try {
        const raw: any = await request.json();
        const parsed = parseBackfillScope(raw?.prefix);
        if (parsed) {
          scope = parsed.scope;
          scopeCat = parsed.cat;
        }
        const lim = raw?.limit;
        if (Number.isInteger(lim)) maxFilesThisRun = Math.min(40, Math.max(1, lim));
      } catch (err: any) {
        // Empty / non-JSON body: full-bucket run with defaults. A *validation*
        // failure is a real 400 — its message matches below, while a
        // body-read SyntaxError falls through to the defaults.
        if (err instanceof Error && /^(Invalid prefix|Prefix must)/.test(err.message)) {
          return json({ error: err.message }, 400, origin, log);
        }
      }

      // Exact-match registry only. A previous version ALSO matched on the bare
      // tail filename (content-files/<cat>/<tail>.json), which collides the
      // moment two folders hold the same filename — e.g. every chapter folder
      // carrying pack.json: the second file "matched" the first object and
      // had its published_r2_key rewritten onto the wrong record. Rows whose
      // published key is missing are adopted fresh instead of guessed at; a
      // rare duplicate is strictly better than silent record corruption.
      const existingRows = await env.DB.prepare("SELECT id, r2_key_base, content_type, published_r2_key FROM content_objects").all<any>();
      const existingByPub = new Map<string, any>();
      for (const row of existingRows.results || []) {
        if (row.published_r2_key) existingByPub.set(row.published_r2_key, row);
      }

      // Invocation ledger: each adopted file costs a get, two puts, an image
      // listing and one op per image. Stop cleanly with remaining:1 while
      // headroom is left — a run that dies mid-loop on the subrequest cap
      // returns a 500 with the DB half-written instead. Sized from
      // BULK_OP_BUDGET (free-safe default), so free plans converge in small
      // runs and paid plans in large ones.
      const ledger: OpLedger = ledgerFrom(env);
      const reserve = opReserve(ledger.cap);

      const walkPrefixes: { prefix: string; cat: string }[] = scope
        ? [{ prefix: scope, cat: scopeCat }]
         : [...BACKFILL_CATEGORIES].map((cat) => ({ prefix: `content-files/${cat}/`, cat }));
      let backfilled = 0;
      let existing = 0;
      let scanned = 0;
      let processed = 0;
      let stoppedEarly = false;
      const errors: string[] = [];
      const BATCH_SIZE = 25;
      const MAX_LIST_PAGES = 100;

      for (const { prefix, cat } of walkPrefixes) {
        const dbStatements: any[] = [];
        let cursor: string | undefined = undefined;
        let hitCap = false;
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
          if (ledger.used >= ledger.cap - reserve) { hitCap = true; break; }
          ledger.used += 1;
          const listed: any = await env.CONTENT.list({ prefix, limit: 1000, cursor });
          const objects: any[] = listed.objects || [];
          for (const item of objects) {
            const key: string = item.key;
            const rel = key.slice(prefix.length);
            if (!rel || rel.endsWith("/") || rel.endsWith("/.keep") || rel === "manifest.json" || rel.includes("/images/")) {
              continue;
            }
            // Sidecar article metadata is not standalone content — it rides
            // along with its .md sibling and must never be adopted.
            if (isArticleMetaFileName(rel)) continue;
            if (!rel.endsWith(".json") && !rel.endsWith(".md") && !rel.endsWith(".html") && !rel.endsWith(".pdf") && !rel.endsWith(".epub")) {
              continue;
            }

            if (existingByPub.get(key)) {
              existing += 1;
              continue;
            }
            scanned += 1;

            if (processed >= maxFilesThisRun || ledger.used >= ledger.cap - reserve) {
              hitCap = true;
              break;
            }
            processed += 1;

            try {
              // Single-file adopt core (backfill-adopt.ts): type inference,
              // title override, draft+published staging and sibling image
              // copy live in one place so backfill, adopt-folder and the MCP
              // tools cannot diverge. Spends into the shared ledger, so a
              // free-plan run adopts a few files and stops cleanly instead
              // of dying on the cap.
              if (ledger.used >= ledger.cap - reserve) { hitCap = true; break; }
              // The core spends file + image ops straight into the shared
              // ledger (no local copy to drift out of sync).
              const adopted = await adoptOneBackfillFile(env.CONTENT, id(), key, prefix, cat, ADOPT_IMAGE_LIMIT, ledger);
              if (adopted.errors.length && errors.length < 50) errors.push(...adopted.errors.slice(0, 50 - errors.length));
              if (adopted.imagesTruncated) {
                // No D1 row: the pack stays a candidate and the whole file
                // (idempotent puts) is retried next run with a fresh budget
                // instead of adopting with silently missing images.
                hitCap = true;
                break;
              }
              const adoptNow = now();
              dbStatements.push(
                adoptInsertStmt(env).bind(adopted.objectId, adopted.r2Base, adopted.contentType, adopted.title, key, key, session.user.id, adoptNow, adoptNow, session.user.id, adoptNow, key, cohortOf(env), cohortOf(env))
              );
              existingByPub.set(key, { id: adopted.objectId });
              backfilled += 1;
            } catch (err: any) {
              if (errors.length < 50) errors.push(`${key}: ${err.message}`);
            }
          }
          if (!listed.truncated) break;
          cursor = listed.cursor;
        }

        // Commit this prefix's rows before moving on, so a mid-run failure
        // leaves durable progress a retry resumes via published_r2_key.
        // A guarded insert that a concurrent run already satisfied contributes
        // nothing, so the reported count is what actually landed rather than
        // what this run intended.
        let skipped = 0;
        for (let i = 0; i < dbStatements.length; i += BATCH_SIZE) {
          const chunk = dbStatements.slice(i, i + BATCH_SIZE);
          try {
            const results = await env.DB.batch(chunk);
            skipped += countInserted(results).skipped;
          } catch (err: any) {
            return json({ error: `DB write failed for ${prefix}: ${err.message}`, backfilled, existing }, 500, origin, log);
          }
        }
        backfilled -= skipped;
        if (hitCap) {
          stoppedEarly = true;
          break;
        }
      }

      const complete = !stoppedEarly;
      await auditLog(env, session.user.id, "backfill_content", null, { backfilled, existing, scanned, scope, errors: errors.length, complete }, log);
      return json({ ok: true, backfilled, existing, scanned, total: backfilled + existing, errors, complete, remaining: stoppedEarly ? 1 : 0, scope }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/gc-orphans") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const rows = await env.DB.prepare("SELECT r2_key_base FROM content_objects WHERE r2_key_base IS NOT NULL").all<any>();
      const referenced = new Set<string>();
      for (const row of rows.results || []) if (row.r2_key_base) referenced.add(row.r2_key_base);
      // Deletes and list scans share one invocation ledger (free-safe by
      // default); already-deleted orphans vanish from the list, so
      // re-invoking until complete is idempotent.
      const gcLedger: OpLedger = ledgerFrom(env);
      const gcReserve = opReserve(gcLedger.cap);
      const MAX_ORPHAN_DELETES = Math.min(30, Math.max(0, gcLedger.cap - gcReserve - 10));
      const prefixes = ["content/quiz/", "content/bank/", "content/written/", "content/mixed/", "content/flashcard/", "content/osce/", "content/library/", "content/video/", "content/exam/"];
      let scanned = 0;
      let deleted = 0;
      let remaining = 0;
      let budget = MAX_ORPHAN_DELETES;
      for (const pfx of prefixes) {
        let cursor: string | undefined = undefined;
        for (let page = 0; page < listingPageCap(gcLedger, gcReserve); page++) {
          if (gcLedger.used >= gcLedger.cap - gcReserve) { remaining += 1; break; }
          gcLedger.used += 1;
          const listed: any = await env.CONTENT.list({ prefix: pfx, limit: 1000, cursor });
          if (!listed || !listed.objects) break;
          for (const obj of listed.objects) {
            const key = obj.key;
            if (!key.startsWith(pfx)) continue;
            const tail = key.slice(pfx.length);
            const slash = tail.indexOf("/");
            if (slash <= 0) continue;
            const base = pfx + tail.slice(0, slash);
            scanned += 1;
            if (referenced.has(base)) continue;
            if (budget > 0 && gcLedger.used < gcLedger.cap - gcReserve) {
              await env.CONTENT.delete(key);
              gcLedger.used += 1;
              deleted += 1;
              budget -= 1;
            } else {
              remaining += 1;
            }
          }
          if (!listed.truncated) break;
          cursor = listed.cursor;
        }
      }
      const complete = remaining === 0;
      await auditLog(env, session.user.id, "gc_orphans", null, { scanned, deleted, remaining, complete }, log);
      return json({ ok: true, scanned, deleted, remaining, complete }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/verify-prefix") {
      // Read-only preflight for the rclone-first workflow (admin only):
      // confirms what an out-of-band upload actually landed before backfill.
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      let raw: any = {};
      try { raw = await request.json(); } catch { raw = {}; }
      let scope: { scope: string; cat: string } | null = null;
      try {
        scope = parseBackfillScope(raw?.prefix);
      } catch (err: any) {
        return json({ error: err instanceof Error ? err.message : "Invalid prefix" }, 400, origin, log);
      }
      if (!scope) return json({ error: "prefix required, e.g. content-files/qbank/cardio/" }, 400, origin, log);
      const keys: string[] = [];
      let cursor: string | undefined = undefined;
      let truncated = false;
      // Read-only preflight, but a 20-page walk is still 20 subrequests —
      // budget it so verify can never be the call that exhausts an
      // invocation mid-adopt.
      const vLedger = ledgerFrom(env);
      const vReserve = opReserve(vLedger.cap);
      // truncated means the walk STOPPED with R2 pages unseen — not merely
      // that it took several pages. Setting it on every continued page cried
      // "capped" for any folder over 1000 keys even when fully walked, and the
      // delete dialog then understated its count as a lower bound for no reason.
      let lastHadMore = false;
      for (let page = 0; page < listingPageCap(vLedger, vReserve); page++) {
        if (vLedger.used >= vLedger.cap - vReserve) { truncated = true; break; }
        vLedger.used += 1;
        const listed: any = await env.CONTENT.list({ prefix: scope.scope, limit: 1000, cursor });
        if (!listed || !listed.objects) { lastHadMore = false; break; }
        for (const o of listed.objects) keys.push(o.key);
        lastHadMore = !!listed.truncated;
        if (!listed.truncated) break;
        cursor = listed.cursor;
      }
      truncated = truncated || lastHadMore;
      const dataFiles = keys.filter((k) => {
        const rel = k.slice(scope!.scope.length);
        if (!rel || rel.endsWith("/") || rel.endsWith("/.keep") || rel === "manifest.json" || rel.includes("/images/") || rel.includes("/media/")) return false;
        if (isArticleMetaFileName(rel.split("/").pop() ?? rel)) return false;
        return /\.(json|md|html|htm|pdf|epub)$/i.test(rel);
      });
      const imageFiles = keys.filter((k) => /\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i.test(k));
      // `null` when the count could not be read: a preflight that reports
      // "0 adopted" over a failed query tells an operator the upload never
      // landed and invites a duplicate backfill.
      let adopted: number | null = null;
      try {
        const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM content_objects WHERE published_r2_key LIKE ? ESCAPE '\\' AND cohort_id = ?").bind(`${escapeLike(scope.scope)}%`, cohortOf(env)).first<any>();
        adopted = Number(rows?.n ?? 0);
      } catch { adopted = null; }
      return json({ ok: true, scope: scope.scope, category: scope.cat, keys: keys.length, dataFiles: dataFiles.length, imageFiles: imageFiles.length, adopted, truncated, sample: dataFiles.slice(0, 20) }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/regenerate-manifest") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const cat = typeof body.category === "string" ? body.category.trim() : "";
      // Folder-scoped rebuild (rclone-first workflow): { prefix: "content-files/qbank/cardio/" }
      // reuses the same scope parser as backfill and rescans the whole
      // subtree (nested subpacks included) without touching other branches.
      // content_admin cannot trigger rebuilds — admin only (bulk path).
      const rawPrefix = typeof body.prefix === "string" ? body.prefix : null;
      let scope: { scope: string; cat: string } | null = null;
      if (rawPrefix != null && String(rawPrefix).trim() !== "") {
        try {
          scope = parseBackfillScope(rawPrefix);
        } catch (err: any) {
          return json({ error: err instanceof Error ? err.message : "Invalid prefix" }, 400, origin, log);
        }
      }
      if (scope) {
        try {
          // Category-relative folder: empty means the category root, which
          // is exactly a full rebuild.
          const folder = scope.scope.slice(`content-files/${scope.cat}/`.length).replace(/\/+$/g, "");
          const res = await regenerateManifestForScope(env, scope.cat, folder);
          await auditLog(env, session.user.id, "regenerate_manifest_prefix", null, { prefix: scope.scope, category: scope.cat, partial: res.partial, listingTruncated: res.listingTruncated, staleFolderCount: res.staleFolders.length }, log);
          return json({ ok: true, scope: scope.scope, category: scope.cat, result: "rebuilt", partial: res.partial, listingTruncated: res.listingTruncated, staleFolderCount: res.staleFolders.length, staleFolders: res.staleFolders.slice(0, 100) }, 200, origin, log);
        } catch (e: any) {
          return json({ ok: false, error: e.message }, 500, origin, log);
        }
      }
      if (!cat) return json({ error: "category required" }, 400, origin, log);
      if (cat !== "all" && !(cat in CATEGORY_TYPE_MAP)) return json({ error: "Invalid category" }, 400, origin, log);
      if (cat.includes("..") || cat.includes("\\")) return json({ error: "Invalid category" }, 400, origin, log);
      // One ledger shared across categories: later categories draw from what
      // is left (converging via the per-file cache) instead of each spending
      // a full free-plan budget and dying together.
      const routeLedger: OpLedger = ledgerFrom(env);
      const categories = cat === "all" ? [...BACKFILL_CATEGORIES] : [cat];
      const results: Record<string, string> = {};
      const details: Record<string, { status: "complete" | "partial" | "incomplete" | "error"; staleFolderCount: number; staleFolders: string[] }> = {};
      for (const c of categories) {
        try {
          const manifest = await regenerateManifestForCategory(env, c, routeLedger);
          const staleFolders = staleManifestFolders(manifest);
          const status = !manifest ? "incomplete" : staleFolders.length ? "partial" : "complete";
          details[c] = { status, staleFolderCount: staleFolders.length, staleFolders: staleFolders.slice(0, 100) };
          results[c] = status === "complete" ? "ok" : status;
        } catch (e: any) {
          details[c] = { status: "error", staleFolderCount: 0, staleFolders: [] };
          results[c] = "error: " + e.message;
        }
      }
      await auditLog(env, session.user.id, "regenerate_manifest", null, { category: cat, details }, log);
      return json({ ok: true, results, details }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/adopt-folder") {
      // One-shot rclone-first import (admin only): verify-list one folder,
      // adopt unregistered packs via the shared core, then rebuild just that
      // folder's manifest branch. Re-call with the same prefix until
      // `complete:true` — each run is bounded by the subrequest budget.
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      let raw: any = {};
      try { raw = await request.json(); } catch { raw = {}; }
      let scope: { scope: string; cat: string } | null = null;
      try {
        scope = parseBackfillScope(raw?.prefix);
      } catch (err: any) {
        return json({ error: err instanceof Error ? err.message : "Invalid prefix" }, 400, origin, log);
      }
      if (!scope) return json({ error: "prefix required, e.g. content-files/qbank/cardio/" }, 400, origin, log);
      const lim = raw?.limit;
      const maxFilesThisRun = Number.isInteger(lim) ? Math.min(40, Math.max(1, lim)) : 20;
      // Shared invocation ledger (free-safe by default): listing, registry,
      // adopts and the manifest rebuild below all draw from it, so a free
      // plan adopts a few files per run and converges instead of 500ing.
      const ledger: OpLedger = ledgerFrom(env);
      const reserve = opReserve(ledger.cap);
      const keys: string[] = [];
      // Cursor-resumed listing: enormous prefixes converge across runs
      // instead of re-scanning the same head forever. The registry check
      // below makes re-seen keys harmless.
      let cursor: string | undefined = typeof raw?.cursor === "string" && raw.cursor ? raw.cursor : undefined;
      let truncated = false;
      let nextCursor: string | undefined = undefined;
      // Listing gets at most a quarter of the remaining budget (see
      // listingPageCap): a listing that eats the whole ledger would advance
      // the cursor past keys it never adopted and the import would never
      // converge.
      const pageCap = listingPageCap(ledger, reserve);
      for (let page = 0; page < pageCap; page++) {
        if (ledger.used >= ledger.cap - reserve) { truncated = true; nextCursor = cursor; break; }
        ledger.used += 1;
        const listed: any = await env.CONTENT.list({ prefix: scope.scope, limit: 1000, cursor });
        if (!listed || !listed.objects) { nextCursor = undefined; break; }
        for (const o of listed.objects) keys.push(o.key);
        if (!listed.truncated) { nextCursor = undefined; break; }
        cursor = listed.cursor;
        truncated = true;
        nextCursor = cursor;
      }
      const isDataFile = (k: string): boolean => {
        const rel = k.slice(scope!.scope.length);
        if (!rel || rel.endsWith("/") || rel.endsWith("/.keep") || rel === "manifest.json") return false;
        if (rel.includes("/images/") || rel.includes("/media/")) return false;
        if (isArticleMetaFileName(rel.split("/").pop() ?? rel)) return false;
        return /\.(json|md|html|htm|pdf|epub)$/i.test(rel);
      };
      const dataFiles = keys.filter(isDataFile);
      const imageFiles = keys.filter((k) => /\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i.test(k));
      const regRows = await env.DB.prepare("SELECT published_r2_key FROM content_objects WHERE published_r2_key LIKE ? ESCAPE '\\' AND cohort_id = ?").bind(`${escapeLike(scope.scope)}%`, cohortOf(env)).all<any>().catch(() => ({ results: [] }));
      const have = new Set((regRows.results || []).map((r: any) => r.published_r2_key).filter(Boolean));
      const candidates = dataFiles.filter((k) => !have.has(k));
      let backfilled = 0;
      const errors: string[] = [];
      const dbStatements: any[] = [];
      // Bodies adopted this run double as zero-cost manifest metadata below.
      const preloaded = new Map<string, string>();
      const t = now();
      for (const key of candidates.slice(0, maxFilesThisRun)) {
        if (ledger.used >= ledger.cap - reserve) { truncated = true; break; }
        try {
          const adopted = await adoptOneBackfillFile(env.CONTENT, id(), key, scope.scope, scope.cat, ADOPT_IMAGE_LIMIT, ledger);
          if (adopted.errors.length && errors.length < 50) errors.push(...adopted.errors.slice(0, 50 - errors.length));
          if (adopted.imagesTruncated) {
            // No D1 row: retried whole next run (idempotent puts) instead of
            // adopting with silently missing images.
            truncated = true;
            break;
          }
          // Bodies adopted this run double as zero-cost manifest metadata
          // below — but only small ones. The map accumulates across the run,
          // so preloading forty 30 MB packs would OOM the worker; big bodies
          // cost one budgeted GET in the rebuilder instead.
          if (adopted.body.length <= 1048576) preloaded.set(key, adopted.body);
          dbStatements.push(
            adoptInsertStmt(env).bind(adopted.objectId, adopted.r2Base, adopted.contentType, adopted.title, key, key, session.user.id, t, t, session.user.id, t, key, cohortOf(env), cohortOf(env))
          );
          have.add(key);
          backfilled += 1;
        } catch (e: any) {
          if (errors.length < 50) errors.push(`${key}: ${e?.message ?? e}`);
        }
      }
      let skipped = 0;
      for (let i = 0; i < dbStatements.length; i += 25) {
        try {
          const results = await env.DB.batch(dbStatements.slice(i, i + 25));
          skipped += countInserted(results).skipped;
        } catch (err: any) {
          return json({ error: `DB write failed for ${scope.scope}: ${err.message}`, backfilled }, 500, origin, log);
        }
      }
      backfilled -= skipped;
      const remaining = candidates.length - backfilled;
      let manifest: unknown = "skipped";
      let manifestPartial = false;
      try {
        const folder = scope.scope.slice(`content-files/${scope.cat}/`.length).replace(/\/+$/g, "");
        const res = await regenerateManifestForScope(env, scope.cat, folder, preloaded);
        manifest = res.manifest ? "ok" : "empty";
        manifestPartial = res.partial;
        if (manifestPartial) manifest = "partial";
      } catch (e: any) {
        manifest = "error: " + (e?.message ?? e);
      }
      // Complete only when the listing exhausted AND adoption AND the
      // manifest all converged. A listing that stopped early (budget or
      // 40-page cap) resumes from nextCursor — but only when nothing seen
      // was left unadopted; limit-cut leftovers rescan from the top (the
      // registry skips adopted keys, so rescans converge instead of looping).
      if (remaining > 0) nextCursor = undefined;
      const complete = nextCursor === undefined && remaining <= 0 && !manifestPartial;
      await auditLog(env, session.user.id, "adopt_folder", null, { prefix: scope.scope, backfilled, remaining, manifestPartial, complete, manifest }, log);
      return json({ ok: true, scope: scope.scope, category: scope.cat, nextCursor, verified: { keys: keys.length, dataFiles: dataFiles.length, imageFiles: imageFiles.length, truncated }, backfilled, errors: errors.slice(0, 50), manifest, manifestPartial, complete, remaining: complete ? 0 : Math.max(remaining, truncated || manifestPartial ? 1 : 0) }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/copy-prefix") {
      // Server-side `rclone copy`: duplicate every key under one content-files/
      // folder to another path without round-tripping bytes through the
      // client. Pure file op (admin only) — D1 records are NOT repointed, so
      // run backfill/adopt-folder on the destination to adopt the copies.
      // Manifests for both touched categories regenerate on completion.
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      let raw: any = {};
      try { raw = await request.json(); } catch { raw = {}; }
      let parsed: { from: string; to: string; fromCat: string; toCat: string };
      try {
        parsed = parseCopyPrefix(raw?.from, raw?.to);
      } catch (err: any) {
        return json({ error: err instanceof Error ? err.message : "Invalid prefix" }, 400, origin, log);
      }
      const lim = raw?.limit;
      const maxKeys = Number.isInteger(lim) ? Math.min(40, Math.max(1, lim)) : 15;
      // Shared invocation ledger: get+put per key plus listing pages draw
      // from it, so free plans copy a few keys per run and converge via the
      // cursor instead of dying on the cap.
      const cpLedger: OpLedger = ledgerFrom(env);
      const cpReserve = opReserve(cpLedger.cap);
      let copied = 0;
      let skippedLongKeys = 0;
      let cursor: string | undefined = typeof raw?.cursor === "string" && raw.cursor ? raw.cursor : undefined;
      let complete = false;
      // Pages are ATOMIC (fully copied or not started): the page size shrinks
      // to fit the remaining budget, so the resume cursor never skips a key
      // it hasn't processed. maxKeys is therefore approximate (up to one page
      // over) — completion, not the count, is the contract.
      for (let page = 0; page < 50; page++) {
        if (copied >= maxKeys) break;
        // 0 means the ledger cannot afford a minimal page — stop rather than
        // `max(1, …)` forcing one that overspends (see copyPageSize).
        const pageLimit = copyPageSize(cpLedger, cpReserve);
        if (pageLimit <= 0) break;
        cpLedger.used += 1;
        const listed: any = await env.CONTENT.list({ prefix: parsed.from, limit: pageLimit, cursor });
        if (!listed) { complete = true; break; }
        const objs: any[] = listed.objects || [];
        for (const o of objs) {
          const rel: string = String(o.key).slice(parsed.from.length);
          if (!rel || rel.endsWith("/")) continue;
          const dstKey = parsed.to + rel;
          // A long source relative path can still push the destination past
          // R2's 1024-byte key limit even though both prefixes were bounded.
          // Skipping one key loudly beats failing the whole copy at PUT time.
          if (r2KeyTooLong(dstKey)) { skippedLongKeys += 1; continue; }
          const src = await env.CONTENT.get(o.key);
          // Streamed end to end — a 200 MB+ pack must never be buffered.
          if (!src || !src.body) continue;
          await env.CONTENT.put(dstKey, src.body, { httpMetadata: { contentType: src.httpMetadata?.contentType ?? guessImageContentType(dstKey) } });
          cpLedger.used += 2;
          copied += 1;
        }
        if (!listed.truncated) { complete = true; cursor = undefined; break; }
        cursor = listed.cursor;
      }
      let manifestStale = false;
      if (complete) {
        for (const c of new Set([parsed.fromCat, parsed.toCat])) {
          // A category outside the copy's own budget can still regen from the
          // per-file manifest cache, so a partially spent ledger degrades to
          // "re-run the call" rather than failing.
          try { await regenerateManifestForCategory(env, c, cpLedger); }
          catch { manifestStale = true; }
        }
      }
      await auditLog(env, session.user.id, "copy_prefix", null, { from: parsed.from, to: parsed.to, copied, skippedLongKeys, complete }, log);
      return json({ ok: true, from: parsed.from, to: parsed.to, copied, skippedLongKeys, complete, remaining: complete ? 0 : 1, cursor, manifestStale }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/validate") {
      if (!isAdminOrContent(session)) return json({ error: "Forbidden" }, 403, origin, log);
      // Same large-body budget as create: validating a multi-MB pack must not
      // 500 on the 1MB readJson cap.
      let body: any;
      try {
        body = await readJsonLarge(request);
      } catch (err: any) {
        if (err instanceof Error && /too large/i.test(err.message)) {
          return json({ errors: ["Request body exceeds the 30MB limit"] }, 200, origin, log);
        }
        return json({ errors: ["Invalid JSON body"] }, 200, origin, log);
      }
      const ct = typeof body.contentType === "string" ? body.contentType : "";
      if (!["quiz","bank","flashcard","written","mixed","osce","library","video","exam"].includes(ct)) return json({ error: "Invalid content type" }, 400, origin, log);
      // Library articles are markdown/html/pdf, not JSON — validating them
      // here reported every article as "Invalid JSON". Nothing structural
      // to check server-side yet; treat them as valid.
      if (ct === "library") return json({ errors: [] }, 200, origin, log);
      let parsed: any;
      try { parsed = JSON.parse(typeof body.body === "string" ? body.body : "{}"); } catch (e: any) { return json({ errors: ["Invalid JSON: " + e.message] }, 200, origin, log); }
      return json({ errors: validateContent(ct, parsed) }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/admin/content/pending") {
      if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
      const rows = await env.DB.prepare("SELECT co.*, u.username as creator_username, u.display_name as creator_display_name FROM content_objects co JOIN users u ON u.id = co.created_by WHERE co.status = 'pending' ORDER BY co.submitted_at ASC").all();
      return json({ items: rows.results || [] }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/admin/content") {
      const status = url.searchParams.get("status") || "published";
      const q = (url.searchParams.get("q") || "").trim();
      const page = clampInt(url.searchParams.get("page"), 1, 100000);
      const limit = clampInt(url.searchParams.get("limit"), 50, 100);
      const offset = (page - 1) * limit;
      const safeStatus = ["draft","pending","published","rejected","all"].includes(status) ? status : "published";
      const like = q ? "%" + escapeLike(q) + "%" : null;
      const where: string[] = []; const params: any[] = [];
      // A content admin sees only what he created. Listing every object meant
      // an exam pack's id, status and title were one request away, and the
      // body read below was the only thing left to fix. Admin keeps the whole
      // index; content admins get their own shelf.
      if (!isAdmin(session)) { where.push("co.created_by = ?"); params.push(session.user.id); }
      if (safeStatus !== "all") { where.push("co.status = ?"); params.push(safeStatus); }
      if (like) { where.push("co.title LIKE ? ESCAPE '\\'"); params.push(like); }
      const whereSql = where.length ? " WHERE " + where.join(" AND ") : "";
      const [rows, total] = await Promise.all([
        env.DB.prepare("SELECT co.*, u.username as creator_username FROM content_objects co JOIN users u ON u.id = co.created_by" + whereSql + " ORDER BY co.updated_at DESC LIMIT ? OFFSET ?").bind(...params, limit, offset).all(),
        env.DB.prepare("SELECT COUNT(*) as n FROM content_objects co JOIN users u ON u.id = co.created_by" + whereSql).bind(...params).first(),
      ]);
      return json({ items: rows.results || [], total: (total as any)?.n ?? 0, page, limit }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content") {
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      // Converted packs post their whole body inline — a 228-question bank is
      // megabytes, far past readJson's 1MB cap. That threw an uncaught "too
      // large" that surfaced as a bare 500 ("Conversion failed: Internal
      // server error"). Read large and answer 413 when truly over budget.
      let body: any;
      try {
        body = await readJsonLarge(request);
      } catch (err: any) {
        if (err instanceof Error && /too large/i.test(err.message)) {
          return json({ error: "Request body exceeds the 30MB limit" }, 413, origin, log);
        }
        return json({ error: "Invalid JSON body" }, 400, origin, log);
      }
      if (!body.contentType || !["quiz","bank","flashcard","written","mixed","osce","library","video","exam"].includes(body.contentType)) return json({ error: "Invalid content type" }, 400, origin, log);
      const objectId = id();
      const r2Base = "content/" + body.contentType + "/" + objectId;
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 200) : null;
      const rawTarget = typeof body.targetPath === "string" ? body.targetPath.trim().replace(/^\/+|\/+$/g, "") : "";
      if (rawTarget.includes("..") || rawTarget.includes("\\")) return json({ error: "Invalid targetPath" }, 400, origin, log);
      const targetPathVal = rawTarget || null;
      // A pack created with no inline content needs a body the structured
      // editor can open - `{"title"}` alone landed in the "no structured form"
      // fallback instead of its engine's editor. Seed the shape each
      // structured editor expects; library/legacy stay JSON-generic.
      const SKELETONS: Record<string, unknown> = {
        quiz: { questions: [] },
        exam: { questions: [] },
        bank: { passages: [] },
        written: { prompts: [] },
        mixed: { questions: [], prompts: [] },
        flashcard: { cards: [] },
        osce: { stations: [] },
        video: { videos: [] },
      };
      const seedContent = body.content || JSON.stringify({ title: title || "Untitled", ...(SKELETONS[body.contentType] as Record<string, unknown> | undefined) }, null, 2);
      await r2Put(env, r2Draft(r2Base), seedContent);
      try {
        await env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, target_path, created_by, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)").bind(objectId, r2Base, body.contentType, title, body.language || "en", targetPathVal, session.user.id, now(), now(), cohortOf(env)).run();
      } catch {
        // Pre-migration DB without target_path column — fall back to the old shape.
        await env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)").bind(objectId, r2Base, body.contentType, title, body.language || "en", session.user.id, now(), now(), cohortOf(env)).run();
      }
      await auditLog(env, session.user.id, "create_content", objectId, { title, contentType: body.contentType, targetPath: targetPathVal }, log);
      return json({ id: objectId, r2KeyBase: r2Base, status: "draft" }, 201, origin, log);
    }
    /* ── Re-upload an offline-edited bundle (Content Studio Import) ──
     *
     * Body: { packs: [{ id?, publishedKey?, targetPath?, contentType?,
     * title?, language?, body, expectedUpdatedAt? }], validateFirst?,
     * dryRun? } — max 10 packs, ~12MB total.
     *
     * Each entry updates the pack matched by id (preferred) or publishedKey,
     * or creates a new draft when neither is given (contentType + title
     * required). Bodies are validated before any write; a stale
     * expectedUpdatedAt refuses that item instead of reverting newer work.
     * Drafts only — publishing stays an explicit separate step. dryRun
     * resolves + validates without writing, for the import preview.
     * One bad item fails inline without aborting the rest.
     */
    if (request.method === "POST" && path === "/v1/admin/content/import") {
      if (!isAdminOrContent(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      let payload: any;
      try {
        payload = await readJsonBody(request, 12_000_000);
      } catch (err: any) {
        if (err instanceof Error && /too large/i.test(err.message)) {
          return json({ error: "Request body exceeds the 12MB limit — import in smaller batches" }, 413, origin, log);
        }
        return json({ error: "Invalid JSON body" }, 400, origin, log);
      }
      const packs: unknown[] = Array.isArray(payload?.packs) ? payload.packs : [];
      if (!packs.length || packs.length > 10) return json({ error: "packs must be an array of 1-10 bundle entries" }, 400, origin, log);
      const validateFirst = payload?.validateFirst !== false;
      const dryRun = payload?.dryRun === true;
      const results: unknown[] = [];
      for (const p of packs) {
        const spec = (p ?? {}) as Record<string, unknown>;
        const ref = typeof spec.id === "string" ? spec.id : typeof spec.publishedKey === "string" ? spec.publishedKey : undefined;
        try {
          const text = typeof spec.body === "string" ? spec.body : "";
          if (!text || text.length > MAX_DRAFT_BODY_BYTES) throw new Error("body must be a non-empty string up to 2 MB");
          let obj: any = null;
          if (typeof spec.id === "string" && /^[0-9a-f-]{36}$/i.test(spec.id)) {
            obj = await env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(spec.id).first<any>();
            if (!obj) throw new Error("Content object not found");
          } else if (typeof spec.id === "string" && spec.id.trim()) {
            throw new Error(`Invalid object id "${spec.id}" — pass a full pack id, a publishedKey, or neither (to create)`);
          } else if (typeof spec.publishedKey === "string" && spec.publishedKey.trim()) {
            const key = spec.publishedKey.trim();
            if (!key.startsWith("content-files/")) throw new Error("publishedKey must start with 'content-files/'");
            obj = await env.DB.prepare("SELECT * FROM content_objects WHERE published_r2_key = ? AND cohort_id = ?").bind(key, cohortOf(env)).first<any>();
            if (!obj) throw new Error(`No pack publishes to "${key}" — pass its object id, or omit the key to create a new pack`);
          }
          if (obj && !isAdmin(session) && obj.created_by !== session.user.id) throw new Error("Forbidden");
          const contentType = obj ? obj.content_type : String(spec.contentType ?? "");
          if (!["quiz", "bank", "flashcard", "written", "mixed", "osce", "library", "video", "exam"].includes(contentType)) throw new Error("Invalid content type");
          let validationErrors: string[] = [];
          if (validateFirst && contentType !== "library") {
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch (e: any) {
              throw new Error(`Invalid JSON: ${e.message}`);
            }
            validationErrors = validateContent(contentType, parsed);
            if (validationErrors.length) throw new Error(`Validation failed: ${validationErrors.slice(0, 5).join("; ")}${validationErrors.length > 5 ? ` (+${validationErrors.length - 5} more)` : ""}`);
          }
          if (dryRun) {
            let previewFailedAssets: { path: string; error: string }[] = [];
            if (Array.isArray(spec.assets)) {
              for (const a of (spec.assets as unknown[]).slice(0, ROUNDTRIP_MAX_ASSETS)) {
                try {
                  assertImportAssetShape(a);
                } catch {
                  previewFailedAssets.push({ path: String((a as any)?.path ?? "?"), error: "Invalid asset entry" });
                }
              }
              if ((spec.assets as unknown[]).length > ROUNDTRIP_MAX_ASSETS) {
                previewFailedAssets.push({ path: `…${(spec.assets as unknown[]).length - ROUNDTRIP_MAX_ASSETS} more`, error: `At most ${ROUNDTRIP_MAX_ASSETS} assets per pack` });
              }
            }
            results.push({ ok: true, id: obj?.id ?? null, action: obj ? "updated" : "created", title: obj?.title ?? (typeof spec.title === "string" ? spec.title.trim().slice(0, 200) : "Untitled"), valid: validationErrors.length === 0, errors: validationErrors, ...(previewFailedAssets.length ? { failedAssets: previewFailedAssets } : {}) });
            continue;
          }
          const stamp = now();
          if (obj) {
            // A bundle carrying a different target would silently set up the
            // next publish to relocate the pack (the move trap). Re-path
            // explicitly instead — import never moves packs on its own.
            const wantTarget = typeof spec.targetPath === "string" ? spec.targetPath.trim().replace(/^\/+|\/+$/g, "").replace(/\.[a-z0-9]+$/i, "") : "";
            const haveTarget = typeof obj.target_path === "string" ? obj.target_path.trim().replace(/^\/+|\/+$/g, "").replace(/\.[a-z0-9]+$/i, "") : "";
            if (wantTarget && wantTarget !== haveTarget) {
              throw new Error(`Bundle target "${wantTarget}" differs from this pack's "${haveTarget || "(none)"}" — re-path the pack explicitly instead of smuggling a move through re-upload`);
            }
            const want = spec.expectedUpdatedAt;
            if (want !== undefined && want !== null && want !== "") {
              const num = Number(want);
              if (!Number.isFinite(num)) throw new Error("expectedUpdatedAt must be a number");
              let newTitle: string | null = null;
              try { const j = JSON.parse(text); if (typeof j.title === "string") newTitle = j.title.trim().slice(0, 200); } catch {}
              const swapped: any = await env.DB.prepare("UPDATE content_objects SET title = COALESCE(?, title), updated_at = ? WHERE id = ? AND updated_at = ?").bind(newTitle, stamp, obj.id, num).run();
              if (((swapped as any)?.meta?.changes ?? 0) === 0) {
                const fresh = await env.DB.prepare("SELECT updated_at FROM content_objects WHERE id = ?").bind(obj.id).first<any>();
                throw new Error(`This pack changed since you exported it (your token ${num}, current ${fresh?.updated_at ?? "unknown"}). Re-export and re-apply your edits instead of overwriting it.`);
              }
              // Gate first, body second: the conditional row update is the
              // atomic check, so the R2 write only happens on success.
              await r2Put(env, r2Draft(obj.r2_key_base), text);
            } else {
              // No token: write the body first so a failed R2 write leaves
              // the row untouched and a retry is clean (mirrors PUT /draft).
              await r2Put(env, r2Draft(obj.r2_key_base), text);
              let newTitle: string | null = null;
              try { const j = JSON.parse(text); if (typeof j.title === "string") newTitle = j.title.trim().slice(0, 200); } catch {}
              await env.DB.prepare("UPDATE content_objects SET title = COALESCE(?, title), updated_at = ? WHERE id = ?").bind(newTitle, stamp, obj.id).run();
            }
            const importAssets = await writeImportAssetsHttp(env, obj.r2_key_base, spec.assets);
            await auditLog(env, session.user.id, "import_content", obj.id, { action: "updated", title: obj.title, assetsUploaded: importAssets.uploaded, assetsFailed: importAssets.failed.length }, log);
            results.push({
              ok: true, id: obj.id, action: "updated", title: obj.title, updatedAt: stamp,
              ...(importAssets.uploaded || importAssets.failed.length ? { assetsUploaded: importAssets.uploaded, failedAssets: importAssets.failed } : {}),
            });
          } else {
            const title = typeof spec.title === "string" ? spec.title.trim().slice(0, 200) : "";
            if (!title) throw new Error("title required for newly created packs");
            const objectId = id();
            const r2Base = "content/" + contentType + "/" + objectId;
            const rawTarget = typeof spec.targetPath === "string" ? spec.targetPath.trim().replace(/^\/+|\/+$/g, "") : "";
            if (rawTarget.includes("..") || rawTarget.includes("\\")) throw new Error("Invalid targetPath");
            await r2Put(env, r2Draft(r2Base), text);
            const createdAssets = await writeImportAssetsHttp(env, r2Base, spec.assets);
            try {
              await env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, target_path, created_by, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)").bind(objectId, r2Base, contentType, title, spec.language === "ar" ? "ar" : "en", rawTarget || null, session.user.id, stamp, stamp, cohortOf(env)).run();
            } catch {
              await env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)").bind(objectId, r2Base, contentType, title, spec.language === "ar" ? "ar" : "en", session.user.id, stamp, stamp, cohortOf(env)).run();
            }
            await auditLog(env, session.user.id, "import_content", objectId, { action: "created", title, contentType, assetsUploaded: createdAssets.uploaded, assetsFailed: createdAssets.failed.length }, log);
            results.push({
              ok: true, id: objectId, action: "created", title, updatedAt: stamp,
              ...(createdAssets.uploaded || createdAssets.failed.length ? { assetsUploaded: createdAssets.uploaded, failedAssets: createdAssets.failed } : {}),
            });
          }
        } catch (e: any) {
          results.push({ ok: false, id: typeof ref === "string" ? ref : undefined, error: String(e?.message ?? e) });
        }
      }
      const succeeded = results.filter((r: any) => (r as any).ok !== false).length;
      return json({ total: results.length, succeeded, failed: results.length - succeeded, ...(dryRun ? { dryRun: true } : {}), results }, 200, origin, log);
    }

    /* ── Lookup content_object by student-facing R2 key (unified browser) ──
     *
     * Two ways a managed object can map to a content-files/.../...json key:
     *   1. The object's hybrid target path (computed at publish time via
     *      hybridPublish()) matches the requested key exactly.
     *   2. The object's id appears as the basename of the R2 key (fallback
     *      used when no explicit targetPath was supplied at publish time).
     *
     * Returns 200 + object row, or 404 if no managed object claims the key.
     */
    if (request.method === "GET" && path === "/v1/admin/content/by-r2-key") {
      if (!isAdminOrContent(session)) return json({ error: "Forbidden" }, 403, origin, log);
      const key = (url.searchParams.get("key") || "").trim();
      if (!key || !key.startsWith("content-files/")) return json({ error: "key must start with content-files/" }, 400, origin, log);
      if (key.includes("..") || key.includes("\\")) return json({ error: "Invalid key" }, 400, origin, log);
      const rel = key.slice("content-files/".length);
      const slash = rel.indexOf("/");
      if (slash <= 0) return json({ found: false }, 200, origin, log);
      const category = rel.slice(0, slash);
      const fileSegment = rel.slice(slash + 1);

      // Fast path: an object that published to this exact key (covers custom
      // targetPath publishes that the basename reconstruction below misses).
      try {
        const byPublished = await env.DB.prepare("SELECT co.*, u.username as creator_username FROM content_objects co JOIN users u ON u.id = co.created_by WHERE co.published_r2_key = ? AND co.cohort_id = ?").bind(key, cohortOf(env)).first<any>();
        if (byPublished) return json({ found: true, object: byPublished }, 200, origin, log);
      } catch {}

      // Pull all candidate objects whose content_type maps to this category.
      // Cheap query — content_objects is small.
      const typeForCat = CATEGORY_TYPE_TO_TYPE[category];
      if (!typeForCat) return json({ found: false }, 200, origin, log);
      const rows = await env.DB.prepare(
        "SELECT co.*, u.username as creator_username FROM content_objects co JOIN users u ON u.id = co.created_by WHERE co.content_type IN (" + typeForCat.map(() => "?").join(",") + ")"
      ).bind(...typeForCat).all<any>();
      for (const obj of rows.results || []) {
        // Reconstruct the hybrid target path that hybridPublish() would
        // have written for this object — same logic as in hybridPublish().
        const tail = (obj.r2_key_base || "").split("/").pop();
        if (!tail) continue;
        const expected = obj.content_type === "library" ? `${tail}.md` : `${tail}.json`;
        if (fileSegment === expected) {
          return json({ found: true, object: obj }, 200, origin, log);
        }
      }
      return json({ found: false }, 200, origin, log);
    }

    /* ── Adopt a loose R2 file as a managed content_object ──
     *
     * Body: { key: "content-files/<category>/<path>", contentType?, title?, language? }
     *  - contentType is inferred from the file extension / category if absent.
     *  - title defaults to the filename without extension.
     *  - language defaults to "en".
     *
     * Steps:
     *   1. Fetch the raw body from the loose key (must exist).
     *   2. Infer contentType from path + category.
     *   3. Create a new content_objects row (status=draft).
     *   4. Copy the body into content/<type>/<uuid>/draft.json.
     *   5. Copy the pack's `images/` and `media/` folders into
     *      content/<type>/<uuid>/, so the object owns its own assets — the
     *      admin preview and every later publish read them from there.
     *   6. Leave the original content-files/.../key as-is — it remains the
     *      student-facing copy. The admin can publish the draft (which will
     *      overwrite the student copy via hybridPublish) when ready.
     *
     * If a managed object already exists for this key, return its id without
     * making a new one (idempotent).
     */
    if (request.method === "POST" && path === "/v1/admin/content/adopt") {
      if (!isAdminOrContent(session)) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const key = typeof body.key === "string" ? body.key.trim() : "";
      if (!key || !key.startsWith("content-files/")) return json({ error: "key must start with content-files/" }, 400, origin, log);
      if (key.includes("..") || key.includes("\\")) return json({ error: "Invalid key" }, 400, origin, log);
      // Pull the raw body
      const raw = await env.CONTENT.get(key);
      if (!raw) return json({ error: "R2 key not found" }, 404, origin, log);
      const text = await raw.text();

      // Idempotency: if there's already a managed object that maps to this
      // key, return it. Two paths — the exact published_r2_key (covers
      // custom targetPath publishes) and the default basename match.
      const rel = key.slice("content-files/".length);
      const slash = rel.indexOf("/");
      if (slash <= 0) return json({ error: "Invalid key shape" }, 400, origin, log);
      const category = rel.slice(0, slash);
      const fileSegment = rel.slice(slash + 1);
      const tail = fileSegment.split("/").pop() ?? fileSegment;
      const idBase = tail.replace(/\.[^.]+$/, "");
      const expectedKeyFor = (ct: string, oid: string) => ct === "library" ? `${oid}.md` : `${oid}.json`;
      // Idempotency check 1 — an object previously adopted from this exact
      // key (origin_r2_key). Without this, re-adopting an adopted draft
      // created another content_object every time: drafts have
      // published_r2_key = NULL and never match the basename shape below.
      try {
        const byOrigin = await env.DB.prepare("SELECT * FROM content_objects WHERE origin_r2_key = ?").bind(key).first<any>();
        if (byOrigin) {
          return json({ id: byOrigin.id, r2KeyBase: byOrigin.r2_key_base, status: byOrigin.status, adopted: false, alreadyExisted: true }, 200, origin, log);
        }
      } catch {}
      // Idempotency check 2 — an object that published to this exact key.
      try {
        const byPublished = await env.DB.prepare("SELECT * FROM content_objects WHERE published_r2_key = ? AND cohort_id = ?").bind(key, cohortOf(env)).first<any>();
        if (byPublished) {
          return json({ id: byPublished.id, r2KeyBase: byPublished.r2_key_base, status: byPublished.status, adopted: false, alreadyExisted: true }, 200, origin, log);
        }
      } catch {}
      const candidateTypes = CATEGORY_TYPE_TO_TYPE[category] || [];
      for (const ct of candidateTypes) {
        const row = await env.DB.prepare("SELECT * FROM content_objects WHERE content_type = ? AND r2_key_base LIKE ?").bind(ct, `content/${ct}/%`).all<any>();
        for (const obj of row.results || []) {
          if (fileSegment === expectedKeyFor(obj.content_type, obj.id)) {
            return json({ id: obj.id, r2KeyBase: obj.r2_key_base, status: obj.status, adopted: false, alreadyExisted: true }, 200, origin, log);
          }
        }
      }

      // Infer content_type. Priority: explicit body.contentType → by extension → by category.
      let contentType: string | undefined = typeof body.contentType === "string" ? body.contentType : undefined;
      if (!contentType) {
        if (fileSegment.endsWith(".md") || fileSegment.endsWith(".html") || fileSegment.endsWith(".pdf") || fileSegment.endsWith(".epub")) contentType = "library";
        else if (fileSegment.endsWith(".json")) {
          // sniff the JSON body for shape hints
          try {
            const j = JSON.parse(text);
            const jHasMcq = (Array.isArray(j.questions) && j.questions.length > 0) ||
              (Array.isArray(j.passages) && j.passages.length > 0);
            const jHasWritten = Array.isArray(j.prompts) && j.prompts.length > 0;
            if (typeof j.type === "string" && j.type.trim()) contentType = j.type.trim();
            else if (jHasMcq && jHasWritten) contentType = "mixed";
            else if (Array.isArray(j.questions)) contentType = "quiz";
            else if (Array.isArray(j.passages)) contentType = "bank";
            else if (Array.isArray(j.prompts)) contentType = "written";
            else if (Array.isArray(j.cards) || Array.isArray(j.decks) || Array.isArray(j.subdecks)) contentType = "flashcard";
            else if (Array.isArray(j.stations)) contentType = "osce";
            else if (Array.isArray(j.videos)) contentType = "video";
          } catch {}
        }
      }
      if (!contentType) {
        // fall back to category → type
        const byCat = CATEGORY_TO_DEFAULT_TYPE[category];
        contentType = byCat;
      }
      if (!contentType || !["quiz","bank","flashcard","written","mixed","osce","library","video","exam"].includes(contentType)) {
        return json({ error: "Could not infer contentType; pass it explicitly" }, 400, origin, log);
      }

      const objectId = id();
      const r2Base = "content/" + contentType + "/" + objectId;
      const title = (typeof body.title === "string" ? body.title.trim() : "") || idBase.replace(/[-_]+/g, " ").replace(/\b\w/g, (c: string) => c.toUpperCase());
      const language = (typeof body.language === "string" ? body.language.trim() : "") || "en";
      await r2Put(env, r2Draft(r2Base), text);
      // Copy the pack's asset folders alongside the body, so the managed object
      // owns its images and audio instead of borrowing the raw tree's.
      //
      // This is not a nicety. An object with no assets of its own has no way to
      // show a picture of itself: the admin editor reads a card's image through
      // `<r2_key_base>/images/<name>` and got nothing, so every image in an
      // adopted pack rendered broken in the editor while the identical image
      // loaded fine for a student reading the still-published copy. Worse, it
      // publishes a pack with NO images — hybridPublish copies assets out of
      // this same folder, so re-publishing an adopted pack to a different target
      // path dropped every image in it. Both failures were masked only by the
      // raw tree happening to still hold them at the same location.
      const originFolder = key.slice(0, key.lastIndexOf("/") + 1);
      let adoptedAssetKeys: string[] = [];
      let adoptAssetsTruncated = false;
      const adoptLedger: OpLedger = ledgerFrom(env);
      try {
        const copied = await copyPackAssets(env, originFolder, `${r2Base}/`, PACK_ASSET_FOLDERS, adoptLedger);
        adoptedAssetKeys = copied.written;
        if (copied.truncated) {
          console.warn("adopt asset copy truncated (invocation budget)", key);
          adoptAssetsTruncated = true;
        }
        if (copied.failed.length) {
          console.error("adopt asset copy incomplete:", key, copied.failed.slice(0, 10));
          adoptAssetsTruncated = true;
        }
      } catch (e) {
        // Best-effort, like the publish-side copy: a missing image must not
        // fail the adoption itself.
        console.error("adopt asset copy failed:", e);
      }
      await env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, origin_r2_key, cohort_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)").bind(objectId, r2Base, contentType, title.slice(0, 200), language, session.user.id, now(), now(), key, cohortOf(env)).run();
      await auditLog(env, session.user.id, "adopt_content", objectId, { key, contentType, title, assets: adoptedAssetKeys.length, assetsTruncated: adoptAssetsTruncated }, log);
      return json({ id: objectId, r2KeyBase: r2Base, status: "draft", adopted: true, alreadyExisted: false, assets: adoptedAssetKeys.length, assetsTruncated: adoptAssetsTruncated }, 201, origin, log);
    }

    const cim = path.match(/^\/v1\/admin\/content\/([^/]+)(\/(.+))?$/);
    if (cim) {
      const objectId = cim[1]; const action = cim[3] || null;
      if (["pending","upload-file","r2-keys","r2-key","r2-content","r2-rename","r2-rename-prefix","r2-delete-prefix","r2-folder","regenerate-manifest","validate","by-r2-key","adopt","publish-staged","discard-staged","backfill","import"].includes(objectId)) return json({ error: "Not found" }, 404, origin, log);
      const obj = await env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(objectId).first<any>();
      if (!obj) return json({ error: "Content not found" }, 404, origin, log);
      // Ownership gates the READ side too. A content admin may work on his own
      // objects and any admin may open anything, but a pack he did not create
      // is not his to read — an exam pack's draft carries the answer key, and
      // the publish path refuses exams precisely so that key never leaves the
      // staff who own them. Mutating branches below keep their own checks.
      const canReadObject = isAdmin(session) || obj.created_by === session.user.id;
      const denyUnreadable = () => json({ error: "Forbidden" }, 403, origin, log);

      if (request.method === "PUT" && action === "asset") {
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        if (!isAdmin(session) && obj.created_by !== session.user.id) return json({ error: "Forbidden" }, 403, origin, log);
        let rel = (url.searchParams.get("path") || "").trim().replace(/^\/+|\/+$/g, "");
        if (!rel || rel.includes("..") || rel.includes("\\")) return json({ error: "Invalid path" }, 400, origin, log);
        if (!rel.includes("/")) {
          rel = `images/${rel}`;
        }
        const r2Key = `${obj.r2_key_base}/${rel}`;
        let contentType = request.headers.get("content-type") || guessImageContentType(rel);

        let payload: any;
        if (contentType.includes("application/json")) {
          const body = await readJsonLarge(request);
          const raw = typeof body.body === "string" ? body.body : "";
          if (raw.startsWith("data:")) {
            const b64 = (raw.split(",")[1] ?? "").replace(/\s+/g, "");
            const binary = atob(b64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            payload = bytes;
            contentType = raw.slice(5, raw.indexOf(";")) || guessImageContentType(rel);
          } else {
            payload = raw;
          }
        } else {
          payload = request.body || (await request.arrayBuffer());
        }

        await env.CONTENT.put(r2Key, payload, { httpMetadata: { contentType } });
        await env.DB.prepare("UPDATE content_objects SET updated_at = ? WHERE id = ?").bind(now(), objectId).run();
        await auditLog(env, session.user.id, "upload_asset", objectId, { key: r2Key, relPath: rel }, log);
        return json({ ok: true, key: r2Key, relPath: rel }, 200, origin, log);
      }
      if (request.method === "GET" && action === "asset") {
        if (!canReadObject) return denyUnreadable();
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        let rel = (url.searchParams.get("path") || "").trim().replace(/^\/+|\/+$/g, "");
        if (!rel || rel.includes("..") || rel.includes("\\")) return json({ error: "Invalid path" }, 400, origin, log);
        if (!rel.includes("/")) {
          rel = `images/${rel}`;
        }
        const r2Key = `${obj.r2_key_base}/${rel}`;
        let asset = await env.CONTENT.get(r2Key);
        if (!asset) {
          // An object does not always own its assets, and "no image" is the
          // wrong answer when the file demonstrably exists — the student is
          // being served that very image right now. Three places, in order of
          // how authoritative they are for the object being edited:
          //
          //   1. its own base        — uploaded or adopted with its assets
          //   2. the pack it was adopted from (origin_r2_key) — set only by adopt
          //   3. where it publishes  (published_r2_key) — set for every PUBLISHED
          //      object, and the one that matters: a bulk import can create and
          //      publish 80 objects straight over pre-existing raw packs, and
          //      those have no origin at all while their images sit in the
          //      published tree beside them. Measured 2026-10-01 on osler-mu61:
          //      80/80 flashcard objects had origin_r2_key = NULL and empty
          //      <r2_key_base>/images/, so only this step resolves them.
          const folders = [obj.origin_r2_key, obj.published_r2_key]
            .filter((k): k is string => typeof k === "string" && k.length > 0)
            .map((k) => k.replace(/[^/]*$/, ""));
          for (const folder of folders) {
            if (!folder) continue;
            asset = await env.CONTENT.get(`${folder}${rel}`);
            if (asset) break;
          }
        }
        if (!asset) return json({ error: "Asset not found" }, 404, origin, log);
        const buf = await asset.arrayBuffer();
        // Executable content types must download, never render inline —
        // mirrors the public /v1/content/ endpoint's force-download rule.
        const assetExt = rel.split(".").pop()?.toLowerCase() ?? "";
        const assetForceDownload = ["html", "htm", "svg", "js", "mjs", "xml", "xhtml"].includes(assetExt);
        return new Response(buf, {
          status: 200,
          headers: {
            "content-type": asset.httpMetadata?.contentType ?? guessImageContentType(rel),
            "cache-control": "no-cache",
            ...(assetForceDownload ? { "content-disposition": `attachment; filename="${rel.split("/").pop()?.replace(/[^\w.-]/g, "_") || "download"}"` } : {}),
            ...cors(origin),
            ...SECURITY_HEADERS,
          } as any,
        });
      }

      if (request.method === "PATCH" && action === "schedule") {
        if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
        const body = await readJson(request);
        const updates: string[] = []; const sp: any[] = [];
        if (body.publishAt !== undefined) { updates.push("scheduled_publish_at = ?"); sp.push(body.publishAt === null ? null : Number(body.publishAt)); }
        if (body.unpublishAt !== undefined) { updates.push("scheduled_unpublish_at = ?"); sp.push(body.unpublishAt === null ? null : Number(body.unpublishAt)); }
        if (!updates.length) return json({ error: "Provide publishAt and/or unpublishAt" }, 400, origin, log);
        updates.push("updated_at = ?"); sp.push(now(), objectId);
        await env.DB.prepare("UPDATE content_objects SET " + updates.join(", ") + " WHERE id = ?").bind(...sp).run();
        await auditLog(env, session.user.id, "schedule_content", objectId, { title: obj.title, publishAt: body.publishAt ?? null, unpublishAt: body.unpublishAt ?? null }, log);
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "GET" && !action) {
        if (!canReadObject) return denyUnreadable();
        // Artifact editors only need row metadata; avoid reading and
        // serializing a potentially multi-megabyte EPUB/PDF body to the UI.
        const artifactKey = obj.published_r2_key || obj.target_path || "";
        if (
          url.searchParams.get("skipBinaryArtifactBody") === "1" &&
          obj.content_type === "library" &&
          /\.(?:pdf|epub)$/i.test(artifactKey)
        ) {
          return json({ ...obj, body: null }, 200, origin, log);
        }
        // ?slot=draft|pending|published reads one slot explicitly (the bundle
        // export wants the editable draft even for published packs). Default
        // keeps the status-driven slot.
        const slot = url.searchParams.get("slot");
        const bodyKey = slot === "draft" ? r2Draft(obj.r2_key_base)
          : slot === "pending" ? r2Pending(obj.r2_key_base)
          : slot === "published" ? r2Published(obj.r2_key_base)
          : obj.status === "published"
          ? r2Published(obj.r2_key_base)
          : obj.status === "pending"
            ? r2Pending(obj.r2_key_base)
            : r2Draft(obj.r2_key_base);
        return json({ ...obj, body: await r2Get(env, bodyKey) ?? null }, 200, origin, log);
      }
      if (request.method === "GET" && action === "diff") {
        if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
        const [pending, published] = await Promise.all([r2Get(env, r2Pending(obj.r2_key_base)), r2Get(env, r2Published(obj.r2_key_base))]);
        return json({ pending: pending ?? null, published: published ?? null }, 200, origin, log);
      }
      if (request.method === "PUT" && action === "draft") {
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        if (!isAdmin(session) && obj.created_by !== session.user.id) return json({ error: "Forbidden" }, 403, origin, log);
        const body = await request.text();
        // Draft saves carry the whole pack inline — same 30MB budget as
        // create/validate, with a message that says what actually happened
        // (the old 1MB cap reported "Invalid body" for a perfectly valid one).
        if (!body) return json({ error: "Draft body is empty" }, 400, origin, log);
        if (body.length > 30_000_000) return json({ error: "Draft body exceeds the 30MB limit" }, 413, origin, log);
        // Optimistic concurrency: a save based on a stale load (another tab,
        // another admin, or an agent that read the pack a while ago) would
        // silently revert newer work — autosave makes this a certainty, not a
        // race. When the editor sends the updated_at it loaded, the write only
        // lands if nothing changed since. Absent token = legacy behavior.
        const expected = url.searchParams.get("expectedUpdatedAt");
        const stamp = now();
        if (expected !== null && expected !== "") {
          const want = Number(expected);
          if (!Number.isFinite(want)) return json({ error: "expectedUpdatedAt must be a number" }, 400, origin, log);
          const swapped = await env.DB.prepare("UPDATE content_objects SET title = COALESCE(?, title), updated_at = ? WHERE id = ? AND updated_at = ?")
            .bind((() => { try { const j = JSON.parse(body); return typeof j.title === "string" ? j.title.trim().slice(0, 200) : null; } catch { return null; } })(), stamp, objectId, want).run();
          if ((swapped.meta?.changes ?? 0) === 0) {
            const fresh = await env.DB.prepare("SELECT updated_at FROM content_objects WHERE id = ?").bind(objectId).first<any>();
            return json({ error: "This pack changed since you opened it — reload the latest version and re-apply your edits instead of overwriting it.", currentUpdatedAt: fresh?.updated_at ?? null }, 409, origin, log);
          }
          await r2Put(env, r2Draft(obj.r2_key_base), body);
          return json({ ok: true, updatedAt: stamp }, 200, origin, log);
        }
        await r2Put(env, r2Draft(obj.r2_key_base), body);
        let newTitle: string | null = null;
        try { const j = JSON.parse(body); if (typeof j.title === "string") newTitle = j.title.trim().slice(0, 200); } catch {}
        await env.DB.prepare("UPDATE content_objects SET title = COALESCE(?, title), updated_at = ? WHERE id = ?").bind(newTitle, stamp, objectId).run();
        return json({ ok: true, updatedAt: stamp }, 200, origin, log);
      }
      if (request.method === "POST" && action === "sync-from-live") {
        // Heal a draft that fell behind its own student file (hotfix written
        // outside the draft flow, then a publish refused by the divergence
        // guard). Copies the live bytes students see into the draft slot —
        // never the reverse — so this can only rescue content, never delete
        // it. Discards any unsaved draft edits by design; the 409 dialog
        // names that before calling.
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        if (!isAdmin(session) && obj.created_by !== session.user.id) return json({ error: "Forbidden" }, 403, origin, log);
        let expected: unknown;
        try { const b: any = await request.clone().json(); expected = b?.expectedUpdatedAt; } catch { expected = undefined; }
        try {
          const res = await syncDraftFromLive(
            {
              r2Get: (key) => r2Get(env, key),
              r2Put: (key, text) => r2Put(env, key, text),
              db: env.DB,
              draftKey: (base) => r2Draft(base),
            },
            obj,
            expected,
          );
          await auditLog(env, session.user.id, "sync_draft_from_live", objectId, { title: obj.title, bytes: res.bytes }, log);
          return json({ ok: true, updatedAt: res.updatedAt, bytes: res.bytes }, 200, origin, log);
        } catch (e: any) {
          const msg = String(e?.message ?? "Sync failed");
          if (msg.startsWith("SYNC_NO_KEY")) return json({ error: "This pack was never published, so there is no live file to load — edit the draft instead" }, 400, origin, log);
          if (msg.startsWith("SYNC_NO_LIVE")) return json({ error: "The live student file is missing — it may have been deleted outside the app" }, 404, origin, log);
          if (msg.startsWith("SYNC_STALE")) {
            const fresh = await env.DB.prepare("SELECT updated_at FROM content_objects WHERE id = ?").bind(objectId).first<any>();
            return json({ error: "This pack changed since you opened it — reload and retry instead of overwriting it.", currentUpdatedAt: fresh?.updated_at ?? null }, 409, origin, log);
          }
          throw e;
        }
      }
      if (request.method === "POST" && action === "submit") {
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        if (!isAdmin(session) && obj.created_by !== session.user.id) return json({ error: "Forbidden" }, 403, origin, log);
        if (obj.status === "published") return json({ error: "Published objects cannot be submitted — unpublish to draft first" }, 400, origin, log);
        const draft = await r2Get(env, r2Draft(obj.r2_key_base));
        if (!draft) return json({ error: "Draft is empty" }, 400, origin, log);
        await r2Put(env, r2Pending(obj.r2_key_base), draft);
        const submitStamp = now();
        await env.DB.prepare("UPDATE content_objects SET status = 'pending', submitted_at = ?, reviewed_by = NULL, reviewed_at = NULL, rejection_reason = NULL, updated_at = ? WHERE id = ?").bind(submitStamp, submitStamp, objectId).run();
        await auditLog(env, session.user.id, "submit_content", objectId, { title: obj.title }, log);
        return json({ ok: true, status: "pending", updatedAt: submitStamp }, 200, origin, log);
      }
      if (request.method === "POST" && action === "reject") {
        if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
        const body = await readJson(request);
        const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 1000) : "";
        await env.DB.prepare("UPDATE content_objects SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, rejection_reason = ?, updated_at = ? WHERE id = ?").bind(session.user.id, now(), reason || null, now(), objectId).run();
        await auditLog(env, session.user.id, "reject", objectId, { title: obj.title, reason }, log);
        return json({ ok: true, status: "rejected" }, 200, origin, log);
      }
      if (request.method === "POST" && action === "publish") {
        if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
        // Exam packs carry the answer key and are served to students ONLY
        // through the sanitized /v1/exams endpoints. Publishing one to
        // content-files/ would leak `correct` + explanations to anyone.
        if (obj.content_type === "exam") return json({ error: "Exam packs are never published directly — students get them through the Exams panel with the answer key stripped. Convert the exam to a quiz/bank first (Admin → Exams → Convert)." }, 400, origin, log);
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const draft = await r2Get(env, r2Draft(obj.r2_key_base));
        if (!draft) return json({ error: "Draft is empty" }, 400, origin, log);
        let targetPath: string | null = null; let doHybrid = true; let allowMove = false; let force = false; let silent = false;
        try { const b: any = await request.clone().json(); if (typeof b.targetPath === "string") targetPath = b.targetPath.trim().replace(/^\/+|\/+$/g, ""); if (targetPath && (targetPath.includes("..") || targetPath.includes("\\"))) return json({ error: "Invalid targetPath" }, 400, origin, log); if (b.hybrid === false) doHybrid = false; if (b.allowMove === true) allowMove = true; if (b.force === true) force = true; if (b.silent === true) silent = true; } catch {}
        if (targetPath) { try { await env.DB.prepare("UPDATE content_objects SET target_path = ? WHERE id = ?").bind(targetPath, objectId).run(); (obj as any).target_path = targetPath; } catch {} }
        let pub = { hybridKeys: [] as string[], moved: false, previousKey: obj.published_r2_key ?? null, publishedKey: obj.published_r2_key ?? "" };
        if (doHybrid) {
          try {
            pub = await hybridPublish(env, obj, draft, targetPath, { allowMove, force, silent });
          } catch (e: any) {
            const msg = String(e?.message ?? "Publish failed");
            if (msg.startsWith("Refusing to ")) return json({ error: msg }, 409, origin, log);
            throw e;
          }
          // Mirror the draft into the published slot only now that the
          // student file landed — see publishContentObject.
          await r2Put(env, r2Published(obj.r2_key_base), draft);
        }
        const hybridKeys = pub.hybridKeys;
        if (!doHybrid) {
          // Publishing without a student-facing copy — drop any stale key
          // from a previous hybrid publish.
          try { await env.DB.prepare("UPDATE content_objects SET published_r2_key = NULL WHERE id = ?").bind(objectId).run(); } catch {}
        }
        const publishStamp = now();
        await env.DB.prepare("UPDATE content_objects SET status = 'published', reviewed_by = ?, reviewed_at = ?, rejection_reason = NULL, updated_at = ? WHERE id = ?").bind(session.user.id, publishStamp, publishStamp, objectId).run();
        const assetReport = lastAssetCopyReports.get(objectId);
        const assetsTruncated = assetReport?.truncated === true;
        const assetsFailed = assetReport?.failed.length ?? 0;
        const assetsSkipped = assetReport?.skipped.length ?? 0;
        await auditLog(env, session.user.id, "publish_direct", objectId, { title: obj.title, hybridKeys, moved: pub.moved, previousKey: pub.previousKey, assetsTruncated, assetsFailed, assetsSkipped, silent }, log);
        return json({ ok: true, status: "published", hybridKeys, moved: pub.moved, previousKey: pub.previousKey, publishedKey: pub.publishedKey, assetsTruncated, assetsFailed, assetsSkipped, updatedAt: publishStamp }, 200, origin, log);
      }
      if (request.method === "POST" && action === "approve") {
        if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
        // Same answer-key guard as direct publish — see the publish branch.
        if (obj.content_type === "exam") return json({ error: "Exam packs are served through the Exams panel, not the public content routes. Convert the exam to a quiz/bank first." }, 400, origin, log);
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const pending = await r2Get(env, r2Pending(obj.r2_key_base));
        if (!pending) return json({ error: "No pending snapshot found" }, 400, origin, log);
        let targetPath: string | null = null; let allowMove = false; let force = false; let silent = false;
        try { const b: any = await request.clone().json(); if (typeof b.targetPath === "string") targetPath = b.targetPath.trim().replace(/^\/+|\/+$/g, ""); if (targetPath && (targetPath.includes("..") || targetPath.includes("\\"))) return json({ error: "Invalid targetPath" }, 400, origin, log); if (b.allowMove === true) allowMove = true; if (b.force === true) force = true; if (b.silent === true) silent = true; } catch {}
        if (targetPath) { try { await env.DB.prepare("UPDATE content_objects SET target_path = ? WHERE id = ?").bind(targetPath, objectId).run(); (obj as any).target_path = targetPath; } catch {} }
        let hybridKeys: string[] = []; let moved = false; let previousKey: string | null = obj.published_r2_key ?? null; let publishedKey = obj.published_r2_key ?? "";
        try {
          const pub = await hybridPublish(env, obj, pending, targetPath, { allowMove, force, silent });
          hybridKeys = pub.hybridKeys; moved = pub.moved; previousKey = pub.previousKey; publishedKey = pub.publishedKey;
        } catch (e: any) {
          const msg = String(e?.message ?? "Approve failed");
          if (msg.startsWith("Refusing to ")) return json({ error: msg }, 409, origin, log);
          throw e;
        }
        // Mirror into the published slot only now that the student file
        // landed — see publishContentObject.
        await r2Put(env, r2Published(obj.r2_key_base), pending);
        await env.DB.prepare("UPDATE content_objects SET status = 'published', reviewed_by = ?, reviewed_at = ?, rejection_reason = NULL, updated_at = ? WHERE id = ?").bind(session.user.id, now(), now(), objectId).run();
        const assetReport = lastAssetCopyReports.get(objectId);
        const assetsTruncated = assetReport?.truncated === true;
        const assetsFailed = assetReport?.failed.length ?? 0;
        const assetsSkipped = assetReport?.skipped.length ?? 0;
        await auditLog(env, session.user.id, "approve", objectId, { title: obj.title, hybridKeys, moved, previousKey, assetsTruncated, assetsFailed, assetsSkipped, silent }, log);
        return json({ ok: true, status: "published", hybridKeys, moved, previousKey, publishedKey, assetsTruncated, assetsFailed, assetsSkipped }, 200, origin, log);
      }
      if (request.method === "POST" && action === "validate") {
        // Validation reads the draft and returns what is wrong with it, which is
        // a read of the author's content by another name: without this gate a
        // content_admin could make the worker parse any draft in the instance
        // and hand back its validation errors. Same owner-or-admin gate as the
        // body GET above.
        if (!canReadObject) return denyUnreadable();
        // Library content is markdown/html/pdf — not JSON-parseable, and
        // validating it reported every article as invalid.
        if (obj.content_type === "library") return json({ errors: [] }, 200, origin, log);
        let body: string | null = null;
        try { const parsed: any = await request.clone().json(); if (typeof parsed.body === "string") body = parsed.body; } catch {}
        if (body == null) body = await r2Get(env, r2Draft(obj.r2_key_base));
        if (body == null) return json({ errors: ["Draft is empty"] }, 200, origin, log);
        let parsed: any;
        try { parsed = JSON.parse(body); } catch (e: any) { return json({ errors: ["Invalid JSON: " + e.message] }, 200, origin, log); }
        return json({ errors: validateContent(obj.content_type, parsed) }, 200, origin, log);
      }
      if (request.method === "POST" && action === "unpublish") {
        if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
        // Drop the student-facing hybrid copy too — flipping status alone
        // left content-files/<cat>/<path> live and students kept serving it.
        const staleKey = obj.published_r2_key;
        if (staleKey && env.CONTENT) {
          try { await env.CONTENT.delete(staleKey); } catch (e) { console.error("unpublish r2 cleanup failed:", e); }
        }
        // published_body_sha1 may not exist on a not-yet-migrated DB — fall
        // back to the pre-migration column set rather than failing the
        // unpublish itself.
        try {
          await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, published_body_sha1 = NULL, updated_at = ? WHERE id = ?").bind(now(), objectId).run();
        } catch {
          await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = ? WHERE id = ?").bind(now(), objectId).run();
        }
        if (staleKey && staleKey.startsWith("content-files/")) {
          const rel = staleKey.slice("content-files/".length);
          const cat = rel.split("/")[0];
          if (cat && cat in CATEGORY_TYPE_MAP) {
            try { await updateManifestIncremental(env, cat, [rel]); } catch (e) { try { await regenerateManifestForCategory(env, cat); } catch {} }
          }
        }
        await auditLog(env, session.user.id, "unpublish", objectId, { title: obj.title }, log);
        return json({ ok: true, status: "draft" }, 200, origin, log);
      }
      if (request.method === "DELETE" && !action) {
        if (!isAdmin(session) && (obj.created_by !== session.user.id || obj.status === "published")) return json({ error: "Forbidden" }, 403, origin, log);
        // Snapshot before deletion — needed for the manifest rebuild below.
        const pubKey = obj.published_r2_key;
        if (obj.r2_key_base) await deleteManagedBase(env, obj.r2_key_base);
        // Remove the student-facing hybrid copy so a deleted object stops
        // being served from content-files/.
        if (pubKey && env.CONTENT) {
          try { await env.CONTENT.delete(pubKey); } catch (e) { console.error("delete r2 cleanup failed:", e); }
        }
        await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(objectId).run();
        if (pubKey && pubKey.startsWith("content-files/")) {
          const rel = pubKey.slice("content-files/".length);
          const cat = rel.split("/")[0];
          if (cat && cat in CATEGORY_TYPE_MAP) {
            try { await updateManifestIncremental(env, cat, [rel]); } catch (e) { try { await regenerateManifestForCategory(env, cat); } catch {} }
          }
        }
        await auditLog(env, session.user.id, "delete_content", objectId, { title: obj.title }, log);
        return json({ ok: true }, 200, origin, log);
      }
    }
    return json({ error: "Not found" }, 404, origin, log);
  }

  /* ── Webhooks ── */
  if (path === "/v1/admin/webhooks") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (request.method === "GET") {
      // `secret` is the HMAC key behind every outbound webhook signature. The
      // caller supplies it at creation and never needs to read it back, so it
      // must not ride a list response: one XSS, one leaked bearer or one admin
      // screen-share would hand out the instance's signing key. Enumerate the
      // columns instead of SELECT *.
      const rows = await env.DB.prepare("SELECT id, url, events, enabled, created_by, created_at FROM webhooks ORDER BY created_at DESC").all();
      return json({ webhooks: rows.results || [] }, 200, origin, log);
    }
    if (request.method === "POST") {
      const body = await readJson(request);
      const val = validate(body, [{ field: "url", type: "string", required: true, min: 1, max: 2048 }, { field: "events", type: "string", required: true, min: 2 }, { field: "secret", type: "string", min: 1, max: 512 }]);
      if (!val.valid) return json({ error: val.errors.join("; ") }, 400, origin, log);
      const webhookCheck = validWebhookUrl(body.url);
      if (!webhookCheck.ok) return json({ error: webhookCheck.reason }, 400, origin, log);
      let eventsList: unknown;
      try { eventsList = JSON.parse(body.events); } catch { return json({ error: "events must be a JSON array string" }, 400, origin, log); }
      if (!Array.isArray(eventsList) || !eventsList.every((e) => typeof e === "string")) {
        return json({ error: "events must be a JSON array of event names" }, 400, origin, log);
      }
      await env.DB.prepare("INSERT INTO webhooks (id, url, events, secret, enabled, created_by, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)").bind(id(), body.url, body.events, body.secret || null, session.user.id, now()).run();
      await auditLog(env, session.user.id, "create_webhook", null, { url: body.url, events: body.events }, log);
      return json({ ok: true }, 201, origin, log);
    }
  }
  const wdm = path.match(/^\/v1\/admin\/webhooks\/([^/]+)$/);
  if (wdm && request.method === "DELETE") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const hook = await env.DB.prepare("SELECT * FROM webhooks WHERE id = ?").bind(wdm[1]).first<any>();
    if (!hook) return json({ error: "Webhook not found" }, 404, origin, log);
    await env.DB.prepare("DELETE FROM webhooks WHERE id = ?").bind(wdm[1]).run();
    await auditLog(env, session.user.id, "delete_webhook", wdm[1], { url: hook.url }, log);
    return json({ ok: true }, 200, origin, log);
  }

  /* ── API tokens (MCP access) — users manage their own tokens only.
   * Tokens authenticate AI agents against POST /v1/mcp and are capped at the
   * content-authoring surface regardless of the owner's role. The plaintext
   * is returned exactly once, at creation; only a hash is stored. ── */
  if (path === "/v1/admin/tokens") {
    if (request.method === "GET") return json({ items: await listApiTokens(env, session.user.id) }, 200, origin, log);
    if (request.method === "POST") {
      const body = await readJson(request);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 80) return json({ error: "Token name required (max 80 chars)" }, 400, origin, log);
      const days = Number(body.expiresInDays);
      const expiresInDays = Number.isFinite(days) && days > 0 ? Math.min(3650, Math.floor(days)) : null;
      const requestedScope = body.scope === "admin" ? "admin" : body.scope === "student" ? "student" : "content_admin";
      const { token, view } = await mintApiToken(env, session.user.id, session.user.role, name, expiresInDays, requestedScope);
      await auditLog(env, session.user.id, "create_api_token", view.id, { name: view.name, scope: view.scope, expiresAt: view.expiresAt }, log);
      return json({ token, ...view }, 201, origin, log);
    }
  }
  const atm = path.match(/^\/v1\/admin\/tokens\/([^/]+)$/);
  if (atm && request.method === "DELETE") {
    const ok = await revokeApiToken(env, session.user.id, atm[1]);
    if (!ok) return json({ error: "Token not found" }, 404, origin, log);
    await auditLog(env, session.user.id, "revoke_api_token", atm[1], null, log);
    return json({ ok: true }, 200, origin, log);
  }

  /* ── Access: invites and requests (invite-only mode) ── */
  // The mode itself lives in the instance config (`worker.access.mode`), so
  // turning it on is a config write an admin already knows how to make. What
  // needs endpoints is everything around it: minting keys, revoking them,
  // working the request queue, and the dry run that says what the mode would
  // mean for this instance before it is switched on.
  if (path === "/v1/admin/access/preview" && request.method === "GET") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const [activeInvites, pendingRequests, registeredUsers] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS n FROM invites WHERE revoked_at IS NULL AND uses < max_uses AND (expires_at IS NULL OR expires_at > ?)").bind(now()).first<{ n: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM access_requests WHERE status = 'pending'").first<{ n: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>(),
    ]);
    return json({
      settings: accessSettings(),
      ...accessPreview({
        settings: accessSettings(),
        activeInvites: Number(activeInvites?.n ?? 0),
        pendingRequests: Number(pendingRequests?.n ?? 0),
        registeredUsers: Number(registeredUsers?.n ?? 0),
      }),
    }, 200, origin, log);
  }

  if (path === "/v1/admin/invites" && request.method === "GET") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const rows = await env.DB.prepare("SELECT id, code_hint, cohort_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at FROM invites ORDER BY created_at DESC LIMIT 200").all<Record<string, unknown>>();
    return json({ invites: rows.results ?? [] }, 200, origin, log);
  }

  if (path === "/v1/admin/invites" && request.method === "POST") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const body = await readJson(request).catch(() => null);
    const parsed = parseMintInvite(body, now());
    if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
    const code = generateInviteCode();
    const inviteId = id();
    await env.DB.prepare("INSERT INTO invites (id, code_hash, code_hint, cohort_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)")
      .bind(inviteId, await inviteCodeHash(code), code.slice(-4), parsed.value.cohortId, parsed.value.note, parsed.value.maxUses, parsed.value.expiresAt, session.user.id, now())
      .run();
    await auditLog(env, session.user.id, "create_invite", inviteId, { cohortId: parsed.value.cohortId, maxUses: parsed.value.maxUses, expiresAt: parsed.value.expiresAt }, log);
    // The plaintext is returned exactly once. Nothing can read it back later,
    // which is the point: the database cannot hand out a working key.
    return json({ ok: true, id: inviteId, code, cohortId: parsed.value.cohortId, maxUses: parsed.value.maxUses, expiresAt: parsed.value.expiresAt }, 201, origin, log);
  }

  if (path === "/v1/admin/invites/revoke" && request.method === "POST") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const body = await readJson(request).catch(() => null);
    const inviteId = typeof body?.id === "string" ? body.id : "";
    if (!inviteId) return json({ error: "id is required" }, 400, origin, log);
    const result = await env.DB.prepare("UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now(), inviteId).run();
    if ((result.meta?.changes ?? 0) === 0) return json({ error: "No such invite, or it is already revoked" }, 404, origin, log);
    await auditLog(env, session.user.id, "revoke_invite", inviteId, null, log);
    return json({ ok: true }, 200, origin, log);
  }

  if (path === "/v1/admin/access/requests" && request.method === "GET") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const onlyPending = url.searchParams.get("status") !== "all";
    const rows = onlyPending
      ? await env.DB.prepare("SELECT * FROM access_requests WHERE status = 'pending' ORDER BY created_at DESC LIMIT 200").all<Record<string, unknown>>()
      : await env.DB.prepare("SELECT * FROM access_requests ORDER BY created_at DESC LIMIT 200").all<Record<string, unknown>>();
    return json({ requests: rows.results ?? [] }, 200, origin, log);
  }

  if (path === "/v1/admin/access/requests/decide" && request.method === "POST") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const body = await readJson(request).catch(() => null);
    const requestId = typeof body?.id === "string" ? body.id : "";
    const decision = body?.decision === "approve" ? "approve" : body?.decision === "deny" ? "deny" : "";
    if (!requestId || !decision) return json({ error: "id and decision (approve or deny) are required" }, 400, origin, log);
    const row = await env.DB.prepare("SELECT * FROM access_requests WHERE id = ? AND status = 'pending'").bind(requestId).first<{ id: string; email: string }>();
    if (!row) return json({ error: "No pending request with that id" }, 404, origin, log);
    if (decision === "deny") {
      await env.DB.prepare("UPDATE access_requests SET status = 'denied', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").bind(now(), session.user.id, requestId).run();
      await auditLog(env, session.user.id, "deny_access_request", requestId, null, log);
      return json({ ok: true, decision: "deny" }, 200, origin, log);
    }
    // Approving mints a single-use invite in the default cohort and returns the
    // code once, so the admin can paste it into the reply they are already
    // writing. Nothing is emailed from here: a private instance may have no
    // mail relay at all, and a silent send would be a worse surprise.
    const code = generateInviteCode();
    const inviteId = id();
    await env.DB.prepare("INSERT INTO invites (id, code_hash, code_hint, cohort_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at) VALUES (?, ?, ?, 'default', ?, 1, 0, NULL, NULL, ?, ?)")
      .bind(inviteId, await inviteCodeHash(code), code.slice(-4), `access request from ${row.email}`.slice(0, 200), session.user.id, now())
      .run();
    await env.DB.prepare("UPDATE access_requests SET status = 'approved', decided_at = ?, decided_by = ?, invite_id = ? WHERE id = ? AND status = 'pending'").bind(now(), session.user.id, inviteId, requestId).run();
    await auditLog(env, session.user.id, "approve_access_request", requestId, { inviteId }, log);
    return json({ ok: true, decision: "approve", inviteId, code }, 200, origin, log);
  }

  /* ── Config ── */
  if (path === "/v1/admin/guest/revoke" && request.method === "POST") {
    // Kill switch for guest credentials. Every guest credential and media token
    // carries the epoch it was minted under; bumping worker.guestEpoch here
    // invalidates all of them at once, on the next config refresh (a minute per
    // isolate at most), with no per-request lookup and no D1 row per guest.
    // Sessions are untouched: this revokes the anonymous tier only.
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
    const existing = await env.CONTENT.get(WORKER_CONFIG_KEY);
    let cfg: Record<string, unknown> = {};
    if (existing) {
      try {
        const parsed = JSON.parse(await existing.text());
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "Corrupt config" }, 500, origin, log);
        cfg = parsed as Record<string, unknown>;
      } catch {
        return json({ error: "Corrupt config" }, 500, origin, log);
      }
    }
    const workerSection = cfg.worker && typeof cfg.worker === "object" && !Array.isArray(cfg.worker)
      ? { ...(cfg.worker as Record<string, unknown>) }
      : {};
    const nextEpoch = Math.floor(Number(workerSection.guestEpoch ?? 0) || 0) + 1;
    workerSection.guestEpoch = nextEpoch;
    cfg.worker = workerSection;
    await env.CONTENT.put(WORKER_CONFIG_KEY, JSON.stringify(cfg, null, 2), { httpMetadata: { contentType: "application/json" } });
    // Same order as the config PUT: R2 first, then drop the KV snapshot and the
    // in-isolate caches so the new epoch applies immediately on this isolate.
    await invalidateWorkerConfigCache(env);
    resetCacheFlags();
    invalidateWorkerPlan();
    await auditLog(env, session.user.id, "revoke_guest_credentials", null, { guestEpoch: nextEpoch }, log);
    return json({ ok: true, guestEpoch: nextEpoch }, 200, origin, log);
  }

  // ── Paid access: what the instance sells, and who has been given it ──
  //
  // Both routes are admin-only, both audit, and neither accepts a price, an
  // allowance or a limit from the browser: a request names a plan id, and the
  // terms come from the config this instance already owns. See
  // docs/paid-access.md for why the split is drawn here.
  if (path === "/v1/admin/billing/plans") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (request.method === "GET") return json({ billing: billingSettings() }, 200, origin, log);
    if (request.method === "PUT") {
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Body must be an object" }, 400, origin, log);
      const rawPlans = Array.isArray((body as Record<string, unknown>).plans) ? ((body as Record<string, unknown>).plans as unknown[]) : [];
      const rawPacks = Array.isArray((body as Record<string, unknown>).paidPacks) ? ((body as Record<string, unknown>).paidPacks as unknown[]) : [];
      const billing = parseBillingSettings(body);
      // A dropped plan is a silent price change, so refuse rather than save a
      // list the parser quietly shortened.
      if (billing.plans.length !== rawPlans.length) return json({ error: "One or more plans were rejected: check the id (lowercase, 1-40 characters) and that ids are unique" }, 400, origin, log);
      if (billing.paidPacks.length !== rawPacks.length) return json({ error: "One or more paid packs were rejected: each must be a category/pack path" }, 400, origin, log);
      const existing = await env.CONTENT.get(WORKER_CONFIG_KEY);
      let cfg: Record<string, unknown> = {};
      if (existing) {
        try {
          const parsed = JSON.parse(await existing.text());
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "Corrupt config" }, 500, origin, log);
          cfg = parsed as Record<string, unknown>;
        } catch {
          return json({ error: "Corrupt config" }, 500, origin, log);
        }
      }
      const workerSection = cfg.worker && typeof cfg.worker === "object" && !Array.isArray(cfg.worker) ? { ...(cfg.worker as Record<string, unknown>) } : {};
      workerSection.billing = { plans: billing.plans, paidPacks: billing.paidPacks, protection: billing.protection };
      cfg.worker = workerSection;
      await env.CONTENT.put(WORKER_CONFIG_KEY, JSON.stringify(cfg, null, 2), { httpMetadata: { contentType: "application/json" } });
      // Same order as the config PUT: R2 first, then drop the cached snapshot so
      // a new price or pack list applies on this isolate immediately.
      await invalidateWorkerConfigCache(env);
      resetCacheFlags();
      invalidateWorkerPlan();
      await auditLog(env, session.user.id, "update_billing_plans", null, { plans: billing.plans.map((plan) => plan.id), paidPacks: billing.paidPacks.length }, log);
      return json({ ok: true, billing }, 200, origin, log);
    }
    return json({ error: "Method not allowed" }, 405, origin, log);
  }

  if (path === "/v1/admin/billing/access") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    // An admin knows a username, not a row id, so both are accepted: the id the
    // panel got from a previous lookup, or the username typed into the box.
    const userId = (url.searchParams.get("userId") ?? "").trim();
    const username = (url.searchParams.get("username") ?? "").trim();
    if (!userId && !username) return json({ error: "userId or username is required" }, 400, origin, log);
    const user = userId
      ? await env.DB.prepare("SELECT id, username, cohort_id FROM users WHERE id = ?").bind(userId).first<{ id: string; username: string; cohort_id: string | null }>()
      : await env.DB.prepare("SELECT id, username, cohort_id FROM users WHERE lower(username) = lower(?)").bind(username).first<{ id: string; username: string; cohort_id: string | null }>();
    if (!user) return json({ error: "Not found" }, 404, origin, log);
    const billing = billingSettings();
    const rows = await readEntitlementsForUser(env.DB, user.id, user.cohort_id ?? null);
    const access = resolveAccess(rows, billing, Date.now());
    return json(
      {
        userId: user.id,
        username: user.username,
        cohortId: user.cohort_id ?? null,
        plan: access.plan ? { id: access.plan.id, name: access.plan.name, priceLabel: access.plan.priceLabel, expiresAt: access.planExpiresAt } : null,
        packs: [...access.packs],
        entitlements: rows,
      },
      200,
      origin,
      log,
    );
  }

  if (path === "/v1/admin/entitlements") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (request.method === "GET") {
      const subjectType = url.searchParams.get("subjectType") === "cohort" ? "cohort" : "user";
      const subjectId = (url.searchParams.get("subjectId") ?? "").trim();
      if (!subjectId) return json({ error: "subjectId is required" }, 400, origin, log);
      return json({ entitlements: await listEntitlements(env.DB, subjectType, subjectId) }, 200, origin, log);
    }
    if (request.method === "POST") {
      const parsed = parseGrant(await readJson(request), billingSettings(), Date.now());
      if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
      const grantId = id();
      const result = await grantEntitlement(env.DB, parsed.value, { id: grantId, actorId: session.user.id, nowMs: now() });
      // A hand grant is a money path: the admin took payment outside the app,
      // so the record has to say who gave it, what it was for and when it ends.
      await auditLog(env, session.user.id, result.extended ? "extend_entitlement" : "grant_entitlement", parsed.value.subjectId, {
        entitlementId: result.id,
        subjectType: parsed.value.subjectType,
        kind: parsed.value.kind,
        item: parsed.value.itemKey,
        expiresAt: parsed.value.expiresAt,
        note: parsed.value.note,
      }, log);
      return json({ ok: true, id: result.id, extended: result.extended }, 200, origin, log);
    }
    return json({ error: "Method not allowed" }, 405, origin, log);
  }

  if (path.startsWith("/v1/admin/entitlements/") && request.method === "DELETE") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const entitlementId = path.slice("/v1/admin/entitlements/".length).trim();
    if (!entitlementId) return json({ error: "id is required" }, 400, origin, log);
    const revoked = await revokeEntitlement(env.DB, entitlementId, session.user.id, now());
    if (!revoked) return json({ error: "Not found" }, 404, origin, log);
    await auditLog(env, session.user.id, "revoke_entitlement", entitlementId, null, log);
    return json({ ok: true }, 200, origin, log);
  }

  if (path === "/v1/admin/config") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
    if (request.method === "GET") {
      const obj = await env.CONTENT.get("_osler.config.json");
      if (!obj) return json({ site: { name: "Osler", shortName: "Osler", tagline: "Your medical companion", githubRepo: "", organisation: "", supportEmail: "" }, engines: {}, themes: { default: "light", custom: [] }, defaults: { view: "dashboard", language: { ui: "en", content: "all" }, quiz: { count: 10, secPerQuestion: 90, tutor: false, shuffle: true }, ai: { model: "gemini-3.5-flash-lite", enabled: true, temperature: 0.4 }, sync: { method: "webrtc", room: "" } }, wizard: { completed: false } }, 200, origin, log);
      const text = await obj.text();
      try { JSON.parse(text); } catch { return json({ error: "Corrupt config" }, 500, origin, log); }
      return new Response(text, { status: 200, headers: { "content-type": "application/json; charset=utf-8", ...cors(origin), ...SECURITY_HEADERS, "x-request-id": log.requestId } as any });
    }
    if (request.method === "PUT") {
      // The config drives theme CSS injection, engine enablement, and default
      // URLs on every client — validate the envelope before storing: object
      // shape, bounded nesting depth, and a sane top-level key allowlist so a
      // typo'd or hostile write can't smuggle arbitrary sections in.
      const body = await readJson(request);
      const text = JSON.stringify(body ?? {});
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Config must be a JSON object" }, 400, origin, log);
      const CONFIG_KEYS = new Set(["site", "engines", "themes", "defaults", "cloud", "email", "wizard", "sync", "curriculum", "contentOrder", "worker", "ai", "schemaVersion", "$schema", "$comment"]);
      for (const key of Object.keys(body)) {
        if (!CONFIG_KEYS.has(key)) return json({ error: `Unknown config section: ${key}` }, 400, origin, log);
      }
      if (jsonDepth(text) > 16) return json({ error: "Config is too deeply nested" }, 400, origin, log);
      // contentOrder is written by the Studio with plain integer ranks, but a
      // raw admin PUT can send anything. Bound it here as well as in the
      // client's mergeConfig so a hostile map cannot bloat the shared config.
      if (body.contentOrder !== undefined) {
        const co = body.contentOrder;
        if (!co || typeof co !== "object" || Array.isArray(co)) return json({ error: "Invalid contentOrder" }, 400, origin, log);
        const entries = Object.entries(co as Record<string, unknown>);
        if (entries.length > 2000) return json({ error: "contentOrder has too many entries" }, 400, origin, log);
        if (entries.some(([key, rank]) => key.length > 200 || typeof rank !== "number" || !Number.isFinite(rank))) {
          return json({ error: "Invalid contentOrder entry" }, 400, origin, log);
        }
      }
      // The curriculum lives in its own R2 doc now — a `curriculum` section on
      // the envelope is forwarded through the dedicated writer and stripped
      // from the stored config so the doc stays the single source of truth.
      const { curriculum, ...stored } = body as Record<string, unknown>;
      if (curriculum !== undefined) {
        try {
          await writeCurriculumDoc(env, curriculum, session.user.id);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : "Invalid curriculum" }, 400, origin, log);
        }
        await auditLog(env, session.user.id, "update_curriculum", null, { via: "config_put" }, log);
      }
      await env.CONTENT.put(WORKER_CONFIG_KEY, JSON.stringify(stored, null, 2), { httpMetadata: { contentType: "application/json" } });
      // R2 is written first; drop the KV snapshot and recompute cache flags so
      // a toggle change takes effect on the very next request.
      await invalidateWorkerConfigCache(env);
      resetCacheFlags();
      invalidateWorkerPlan();
      await auditLog(env, session.user.id, "update_config", null, { updatedKeys: Object.keys(stored) }, log);
      return json({ ok: true }, 200, origin, log);
    }
  }

  /* ── Curriculum — the dedicated R2 doc ── */
  // Admin/content-admin tooling: the studio editor and MCP-style flows write
  // through PUT; GET returns the full stamped doc. Same exposure class as
  // the config routes (the plan is public teaching material).
  if (path === "/v1/admin/curriculum") {
    if (!isAdminOrContent(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
    if (request.method === "GET") return json(await readCurriculumDoc(env), 200, origin, log);
    if (request.method === "PUT") {
      const body = await readJson(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Curriculum must be a JSON object" }, 400, origin, log);
      try {
        const doc = await writeCurriculumDoc(env, body, session.user.id);
        await auditLog(env, session.user.id, "update_curriculum", null, { via: "admin_api" }, log);
        return json({ ok: true, updatedAt: doc.updatedAt, lectures: doc.courses.reduce((s, c) => s + (Array.isArray(c.lectures) ? c.lectures.length : 0), 0) }, 200, origin, log);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : "Invalid curriculum" }, 400, origin, log);
      }
    }
  }

  return null;
}
// ─── Main fetch handler ─────────────────────────────────────────────────────

// eslint-disable-next-line import/no-anonymous-default-export -- a default-exported handler object is the Cloudflare Workers platform convention.
export default {
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    if (!env.DB) return;
    // Cron never goes through fetch(), so refresh the plan flag here too —
    // scheduled publishes use the same bulk-op ledger as admin requests.
    await refreshWorkerPlan(env);
    // Two triggers share this handler (wrangler.toml): the hourly maintenance
    // and one daily rollup. Branch on the cron expression so the daily run
    // does not repeat cleanup/publish/exam work. Never use a per-minute cron
    // here — exam deadlines have a grace window and the hourly sweep is enough.
    const isDailyRollup = event.cron === DAILY_ROLLUP_CRON;
    if (isDailyRollup) {
      ctx.waitUntil(refreshQuestionStatsCache(env));
      // Question-quality catch-up: a page of users' stored session documents
      // per daily run, so an instance that upgrades mid-year fills its item
      // history without a one-shot scan of every user. The cursor lives in
      // analytics_job_state, and the per-session idempotency ledger makes a
      // re-read free.
      ctx.waitUntil(backfillStoredSessionQuality(env));
      return;
    }
    // Rebuild any category a publish has marked stale. Bounded by the same
    // bulk-op ledger as every other sweep: it stops with headroom left and the
    // category stays dirty for the next run, so it converges instead of dying
    // on the subrequest cap.
    //
    // Run once per cohort: the index and the scheduled-publish sweep both read
    // and write under the cohort's own storage prefix, so a single default
    // pass would leave every other cohort's index stale and its scheduled
    // publishes unapplied. An instance with no cohorts configured is one pass,
    // exactly as before.
    const cronCohorts = cohortSettings();
    ctx.waitUntil((async () => {
      for (const cohort of cronCohorts.ids) {
        const scoped = withCohort(env, cohort, cronCohorts);
        try {
          const results = await refreshDirtyCategories(scoped);
          const failed = results.filter((r) => r.error);
          if (failed.length) console.error("search index refresh incomplete", { cohort, failed });
        } catch (e) {
          console.error("search index refresh failed", { cohort, error: e });
        }
        try {
          await processScheduledContent(scoped);
        } catch (e) {
          console.error("scheduled content failed", { cohort, error: e });
        }
      }
    })());
    ctx.waitUntil(cleanupStale(env));
    ctx.waitUntil(reconcileAccountDeletions(env));
    // Exam mode: grade in-progress attempts whose deadline passed without
    // an explicit submit (their last autosaved answers become the verdict).
    ctx.waitUntil(sweepExpiredExamAttempts(env));
    // Precompute student-facing answer stats on the daily rollup as well: the
    // twice-daily window is still honoured on the hourly trigger for instances
    // that deploy only one cron expression (older instances).
    if (QSTATS_REFRESH_HOURS.has(new Date(event.scheduledTime).getUTCHours())) {
      ctx.waitUntil(refreshQuestionStatsCache(env));
    }
  },
  /** Queue consumer: delivers email jobs with the inline provider path. The
   *  bypass flag stops a delivered job from being re-enqueued. */
  async queue(batch: MessageBatch<EmailJob>, env: Env, _ctx: ExecutionContext): Promise<void> {
    const messages = batch.messages
      .filter((m) => m.body?.kind === "email" && !!m.body.message?.to)
      .map((m) => m.body.message);
    if (messages.length === 0) return;
    try {
      await sendEmailBatch({ ...emailEnv(env), EMAIL_QUEUE_BYPASS: true }, env.DB, messages);
    } catch (e) {
      // Throwing retries the whole batch (DLQ after max_retries). Per-message
      // delivery failures are already logged by sendEmailBatch, so only a
      // genuine infrastructure failure should reach here.
      console.error("email queue consumer failed", e);
      throw e;
    }
  },
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = requestOrigin(request, env);
    if (!origin) return json({ error: "Origin is not allowed" }, 403, "", { requestId: "blocked" });
    // Worker-only hosting. The asset layer answers every real file before this
    // handler runs, so reaching it means no asset matched — which is the RSC
    // dot-path case Next's client prefetches (dot) but the export writes
    // (slash). Served before the config checks: a page payload needs no
    // database, and a half-configured instance should still render its pages.
    const rscAsset = await handleRscAssetRequest(request, env);
    if (rscAsset) return rscAsset;
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (!env.DB || !env.JWT_SECRET) return json({ error: "Worker is not configured" }, 503, origin, { requestId: "unconfigured" });
    // Development defaults must not survive into a public deployment. The 503
    // body names the problem, so a monitor sees why the instance is refusing.
    const cfgError = originConfigError(env, request);
    if (cfgError) return json({ error: cfgError }, 503, origin, { requestId: "misconfigured" });

    const url = new URL(request.url);
    // Paid packs are guarded at the binding, not at each route: a key under a
    // paid pack this caller holds no grant for reads as missing, on every route
    // in this handler — including one written after this comment. It costs
    // nothing on an instance that sells nothing, and nothing until the first
    // paid key is touched. /v1/mcp is the exception: its identity is an API
    // token resolved inside the MCP server, which wraps its own bucket once it
    // knows who is calling (see handleMcpRequest).
    if (url.pathname !== "/v1/mcp" && env.CONTENT && billingSettings().paidPacks.length) {
      env = {
        ...env,
        CONTENT: paidGuardBucket(env.CONTENT, {
          db: env.DB,
          reader: () => requestReader({ request, env, url, session: () => requireUser(request, env, ctx) }),
        }),
      };
    }
    const ip = clientIp(request);
    const log: Logger = createLogger(request, ctx);
    // Refresh the cached plan flag BEFORE any bulk op reads its budget.
    // TTL-bounded, so this is one config read/minute per isolate, not per call.
    await refreshWorkerPlan(env);

    // ── Cohort (tenant) resolution ─────────────────────────────────────────
    // One host lookup against the config read the plan flag just cached, so
    // this costs no I/O and no extra request. Everything below — storage
    // keys, cache keys, guest and media credentials — is scoped by it.
    //
    // An unmapped host resolves to the default cohort, which is exactly the
    // single-tenant behaviour this instance has always had: an instance that
    // never configures `worker.cohorts` takes the same path it took before
    // cohorts existed, with no prefix on any key.
    const cohortMap = cohortSettings();
    env = withCohort(env, cohortForHost(url.hostname, cohortMap), cohortMap);

    try {
      // ── Public health check ──
      if (request.method === "GET" && url.pathname === "/v1/health") {
        // `emailCodeEnabled` is what the sign-in screen keys the "email me a
        // code" entry on: the option must not appear on an instance that has no
        // way to deliver the mail, or it is a dead end dressed as a feature.
        return json({ ok: true, googleEnabled: googleReady(env), turnstileEnabled: env.TURNSTILE_ENABLED === "true", emailCodeEnabled: emailProviderReady(env) && await emailEnabled(env) }, 200, origin, { requestId: log.requestId, cacheControl: "public, max-age=60" });
      }

      // ── Content search (students only) ──────────────────────────────────
      // Full-text search over published content. Authorized exactly like the
      // content files themselves — search must never become a way around the
      // content gate, so it asks `contentAccessGranted` (guest credential or
      // session) before it touches the index, and it can only ever return text
      // that is already published and readable by the same caller.
      if (request.method === "GET" && url.pathname === "/v1/search") {
        if (!(await contentAccessGranted(request, env, ctx, url))) return json({ error: "Content requires a student session or guest credential" }, 401, origin, log);
        // Its own bucket: a search fires per keystroke burst, and charging it to
        // `content` would let typing starve the manifest fetches behind it.
        if (!rateLimit(clientIp(request), "content:search")) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        const rawQuery = (url.searchParams.get("q") ?? "").slice(0, 200);
        const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        const rawOffset = Number.parseInt(url.searchParams.get("offset") ?? "", 10);
        const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 20;
        const offset = Number.isFinite(rawOffset) ? Math.min(500, Math.max(0, rawOffset)) : 0;
        // A hit inside a paid pack this reader holds no grant for is not shown
        // redacted, it is not shown: the stem in the snippet is the thing being
        // sold. The set is empty on an instance that sells nothing, so the
        // query and its cost are unchanged there.
        const searchBilling = billingSettings();
        const blocked = searchBilling.paidPacks.length
          ? await blockedPacksFor({
              db: env.DB,
              reader: await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) }),
              billing: searchBilling,
            })
          : new Set<string>();
        const outcome = await searchContent(env, { query: rawQuery, limit, offset }, { blockedPacks: blocked });
        if (!outcome.ok) {
          // A failed search is never an empty page. `code` is what the panel
          // branches on, so "could not search" can never render as "no results"
          // — the exact defect this feature replaces.
          return json({ error: "Search is unavailable right now", code: "search_unavailable", detail: outcome.error }, 503, origin, log);
        }
        return json({ query: rawQuery, ...outcome.page }, 200, origin, { ...log, cacheControl: "no-store" });
      }

      // ── Published-content edit events ──
      // Registered BEFORE the catch-all /v1/content/* handler below: that
      // handler would otherwise 404 this path as a nonexistent R2 object.
      // Students pull this on the same triggers as their notification refresh
      // (focus/visibility, foreground timer, content-version change). Cursor
      // based and tiny; 304 when nothing new landed. A silent publish writes
      // no rows, so this stays empty for minor fixes.
      if (request.method === "GET" && url.pathname === "/v1/content/edit-events") {
        // Students only, exactly like the manifests below: this feed names
        // packs, their categories and how many questions changed, which is a
        // map of what the instance publishes and when it changed. Authorized
        // before the rate limit and before the query, in the same order as the
        // content routes.
        if (!(await contentAccessGranted(request, env, ctx, url))) return json({ error: "Content requires a student session or guest credential" }, 401, origin, log);
        // Its own bucket: this polls on a timer, so charging it to `content`
        // would let a lecture hall's polls starve its own manifest fetches.
        if (!rateLimit(clientIp(request), "content:edits")) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        const since = Math.max(0, Math.min(Number.parseInt(url.searchParams.get("since") ?? "0", 10) || 0, 2_000_000_000));
        const result = await listContentEditEvents(env, since);
        if (!result) return json({ error: "Edit events unavailable" }, 503, origin, log);
        // A changed paid pack is a paid pack: its title, its uid and the fact
        // that it changed are the pack's contents in miniature, so a reader
        // without a grant does not hear about it at all. The event carries a
        // uid and no path, so the manifest is what turns one into the other.
        const editBilling = billingSettings();
        if (editBilling.paidPacks.length && result.events.length) {
          const editReader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
          const editBlocked = await blockedPacksFor({ db: env.DB, reader: editReader, billing: editBilling });
          if (editBlocked.size) {
            const pathsByCategory = new Map<string, Map<string, string> | null>();
            const visible = [];
            for (const event of result.events) {
              let paths = pathsByCategory.get(event.category);
              if (paths === undefined) {
                paths = await publishedPackPaths(env, event.category);
                pathsByCategory.set(event.category, paths);
              }
              const path = paths?.get(event.pack_uid) ?? "";
              const packId = path ? packIdFromContentPath(`${event.category}/${path}`) : null;
              if (!packId || !editBlocked.has(packId)) visible.push(event);
            }
            result.events = visible;
          }
        }
        // Scoped to the requested window: two different cursors must not
        // share one validator. `unchanged` still reports 200 — the body is a
        // handful of bytes, and answering 304 unconditionally would turn a
        // non-conditional request into a network error for any client that
        // (or any proxy that) treated it as one.
        const etag = `"${since}-${result.latestId}"`;
        if (request.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              etag,
              "cache-control": "no-store",
              ...cors(origin),
              ...SECURITY_HEADERS,
              // Same CORP relaxation as the 200 below: on revalidation these
              // headers replace the cached ones, so the student's browser must
              // still be allowed to read the merged cross-origin response.
              "cross-origin-resource-policy": "cross-origin",
            },
          });
        }
        const editEventsResponse = new Response(JSON.stringify(result), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
            etag,
            ...cors(origin),
            ...SECURITY_HEADERS,
            "cross-origin-resource-policy": "cross-origin",
          },
        });
        return stampServerTiming(editEventsResponse, log.startedAt, "MISS");
      }

      // ── Public content serving (R2-backed and CDN-cacheable) ──
      // These endpoints are fetched cross-origin from the Pages site, so the
      // response must include `Access-Control-Allow-Origin` (via cors(origin))
      // AND must relax `Cross-Origin-Resource-Policy` to `cross-origin` so
      // the browser allows the Pages site to read the body. The default
      // SECURITY_HEADERS has CORP=same-origin, which would block these reads.
      // edit-events has its own dedicated handler below — do not let the
      // catch-all below treat it as an R2 object path (and 404 it).
      if (request.method === "GET" && url.pathname.startsWith("/v1/content/") && url.pathname !== "/v1/content/edit-events") {
        // Students only — authorized before anything is read from the cache.
        if (!(await contentAccessGranted(request, env, ctx, url))) return json({ error: "Content requires a student session or guest credential" }, 401, origin, log);
        let contentPath = url.pathname.slice("/v1/content/".length).replace(/\/{2,}/g, "/");
        // Paths can carry percent-encoded characters (folder names with spaces,
        // e.g. "Cardiology AR" → "Cardiology%20AR"). Decode BEFORE validating so
        // encoded traversal (%2e%2e%2f) can't slip past the ".." check.
        try {
          contentPath = decodeURIComponent(contentPath);
        } catch {
          return json({ error: "Not found" }, 404, origin, log);
        }
        if (!contentPath || contentPath.includes("..") || contentPath.includes("\\") || contentPath.startsWith("/") || /[\u0000-\u001f]/.test(contentPath)) return json({ error: "Not found" }, 404, origin, log);
        // A pack sold on its own needs a live grant. This runs after the
        // credential and cohort check and before any cache lookup, and it
        // turns the shared edge cache off below: those bytes are no longer the
        // same for every student, so a cached copy must never be reachable.
        const paid = await paidContentVerdict(request, env, ctx, url);
        if (!paid.allowed) return json({ error: paid.error, code: paid.code }, paid.status ?? 403, origin, log);
        // What a paid response tells the app: that this is paid, which of the
        // operator's copy/print/select/menu switches are on, and that no cache
        // may keep it. The switches are read from the instance config here, so
        // a student cannot ask for a different answer, and `no-store` is not a
        // setting at all: a cached paid copy would be served to the next
        // caller, which is the one mistake this design exists to prevent.
        const paidHeaders: Record<string, string> = paid.paidPack
          ? { "x-osler-paid": "1", "x-osler-protect": protectionHeaderValue(billingSettings().protection), "cache-control": "private, no-store" }
          : {};
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const edgeEnabled = (await getCacheFlags(env)).enabled;
        const r2Key = `content-files/${contentPath}`;
        const ext = contentPath.split(".").pop()?.toLowerCase() ?? "";
        const cacheable = ext !== "json" && ext !== "md";
        // A `?v=<content-version>` request is immutable by construction — a
        // publish or hotfix bumps the version stamp, so the key (which
        // includes the query) can never go stale. Pack JSON/md clients
        // already send it (see content-url.ts), so versioned pack files
        // join the edge cache; unversioned JSON/md stay uncached.
        const versionedJson = url.searchParams.has("v") && (ext === "json" || ext === "md");
        // The announcements broadcast is the one JSON object on this route that
        // can never carry a `?v=`: the admin publishes it by uploading the R2
        // object directly, which writes no manifest and bumps no version stamp.
        // So the versioned-JSON path is structurally unavailable to it, and
        // every student focus/visibility refresh re-read R2 through a billed
        // Worker invocation. It gets its own short, explicit TTL instead — long
        // enough that a refresh loop hits the edge, short enough that a new
        // broadcast is visible within a minute.
        const isAnnouncements = r2Key === ANNOUNCEMENTS_R2_KEY;
        // Unversioned pack JSON/md (fresh boots whose version poll hasn't
        // resolved) join a SHORT edge TTL instead of bypassing the cache
        // entirely — otherwise an exam-start herd is N students × per-request
        // R2 reads. 60s of staleness is invisible next to the 180s client
        // poll cadence, and versioned (`?v=`) clients are unaffected.
        const unversionedJson = !versionedJson && (ext === "json" || ext === "md");
        let useEdgeCache = cacheable || versionedJson || isAnnouncements || unversionedJson;
        // Paid bytes never enter the shared cache and never read from it.
        if (paid.paidPack) useEdgeCache = false;
        // Normalized cache key: the full request URL fragments the edge on
        // any query variance (trackers, junk `?x=`). Assets key on path
        // alone; versioned JSON keeps its `?v=` (the immutability marker);
        // announcements + unversioned JSON strip the query entirely.
        const contentCacheKey = canonicalCacheKey(
          versionedJson
            ? `${url.pathname}?v=${encodeURIComponent(url.searchParams.get("v") ?? "")}`
            : url.pathname,
          env.COHORT,
          env.COHORT_DEFAULT,
        );
        // Range requests use range-aware cache keys (the full-body key plus
        // the exact byte range), so a cached slice can never satisfy a
        // different range and a full body can never satisfy a partial
        // request. The slice lookup happens after the range is parsed
        // against the object size, below — not here.
        const rangeHeader = request.headers.get("range");
        const isRangeRequest = rangeHeader != null;
        // Conditional requests: a repeat fetch with a matching ETag costs a
        // metadata read but transfers no body.
        const ifNoneMatch = request.headers.get("if-none-match");
        // Edge-cache lookup first — an immutable asset served from cache bills
        // neither a Worker subrequest nor an R2 read. Cache hits skip the R2
        // round-trip entirely, protecting the free-tier request budget.
        if (edgeEnabled && useEdgeCache && !isRangeRequest) {
          try {
            const cached = await caches.default.match(contentCacheKey);
            // A hit is the whole point of the cache: no R2 read, no billable
            // subrequest, sub-millisecond handler. Labelled so the client can
            // tell an edge hit apart from a genuinely slow origin read.
            // `origin` re-stamps ACAO — the entry was keyed on URL alone.
            if (cached) return stampServerTiming(cached, log.startedAt, "HIT", origin);
          } catch {}
        }
        // Rate limit sits AFTER the cache lookup, not before it. An exam hall
        // behind one NAT is one IP, and the previous placement charged every
        // request to that IP's budget — so 50 students loading the same 10 packs
        // blew past 240/min on pure edge hits and started 429ing each other at
        // the exact moment the cache was doing its job. A hit costs no R2 read
        // and no billable subrequest, so it should not be metered at all. What is
        // metered is the expensive case: a miss, which is one R2 read per
        // distinct object — and a class asking for the same content generates
        // few distinct keys. Abuse is still capped, because each 429-budgeted
        // miss is a real billable read.
        // Non-range misses share the `content` budget — metered AFTER the edge
        // lookup above, so pure edge hits cost nothing. Range slices are
        // metered separately, after their own slice-cache lookup below: one
        // student's video is a request storm (probe + seeks + stall
        // re-probes), and metering repeat slices would 429 a lecture hall
        // watching the same file.
        if (!isRangeRequest && !rateLimit(ip, "content")) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        if (isRangeRequest) {
          // A seek needs the object SIZE to build `Content-Range`, which costs a
          // metadata read on its own — so the naive path bills TWO R2 operations
          // per seek (head + ranged get). Size and etag for a content key are
          // immutable for the life of a playback session (a publish writes a new
          // key, it does not mutate an existing object), so a short per-isolate
          // cache removes the duplicate head: the first seek in an isolate reads
          // metadata once, every later seek reuses it, and `If-None-Match` can
          // 304 without touching R2 at all. See media-meta.ts.
          const cachedMeta = getObjectMeta(r2Key, Date.now());
          let objectSize: number;
          let etagHeader: string | null;
          if (cachedMeta) {
            objectSize = cachedMeta.size;
            etagHeader = cachedMeta.etag;
          } else {
            const head = await env.CONTENT.head(r2Key);
            if (!head) {
              const nf = json({ error: "Not found" }, 404, origin, log);
              try {
                const neg = new Response(nf.clone().body, {
                  status: 404,
                  headers: { ...Object.fromEntries(nf.headers.entries()), "cache-control": `private, max-age=${CONTENT_NOT_FOUND_EDGE_TTL_S}` } as any,
                });
                if (edgeEnabled) ctx.waitUntil(caches.default.put(contentCacheKey, neg.clone()).catch(() => {}));
              } catch {}
              return stampServerTiming(nf, log.startedAt, "MISS", origin);
            }
            objectSize = head.size;
            const headEtag = (head as unknown as { etag?: unknown }).etag;
            etagHeader = typeof headEtag === "string" && headEtag ? (headEtag.startsWith('"') ? headEtag : `"${headEtag}"`) : null;
            setObjectMeta(r2Key, objectSize, etagHeader, Date.now());
          }
          if (etagHeader && ifNoneMatch && (ifNoneMatch.trim() === "*" || ifNoneMatch.split(",").map((s) => s.trim()).includes(etagHeader))) {
            return stampServerTiming(
              new Response(null, {
                status: 304,
                headers: { etag: etagHeader, "cache-control": cacheable ? "private, max-age=86400, immutable" : `private, max-age=${UNVERSIONED_JSON_EDGE_TTL_MS / 1000}`, ...cors(origin), ...SECURITY_HEADERS } as any,
              }),
              log.startedAt, "MISS", origin,
            );
          }
          const range = rangeHeader ? parseHttpRange(rangeHeader, objectSize) : null;
          if (range === "unsatisfiable") {
            return new Response("Range Not Satisfiable", {
              status: 416,
              headers: {
                "content-range": `bytes */${objectSize}`,
                "accept-ranges": "bytes",
                ...(etagHeader ? { etag: etagHeader } : {}),
                ...cors(origin),
                ...SECURITY_HEADERS,
                "cross-origin-resource-policy": "cross-origin",
              } as any,
            });
          }
          // Slice cache lookup BEFORE the media budget: a repeat seek costs no
          // R2 read and no billable subrequest, so it is not metered — the
          // same rule as full-body hits above. Slices keep their OWN `media`
          // budget rather than sharing `content` (see the note at the rate
          // limit above): a 200-student cohort seeking one lecture must not
          // starve pack reads, and 429ing video mid-lecture is the worst
          // possible failure. A generous dedicated ceiling still bounds a
          // hostile seek loop.
          const rangeKey = range
            ? new Request(`${contentCacheKey.url}${contentCacheKey.url.includes("?") ? "&" : "?"}__range=${range.start}-${range.end}`, { method: "GET" })
            : contentCacheKey;
          if (range && edgeEnabled) {
            try {
              const sliceHit = await caches.default.match(rangeKey);
              if (sliceHit) return stampServerTiming(sliceHit, log.startedAt, "HIT", origin);
            } catch {}
          }
          if (!rateLimit(ip, "media")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
          // Malformed/multi-range → full 200 below (one GET); satisfiable →
          // one ranged GET for the bytes. The size that framed the range came
          // from the metadata cache above, so this is a SINGLE R2 operation on
          // every seek but the first one an isolate serves for this key.
          const bodyObj = range ? await env.CONTENT.get(r2Key, { range: { offset: range.start, length: range.end - range.start + 1 } }) : await env.CONTENT.get(r2Key);
          if (!bodyObj) return json({ error: "Not found" }, 404, origin, log);
          const rangeContentType =
            ext === "json" ? "application/json" : ext === "md" ? "text/markdown; charset=utf-8"
            : ext === "html" || ext === "htm" ? "text/html; charset=utf-8" : ext === "pdf" ? "application/pdf"
            : ext === "svg" ? "image/svg+xml" : ext === "png" ? "image/png"
            : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "gif" ? "image/gif"
            : ext === "webp" ? "image/webp" : ext === "avif" ? "image/avif"
            : ext === "bmp" ? "image/bmp" : ext === "ico" ? "image/x-icon"
            : ext === "mp3" || ext === "m4a" ? "audio/mpeg" : ext === "mp4" ? "video/mp4"
            : ext === "webm" ? "video/webm" : ext === "m4v" ? "video/x-m4v" : ext === "mov" ? "video/quicktime"
            : ext === "m3u8" ? "application/vnd.apple.mpegurl" : ext === "epub" ? "application/epub+zip"
            : ext === "css" ? "text/css" : ext === "js" ? "application/javascript"
            : "application/octet-stream";
          const forceRangeDownload = ["html", "htm", "svg", "js", "mjs", "xml", "xhtml"].includes(ext);
          const rangeHeaders: Record<string, string> = {
            "content-type": rangeContentType,
            "cache-control": cacheable
              ? "private, max-age=86400, immutable"
              : versionedJson
                ? "private, max-age=31536000, immutable"
                : isAnnouncements
                  ? `private, max-age=${ANNOUNCEMENTS_EDGE_TTL_MS / 1000}`
                  : `private, max-age=${UNVERSIONED_JSON_EDGE_TTL_MS / 1000}, stale-while-revalidate=300`,
            "accept-ranges": "bytes",
            ...(etagHeader ? { etag: etagHeader } : {}),
            ...(forceRangeDownload ? { "content-disposition": `attachment; filename="${contentPath.split("/").pop()?.replace(/[^\w.-]/g, "_") || "download"}"` } : {}),
            ...(range
              ? {
                  "content-range": `bytes ${range.start}-${range.end}/${objectSize}`,
                  "content-length": String(range.end - range.start + 1),
                }
              : {}),
            ...cors(origin),
            ...SECURITY_HEADERS,
            ...paidHeaders,
            vary: "x-osler-guest",
            "cross-origin-resource-policy": "cross-origin",
          };
          const rangeResp = new Response(bodyObj.body, { status: range ? 206 : 200, headers: rangeHeaders as any });
          // Populate the slice cache: bounded slices only (see
          // RANGE_CACHE_MAX_BYTES). Entries inherit the response's own
          // cache-control — immutable for stable keys, 60s for unversioned
          // JSON — so slice staleness can never exceed full-body staleness. A
          // null range (malformed header served as full 200) joins the normal
          // full-body key so later plain fetches benefit.
          try {
            // `useEdgeCache` is false for a paid pack: its bytes are not the
            // same for every caller, so a slice of them must not enter the
            // shared cache either. The paid verdict above is what makes that
            // safe, and this is what makes the comment at the top of the route
            // true rather than aspirational.
            if (edgeEnabled && useEdgeCache && (!range || range.end - range.start + 1 <= RANGE_CACHE_MAX_BYTES)) {
              ctx.waitUntil(caches.default.put(range ? rangeKey : contentCacheKey, rangeResp.clone()).catch(() => {}));
            }
          } catch {}
          return stampServerTiming(rangeResp, log.startedAt, "BYPASS");
        }
        const obj = await env.CONTENT.get(r2Key);
        if (!obj) {
          const nf = json({ error: "Not found" }, 404, origin, log);
          try {
            // nf.clone() first: new Response(body) MOVES the stream, and
            // re-wrapping an already-read body in stampServerTiming throws
            // "ReadableStream is disturbed" (500 instead of the 404).
            const neg = new Response(nf.clone().body, {
              status: 404,
              headers: { ...Object.fromEntries(nf.headers.entries()), "cache-control": `private, max-age=${CONTENT_NOT_FOUND_EDGE_TTL_S}` } as any,
            });
            if (edgeEnabled) ctx.waitUntil(caches.default.put(contentCacheKey, neg).catch(() => {}));
          } catch {}
          return stampServerTiming(nf, log.startedAt, "MISS", origin);
        }
        const objEtag = (obj as unknown as { etag?: unknown }).etag;
        const objEtagHeader = typeof objEtag === "string" && objEtag ? (objEtag.startsWith('"') ? objEtag : `"${objEtag}"`) : null;
        if (objEtagHeader && ifNoneMatch && (ifNoneMatch.trim() === "*" || ifNoneMatch.split(",").map((s) => s.trim()).includes(objEtagHeader))) {
          return stampServerTiming(
            new Response(null, {
              status: 304,
              headers: { etag: objEtagHeader, "cache-control": cacheable ? "private, max-age=86400, immutable" : versionedJson ? "private, max-age=31536000, immutable" : `private, max-age=${UNVERSIONED_JSON_EDGE_TTL_MS / 1000}`, ...cors(origin), ...SECURITY_HEADERS } as any,
            }),
            log.startedAt, "MISS", origin,
          );
        }
        // Non-range path only: Range requests returned above, so `range` is
        // always null here and every response below is a cacheable full 200.
        const contentType =
          ext === "json" ? "application/json" : ext === "md" ? "text/markdown; charset=utf-8"
          : ext === "html" || ext === "htm" ? "text/html; charset=utf-8" : ext === "pdf" ? "application/pdf"
          : ext === "svg" ? "image/svg+xml" : ext === "png" ? "image/png"
          : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "gif" ? "image/gif"
          : ext === "webp" ? "image/webp" : ext === "avif" ? "image/avif"
          : ext === "bmp" ? "image/bmp" : ext === "ico" ? "image/x-icon"
          : ext === "mp3" || ext === "m4a" ? "audio/mpeg" : ext === "mp4" ? "video/mp4"
          : ext === "webm" ? "video/webm" : ext === "m4v" ? "video/x-m4v" : ext === "mov" ? "video/quicktime"
          : ext === "m3u8" ? "application/vnd.apple.mpegurl" : ext === "epub" ? "application/epub+zip"
          : ext === "css" ? "text/css" : ext === "js" ? "application/javascript"
          : "application/octet-stream";
        // HTML/SVG/JS/XML served from the Worker origin could execute script
        // in a browsing context (same-origin <script src> is allowed by this
        // endpoint's CSP). Force them to download instead of render so a
        // malicious/compromised content upload can never turn the Worker into
        // a script host. Images, PDFs and data files stay inline.
        const forceDownload = ["html", "htm", "svg", "js", "mjs", "xml", "xhtml"].includes(ext);
        const cacheControl = cacheable
          ? "private, max-age=86400, immutable"
          : versionedJson
            ? "private, max-age=31536000, immutable"
            : isAnnouncements
              ? `private, max-age=${ANNOUNCEMENTS_EDGE_TTL_MS / 1000}`
              : `private, max-age=${UNVERSIONED_JSON_EDGE_TTL_MS / 1000}, stale-while-revalidate=300`;
        const contentHeaders: Record<string, string> = {
          "content-type": contentType,
          "cache-control": cacheControl,
          // Advertise seeking support on full responses so players issue
          // Range requests with confidence instead of downloading whole files.
          "accept-ranges": "bytes",
          ...(objEtagHeader ? { etag: objEtagHeader } : {}),
          ...(forceDownload ? { "content-disposition": `attachment; filename="${contentPath.split("/").pop()?.replace(/[^\w.-]/g, "_") || "download"}"` } : {}),
          ...cors(origin),
          ...SECURITY_HEADERS,
          ...paidHeaders,
          // The credential is a header as well as a query param; declare it so
          // no intermediary that does cache can key on the URL alone.
          vary: "x-osler-guest",
          // Override CORP so the Pages site (different origin) can read this.
          "cross-origin-resource-policy": "cross-origin",
        };
        const response = new Response(obj.body, { status: 200, headers: contentHeaders as any });
        // Cache immutable assets, versioned pack files, announcements, and
        // unversioned pack JSON (short TTL) at the Cloudflare edge. Workers
        // responses are NOT auto-cached from cache-control headers alone;
        // without an explicit Cache API put, every pack fetch bills a Worker
        // request + an R2 read, which can exhaust the free-tier 100k
        // requests/day under classroom load. Keyed on the NORMALIZED key
        // above so query variance can't fragment the cache.
        if (edgeEnabled && useEdgeCache) {
          // Edge-cache population is post-response work. Waiting here adds a
          // second network/storage operation to every cold asset request even
          // though the caller can already consume the R2 stream.
          // `.clone()` is taken synchronously, before the returned copy is
          // stamped, so the cached entry never carries a stale duration.
          ctx.waitUntil(caches.default.put(contentCacheKey, response.clone()).catch(() => {}));
        }
        return stampServerTiming(response, log.startedAt, "MISS");
      }

      // ── Public content version stamp (drives client manifest cache-busting) ──
      // Read-through edge cache. The stamp is a cache-buster, not content: a
      // poll that is up to CONTENT_VERSION_EDGE_TTL_MS stale costs a student
      // nothing, because the value only names the `?v=` they should put on
      // their next manifest fetch. Leaving it uncached meant every poll billed
      // a Worker invocation AND an R2 read to read 40 bytes — and this is the
      // first Worker call on every page load. Freshness comes from the short
      // TTL plus eviction on publish (canonical keys make the delete exact),
      // so the stale window is bounded even without a realtime connection.
      if (request.method === "GET" && url.pathname === "/v1/content-version") {
        // The route takes no query params — strip them so a junk `?x=` cannot
        // fragment the cache into one entry per unique query string.
        const versionCacheKey = canonicalCacheKey(url.pathname, env.COHORT, env.COHORT_DEFAULT);
        const versionCacheEnabled = (await getCacheFlags(env)).enabled;
        try {
          if (versionCacheEnabled) {
            const cachedVersion = await caches.default.match(versionCacheKey);
            if (cachedVersion) return stampServerTiming(cachedVersion, log.startedAt, "HIT", origin);
          }
        } catch {}
        const version = await readContentVersion(env);
        const versionResponse = new Response(JSON.stringify({ version }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": `public, max-age=${CONTENT_VERSION_EDGE_TTL_MS / 1000}`,
            ...cors(origin),
            ...SECURITY_HEADERS,
            "cross-origin-resource-policy": "cross-origin",
          },
        });
        if (versionCacheEnabled) ctx.waitUntil(caches.default.put(versionCacheKey, versionResponse.clone()).catch(() => {}));
        return stampServerTiming(versionResponse, log.startedAt, "MISS");
      }

      // ── Public site config (R2-backed) ──
      // Students need the admin-edited `curriculum` (and any other config the
      // static bundle's file lags behind), so a read-only public copy of
      // `_osler.config.json` sits next to the content routes. No secrets live
      // in this file (cloud settings are URLs only), so it needs no auth —
      // same exposure class as the verbose security headers around it.
      if (request.method === "GET" && url.pathname === "/v1/config") {
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const stored = await readConfigForRequest<Record<string, unknown>>(env);
        if (!stored) return json({ error: "No config yet" }, 404, origin, log);
        // The curriculum is its own R2 doc now; overlay it so loadConfig's
        // single public payload keeps carrying the live plan (the stored
        // config no longer embeds it once the doc has been written).
        try {
          const cfg = { ...stored };
          const doc = await readCurriculumDoc(env);
          cfg.curriculum = { ...(cfg.curriculum as Record<string, unknown> | undefined), tracks: doc.tracks, tree: doc.tree, courses: doc.courses, updatedAt: doc.updatedAt };
          // Prices and plan names are public; the cohort host map and the paid
          // pack ids are not. See public-config.ts.
          return new Response(JSON.stringify(publicWorkerConfig(cfg)), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60", ...cors(origin), ...SECURITY_HEADERS },
          });
        } catch {
          // Curriculum doc unreadable: still serve the stored config so the
          // app boots with its bundled defaults instead of a 500.
          return new Response(JSON.stringify(publicWorkerConfig(stored)), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60", ...cors(origin), ...SECURITY_HEADERS },
          });
        }
      }

      // ── Public curriculum (standalone doc) ──
      // The tracker's picker and any student-facing consumer fetch the plan
      // directly; no auth (same exposure class as /v1/config above), no
      // secrets — just the teaching plan.
      if (request.method === "GET" && url.pathname === "/v1/curriculum") {
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const doc = await readCurriculumDoc(env);
        return new Response(JSON.stringify(doc), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60", ...cors(origin), ...SECURITY_HEADERS },
        });
      }

      // ── Public content manifests (R2-backed) ──
      if (request.method === "GET" && url.pathname.startsWith("/v1/content-manifests/")) {
        // Students only, for the same reason and in the same order as the
        // content route above: authorize, then look at the cache.
        if (!(await contentAccessGranted(request, env, ctx, url))) return json({ error: "Content requires a student session or guest credential" }, 401, origin, log);
        // Validate the path BEFORE the cache lookup and the rate limit: junk
        // paths should burn neither shared cache keyspace nor the caller's own
        // budget. (The content route already orders validation before its
        // limit; this matches it.)
        let manifestPath = url.pathname.slice("/v1/content-manifests/".length).replace(/\/{2,}/g, "/");
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        try { manifestPath = decodeURIComponent(manifestPath); } catch { return json({ error: "Not found" }, 404, origin, log); }
        const category = manifestPath.split("/")[0];
        const knownFile = /^manifest\.json$/i.test(manifestPath.split("/").slice(1).join("/"));
        if (!manifestPath || !category || !knownFile || !(category in CATEGORY_TYPE_MAP)) return json({ error: "Not found" }, 404, origin, log);
        if (manifestPath.includes("..") || manifestPath.includes("\\")) return json({ error: "Not found" }, 404, origin, log);
        // A manifest is a list, and a list has to OMIT what the reader cannot
        // open — a paid pack's title, path and counts are the pack's contents in
        // miniature. Filtering makes the body reader-specific, so on an instance
        // that sells anything this route answers from R2 and never from the
        // shared edge cache: a cached full manifest served to the next caller is
        // the exact mistake this exists to prevent.
        const billing = billingSettings();
        const paidConfigured = billing.paidPacks.length > 0;
        const manifestCacheEnabled = (await getCacheFlags(env)).enabled && !paidConfigured;
        const versioned = url.searchParams.has("v");
        // Normalized key: versioned keeps `?v=`, unversioned strips the query
        // so junk `?x=` can't fragment the cache.
        const manifestCacheKey = canonicalCacheKey(
          versioned
            ? `${url.pathname}?v=${encodeURIComponent(url.searchParams.get("v") ?? "")}`
            : url.pathname,
          env.COHORT,
          env.COHORT_DEFAULT,
        );
        try {
          if (manifestCacheEnabled) {
          const cached = await caches.default.match(manifestCacheKey);
          // Stamped like every other edge HIT: the client tells origin reads
          // apart from cache reads, and ACAO is rebuilt for this request's
          // origin instead of replaying the populating request's.
          if (cached) return stampServerTiming(cached, log.startedAt, "HIT", origin);
          }
        } catch {}
        // After the lookup, for the same reason as the content route: a class
        // behind one NAT mounting the same 5 category manifests generates
        // hundreds of edge hits in seconds, and charging those to one IP's
        // budget 429s the whole room while the cache is working. Meter the miss
        // — one R2 read per distinct manifest — not the hit.
        if (!rateLimit(ip, "content")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const r2Key = `content-manifests/${manifestPath}`;
        const obj = await env.CONTENT.get(r2Key);
        if (!obj) {
          const nf = json({ error: "Not found" }, 404, origin, log);
          try {
            // Same disturbed-stream trap as the content route below: clone
            // before moving the body, or the re-wrap 500s the 404.
            const neg = new Response(nf.clone().body, {
              status: 404,
              headers: { ...Object.fromEntries(nf.headers.entries()), "cache-control": `private, max-age=${CONTENT_NOT_FOUND_EDGE_TTL_S}` } as any,
            });
            if (manifestCacheEnabled) ctx.waitUntil(caches.default.put(manifestCacheKey, neg).catch(() => {}));
          } catch {}
          return stampServerTiming(nf, log.startedAt, "MISS", origin);
        }
        const objManifestEtag = (obj as unknown as { etag?: unknown }).etag;
        const manifestEtagHeader = typeof objManifestEtag === "string" && objManifestEtag ? (objManifestEtag.startsWith('"') ? objManifestEtag : `"${objManifestEtag}"`) : null;
        const manifestIfNoneMatch = request.headers.get("if-none-match");
        if (!paidConfigured && manifestEtagHeader && manifestIfNoneMatch && (manifestIfNoneMatch.trim() === "*" || manifestIfNoneMatch.split(",").map((s) => s.trim()).includes(manifestEtagHeader))) {
          return stampServerTiming(
            new Response(null, {
              status: 304,
              headers: { etag: manifestEtagHeader, "cache-control": versioned ? "private, max-age=31536000, immutable" : `private, max-age=${MANIFEST_UNVERSIONED_EDGE_TTL_MS / 1000}`, ...cors(origin), ...SECURITY_HEADERS } as any,
            }),
            log.startedAt, "MISS", origin,
          );
        }
        const manifestHeaders: Record<string, string> = {
          "content-type": "application/json",
          "cache-control": versioned
            ? "private, max-age=31536000, immutable"
            : `private, max-age=${MANIFEST_UNVERSIONED_EDGE_TTL_MS / 1000}, stale-while-revalidate=60`,
          ...(manifestEtagHeader ? { etag: manifestEtagHeader } : {}),
          ...cors(origin),
          ...SECURITY_HEADERS,
          vary: "x-osler-guest",
          "cross-origin-resource-policy": "cross-origin",
        };
        if (paidConfigured) {
          // Parsed, filtered, re-serialised: the reader gets the tree minus the
          // packs they cannot open. An unparseable manifest is served as it is —
          // it is already broken, and hiding it would send the app a 500.
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(await obj.text());
          } catch {
            parsed = null;
          }
          if (parsed) {
            const reader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
            const blocked = await blockedPacksFor({ db: env.DB, reader, billing });
            const { manifest: visible, filtered } = filterManifestTree(parsed, category, blocked);
            const { etag, ...withoutEtag } = manifestHeaders;
            void etag;
            return stampServerTiming(
              new Response(JSON.stringify(visible), {
                status: 200,
                headers: { ...withoutEtag, ...(filtered ? { "cache-control": "private, no-store" } : {}) } as any,
              }),
              log.startedAt, "BYPASS", origin,
            );
          }
        }
        const response = new Response(obj.body, { status: 200, headers: manifestHeaders as any });
        // Both versioned (immutable) and unversioned (short TTL) manifests
        // populate the edge cache after returning the R2 response so cold
        // loads do not pay cache-write latency on the critical path.
        if (manifestCacheEnabled) ctx.waitUntil(caches.default.put(manifestCacheKey, response.clone()).catch(() => {}));
        return stampServerTiming(response, log.startedAt, "MISS", origin);
      }

      // ── Google OAuth ──
      if (request.method === "GET" && url.pathname === "/v1/auth/google/start") {
        const returnTo = url.searchParams.get("returnTo") || "";
        let validatedReturnTo: URL | null = null;
        try { validatedReturnTo = new URL(returnTo); } catch { validatedReturnTo = null; }
        // Stranding JSON on the Worker origin leaves the user mid-sign-in
        // with no way back — when returnTo is valid, send them home with an
        // error flag instead. Only an unusable returnTo keeps the JSON.
        const startFail = (status: number, error: string): Response => {
          if (validatedReturnTo && originAllowed(validatedReturnTo.origin, requestOrigins(env))) {
            const rt = returnTo.replace(/\/$/, "");
            return Response.redirect(`${rt}${rt.includes("?") ? "&" : "/?"}cloudAuthError=google`, 302);
          }
          return json({ error }, status, origin, log);
        };
        if (!googleReady(env)) return startFail(503, "Google sign-in is not configured");
        // Each call inserts an oauth_states row - a D1 WRITE. Unthrottled, an
        // attacker could exhaust the free-tier daily write quota in hours,
        // taking down login/sync/audit for the whole instance.
        if (!rateLimit(ip, "auth:google:start")) return startFail(429, "Too many attempts");
        if (!validatedReturnTo) return json({ error: "Invalid return URL" }, 400, origin, log);
        // The return URL has to be one of this deployment's own origins. A
        // cohort host is one of them now; anything else is refused, so the
        // callback can never bounce a signed-in student to a host we do not
        // serve — which is the one way a session could leave the deployment.
        if (!originAllowed(validatedReturnTo.origin, requestOrigins(env))) return json({ error: "Invalid return URL" }, 400, origin, log);
        // Invite-only mode: the code rides the OAuth state. Validated here so a
        // bad code never costs a round trip to Google, and parked as the invite
        // id so the callback that creates the account can spend the use. The
        // gate is on creation only — an existing account signs in as before.
        let inviteId: string | null = null;
        if (accessSettings().mode === "invite") {
          const submitted = url.searchParams.get("invite") || "";
          const verdict = inviteVerdict(await findInviteByCode(env.DB, submitted), now());
          if (!verdict.usable) return startFail(403, "This instance is invite-only");
          inviteId = verdict.invite.id;
        }
        const state = `${id()}${id()}`;
        const nonce = `${id()}${id()}`;
        await env.DB.prepare("INSERT INTO oauth_states (state, nonce, return_to, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").bind(state, nonce, returnTo, now() + OAUTH_TTL_MS, now()).run();
        if (inviteId) {
          // Separate statement, and best-effort: an instance whose migrations
          // have not added the column still signs people in, and the callback
          // then refuses to create an account (see its invite check) instead of
          // creating one without a key.
          await env.DB.prepare("UPDATE oauth_states SET invite_id = ? WHERE state = ?").bind(inviteId, state).run().catch(() => {});
        }
        const authorize = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        authorize.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID || "", redirect_uri: workerCallback(env), response_type: "code", scope: "openid email profile", state, nonce, prompt: "select_account" }).toString();
        return Response.redirect(authorize.toString(), 302);
      }
      if (request.method === "GET" && url.pathname === "/v1/auth/google/callback") {
        const stateValue = url.searchParams.get("state") || "";
        const code = url.searchParams.get("code");
        const authState = await env.DB.prepare("SELECT * FROM oauth_states WHERE state = ? AND expires_at > ?").bind(stateValue, now()).first<any>();
        if (authState) await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?").bind(stateValue).run();
        // Every failure below redirects back to the app's login screen with a
        // machine-readable error — never a bare 500/JSON on the Worker origin,
        // which would strand the user mid-sign-in with no way back. Prefer the
        // stored return_to (already origin-pinned at /start time); fall back
        // to /login when the state itself is missing or expired.
        const googleFail = (code: "google" | "email_claimed" | "invite"): Response => {
          const rt = typeof authState?.return_to === "string" ? authState.return_to : "";
          if (rt) {
            const rtHasQuery = rt.includes("?");
            const rtBase = rt.replace(/\/$/, "");
            return Response.redirect(`${rtBase}${rtHasQuery ? "&" : "/?"}cloudAuthError=${code}`, 302);
          }
          return Response.redirect(`${(origin || env.ALLOWED_ORIGIN).replace(/\/$/, "")}/login?cloudAuthError=${code}`, 302);
        };
        try {
          // Google sends ?error=access_denied when the user cancels consent.
          const googleError = url.searchParams.get("error");
          if (googleError) {
            log.info("google consent denied", { error: googleError });
            return googleFail("google");
          }
          if (!authState || !code || !googleReady(env)) {
            log.info("google callback missing state/code", { hasState: !!authState, hasCode: !!code });
            return googleFail("google");
          }
          // return_to may itself carry a query (e.g. /login?next=/admin/email
          // from the admin panel) — append with & then, not /?.
          const form = new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID || "", client_secret: env.GOOGLE_CLIENT_SECRET || "", redirect_uri: workerCallback(env), grant_type: "authorization_code" });
          const response = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
          if (!response.ok) {
            log.info("google token exchange failed", { status: response.status });
            return googleFail("google");
          }
          const tokenResponse: any = await response.json();
          const claims = await verifyGoogleIdToken(tokenResponse.id_token, env, authState.nonce);
          // Invite-only mode, the creation case. An account that already exists
          // signs in unchanged; a sign-in that would CREATE one needs the use
          // the start route parked on the state row, claimed before the insert
          // and given back if the insert does not happen.
          let claimedInvite: InviteRow | null = null;
          if (accessSettings().mode === "invite") {
            const parked = typeof authState.invite_id === "string" && authState.invite_id ? authState.invite_id : "";
            const parkedInvite = parked ? await env.DB.prepare("SELECT * FROM invites WHERE id = ?").bind(parked).first<InviteRow>() : null;
            const gate = googleSignInGate({
              settings: accessSettings(),
              accountExists: await googleAccountExists(env, claims),
              parkedInvite,
              nowMs: now(),
            });
            if (gate.action === "refuse") {
              log.info("google sign-in refused: invite required", { reason: gate.reason });
              return googleFail("invite");
            }
            if (gate.invite) {
              if (!await claimInviteUse(env.DB, gate.invite.id, now())) return googleFail("invite");
              claimedInvite = gate.invite;
            }
          }
          const user = await googleUser(env, claims, claimedInvite?.cohort_id);
          if (!user && claimedInvite) {
            // The account was not created (or the linking guard refused), so
            // the use goes back: a spent use on a single-use invite is a person
            // who cannot join.
            await releaseInviteUse(env.DB, claimedInvite.id).catch(() => {});
            return googleFail("email_claimed");
          }
          if (user && claimedInvite) {
            await env.DB.prepare("INSERT INTO invite_uses (id, invite_id, user_id, used_at) VALUES (?, ?, ?, ?)").bind(id(), claimedInvite.id, user.id, now()).run().catch(() => {});
            await auditLog(env, user.id, "redeem_invite", claimedInvite.id, { cohortId: claimedInvite.cohort_id, via: "google" }, log);
          }
          if (!user) return googleFail("email_claimed");
          const ticket = await createAuthHandoff(env, user.id);
          // Ticket travels in the URL fragment, not the query — fragments are
          // never sent to servers (no access logs, no Referer leakage).
          const rtHasQuery = authState.return_to.includes("?");
          const rtBase = authState.return_to.replace(/\/$/, "");
          return Response.redirect(`${rtBase}${rtHasQuery ? "" : "/"}#cloudAuth=${encodeURIComponent(ticket)}`, 302);
        } catch (error: any) {
          // Certs fetch failure, id_token verification throw, D1 error — all
          // land here instead of a 500 on the Worker origin.
          log.info("google callback failed", { error: String(error?.message || error) });
          return googleFail("google");
        }
      }
      if (request.method === "POST" && url.pathname === "/v1/auth/google/consume") {
        if (!rateLimit(ip, "auth:google:consume")) return json({ error: "Too many attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const ticket = typeof body.ticket === "string" ? body.ticket : "";
        const handoff = ticket && await env.DB.prepare("SELECT * FROM auth_handoffs WHERE ticket_hash = ? AND used_at IS NULL AND expires_at > ?").bind(await sha256(ticket), now()).first<any>();
        if (!handoff) return json({ error: "This sign-in link is invalid or expired" }, 400, origin, log);
        const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(handoff.user_id).first<any>();
        if (!user) return json({ error: "This sign-in link is invalid or expired" }, 400, origin, log);
        // Mint the session BEFORE burning the ticket: a transient D1 failure
        // during issuance must leave the ticket retryable instead of forcing
        // the user back through Google. The conditional update keeps replay
        // protection — a raced duplicate spends zero rows and gets a 400.
        const session = await issueSessionWithRefresh(user, env, request.headers.get("user-agent"));
        const spent = await env.DB.prepare("UPDATE auth_handoffs SET used_at = ? WHERE id = ? AND used_at IS NULL").bind(now(), handoff.id).run();
        if ((spent.meta?.changes ?? 0) === 0) return json({ error: "This sign-in link is invalid or expired" }, 400, origin, log);
        return json(session, 200, origin, log);
      }

      // ── Username availability ──
      if (request.method === "GET" && url.pathname === "/v1/auth/username-available") {
        if (!rateLimit(ip, "auth:register")) return json({ error: "Too many attempts" }, 429, origin, log);
        const username = url.searchParams.get("username")?.trim() || "";
        if (!validUsername(username)) return json({ available: false }, 200, origin, log);
        const existing = await env.DB.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").bind(username).first();
        return json({ available: !existing }, 200, origin, log);
      }

      // ── Registration ──
      if (request.method === "POST" && url.pathname === "/v1/auth/register") {
        if (!rateLimit(ip, "auth:register")) return json({ error: "Too many registration attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const username = String(body.username || "").trim();
        const email = body.email ? String(body.email).trim().toLowerCase() : null;
        const displayName = String(body.displayName || username).trim().slice(0, 80);
        if (!validUsername(username) || !validEmail(email) || !validPassword(body.password) || !displayName) return json({ error: "Invalid registration details" }, 400, origin, log);
        // An instance that requires an address refuses here, before Turnstile
        // and before any invite use is claimed: a refusal must not spend a
        // single-use code or a siteverify call on a request that cannot land.
        const emailRefusal = emailRequirementRefusal(accessSettings(), email);
        if (emailRefusal) return json(emailRefusal, 400, origin, log);
        if (!await verifyTurnstile(body.turnstileToken, env, "osler-auth")) return json({ error: "Verification failed" }, 400, origin, log);
        // Invite-only mode. Checked after Turnstile (a bot never reaches the
        // invite lookup) and before anything is written. The refusal says the
        // code cannot be used and never whether it exists, so the endpoint is
        // not an oracle for guessing codes.
        let invite: InviteRow | null = null;
        if (accessSettings().mode === "invite") {
          const submitted = typeof body.inviteCode === "string" ? body.inviteCode : "";
          const verdict = inviteVerdict(await findInviteByCode(env.DB, submitted), now());
          if (!verdict.usable) return json({ error: INVITE_REFUSED_MESSAGE, code: "invite_required" }, 403, origin, log);
          invite = verdict.invite;
          // Take the use BEFORE creating the account: two people racing for the
          // last use of one code cannot both win, and a use that is taken and
          // then fails is given back below.
          if (!await claimInviteUse(env.DB, invite.id, now())) {
            return json({ error: INVITE_REFUSED_MESSAGE, code: "invite_required" }, 403, origin, log);
          }
        }
        const userId = id(); const password = await passwordHash(body.password);
        try {
          await env.DB.prepare("INSERT INTO users (id, username, email, display_name, password_hash, password_salt, has_password, sync_shard, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)").bind(userId, username, email, displayName, password.hash, password.salt, syncShardForUserId(userId), now(), now(), invite?.cohort_id || "default").run();
        } catch {
          // The account was not created, so the use it claimed goes back: a
          // spent use on a single-use invite is a person who cannot join.
          if (invite) await releaseInviteUse(env.DB, invite.id).catch(() => {});
          return json({ error: "That username or email is already in use" }, 409, origin, log);
        }
        if (invite) {
          // The audit row outlives the account: the invite spent a use whether
          // or not that person stays.
          await env.DB.prepare("INSERT INTO invite_uses (id, invite_id, user_id, used_at) VALUES (?, ?, ?, ?)").bind(id(), invite.id, userId, now()).run().catch(() => {});
          await auditLog(env, userId, "redeem_invite", invite.id, { cohortId: invite.cohort_id, via: "register" }, log);
        }
        const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<any>();
        // Email signups verify before their first session: the account is
        // created and the link goes out, but no session is issued — a wallet
        // of unverified bot accounts stays inert. (Signup is username-only;
        // this path covers direct API use.) Username-only signups have
        // nothing to verify and sign straight in. Best-effort mail: an
        // outage must never fail the registration itself.
        if (email) {
          const mailed = await issueVerifyEmail(env, userId, email, true);
          // Withhold the session only when a challenge can actually be
          // delivered. A configured-but-failing relay still enters verification
          // mode — but the next login reissues the mail once the relay is
          // healthy, so the user is not permanently stranded. Signing straight
          // in on any delivery failure would let an unverified address gain a
          // session, defeating the ownership check.
          if (!mailed && !(await emailVerificationRequired(env))) {
            return json(await issueSessionWithRefresh(user, env, request.headers.get("user-agent")), 201, origin, log);
          }
          return json({ ok: true, verifySent: mailed }, 201, origin, log);
        }
        return json(await issueSessionWithRefresh(user, env, request.headers.get("user-agent")), 201, origin, log);
      }

      // ── Login ──
      if (request.method === "POST" && url.pathname === "/v1/auth/login") {
        if (!rateLimit(ip, "auth:login")) return json({ error: "Too many login attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const identifier = String(body.identifier || "").trim();
        if (!identifier || !validPassword(body.password)) return json({ error: "Invalid username or password" }, 401, origin, log);
        // Distributed brute-force guard: identifier+IP pairs locked in D1
        // after repeated consecutive failures (shared across all isolates).
        // The identifier is lowercased for both the lockout key AND the user
        // lookup below, so "Admin"/"ADMIN" rotations can't spread attempts
        // across separate lockout rows for the same account.
        const identifierKey = identifier.toLowerCase();
        if (!(await loginLockoutCheck(env, identifierKey, ip))) {
          await verifyDummyPassword(body.password);
          return json({ error: "Too many failed attempts - try again later" }, 429, origin, log);
        }
        if (!await verifyTurnstile(body.turnstileToken, env, "osler-auth")) return json({ error: "Verification failed" }, 400, origin, log);
        // COLLATE NOCASE handles ASCII case-insensitivity; lowercasing first
        // keeps the lookup consistent with the lockout key.
        const user = await env.DB.prepare("SELECT * FROM users WHERE has_password = 1 AND (username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE)").bind(identifierKey, identifierKey).first<any>();
        if (!user) {
          await verifyDummyPassword(body.password);
          await loginFailureRecord(env, identifierKey, ip);
          return json({ error: "Invalid username or password" }, 401, origin, log);
        }
        if (!(await passwordMatches(body.password, user.password_salt, user.password_hash))) {
          await loginFailureRecord(env, identifierKey, ip);
          return json({ error: "Invalid username or password" }, 401, origin, log);
        }
        await loginFailureClear(env, identifierKey, ip);
        // Anti-spam gate: an account with an unverified email address can't
        // sign in — mass-registered bot accounts stay inert and never build
        // sessions, sync rows, or mail volume. Username-only accounts (no
        // email) and Google-provisioned accounts (stamped at link time) are
        // unaffected. An outstanding valid link is reused; otherwise a new
        // one is mailed. The resend form is always available. The password was
        // correct, so this reveals
        // nothing beyond what the requester already proved. Skipped entirely
        // when the instance has no way to deliver the challenge.
        if (user.email && !user.email_verified_at && (await emailVerificationRequired(env))) {
          await issueVerifyEmail(env, user.id, user.email);
          return json({ error: "Verify your email address to sign in — use the link we sent, or request a new one.", code: "email_unverified" }, 403, origin, log);
        }
        return json(await issueSessionWithRefresh(user, env, request.headers.get("user-agent")), 200, origin, log);
      }

      // ── Sign in with a one-time code ──
      //
      // An alternative to the password, not a replacement for it: the form
      // keeps the password beside it, and this path never creates an account,
      // so it cannot become a way around an invite-only door.
      if (request.method === "POST" && url.pathname === "/v1/auth/code/request") {
        if (!rateLimit(ip, "auth:code:request")) return json({ error: "Too many attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        // The same challenge every unauthenticated mail-triggering endpoint
        // carries: without it this is a way to make a stranger's inbox buzz.
        if (!await verifyTurnstile(body.turnstileToken, env, "osler-auth")) return json({ error: "Verification failed" }, 400, origin, log);
        if (!(await emailEnabled(env))) return json({ error: "Email is disabled" }, 400, origin, log);
        const address = String(body.email || "").trim().toLowerCase();
        // From here the answer is always {ok:true}. Whether an address has an
        // account is not something this endpoint may tell anyone — the same
        // rule the password-reset request already follows.
        if (validEmail(address) && emailProviderReady(env)) {
          const user = await env.DB.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").bind(address).first<any>();
          if (user) {
            const issued = await issueLoginCode(env.DB, { userId: user.id, purpose: "login", nowMs: now() });
            // A cooldown means a code went out a moment ago and is already in
            // the inbox; sending another would only invalidate it.
            if ("code" in issued) {
              const mail = loginCodeEmail(issued.code);
              try {
                const sent = await sendEmail(emailEnv(env), env.DB, { to: address, subject: "Your Osler sign-in code", text: mail.text, html: mail.html });
                // A failed delivery must not leave a live code nobody saw, nor
                // spend the cooldown against the retry.
                if (!sent.ok) await releaseLoginCode(env.DB, user.id, "login", issued.code);
              } catch (error) {
                console.error("login-code email send failed:", error);
                await releaseLoginCode(env.DB, user.id, "login", issued.code);
              }
            }
          }
        }
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/auth/code/verify") {
        if (!rateLimit(ip, "auth:code")) return json({ error: "Too many attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        // One refusal covers a wrong code, an expired one, one already spent,
        // an address with no account, and an address whose code is exhausted.
        // Telling them apart would turn this into an oracle for which
        // addresses have accounts.
        const refused = json({ error: "That code is not valid or has expired", code: "code_invalid" }, 401, origin, log);
        const address = String(body.email || "").trim().toLowerCase();
        const code = normalizeLoginCode(body.code);
        if (!validEmail(address) || !code) return refused;
        const user = await env.DB.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").bind(address).first<any>();
        if (!user) return refused;
        const spent = await spendLoginCode(env.DB, { userId: user.id, purpose: "login", code, nowMs: now() });
        if (!spent.ok) return refused;
        // Completing the code proves the mailbox, which is the same thing a
        // Google link proves — so an address that was never verified is
        // verified now. That is what lets a student whose first verification
        // mail went to spam get in without an operator resetting anything.
        await env.DB.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").bind(now(), user.id).run().catch(() => {});
        const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first<any>() ?? user;
        return json(await issueSessionWithRefresh(fresh, env, request.headers.get("user-agent")), 200, origin, log);
      }

      // ── Logout ──
      if (request.method === "POST" && url.pathname === "/v1/auth/logout") {
        const session = await requireUser(request, env, ctx); if (session) await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").bind(now(), session.sessionId).run();
        // This device signs out fully: its refresh token dies too, so a
        // sibling tab can't silently re-authenticate behind the logout.
        const logoutBody = await readJson(request).catch(() => ({}));
        if (typeof logoutBody.refreshToken === "string" && logoutBody.refreshToken.length >= 32) {
          await env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL").bind(now(), await sha256(logoutBody.refreshToken)).run();
        }
        return json({ ok: true }, 200, origin, log);
      }

      // ── Session refresh (sliding expiry) ──
      // Accepts the current (possibly just-expired) bearer token, validates
      // the signature + session row, and returns a brand-new session. Lets
      // the client rotate a token before/after expiry instead of forcing a
      // full re-login — see refreshSession() for the exact semantics.
      if (request.method === "POST" && url.pathname === "/v1/auth/refresh") {
        if (!rateLimit(ip, "auth:refresh")) return json({ error: "Too many attempts" }, 429, origin, log);
        const refreshed = await refreshSession(request, env);
        if (!refreshed) return json({ error: "Session is no longer valid — please sign in again" }, 401, origin, log);
        return json(refreshed, 200, origin, log);
      }

      // ── Long-lived refresh-token rotation ("remember me") ──
      // Swaps the device's opaque refresh token for a brand-new session +
      // refresh token pair. This is what keeps users signed in for months:
      // the client calls it whenever the short-lived session lapses (boot,
      // proactive loop, sync 401) without ever bothering the user.
      if (request.method === "POST" && url.pathname === "/v1/auth/refresh-token") {
        if (!rateLimit(ip, "auth:refresh")) return json({ error: "Too many attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const rotated = await rotateViaRefreshToken(String(body.refreshToken || ""), env, request.headers.get("user-agent"));
        if (!rotated) return json({ error: "Session is no longer valid — please sign in again", code: "refresh_revoked" }, 401, origin, log);
        return json(rotated, 200, origin, log);
      }

      // ── Password reset ──
      if (request.method === "POST" && url.pathname === "/v1/auth/reset/request") {
        if (!rateLimit(ip, "auth:reset")) return json({ error: "Too many reset attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const email = String(body.email || "").trim().toLowerCase();
        // Fail closed on the challenge regardless of email validity so a bot
        // can't probe or mail-bomb the endpoint without first solving
        // Turnstile. Account existence is still never revealed (ok:true below).
        if (!await verifyTurnstile(body.turnstileToken, env, "osler-auth")) return json({ error: "Verification failed" }, 400, origin, log);
        if (!(await emailEnabled(env))) return json({ error: "Email is disabled" }, 400, origin, log);
        if (validEmail(email)) {
          const user = await env.DB.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").bind(email).first<any>();
          if (user && emailProviderReady(env) && env.APP_ORIGIN) {
            const token = `${id()}${id()}`; const expiresAt = now() + RESET_TTL_MS;
            // Revoke any earlier outstanding reset links before issuing a fresh
            // one, so a compromised old link dies the moment a new reset is
            // requested instead of remaining usable for its full TTL.
            await env.DB.batch([
              env.DB.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL").bind(now(), user.id),
              env.DB.prepare("INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").bind(id(), user.id, await sha256(token), expiresAt, now()),
            ]);
            const link = `${env.APP_ORIGIN.replace(/\/$/, "")}/?reset=${encodeURIComponent(token)}`;
            try {
              const { html, text } = passwordResetEmail(link);
              await sendEmail(emailEnv(env), env.DB, { to: user.email, subject: "Reset your Osler password", text, html });
            } catch (error) {
              // A Resend outage must not surface as a 500 — that would flip the
              // always-{ok:true} no-enumeration contract into an account-existence
              // oracle for the outage's duration. The token simply goes undelivered
              // and expires; the next request revokes it anyway.
              console.error("password-reset email send failed:", error);
            }
          }
        }
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/auth/reset/confirm") {
        if (!rateLimit(ip, "auth:reset")) return json({ error: "Too many reset attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        // Setting a new password is a high-value action — require a fresh
        // challenge even though the reset link itself is already a bearer of intent.
        if (!await verifyTurnstile(body.turnstileToken, env, "osler-auth")) return json({ error: "Verification failed" }, 400, origin, log);
        if (typeof body.token !== "string" || !validPassword(body.password)) return json({ error: "Invalid reset request" }, 400, origin, log);
        const row = await env.DB.prepare("SELECT * FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").bind(await sha256(body.token), now()).first<any>();
        if (!row) return json({ error: "This reset link is invalid or expired" }, 400, origin, log);
        const password = await passwordHash(body.password);
        // CAS-spend the token FIRST so two concurrent confirms cannot both
        // reset the password — only the first to spend the token wins.
        const spentAt = now();
        const spent = await env.DB.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL").bind(spentAt, row.id).run();
        if ((spent.meta?.changes ?? 0) < 1) {
          return json({ error: "This reset link is invalid or expired" }, 400, origin, log);
        }
        try {
          await env.DB.batch([
            env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ?, has_password = 1, updated_at = ? WHERE id = ?").bind(password.hash, password.salt, now(), row.user_id),
            env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), row.user_id),
            env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), row.user_id),
          ]);
        } catch (error) {
          // Compensate the spend so a transient batch failure does not burn
          // the link and leave the user unable to retry. Guarded by the exact
          // spend value so a concurrent confirm cannot be undone.
          try {
            await env.DB.prepare("UPDATE password_reset_tokens SET used_at = NULL WHERE id = ? AND used_at = ?").bind(row.id, spentAt).run();
          } catch { /* best effort */ }
          throw error;
        }
        return json({ ok: true }, 200, origin, log);
      }

      // ── Email verification ──
      if (request.method === "POST" && url.pathname === "/v1/auth/verify/request") {
        if (!rateLimit(ip, "auth:register")) return json({ error: "Too many attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        // Verifying sends an email that could otherwise be used to mail-bomb a
        // victim — gate it on the challenge like every other unauthenticated
        // mail-triggering endpoint.
        if (!await verifyTurnstile(body.turnstileToken, env, "osler-auth")) return json({ error: "Verification failed" }, 400, origin, log);
        if (!(await emailEnabled(env))) return json({ error: "Email is disabled" }, 400, origin, log);
        const email = String(body.email || "").trim().toLowerCase();
        if (!validEmail(email)) return json({ error: "Invalid email" }, 400, origin, log);
        const user = await env.DB.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE AND email_verified_at IS NULL").bind(email).first<any>();
        // A fresh link is issued each time; the old token is revoked only
        // after the new mail is delivered. Report actual delivery so the UI
        // cannot claim success when mail was not sent.
        const verified = user ? await issueVerifyEmail(env, user.id, email, true) : true;
        return json({ ok: true, verifySent: verified }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/auth/verify/confirm") {
        if (!rateLimit(ip, "auth:register")) return json({ error: "Too many attempts" }, 429, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        if (typeof body.token !== "string" || !body.token) return json({ error: "Invalid verification request" }, 400, origin, log);
        const row = await env.DB.prepare("SELECT * FROM email_verify_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").bind(await sha256(body.token), now()).first<any>();
        if (!row) return json({ error: "This verification link is invalid or expired" }, 400, origin, log);
        // The token proves ownership of row.email — not of whatever address
        // the user has since switched to. If the account's current email no
        // longer matches, the link is stale: reject instead of marking an
        // address the user may not own as verified.
        const user = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(row.user_id).first<{ email: string | null }>();
        const currentEmail = (user?.email ?? "").toLowerCase();
        const tokenEmail = String(row.email ?? "").toLowerCase();
        if (!currentEmail || !tokenEmail || currentEmail !== tokenEmail) {
          return json({ error: "This verification link was issued for a different email address" }, 400, origin, log);
        }
        // Self-validating writes: if the address changed between the check
        // above and here, or another request spent the token first, the
        // guarded UPDATE touches no row and we refuse instead of stamping a
        // different (possibly attacker-controlled) address as verified.
        const applied = await env.DB.batch([
          env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ? AND email = ? COLLATE NOCASE")
            .bind(now(), row.user_id, tokenEmail),
          env.DB.prepare("UPDATE email_verify_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL")
            .bind(now(), row.id),
        ]);
        if ((applied[0]?.meta?.changes ?? 0) < 1 || (applied[1]?.meta?.changes ?? 0) < 1) {
          return json({ error: "This verification link is invalid or expired" }, 400, origin, log);
        }
        return json({ ok: true, verified: true }, 200, origin, log);
      }

      // ── Search (M8) ──
      if (request.method === "GET" && url.pathname === "/v1/search") {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        // users/audit scopes are privileged recon — students get content only.
        const requestedTypes = (url.searchParams.get("types") || "content").split(",");
        const privileged = isAdmin(session);
        const types = requestedTypes.filter((t) => t === "content" || (privileged && (t === "users" || t === "audit")));
        if (!types.includes("content")) url.searchParams.set("types", privileged ? requestedTypes.join(",") : "");
        else url.searchParams.set("types", types.join(","));
        if (!rateLimit(ip, "search")) return json({ error: "Too many requests" }, 429, origin, log);
        return handleSearch(request, env, session, log);
      }

      // ── Guest content credential (pre-auth) ──
      // POST /v1/guest/token — a guest has no account, but course content is
      // for students only. This mints the signed credential the content routes
      // accept (see guest-credential.ts). One HMAC, no D1 row: guest browsing
      // must never spend the account-wide daily write budget. Turnstile gates
      // it when Turnstile is enabled; otherwise it is a plain mint, because the
      // whole point is that reading content needs no account.
      if (request.method === "POST" && url.pathname === "/v1/guest/token") {
        if (!rateLimit(ip, "guest:token")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const body = await readJson(request).catch(() => null);
        // Renewal: a device that already holds a credential (or held one within
        // the grace window) may refresh it without a new bot check. Turnstile
        // gates FIRST issuance, not the weekly renewal that would otherwise
        // demand a challenge the app has no UI for mid-session.
        const presented = typeof body?.refresh === "string" ? body.refresh : guestTokenFromRequest(request, url);
        const renewing = await verifyGuestToken(env, presented, GUEST_RENEW_GRACE_MS);
        // A renewal chain has an age. On an instance that has CLOSED its
        // anonymous tier a renewal is a deliberate exception for a device
        // already inside — and an unbounded exception is not a device, it is a
        // permanent key that anyone holding a copied URL can keep alive, with
        // `worker.guestEpoch` as the only way to take it back. So the chain
        // stops at the operator's horizon (default 180 days, see access.ts).
        // Open instances are untouched: the cap is null unless the tier is
        // closed, so their renewal behaviour is exactly what it was.
        const renewalCapMs = guestRenewalCapMs(accessSettings());
        if (renewing && renewalCapMs !== null) {
          const chainStart = renewing.firstIssuedAt || renewing.exp - GUEST_TOKEN_TTL_MS;
          if (now() - chainStart >= renewalCapMs) {
            return json({ error: GUEST_CHAIN_EXHAUSTED_MESSAGE, code: "guest_chain_expired" }, 403, origin, log);
          }
        }
        // Invite-only mode closes the anonymous tier: a guest credential reads
        // content without an account, which is the door this mode is closing.
        // A renewal still goes through, so a device already inside keeps
        // working until its credential lapses instead of breaking mid-session.
        if (!renewing && !guestsOpen(accessSettings())) {
          const settings = accessSettings();
          return json({ error: settings.emailRequired ? EMAIL_REQUIRED_GUEST_MESSAGE : "This instance is invite-only. Ask for an invite to read content." }, 403, origin, log);
        }
        let mintSession: SessionRow | null = null;
        if (!renewing && env.TURNSTILE_ENABLED === "true") {
          // A signed-in student is not a bot and has no widget to solve: the
          // guest challenge exists for callers with no credential at all. The
          // only mint path used to be the guest login screen, so a student who
          // opened the site in a fresh browser (no credential in storage yet)
          // got 401 on every pack and every image. A session is proof enough —
          // the same shape /v1/guest/presence already uses. Turnstile still
          // gates every caller that has neither a credential nor a session.
          mintSession = await requireUser(request, env, ctx).catch(() => null);
          if (!mintSession) {
            const turnstileToken = typeof body?.turnstileToken === "string" ? body.turnstileToken : undefined;
            if (!await verifyTurnstile(turnstileToken, env, "osler-guest")) return json({ error: "Verification failed" }, 400, origin, log);
          }
        }
        // The credential is stamped with THIS host's cohort, so this is the one
        // place where a credential for one cohort could become a credential for
        // another: a device renewing 2026's credential on 2027's host, or a
        // student signed in to 2026 asking 2027 for one. Refuse rather than
        // re-stamp — the cohort a credential carries is the cohort it was
        // minted for, and the content gate trusts that claim on its own.
        if (renewing || mintSession) {
          const identity = renewing
            ? { kind: "guest" as const, cohort: renewing.cohort }
            : { kind: "session" as const, cohort: mintSession!.user.cohort_id };
          const allowed = mayMintForCohort({
            staff: !renewing && isAdminOrContent(mintSession),
            ...identity,
            current: env.COHORT ?? DEFAULT_COHORT,
            instanceDefault: env.COHORT_DEFAULT ?? DEFAULT_COHORT,
          });
          if (!allowed) return json({ error: COHORT_CREDENTIAL_REFUSED }, 403, origin, log);
        }
        // A renewal keeps the presented credential's contributor id, so stats
        // dedup and presence see one stable guest per device (see mintGuestToken).
        const minted = await mintGuestToken(env, undefined, renewing?.aid, env.COHORT, renewing?.firstIssuedAt);
        if (!minted) return json({ error: "Worker is not configured" }, 503, origin, log);
        return json({ ok: true, token: minted.token, expiresAt: minted.expiresAt }, 200, origin, log);
      }

      // ── Guest Turnstile gate (pre-auth) ──
      // POST /v1/guest/verify — guest (local-only) sessions have no account,
      // but they still must pass the bot check. Mirrors the auth endpoints'
      // fail-closed Turnstile verification: when TURNSTILE_ENABLED is off the
      // call passes and guests are unaffected. The response also carries a
      // content credential so the guest login path gets both in one round trip.
      if (request.method === "POST" && url.pathname === "/v1/guest/verify") {
        if (!guestsOpen(accessSettings())) {
          const settings = accessSettings();
          return json({ error: settings.emailRequired ? EMAIL_REQUIRED_GUEST_MESSAGE : "This instance is invite-only. Ask for an invite to read content." }, 403, origin, log);
        }
        if (!rateLimit(ip, "guest")) return json({ error: "Too many requests" }, 429, origin, log);
        const body = await readJson(request).catch(() => null);
        if (!body || typeof body.turnstileToken !== "string") return json({ error: "Invalid request" }, 400, origin, log);
        if (!await verifyTurnstile(body.turnstileToken, env, "osler-guest")) return json({ error: "Verification failed" }, 400, origin, log);
        const minted = await mintGuestToken(env, undefined, undefined, env.COHORT);
        return json({ ok: true, ...(minted ? { token: minted.token, expiresAt: minted.expiresAt } : {}) }, 200, origin, log);
      }

      // ── Media token (pre-auth) ──
      // POST /v1/media/token — the credential that rides in a content URL.
      // Minted from a valid session or a valid guest credential, signed rather
      // than stored (no D1 row), valid 15 minutes. The client mints one per
      // open tab roughly every 12 minutes, so this must stay one HMAC.
      if (request.method === "POST" && url.pathname === "/v1/media/token") {
        if (!rateLimit(ip, "media:token")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const mediaGuest = await verifyGuestToken(env, guestTokenFromRequest(request, url));
        const mediaSession = mediaGuest ? null : await requireUser(request, env, ctx).catch(() => null);
        if (!mediaGuest && !mediaSession) return json({ error: "Authentication required" }, 401, origin, log);
        // Same rule as the guest mint: the token is stamped with this host's
        // cohort, and the content gate accepts a media token on that claim
        // alone — so a token minted here has to be one this identity could have
        // read with. Without this, a student signed in to one cohort could mint
        // a media token on another cohort's host and read it.
        const mediaAllowed = mayMintForCohort({
          staff: isAdminOrContent(mediaSession),
          kind: mediaGuest ? "guest" : "session",
          cohort: mediaGuest ? mediaGuest.cohort : mediaSession!.user.cohort_id,
          current: env.COHORT ?? DEFAULT_COHORT,
          instanceDefault: env.COHORT_DEFAULT ?? DEFAULT_COHORT,
        });
        if (!mediaAllowed) return json({ error: COHORT_CREDENTIAL_REFUSED }, 403, origin, log);
        // A guest keeps its contributor id, the same rule the renewal follows,
        // so stats dedup and presence still see one guest per device.
        const mintedMedia = await mintMediaToken(env, undefined, mediaGuest?.aid, env.COHORT);
        if (!mintedMedia) return json({ error: "Worker is not configured" }, 503, origin, log);
        return json({ ok: true, token: mintedMedia.token, expiresAt: mintedMedia.expiresAt }, 200, origin, log);
      }

      // ── Guest presence (pre-auth) ──
      // POST /v1/guest/presence — local-only guests report {aid, displayName}
      // (client-throttled to ~once/day per device) so the admin panel can
      // count guests by name. Stats-only: a missing table (migration 0005
      // not yet applied) or any other failure still returns ok — reporting
      // must never break the login flow.
      //
      // Requires a guest credential (or a session): an unauthenticated row
      // write keyed by a client-chosen id is both a write-budget flood vector
      // and a way to invent guests. With a credential the id is the one the
      // worker issued, so a caller cannot stuff the table with names.
      if (request.method === "POST" && url.pathname === "/v1/guest/presence") {
        if (!rateLimit(ip, "guest")) return json({ error: "Too many requests" }, 429, origin, log);
        const presenceGuest = await verifyGuestToken(env, guestTokenFromRequest(request, url));
        const presenceSession = presenceGuest ? null : await requireUser(request, env, ctx).catch(() => null);
        if (!presenceGuest && !presenceSession) return json({ error: "Guest credential required" }, 401, origin, log);
        const body = await readJson(request).catch(() => null);
        // The row's key is never the client's to choose. A guest uses the id its
        // credential carries; a signed-in caller gets the same server-derived
        // hash qstats uses, so one account cannot write a presence row per
        // made-up id (and cannot invent guest names on the admin panel).
        let aid = presenceGuest?.aid ?? "";
        if (!presenceGuest && presenceSession) {
          const digest = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(`${env.JWT_SECRET}:presence:${presenceSession.user.id}`),
          );
          aid = [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
        }
        const displayName = typeof body?.displayName === "string" ? body.displayName.trim().slice(0, 40) : "";
        if (!aid || !displayName) return json({ error: "Invalid request" }, 400, origin, log);
        // Both budgets are advisory caps: at the ceiling the report is dropped
        // (the panel undercounts) instead of failing the client or eating the
        // write quota login and sync need. The per-credential budget is what
        // stops one device from spending the shared backstop alone.
        const presenceBudget = guestWriteCounter(aid);
        if (!(await dailyWriteCountOk(env, presenceBudget, planLimits().guestWriteDailyCap))
          || !(await dailyWriteCountOk(env, "unauth", unauthWriteDailyCapFor(!!presenceSession)))
          || !(await dailyWriteCountOk(env, "guest_presence", planLimits().guestPresenceDailyWriteCap))) {
          return json({ ok: true }, 200, origin, log);
        }
        try {
          const t = now();
          await env.DB.prepare(
            "INSERT INTO guest_presence (aid, display_name, first_seen_at, last_seen_at, report_count) VALUES (?, ?, ?, ?, 1) ON CONFLICT(aid) DO UPDATE SET display_name = excluded.display_name, last_seen_at = excluded.last_seen_at, report_count = report_count + 1"
          ).bind(aid, displayName, t, t).run();
          // The counters live in the telemetry database, which is a different
          // D1 binding on a sharded instance — so they cannot ride the upsert's
          // batch. Best-effort, like the row itself.
          await bumpDailyCounter(env, presenceBudget, 1);
          await bumpDailyCounter(env, "unauth", 1);
          await bumpDailyCounter(env, "guest_presence", 1);
        } catch (e) {
          log.warn("guest_presence upsert failed", { error: String(e) });
        }
        return json({ ok: true }, 200, origin, log);
      }

      // ── Analytics ingest (pre-auth) ──
      // POST /v1/analytics/events — performance metrics only, no PII. Must
      // sit BEFORE the authenticated-route gate: the deployed app runs most
      // sessions as guests (local-only), and those would otherwise 401 before
      // anything reached the database. Guests are rate-limited per IP; the
      // global daily write cap (plan-limits.ts) backstops abuse.
      if (request.method === "POST" && url.pathname === "/v1/analytics/events") {
        if (!rateLimit(ip, "analytics")) return json({ error: "Too many requests" }, 429, origin, log);
        const ingestSession = await requireUser(request, env, ctx);
        if (ingestSession && !rateLimit(ingestSession.user.id, "analytics_user")) {
          return json({ error: "Too many requests" }, 429, origin, log);
        }
        // Guests report through a credential the worker issued, so this route
        // can no longer be driven by anyone who merely knows the URL.
        if (!ingestSession && !(await verifyGuestToken(env, guestTokenFromRequest(request, url)))) {
          return json({ error: "Guest credential required" }, 401, origin, log);
        }
        // Analytics is deliberately NOT on the shared unauthenticated-write
        // counter: it has its own event, js_error and presence counters, and
        // while it shared the backstop a guest could spend the budget that
        // presence and qstats read from with telemetry alone — the cheapest
        // flow to flood dictating whether the ones students see keep working.
        return handleAnalyticsIngest(request, env, origin, log, ctx);
      }

      // ── QBank choice stats (pre-auth) ──
      // POST /v1/qbank/stats — one aggregated report per finished session.
      // GET  /v1/qbank/stats?uid=… — peer choice percentages for review mode.
      // Guests are included (local sessions have no account); no identity is
      // stored either way, so there is nothing to distinguish or leak. Abuse
      // is bounded by per-IP/per-user limits + the daily write cap.
      if (request.method === "POST" && url.pathname === "/v1/qbank/stats") {
        if (!rateLimit(ip, "qstats")) return json({ error: "Too many requests" }, 429, origin, log);
        const statsSession = await requireUser(request, env, ctx);
        if (statsSession && !rateLimit(statsSession.user.id, "qstats_user")) {
          return json({ error: "Too many requests" }, 429, origin, log);
        }
        // Peer percentages are aggregates other students read back, so the
        // write needs an identity the worker issued: a session or a guest
        // credential. A bare client-chosen `aid` could be rotated at will to
        // stuff any question's distribution.
        const statsGuest = statsSession ? null : await verifyGuestToken(env, guestTokenFromRequest(request, url));
        if (!statsSession && !statsGuest) return json({ error: "Guest credential required" }, 401, origin, log);
        return handleQuestionStatsReport(request, env, statsSession, statsGuest, origin, log);
      }
      if (request.method === "GET" && url.pathname === "/v1/qbank/stats") {
        if (!rateLimit(ip, "qstats_read")) return json({ error: "Too many requests" }, 429, origin, log);
        return handleQuestionStatsGet(url, env, origin, log);
      }

      // ── Dynamic OG social card generator ──────────────────────────────────
      // GET /og?title=…&type=quiz|bank|flashcard|osce|library|video&sub=…&site=…
      // Public, no auth, safe for open sharing.
      //
      // IMPORTANT — this always served (and still serves by default) an SVG
      // body. Most social crawlers that actually render og:image previews —
      // Facebook/Meta's, Twitter/X's, and others — do not accept SVG there at
      // all, so a link pointing straight at this URL renders no preview image
      // on those platforms regardless of how correct the markup is. Rasterizing
      // to a real PNG at request time needs a renderer this Worker doesn't
      // carry (no native canvas in the Workers runtime, and adding an
      // unverified WASM image dependency isn't something to ship blind in a
      // hardening pass), so instead: ?format=png resolves to the closest
      // pre-generated static PNG for that content type (see
      // scripts/generate-social-images.js), which is real, crawler-safe, and
      // needs no new runtime dependency. The frontend is fully static and has
      // no per-URL server, so it can't point og:image at this endpoint at all
      // for individual pages — it uses those same static per-type PNGs
      // directly (see the per-section layout.tsx files). This endpoint is
      // kept for direct API consumers who want a titled card and can render
      // SVG themselves (e.g. the Tauri admin panel), with format=png as an
      // explicit, working escape hatch to a static image for anyone who can't.
      if (request.method === "GET" && url.pathname === "/og") {
        const title = (url.searchParams.get("title") || "Osler").slice(0, 100);
        const sub = (url.searchParams.get("sub") || "").slice(0, 80);
        const type = url.searchParams.get("type") || "quiz";
        const site = (url.searchParams.get("site") || "Osler").slice(0, 40);

        const STATIC_OG_TYPES = new Set(["quiz", "bank", "flashcard", "osce", "library", "video", "written"]);
        if ((url.searchParams.get("format") || "").toLowerCase() === "png") {
          const staticType = STATIC_OG_TYPES.has(type) ? type : "quiz";
          const staticOrigin = origin || env.ALLOWED_ORIGIN || "";
          const location = `${staticOrigin}/assets/og/${staticType}.png`;
          return new Response(null, {
            status: 302,
            headers: { location, "cache-control": "public, max-age=86400", ...cors(origin) },
          });
        }

        const esc = (s: string) => s.replace(/[<>&"]/g, (c: string) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c] || c));

        // Brand + palette: hexes from the app icon (public/assets/icon.svg —
        // navy gradient square, azure gradient pulse) and the app's design
        // tokens, converted exactly like scripts/generate-social-images.js
        // does at runtime — keep in sync.
        const INK = { bg: "#0f172a", text: "#f3f5f8", muted: "#96a0a7", mutedDim: "#80878d" };
        const BRAND = { markFrom: "#1e3a8a", markTo: "#0f172a", pulseFrom: "#60a5fa", pulseTo: "#3b82f6", cross: "#60a5fa" };
        const ENGINE: Record<string, { color: string }> = {
          quiz:      { color: "#2389e2" },
          bank:      { color: "#1380c7" },
          flashcard: { color: "#45ba50" },
          osce:      { color: "#ff5c73" },
          library:   { color: "#7f82e8" },
          video:     { color: "#00b8ba" },
          written:   { color: "#ecaa0b" },
        };
        const meta = ENGINE[type] || ENGINE.quiz;

        // Truncate to fit the card (system fonts run wider than the static
        // cards' Poppins, so the title cap is tighter here).
        const displayTitle = title.length > 32 ? title.slice(0, 30) + "…" : title;
        const displaySub = sub.length > 58 ? sub.slice(0, 56) + "…" : sub;

        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630">
  <defs>
    <radialGradient id="depth" cx="0.16" cy="0.06" r="0.9">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.045"/>
      <stop offset="55%" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="mark-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${BRAND.markFrom}"/><stop offset="100%" stop-color="${BRAND.markTo}"/>
    </linearGradient>
    <linearGradient id="mark-pulse" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${BRAND.pulseFrom}"/><stop offset="100%" stop-color="${BRAND.pulseTo}"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="${INK.bg}"/>
  <rect width="1200" height="630" fill="url(#depth)"/>
  <g transform="translate(96 84)">
    <g transform="scale(0.52)">
      <rect width="100" height="100" rx="22" fill="url(#mark-bg)"/>
      <g fill="${BRAND.cross}" opacity="0.18">
        <rect x="44.1" y="28.5" width="11.7" height="43" rx="2.7"/>
        <rect x="28.5" y="44.1" width="43" height="11.7" rx="2.7"/>
      </g>
      <path d="M18.75 50 L32.42 50 L40.23 34.37 L48.05 65.63 L55.86 42.19 L63.67 50 L81.25 50" fill="none" stroke="url(#mark-pulse)" stroke-width="4.7" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
    <text x="72" y="34" font-family="system-ui,-apple-system,sans-serif" font-size="22" font-weight="500" fill="${INK.muted}">${esc(site)}</text>
  </g>
  <rect x="96" y="266" width="72" height="6" rx="3" fill="${meta.color}"/>
  <text x="96" y="366" font-family="system-ui,-apple-system,sans-serif" font-size="56" font-weight="700" fill="${INK.text}" letter-spacing="-1">${esc(displayTitle)}</text>
  ${displaySub ? `<text x="96" y="424" font-family="system-ui,-apple-system,sans-serif" font-size="24" font-weight="400" fill="${INK.muted}">${esc(displaySub)}</text>` : ""}
  <line x1="96" y1="548" x2="1104" y2="548" stroke="#FFFFFF" stroke-opacity="0.08" stroke-width="1"/>
  <text x="96" y="583" font-family="system-ui,-apple-system,sans-serif" font-size="16" font-weight="500" fill="${INK.mutedDim}">Offline-ready · Open source</text>
</svg>`;

        return new Response(svg, {
          status: 200,
          headers: {
            "content-type": "image/svg+xml; charset=utf-8",
            "cache-control": "public, max-age=86400",
            "x-content-type-options": "nosniff",
            ...cors(origin),
          } as any,
        });
      }

      // ── Support tickets ──
      // POST /v1/support/tickets — file a report. Pre-auth so local guests can
      // report too; signed-in reporters get their account attached server-side
      // (never trusted from the body). GET returns the caller's own tickets.
      if (request.method === "POST" && url.pathname === "/v1/support/tickets") {
        if (!rateLimit(ip, "ticket")) return json({ error: "Too many requests" }, 429, origin, log);
        const ticketSession = await requireUser(request, env, ctx).catch(() => null);
        if (ticketSession && !rateLimit(ticketSession.user.id, "ticket_user")) {
          return json({ error: "Too many requests" }, 429, origin, log);
        }
        return handleSupportTicketCreate(request, env, ticketSession, origin, log);
      }
      if (request.method === "GET" && url.pathname === "/v1/support/tickets") {
        if (!rateLimit(ip, "ticket_read")) return json({ error: "Too many requests" }, 429, origin, log);
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        return handleSupportTicketsMine(env, session, origin, log);
      }
      if (request.method === "GET" && url.pathname === "/v1/support/threads") {
        if (!rateLimit(ip, "ticket_read")) return json({ error: "Too many requests" }, 429, origin, log);
        const ticketSession = await requireUser(request, env, ctx).catch(() => null);
        return handleSupportThreadsList(request, env, ticketSession, origin, log);
      }
      // POST /v1/support/threads is the GUEST read path (the body carries
      // per-thread access tokens, which is why it is a POST and not a GET) —
      // it lists, it does not create, so it shares the read budget. The only
      // route that actually writes is POST /v1/support/tickets above.
      if (request.method === "POST" && url.pathname === "/v1/support/threads") {
        if (!rateLimit(ip, "ticket_read")) return json({ error: "Too many requests" }, 429, origin, log);
        const ticketSession = await requireUser(request, env, ctx).catch(() => null);
        return handleSupportThreadsList(request, env, ticketSession, origin, log);
      }
      if (request.method === "GET" && url.pathname.startsWith("/v1/support/threads/")) {
        if (!rateLimit(ip, "ticket_read")) return json({ error: "Too many requests" }, 429, origin, log);
        const ticketSession = await requireUser(request, env, ctx).catch(() => null);
        const threadId = decodeURIComponent(url.pathname.slice("/v1/support/threads/".length));
        if (!threadId || threadId.length > 64) return json({ error: "Invalid thread" }, 400, origin, log);
        return handleSupportThreadGet(request, env, ticketSession, threadId, request.headers.get("x-support-token") ?? undefined, origin, log);
      }
      // Status-by-ids is a read (guest receipt verification), not a write.
      if (request.method === "POST" && url.pathname === "/v1/support/tickets/status") {
        if (!rateLimit(ip, "ticket_read")) return json({ error: "Too many requests" }, 429, origin, log);
        const ticketSession = await requireUser(request, env, ctx).catch(() => null);
        return handleSupportTicketsStatus(request, env, ticketSession, origin, log);
      }

      // ── MCP OAuth 2.1 (browser-based client authorization) ──
      // Lets MCP clients connect by pasting the server URL: the client
      // discovers the well-known metadata documents, registers itself
      // dynamically, and the admin approves the request in the web UI
      // (consent page on ALLOWED_ORIGIN, authenticated with their normal
      // Osler session). Exchanged codes mint ordinary api_tokens rows, so
      // OAuth-granted access appears in — and is revocable from — the same
      // admin-panel token list as manual tokens. See mcp/oauth.ts.
      if (
        url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname.startsWith("/v1/mcp/oauth/")
      ) {
        const oauthHost: McpOAuthHost = {
          requireWebSession: async (req) => {
            const s = await requireUser(req, env, ctx);
            return s
              ? { id: s.user.id, username: s.user.username, displayName: s.user.display_name, role: s.user.role }
              : null;
          },
          rateLimit: (key, bucket) => rateLimit(key, bucket),
          sha256,
          auditLog: (actorId, action, targetId, detail) => auditLog(env, actorId, action, targetId, detail),
          now,
        };
        if (request.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") return handleProtectedResource(request, origin);
        if (request.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") return handleServerMetadata(request, origin);
        if (url.pathname === "/v1/mcp/oauth/register") return handleRegister(request, env, origin, ip, oauthHost);
        if (url.pathname === "/v1/mcp/oauth/authorize") {
          return request.method === "GET"
            ? handleAuthorizeGet(request, env, origin, ip, oauthHost)
            : handleAuthorizePost(request, env, origin, ip, oauthHost);
        }
        if (url.pathname === "/v1/mcp/oauth/token") return handleToken(request, env, origin, ip, oauthHost);
        return json({ error: "Not found" }, 404, origin, log);
      }

      // ── Direct file uploads for MCP clients ──
      // The MCP transport carries JSON-RPC over JSON, so a pack body can only
      // ever arrive inline — through the operator's model context, twice.
      // This route is the direct path: the client POSTs the file bytes from
      // disk, the server stages them outside every published keyspace, and
      // the pack tools then quote the returned upload id.
      if (url.pathname === "/v1/mcp/upload" || url.pathname.startsWith("/v1/mcp/upload/")) {
        return handleMcpUploadRequest(request, env, origin, log, ip, {
          json,
          rateLimit,
          auditLog: (e, actor, action, target, detail) => auditLog(e, actor, action, target, detail, log),
        });
      }

      // One host object, shared by the MCP endpoint and the admin assistant, so
      // a tool is given the same bindings - and the same authority - whichever
      // path called it.
      const mcpHost = (): McpHost => ({
          auditLog,
          r2Get,
          r2Put,
          r2Delete: async (e, k) => { if (e.CONTENT) await e.CONTENT.delete(k); },
          r2List: async (e, prefix, limit, cursor) => {
            if (!e.CONTENT) return { keys: [], truncated: false };
            const listed: any = await e.CONTENT.list({ prefix, limit: limit ?? 1000, cursor });
            return { keys: (listed?.objects || []).map((o: any) => o.key), truncated: !!listed?.truncated, cursor: listed?.cursor };
          },
          validateContent,
          publishObject: async (e, id, rev, target, opts) => publishContentObject(e, id, rev, target, opts),
          unpublishObject: async (e, id, act) => unpublishContentObject(e, id, act),
          deleteObject: async (e, id, act) => deleteContentObject(e, id, act),
          updateManifestIncremental: async (e, cat, paths, ledger) => updateManifestIncremental(e, cat, paths, ledger),
          regenerateManifestScope: async (e, cat, folder, preloaded, ledger) => regenerateManifestForScope(e, cat, folder, preloaded, ledger),
          getConfig: async (e) => {
            if (!e.CONTENT) throw new Error("Content storage not configured");
            const obj = await e.CONTENT.get("_osler.config.json");
            return obj ? JSON.parse(await obj.text()) : null;
          },
          putConfig: async (e, cfg) => {
            if (!e.CONTENT) throw new Error("Content storage not configured");
            await e.CONTENT.put(WORKER_CONFIG_KEY, JSON.stringify(cfg, null, 2), { httpMetadata: { contentType: "application/json" } });
            await invalidateWorkerConfigCache(e);
            resetCacheFlags();
            invalidateWorkerPlan();
          },
          readContentVersion: async (e) => readContentVersion(e),
          getAuditTrail: async (e, opts) => {
            const limit = clampInt(opts.limit, 50, 100);
            const offset = (Math.max(1, opts.page || 1) - 1) * limit;
            if (opts.action) {
              const [rows, total] = await Promise.all([
                e.DB.prepare("SELECT a.*, u.username as actor_username, u.display_name as actor_display_name FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id WHERE a.action = ? ORDER BY a.created_at DESC LIMIT ? OFFSET ?").bind(opts.action, limit, offset).all(),
                e.DB.prepare("SELECT COUNT(*) as n FROM admin_audit WHERE action = ?").bind(opts.action).first(),
              ]);
              return { items: rows.results || [], total: (total as any)?.n ?? 0 };
            }
            const [rows, total] = await Promise.all([
              e.DB.prepare("SELECT a.*, u.username as actor_username, u.display_name as actor_display_name FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.created_at DESC LIMIT ? OFFSET ?").bind(limit, offset).all(),
              e.DB.prepare("SELECT COUNT(*) as n FROM admin_audit").first(),
            ]);
            return { items: rows.results || [], total: (total as any)?.n ?? 0 };
          },
          getAnalyticsOverview: async (e, days) => {
            const since = Date.now() - days * 86_400_000;
            const since24h = Date.now() - 24 * 60 * 60 * 1000;
            const todayIso = utcDateString(Date.now());
            // Same rollup-backed shape as the HTTP admin overview: volumes
            // for closed days come from analytics_daily, sessions from
            // analytics_day_stats, and only today's tail is a raw scan.
            const [rollupRow, dayStatsRow, row, row24] = await Promise.all([
              telemetryDb(e).prepare(
                `SELECT
                   COALESCE(SUM(events), 0) AS total_events,
                   COALESCE(SUM(CASE WHEN event_type = 'page_view'    THEN events ELSE 0 END), 0) AS page_views,
                   COALESCE(SUM(CASE WHEN event_type = 'js_error'     THEN events ELSE 0 END), 0) AS js_errors,
                   COALESCE(SUM(CASE WHEN event_type = 'web_vital'    THEN events ELSE 0 END), 0) AS web_vitals,
                   COALESCE(SUM(CASE WHEN event_type = 'api_call'     THEN events ELSE 0 END), 0) AS api_calls,
                   COALESCE(SUM(CASE WHEN event_type = 'route_change' THEN events ELSE 0 END), 0) AS route_changes
                 FROM analytics_daily WHERE day >= ? AND day < ? AND event_type != 'ping'`
              ).bind(utcDateString(since), todayIso).first<any>().catch(() => null),
              telemetryDb(e).prepare(
                "SELECT COALESCE(SUM(sessions), 0) AS n FROM analytics_day_stats WHERE day >= ? AND day < ?"
              ).bind(utcDateString(since), todayIso).first<{ n: number }>().catch(() => ({ n: 0 })),
              telemetryDb(e).prepare(
                `SELECT
                   SUM(CASE WHEN event_type != 'ping' THEN 1 ELSE 0 END) AS total_events,
                   COUNT(DISTINCT session_id) AS total_sessions,
                   SUM(CASE WHEN event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views,
                   SUM(CASE WHEN event_type = 'js_error' THEN 1 ELSE 0 END) AS js_errors,
                   SUM(CASE WHEN event_type = 'web_vital' THEN 1 ELSE 0 END) AS web_vitals,
                   SUM(CASE WHEN event_type = 'api_call' THEN 1 ELSE 0 END) AS api_calls,
                   SUM(CASE WHEN event_type = 'route_change' THEN 1 ELSE 0 END) AS route_changes,
                   MAX(created_at) AS last_event_at
                 FROM analytics_events WHERE created_at >= ?`
              ).bind(Math.max(since, Date.parse(todayIso))).first<any>(),
              telemetryDb(e).prepare(
                `SELECT
                   SUM(CASE WHEN event_type != 'ping' THEN 1 ELSE 0 END) AS events_24h,
                   COUNT(DISTINCT session_id) AS sessions_24h,
                   SUM(CASE WHEN event_type = 'js_error' THEN 1 ELSE 0 END) AS js_errors_24h
                 FROM analytics_events WHERE created_at >= ?`
              ).bind(since24h).first<any>(),
            ]);
            return {
              totalEvents: (Number(rollupRow?.total_events) || 0) + (Number(row?.total_events) || 0),
              totalSessions: (Number(dayStatsRow?.n) || 0) + (Number(row?.total_sessions) || 0),
              pageViews: (Number(rollupRow?.page_views) || 0) + (Number(row?.page_views) || 0),
              jsErrors: (Number(rollupRow?.js_errors) || 0) + (Number(row?.js_errors) || 0),
              webVitals: (Number(rollupRow?.web_vitals) || 0) + (Number(row?.web_vitals) || 0),
              apiCalls: (Number(rollupRow?.api_calls) || 0) + (Number(row?.api_calls) || 0),
              routeChanges: (Number(rollupRow?.route_changes) || 0) + (Number(row?.route_changes) || 0),
              lastEventAt: row?.last_event_at ?? null,
              events24h: row24?.events_24h ?? 0,
              sessions24h: row24?.sessions_24h ?? 0,
              jsErrors24h: row24?.js_errors_24h ?? 0,
            };
          },
          getJsErrors: async (e, opts) => {
            const rows = await telemetryDb(e).prepare(
              `SELECT
                  CASE WHEN json_valid(detail)
                    THEN COALESCE(json_extract(detail, '$.message'), detail, '(unknown)')
                    ELSE detail END AS message,
                  COUNT(*) AS count,
                  MIN(created_at) AS first_seen,
                  MAX(created_at) AS last_seen,
                  COUNT(DISTINCT path) AS affected_paths,
                  COUNT(DISTINCT session_id) AS affected_sessions
                FROM analytics_events
                WHERE event_type = 'js_error' AND created_at >= ?
                GROUP BY message
                ORDER BY last_seen DESC                LIMIT ?`
            ).bind(opts.since, opts.limit).all<any>();
            return (rows.results || []).map((r: any) => ({
              message: String(r.message).slice(0, 500),
              count: Number(r.count),
              firstSeen: Number(r.first_seen),
              lastSeen: Number(r.last_seen),
              affectedPaths: Number(r.affected_paths),
              affectedSessions: Number(r.affected_sessions),
            }));
          },
          // ── Student-scope sync store ──
          // Binds the worker's own sync machinery for the student MCP tools:
          // reads go through the one-query batch assembler (segmented kinds
          // included), writes through applySyncPush — the exact merge the app
          // pushes with, so agent-organized data converges with the client.
          // Tool scope-gating happens in rpc dispatch; these bindings are
          // dropped entirely for authoring tokens by the host interface.
          studentSyncRead: async (e, user, kinds) => {
            const { docs, usedBytes } = await getDocumentsBatch(e as Env, user, kinds);
            return { docs, quota: { usedBytes, limitBytes: MAX_USER_STORAGE_BYTES } };
          },
          studentSyncWrite: async (e, user, body, opts) =>
            applySyncPush(e as Env, user, toSyncPushBody(body), {
              sinceByKind: opts.sinceByKind,
              waitUntil: (p) => ctx.waitUntil(p),
            }),
          waitUntil: (p) => ctx.waitUntil(p),
          rateLimitToken: (tokenId) => rateLimit(tokenId, "mcp_token"),
        });

      // ── MCP endpoint for AI agents ──
      // Authenticated with dedicated API tokens (not sessions) minted from
      // the web admin panel; capped at the content-authoring surface —
      // agents can create/upload/submit but never publish. Non-browser
      // clients send no Origin header, which requestOrigin() maps to
      // ALLOWED_ORIGIN, so they pass the same origin gate as first-party
      // traffic. Shares the admin rate bucket.
      if (url.pathname === "/v1/mcp") {
        if (!rateLimit(ip, "admin")) return json({ error: "Too many requests" }, 429, origin, log);
        return handleMcpRequest(request, env, origin, log, {
          auditLog,
          r2Get,
          r2Put,
          r2Delete: async (e, k) => { if (e.CONTENT) await e.CONTENT.delete(k); },
          r2List: async (e, prefix, limit, cursor) => {
            if (!e.CONTENT) return { keys: [], truncated: false };
            const listed: any = await e.CONTENT.list({ prefix, limit: limit ?? 1000, cursor });
            return { keys: (listed?.objects || []).map((o: any) => o.key), truncated: !!listed?.truncated, cursor: listed?.cursor };
          },
          validateContent,
          publishObject: async (e, id, rev, target, opts) => publishContentObject(e, id, rev, target, opts),
          unpublishObject: async (e, id, act) => unpublishContentObject(e, id, act),
          deleteObject: async (e, id, act) => deleteContentObject(e, id, act),
          updateManifestIncremental: async (e, cat, paths, ledger) => updateManifestIncremental(e, cat, paths, ledger),
          regenerateManifestScope: async (e, cat, folder, preloaded, ledger) => regenerateManifestForScope(e, cat, folder, preloaded, ledger),
          getConfig: async (e) => {
            if (!e.CONTENT) throw new Error("Content storage not configured");
            const obj = await e.CONTENT.get("_osler.config.json");
            return obj ? JSON.parse(await obj.text()) : null;
          },
          putConfig: async (e, cfg) => {
            if (!e.CONTENT) throw new Error("Content storage not configured");
            await e.CONTENT.put(WORKER_CONFIG_KEY, JSON.stringify(cfg, null, 2), { httpMetadata: { contentType: "application/json" } });
            await invalidateWorkerConfigCache(e);
            resetCacheFlags();
            invalidateWorkerPlan();
          },
          readContentVersion: async (e) => readContentVersion(e),
          getAuditTrail: async (e, opts) => {
            const limit = clampInt(opts.limit, 50, 100);
            const offset = (Math.max(1, opts.page || 1) - 1) * limit;
            if (opts.action) {
              const [rows, total] = await Promise.all([
                e.DB.prepare("SELECT a.*, u.username as actor_username, u.display_name as actor_display_name FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id WHERE a.action = ? ORDER BY a.created_at DESC LIMIT ? OFFSET ?").bind(opts.action, limit, offset).all(),
                e.DB.prepare("SELECT COUNT(*) as n FROM admin_audit WHERE action = ?").bind(opts.action).first(),
              ]);
              return { items: rows.results || [], total: (total as any)?.n ?? 0 };
            }
            const [rows, total] = await Promise.all([
              e.DB.prepare("SELECT a.*, u.username as actor_username, u.display_name as actor_display_name FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.created_at DESC LIMIT ? OFFSET ?").bind(limit, offset).all(),
              e.DB.prepare("SELECT COUNT(*) as n FROM admin_audit").first(),
            ]);
            return { items: rows.results || [], total: (total as any)?.n ?? 0 };
          },
          getAnalyticsOverview: async (e, days) => {
            const since = Date.now() - days * 86_400_000;
            const since24h = Date.now() - 24 * 60 * 60 * 1000;
            const todayIso = utcDateString(Date.now());
            // Same rollup-backed shape as the HTTP admin overview: volumes
            // for closed days come from analytics_daily, sessions from
            // analytics_day_stats, and only today's tail is a raw scan.
            const [rollupRow, dayStatsRow, row, row24] = await Promise.all([
              telemetryDb(e).prepare(
                `SELECT
                   COALESCE(SUM(events), 0) AS total_events,
                   COALESCE(SUM(CASE WHEN event_type = 'page_view'    THEN events ELSE 0 END), 0) AS page_views,
                   COALESCE(SUM(CASE WHEN event_type = 'js_error'     THEN events ELSE 0 END), 0) AS js_errors,
                   COALESCE(SUM(CASE WHEN event_type = 'web_vital'    THEN events ELSE 0 END), 0) AS web_vitals,
                   COALESCE(SUM(CASE WHEN event_type = 'api_call'     THEN events ELSE 0 END), 0) AS api_calls,
                   COALESCE(SUM(CASE WHEN event_type = 'route_change' THEN events ELSE 0 END), 0) AS route_changes
                 FROM analytics_daily WHERE day >= ? AND day < ? AND event_type != 'ping'`
              ).bind(utcDateString(since), todayIso).first<any>().catch(() => null),
              telemetryDb(e).prepare(
                "SELECT COALESCE(SUM(sessions), 0) AS n FROM analytics_day_stats WHERE day >= ? AND day < ?"
              ).bind(utcDateString(since), todayIso).first<{ n: number }>().catch(() => ({ n: 0 })),
              telemetryDb(e).prepare(
                `SELECT
                   SUM(CASE WHEN event_type != 'ping' THEN 1 ELSE 0 END) AS total_events,
                   COUNT(DISTINCT session_id) AS total_sessions,
                   SUM(CASE WHEN event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views,
                   SUM(CASE WHEN event_type = 'js_error' THEN 1 ELSE 0 END) AS js_errors,
                   SUM(CASE WHEN event_type = 'web_vital' THEN 1 ELSE 0 END) AS web_vitals,
                   SUM(CASE WHEN event_type = 'api_call' THEN 1 ELSE 0 END) AS api_calls,
                   SUM(CASE WHEN event_type = 'route_change' THEN 1 ELSE 0 END) AS route_changes,
                   MAX(created_at) AS last_event_at
                 FROM analytics_events WHERE created_at >= ?`
              ).bind(Math.max(since, Date.parse(todayIso))).first<any>(),
              telemetryDb(e).prepare(
                `SELECT
                   SUM(CASE WHEN event_type != 'ping' THEN 1 ELSE 0 END) AS events_24h,
                   COUNT(DISTINCT session_id) AS sessions_24h,
                   SUM(CASE WHEN event_type = 'js_error' THEN 1 ELSE 0 END) AS js_errors_24h
                 FROM analytics_events WHERE created_at >= ?`
              ).bind(since24h).first<any>(),
            ]);
            return {
              totalEvents: (Number(rollupRow?.total_events) || 0) + (Number(row?.total_events) || 0),
              totalSessions: (Number(dayStatsRow?.n) || 0) + (Number(row?.total_sessions) || 0),
              pageViews: (Number(rollupRow?.page_views) || 0) + (Number(row?.page_views) || 0),
              jsErrors: (Number(rollupRow?.js_errors) || 0) + (Number(row?.js_errors) || 0),
              webVitals: (Number(rollupRow?.web_vitals) || 0) + (Number(row?.web_vitals) || 0),
              apiCalls: (Number(rollupRow?.api_calls) || 0) + (Number(row?.api_calls) || 0),
              routeChanges: (Number(rollupRow?.route_changes) || 0) + (Number(row?.route_changes) || 0),
              lastEventAt: row?.last_event_at ?? null,
              events24h: row24?.events_24h ?? 0,
              sessions24h: row24?.sessions_24h ?? 0,
              jsErrors24h: row24?.js_errors_24h ?? 0,
            };
          },
          getJsErrors: async (e, opts) => {
            const rows = await telemetryDb(e).prepare(
              `SELECT
                  CASE WHEN json_valid(detail)
                    THEN COALESCE(json_extract(detail, '$.message'), detail, '(unknown)')
                    ELSE detail END AS message,
                  COUNT(*) AS count,
                  MIN(created_at) AS first_seen,
                  MAX(created_at) AS last_seen,
                  COUNT(DISTINCT path) AS affected_paths,
                  COUNT(DISTINCT session_id) AS affected_sessions
                FROM analytics_events
                WHERE event_type = 'js_error' AND created_at >= ?
                GROUP BY message
                ORDER BY last_seen DESC                LIMIT ?`
            ).bind(opts.since, opts.limit).all<any>();
            return (rows.results || []).map((r: any) => ({
              message: String(r.message).slice(0, 500),
              count: Number(r.count),
              firstSeen: Number(r.first_seen),
              lastSeen: Number(r.last_seen),
              affectedPaths: Number(r.affected_paths),
              affectedSessions: Number(r.affected_sessions),
            }));
          },
          // ── Student-scope sync store ──
          // Binds the worker's own sync machinery for the student MCP tools:
          // reads go through the one-query batch assembler (segmented kinds
          // included), writes through applySyncPush — the exact merge the app
          // pushes with, so agent-organized data converges with the client.
          // Tool scope-gating happens in rpc dispatch; these bindings are
          // dropped entirely for authoring tokens by the host interface.
          studentSyncRead: async (e, user, kinds) => {
            const { docs, usedBytes } = await getDocumentsBatch(e as Env, user, kinds);
            return { docs, quota: { usedBytes, limitBytes: MAX_USER_STORAGE_BYTES } };
          },
          studentSyncWrite: async (e, user, body, opts) =>
            applySyncPush(e as Env, user, toSyncPushBody(body), {
              sinceByKind: opts.sinceByKind,
              waitUntil: (p) => ctx.waitUntil(p),
            }),
          waitUntil: (p) => ctx.waitUntil(p),
          rateLimitToken: (tokenId) => rateLimit(tokenId, "mcp_token"),
        });
      }

      // ── Realtime sync pokes (WebSocket) ──
      // Browsers cannot set an Authorization header on a WS upgrade, so the
      // client first mints a 60-second ticket (POST /v1/realtime/ticket) and
      // passes it as a query param. The ticket is verified against JWT_SECRET
      // AND the D1 session row (revoked/expired sessions can't open sockets),
      // then the upgrade is forwarded to the user's hub DO.
      if (request.method === "GET" && url.pathname === "/v1/realtime") {
        if (!env.USER_SYNC_HUB) return json({ error: "Realtime sync is not configured" }, 503, origin, log);
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "WebSocket upgrade required" }, 426, origin, log);
        if (!rateLimit(ip, "realtime")) return json({ error: "Too many requests" }, 429, origin, log);
        const verified = await verifyRealtimeTicket(env, url.searchParams.get("ticket") ?? "");
        if (!verified) return json({ error: "Invalid realtime ticket" }, 401, origin, log);
        const row = await env.DB.prepare("SELECT user_id FROM sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?").bind(verified.sessionId, now()).first<{ user_id: string }>();
        if (!row || row.user_id !== verified.userId) return json({ error: "Invalid realtime ticket" }, 401, origin, log);
        const stub = env.USER_SYNC_HUB.getByName(verified.userId);
        return stub.fetch(new Request(`https://user-sync-hub.ws/upgrade?conn=${encodeURIComponent(url.searchParams.get("conn") ?? "")}`, { headers: { upgrade: "websocket" } }));
      }

      // ── Exam pack assets (ticket-authed, no bearer) ──
      // <img> tags cannot send Authorization headers, so exam start/resume
      // mints a short-lived HMAC ticket (?t=…) bound to the student AND the
      // exam. Only attempt-holders can read (answer-free) pack assets.
      {
        const examAssetResponse = await handleExamAssetRequest(env, request, url, origin, rateLimit, clientIp);
        if (examAssetResponse) return examAssetResponse;
      }

      // ── Request access (pre-auth) ──
      // The person who arrives at a private instance without a code. Stored as
      // a row for an admin to work through; nothing here grants anything, and
      // the response never says whether the address is already known.
      if (request.method === "POST" && url.pathname === "/v1/access/request") {
        if (!accessSettings().requestsOpen) return json({ error: "This instance is not taking access requests" }, 404, origin, log);
        if (!rateLimit(ip, "access:request")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const body = await readJson(request).catch(() => null);
        const parsed = parseAccessRequest(body);
        if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
        if (!await verifyTurnstile(body?.turnstileToken, env, "osler-access")) return json({ error: "Verification failed" }, 400, origin, log);
        const duplicate = await env.DB.prepare("SELECT id FROM access_requests WHERE email = ? AND status = 'pending'").bind(parsed.value.email).first<{ id: string }>();
        if (!duplicate) {
          await env.DB.prepare("INSERT INTO access_requests (id, name, email, note, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)")
            .bind(id(), parsed.value.name, parsed.value.email, parsed.value.note, now())
            .run();
        }
        return json({ ok: true }, 202, origin, log);
      }

      // ── PDF text extraction (student path) ──
      // The browser has a hand-written extractor that handles glyph cases
      // nobody wrote down; this is the other path, so an import can be parsed
      // once on the server instead of once per device. Same engine the MCP
      // tools use (unpdf), so the two cannot disagree about what a page says.
      // The client falls back to its own reader when this refuses.
      if (request.method === "POST" && url.pathname === "/v1/pdf/text") {
        const pdfSession = await requireUser(request, env, ctx);
        if (!pdfSession) return json({ error: "Authentication required" }, 401, origin, log);
        if (!rateLimit(ip, "pdf:text")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const declared = Number(request.headers.get("content-length") ?? "0");
        if (Number.isFinite(declared) && declared > MAX_PDF_BYTES) {
          return json({ error: `PDF too large — the limit is ${MAX_PDF_BYTES / 1e6} MB` }, 413, origin, log);
        }
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(await request.arrayBuffer());
        } catch {
          return json({ error: "Could not read the upload" }, 400, origin, log);
        }
        if (bytes.length === 0) return json({ error: "No PDF in the request body" }, 400, origin, log);
        if (bytes.length > MAX_PDF_BYTES) {
          return json({ error: `PDF too large — the limit is ${MAX_PDF_BYTES / 1e6} MB` }, 413, origin, log);
        }
        if (!looksLikePdf(bytes)) return json({ error: "That does not look like a PDF" }, 400, origin, log);
        // A page cap the caller controls, clamped: an import never needs more
        // than a few hundred pages, and an unbounded parse is a way to spend
        // the instance's whole CPU budget in one request.
        const requestedPages = Number(url.searchParams.get("maxPages") ?? "0");
        const maxPages = Number.isFinite(requestedPages) && requestedPages > 0 ? Math.min(Math.floor(requestedPages), 400) : 400;
        try {
          const result = await extractPdfPages(bytes, maxPages);
          return json(result, 200, origin, log);
        } catch (error: any) {
          const message = String(error?.message ?? "Could not read the PDF");
          log.info("pdf text extraction failed", { message });
          return json({ error: message }, 422, origin, log);
        }
      }

      // ── From here on: authenticated routes ──
      const session = await requireUser(request, env, ctx);
      if (!session) {
        // Worker-only hosting: a page navigation that reached this gate matched
        // no asset and no route above, so the path does not exist — and a
        // visitor who mistyped a URL is not signed in. Answer with the export's
        // 404 page rather than 401, which is what the Pages deployment did and
        // what "the page is not here" should look like. API paths and XHR
        // misses keep the JSON 401/404 they already parse.
        const pageMiss = await serveNotFoundPage(request, env);
        if (pageMiss) return pageMiss;
        return json({ error: "Authentication required" }, 401, origin, log);
      }

      // Mint a short-lived ticket for the /v1/realtime WebSocket upgrade. The
      // ticket inherits the session's identity (sub + sid) so the upgrade can
      // re-check the session row without the client exposing its bearer token
      // in a URL.
      if (request.method === "POST" && url.pathname === "/v1/realtime/ticket") {
        if (!rateLimit(ip, "realtime")) return json({ error: "Too many requests" }, 429, origin, log);
        const { ticket, expiresAt } = await mintRealtimeTicket(env, session.sessionId, session.user.id);
        return json({ ticket, expiresAt, ttlMs: REALTIME_TICKET_TTL_MS }, 200, origin, log);
      }

      // ── Exam mode: student routes (/v1/exams*) ──
      // All scoring is server-side (see src/exams.ts); the bearer session
      // identifies the attempt owner.
      if (url.pathname.startsWith("/v1/exams")) {
        const examCtx: ExamRouteCtx = {
          request, env, session, url, origin, log,
          isAdmin: isAdmin(session),
          json, readJson, r2Get, r2Put, auditLog, id, now,
          rateLimitUser,
          waitUntil: (p) => ctx.waitUntil(p),
        };
        return (await handleExamRoutes(examCtx)) ?? json({ error: "Not found" }, 404, origin, log);
      }

      // ── AI ──
      // Registered before the admin namespace: /v1/admin/ai/* belongs to this
      // module, and the generic admin handler would 404 it.
      if (url.pathname.startsWith("/v1/ai") || url.pathname.startsWith("/v1/admin/ai")) {
        const aiCtx: AiRouteCtx = {
          request, env, session, url, origin, log,
          isAdmin: isAdmin(session),
          isAdminOrContent: isAdminOrContent(session),
          ip,
          json, readJson, rateLimit, rateLimitUser,
          readDailyCounter, bumpDailyCounter, sumDailyCounters, auditLog,
          waitUntil: (p) => ctx.waitUntil(p),
          readConfig: () => readConfigForRequest<Record<string, unknown>>(env),
          // Built above for the MCP endpoint: the assistant's tools get the
          // same host, so the two paths cannot diverge in what a tool can do.
          mcpHost: mcpHost(),
        };
        const aiResponse = await handleAiRoutes(aiCtx);
        if (aiResponse) return aiResponse;
        return json({ error: "Not found" }, 404, origin, log);
      }

      // Admin namespace
      if (url.pathname.startsWith("/v1/admin")) {
        if (!isAdminOrContent(session)) return json({ error: "Forbidden" }, 403, origin, log);
        const adminResponse = await handleAdmin(request, env, session, url, origin, log, ctx);
        if (adminResponse) return adminResponse;
        return json({ error: "Not found" }, 404, origin, log);
      }

      // ── Account routes ──
      if (request.method === "GET" && url.pathname === "/v1/auth/me") return json(await accountPayload(env, session.user), 200, origin, log);

      // ── Session / device management ──
      // Users can list the devices signed in to their account and revoke
      // any of them. Revoking the current session behaves like a logout.
      if (request.method === "GET" && url.pathname === "/v1/account/sessions") {
        const rows = await env.DB.prepare(
          "SELECT id, user_agent, created_at, last_seen_at, expires_at FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 50"
        ).bind(session.user.id, now()).all<any>();
        const sessions = (rows.results ?? []).map((r) => ({
          id: r.id,
          userAgent: typeof r.user_agent === "string" ? r.user_agent : null,
          createdAt: Number(r.created_at),
          lastSeenAt: Number(r.last_seen_at ?? r.created_at),
          expiresAt: Number(r.expires_at),
          current: r.id === session.sessionId,
        }));
        return json({ sessions }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/account/sessions/revoke-others") {
        const revokeBody = await readJson(request).catch(() => ({}));
        await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL")
          .bind(now(), session.user.id, session.sessionId).run();
        // Other devices lose their silent re-auth path too — otherwise
        // "sign out all other devices" wouldn't sign them out at all.
        await revokeOtherRefreshTokens(env, session.user.id, revokeBody.refreshToken, session.sessionId);
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "DELETE" && url.pathname.startsWith("/v1/account/sessions/")) {
        const targetId = url.pathname.slice("/v1/account/sessions/".length);
        if (!targetId || targetId === "revoke-others") return json({ error: "Not found" }, 404, origin, log);
        const result = await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
          .bind(now(), targetId, session.user.id).run();
        if ((result.meta?.changes ?? 0) === 0) return json({ error: "Session not found" }, 404, origin, log);
        // Kill the refresh token minted alongside that session so the device
        // can't silently re-authenticate behind the revocation.
        await env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL")
          .bind(now(), targetId).run();
        return json({ ok: true }, 200, origin, log);
      }

      // ── Self-service MCP tokens (any signed-in user, own tokens only) ──
      // Students connect their AI assistant through THESE routes — the /v1/admin
      // namespace is admin UI territory. The mint hard-forces the student scope:
      // a study token is bound to the token holder's own identity and data, so
      // this path can never mint authoring powers for anyone, admins included
      // (they pick their scope in the admin panel instead).
      if (request.method === "GET" && url.pathname === "/v1/account/mcp-tokens") {
        return json({ items: await listApiTokens(env, session.user.id) }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/account/mcp-tokens") {
        if (!rateLimitUser(session.user.id, "mcp_token_mint")) return json({ error: "Too many token requests — try again in a minute" }, 429, origin, log);
        let body: any;
        try { body = await readJson(request); } catch { return json({ error: "Invalid JSON body" }, 400, origin, log); }
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 80) return json({ error: "Token name required (max 80 chars)" }, 400, origin, log);
        const days = Number(body.expiresInDays);
        const expiresInDays = Number.isFinite(days) && days > 0 ? Math.min(3650, Math.floor(days)) : null;
        const { token, view } = await mintApiToken(env, session.user.id, session.user.role, name, expiresInDays, "student");
        await auditLog(env, session.user.id, "create_api_token", view.id, { name: view.name, scope: view.scope, expiresAt: view.expiresAt, via: "account" }, log);
        return json({ token, ...view }, 201, origin, log);
      }
      const accToken = request.method === "DELETE" ? url.pathname.match(/^\/v1\/account\/mcp-tokens\/([^/]+)$/) : null;
      if (accToken) {
        const ok = await revokeApiToken(env, session.user.id, accToken[1]);
        if (!ok) return json({ error: "Token not found" }, 404, origin, log);
        await auditLog(env, session.user.id, "revoke_api_token", accToken[1], null, log);
        return json({ ok: true }, 200, origin, log);
      }
      // ── Proof of the address already on the account ──
      //
      // One code, two uses: it lets a passwordless account (created by Google)
      // gain a password, and it lets any account move its address without
      // having a password to offer. Sent to the address on the account, so only
      // whoever controls that mailbox can complete it.
      if (request.method === "POST" && url.pathname === "/v1/account/address-code") {
        if (!rateLimit(ip, "auth:code:request")) return json({ error: "Too many attempts" }, 429, origin, log);
        // An instance with no way to send mail cannot ask for this proof. Say
        // who can act instead of offering a send that cannot succeed — the
        // settings screen hides the button on the same signal, and this is the
        // answer if a stale screen asks anyway.
        const cannotProve = addressProofRefusal({ providerReady: emailProviderReady(env) && await emailEnabled(env), hasPassword: Number(session.user.has_password ?? 1) === 1, purpose: "address" });
        if (cannotProve) return json(cannotProve, 403, origin, log);
        const address = String(session.user.email || "").trim().toLowerCase();
        if (!validEmail(address)) return json({ error: "This account has no email address to verify" }, 400, origin, log);
        const issued = await issueLoginCode(env.DB, { userId: session.user.id, purpose: "verify_address", nowMs: now() });
        // Already sent a moment ago: the caller owns this account, so saying so
        // costs nothing and stops them waiting for a second mail.
        if (!("code" in issued)) return json({ ok: true, retryAfterMs: issued.retryAfterMs }, 200, origin, log);
        const mail = loginCodeEmail(issued.code);
        try {
          const sent = await sendEmail(emailEnv(env), env.DB, { to: address, subject: "Your Osler confirmation code", text: mail.text, html: mail.html });
          if (!sent.ok) {
            await releaseLoginCode(env.DB, session.user.id, "verify_address", issued.code);
            return json({ error: "Could not send the code — try again in a moment" }, 502, origin, log);
          }
        } catch (error) {
          console.error("address-code email send failed:", error);
          await releaseLoginCode(env.DB, session.user.id, "verify_address", issued.code);
          return json({ error: "Could not send the code — try again in a moment" }, 502, origin, log);
        }
        return json({ ok: true }, 200, origin, log);
      }

      if (request.method === "PATCH" && url.pathname === "/v1/account") {
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const displayName = typeof body.displayName === "string" ? body.displayName.trim().slice(0, 80) : session.user.display_name;
        const email = body.email === null || body.email === "" ? null : typeof body.email === "string" ? body.email.trim().toLowerCase() : session.user.email;
        if (!displayName || !validEmail(email)) return json({ error: "Invalid account details" }, 400, origin, log);
        // Changing the email must clear verification — a verification that was
        // issued for the old address must not validate the new one (the new
        // address could belong to someone else and become a Google-link anchor).
        const emailChanged = email !== session.user.email;
        const previousEmail = session.user.email;
        // A stolen session must not be able to move the account onto an address
        // the attacker controls: that turns session theft into a permanent
        // takeover (change the email, then use "forgot password"). An account
        // with a password proves it the way the self-delete and password-change
        // routes already do. An account without one has nothing to ask for, so
        // it proves the address it already holds with a code mailed to that
        // address — otherwise a Google-only account could be moved onto an
        // attacker's inbox with nothing but a stolen session, and once a code
        // login exists that address is a permanent way back in.
        if (emailChanged) {
          if (Number(session.user.has_password ?? 1) === 1) {
            if (!await passwordMatches(String(body.currentPassword || body.password || ""), session.user.password_salt, session.user.password_hash)) {
              return json({ error: "Current password is incorrect" }, 401, origin, log);
            }
          } else {
            const cannotProve = addressProofRefusal({ providerReady: emailProviderReady(env) && await emailEnabled(env), hasPassword: false, purpose: "address" });
            if (cannotProve) return json(cannotProve, 403, origin, log);
            const proof = await spendLoginCode(env.DB, { userId: session.user.id, purpose: "verify_address", code: normalizeLoginCode(body.addressCode), nowMs: now() });
            if (!proof.ok) return json({ error: "Enter the code we sent to your current email address", code: "address_code_required" }, 401, origin, log);
          }
        }
        try { await env.DB.prepare("UPDATE users SET display_name = ?, email = ?, email_verified_at = ?, updated_at = ? WHERE id = ?").bind(displayName, email, emailChanged ? null : session.user.email_verified_at ?? null, now(), session.user.id).run(); } catch { return json({ error: "That email is already in use" }, 409, origin, log); }
        if (emailChanged) {
          // The previous owner is told, and every other device is signed out:
          // moving the address moves who can recover the account. A failure to
          // deliver the notice must not undo a change that already landed, so
          // it is logged, not thrown.
          if (previousEmail) {
            try {
              const notice = addressChangedEmail(email ?? "");
              await sendEmail(emailEnv(env), env.DB, { to: previousEmail, subject: "Your Osler email address was changed", text: notice.text, html: notice.html });
            } catch (error) {
              console.error("address-change notice failed:", error);
            }
          }
          await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?").bind(now(), session.user.id, session.sessionId).run();
          await revokeOtherRefreshTokens(env, session.user.id, body.refreshToken, session.sessionId);
          // A changed address must be re-verified before the next password
          // login — send the link now so the user isn't locked out without one.
          if (email) await issueVerifyEmail(env, session.user.id, email, true);
        }
        return json(await accountPayload(env, await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(session.user.id).first<any>()), 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/account/reset/request") {
        if (!rateLimit(ip, "auth:reset")) return json({ error: "Too many reset attempts" }, 429, origin, log);
        if (!(await emailEnabled(env))) return json({ error: "Email is disabled" }, 400, origin, log);
        const address = String(session.user.email || "").trim().toLowerCase();
        if (!validEmail(address)) return json({ error: "No email address on this account" }, 400, origin, log);
        if (emailProviderReady(env) && env.APP_ORIGIN) {
          const token = `${id()}${id()}`; const expiresAt = now() + RESET_TTL_MS;
          // Same single-active-link invariant as the unauthenticated request:
          // a fresh link revokes earlier outstanding ones.
          await env.DB.batch([
            env.DB.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL").bind(now(), session.user.id),
            env.DB.prepare("INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").bind(id(), session.user.id, await sha256(token), expiresAt, now()),
          ]);
          const link = `${env.APP_ORIGIN.replace(/\/$/, "")}/?reset=${encodeURIComponent(token)}`;
          try {
            const { html, text } = passwordResetEmail(link);
            await sendEmail(emailEnv(env), env.DB, { to: address, subject: "Reset your Osler password", text, html });
          } catch (error) {
            console.error("account password-reset email send failed:", error);
          }
        }
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/account/password") {
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        if (!validPassword(body.password)) return json({ error: "Password must be at least 8 characters with 2 character classes" }, 400, origin, log);
        if (Number(session.user.has_password ?? 1) === 1) {
          if (!await passwordMatches(String(body.currentPassword || ""), session.user.password_salt, session.user.password_hash)) return json({ error: "Current password is incorrect" }, 401, origin, log);
        } else {
          // Setting the FIRST password on an account that has none is the other
          // way a stolen session becomes permanent: a password outlives the
          // session that set it. Prove the address first, the same way an
          // address change does.
          const cannotProve = addressProofRefusal({ providerReady: emailProviderReady(env) && await emailEnabled(env), hasPassword: false, purpose: "password" });
          if (cannotProve) return json(cannotProve, 403, origin, log);
          const proof = await spendLoginCode(env.DB, { userId: session.user.id, purpose: "verify_address", code: normalizeLoginCode(body.addressCode), nowMs: now() });
          if (!proof.ok) return json({ error: "Enter the code we sent to your email address", code: "address_code_required" }, 401, origin, log);
        }
        const password = await passwordHash(body.password);
        await env.DB.batch([
          env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ?, has_password = 1, updated_at = ? WHERE id = ?").bind(password.hash, password.salt, now(), session.user.id),
          env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?").bind(now(), session.user.id, session.sessionId),
        ]);
        // A password change signs out every other device completely — its
        // silent re-auth path dies here (this device gets a fresh pair below).
        await revokeOtherRefreshTokens(env, session.user.id, body.refreshToken);
        return json(await issueSessionWithRefresh(await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(session.user.id).first<any>(), env, request.headers.get("user-agent")), 200, origin, log);
      }
      if (request.method === "GET" && url.pathname === "/v1/account/export") {
        // `.docs` keeps the exported file's `progress` shape byte-identical to
        // the pre-batch refactor — this is a data backup, its schema is a
        // contract, not an internal detail.
        const { docs } = await getAllDocuments(env, session.user);
        return json({ account: await accountPayload(env, session.user), progress: docs, exportedAt: now() }, 200, origin, log);
      }
      if (request.method === "DELETE" && url.pathname === "/v1/account") {
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        if (body.confirm !== "DELETE") return json({ error: "Type DELETE to confirm account deletion" }, 400, origin, log);
        if (Number(session.user.has_password ?? 1) === 1 && !await passwordMatches(String(body.password || ""), session.user.password_salt, session.user.password_hash)) return json({ error: "Current password is incorrect" }, 401, origin, log);
        if (env.EXAMS_DB) await ensureExamSchema(env);
        const intent = await beginAccountDeletion(env, session.user, session.user.id, "self");
        await completePersistedAccountDeletion(env, intent);
        return json({ ok: true }, 200, origin, log);
      }

      // ── Gemini API key management ──
      if (request.method === "GET" && url.pathname === "/v1/account/gemini-key") {
        // Metadata only. The account key is used server-side by the proxy and
        // the Live token endpoint; it is never returned to a browser. The
        // response shape is unchanged (apiKey is always null) so existing
        // clients keep working — they just stop receiving a secret.
        const row = await env.DB.prepare("SELECT gemini_model, gemini_max_wait, (gemini_api_key IS NOT NULL) AS has_key FROM users WHERE id = ?").bind(session.user.id).first<any>();
        return json({ apiKey: null, model: row?.gemini_model ?? null, maxWait: row?.gemini_max_wait ?? null, hasKey: !!row?.has_key }, 200, origin, log);
      }
      if (request.method === "PUT" && url.pathname === "/v1/account/gemini-key") {
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim().slice(0, 200) : "";
        const model = typeof body.model === "string" ? body.model.trim().slice(0, 80) : null;
        const maxWait = Number.isFinite(body.maxWait) ? Math.min(120, Math.max(5, body.maxWait)) : null;
        // A model / max-wait-only save sends no key. That must NOT wipe an
        // existing saved key — clearing is explicit via the DELETE endpoint.
        // COALESCE(?, gemini_api_key) keeps the stored key when the bound
        // value is NULL.
        const before = await env.DB.prepare("SELECT gemini_api_key FROM users WHERE id = ?").bind(session.user.id).first<any>();
        const hasKey = apiKey.length > 0 || !!before?.gemini_api_key;
        const storedKey = apiKey ? await encryptField(apiKey, env.GEMINI_ENCRYPTION_KEY) : null;
        await env.DB.prepare("UPDATE users SET gemini_api_key = COALESCE(?, gemini_api_key), gemini_model = ?, gemini_max_wait = ?, updated_at = ? WHERE id = ?").bind(storedKey, model, maxWait, now(), session.user.id).run();
        return json({ ok: true, hasKey }, 200, origin, log);
      }
      if (request.method === "DELETE" && url.pathname === "/v1/account/gemini-key") {
        await env.DB.prepare("UPDATE users SET gemini_api_key = NULL, gemini_model = NULL, gemini_max_wait = NULL, updated_at = ? WHERE id = ?").bind(now(), session.user.id).run();
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/account/gemini/proxy") {
        // Every call spends the user's own quota and holds this invocation open
        // for the upstream round trip, so cap it per user and per IP.
        if (!rateLimit(`user:${session.user.id}`, "gemini:proxy") || !rateLimit(ip, "gemini:proxy:ip")) {
          return json({ error: "Too many AI requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        const row = await env.DB.prepare("SELECT gemini_api_key, gemini_model, gemini_max_wait FROM users WHERE id = ?").bind(session.user.id).first<any>();
        const decryptedKey = row?.gemini_api_key ? await decryptField(row.gemini_api_key, env.GEMINI_ENCRYPTION_KEY) : null;
        if (!decryptedKey) return json({ error: "No Gemini API key saved" }, 400, origin, log);
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const endpoint = typeof body.endpoint === "string" ? body.endpoint : "generateContent";
        const model = (typeof body.model === "string" && body.model.trim()) || row.gemini_model || "gemini-3.5-flash-lite";
        if (!/^[a-zA-Z0-9._-]+$/.test(model)) return json({ error: "Invalid model name" }, 400, origin, log);
        // Optional AI Gateway base (BYOK/passthrough): the USER key is still
        // sent on every call, so inference stays on the user's own account.
        // An instance admin only gains caching/rate limits/logs, never a bill.
        const cfg = await readConfigForRequest<{ worker?: { ai?: { gatewayUrl?: unknown } } }>(env);
        const rawGateway = cfg?.worker?.ai?.gatewayUrl;
        const gatewayBase = typeof rawGateway === "string" && rawGateway.trim()
          ? rawGateway.trim().replace(/\/+$/, "")
          : "https://generativelanguage.googleapis.com/v1beta";
        // The base URL is instance config (admin-editable), and the user's key
        // is concatenated into it: require https before that happens.
        try {
          if (new URL(gatewayBase).protocol !== "https:") throw new Error("not https");
        } catch {
          return json({ error: "The configured AI gateway URL must be an https URL" }, 500, origin, log);
        }
        // The user's max-wait setting is an IDLE timeout on the client, so the
        // server's ceiling has to be much longer than it or a healthy long
        // answer gets cut mid-stream: 4x the idle window, floored at 60s and
        // capped at 240s so a stalled upstream cannot hang the invocation.
        const waitSec = Math.min(120, Math.max(5, Number(row.gemini_max_wait) || 30));
        const hardTimeoutMs = Math.min(240_000, Math.max(60_000, waitSec * 4000));
        const upstream = async (target: string, init: RequestInit) => {
          try {
            return await fetch(target, { ...init, signal: AbortSignal.timeout(hardTimeoutMs) });
          } catch {
            return null;
          }
        };
        // Streaming call sites parse `data:` lines, and Google's default for
        // streamGenerateContent is a JSON array, so ask for SSE explicitly.
        const streamQuery = endpoint === "streamGenerateContent" ? "?alt=sse" : "";
        const upstreamHeaders = {
          "content-type": "application/json",
          "x-goog-api-key": decryptedKey,
        };
        if (!/^(generateContent|streamGenerateContent|countTokens)$/.test(endpoint)) {
          const r = await upstream(`${gatewayBase}/models`, { method: "GET", headers: upstreamHeaders });
          if (!r) return json({ error: "Gemini request timed out" }, 504, origin, log);
          return new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") || "application/json", "cache-control": "no-store", ...cors(origin), ...SECURITY_HEADERS } as any });
        }
        const url2 = `${gatewayBase}/models/${model}:${endpoint}${streamQuery}`;
        const r = await upstream(url2, { method: "POST", headers: upstreamHeaders, body: JSON.stringify(body.body ?? {}) });
        if (!r) return json({ error: "Gemini request timed out" }, 504, origin, log);
        return new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") || "application/json", "cache-control": "no-store", ...cors(origin), ...SECURITY_HEADERS } as any });
      }
      // ── Gemini Live ephemeral token ──
      // The Live API is a WebSocket, and a browser cannot set an Authorization
      // header on `new WebSocket()`: without this the account key would have to
      // travel in a client-visible query string. Mint Google's documented
      // short-lived, single-use token instead, so the key stays in the Worker.
      if (request.method === "POST" && url.pathname === "/v1/account/gemini/live-token") {
        // Which Live models the app offers (mirrors src/lib/osler/gemini-models.ts).
        // Minting is not model-bound — the model is chosen in the socket's setup
        // message — so this is a guard against a client asking for a voice model
        // the app does not ship, not a binding on the token itself.
        let requestedModel = "";
        try {
          const body = (await request.json()) as { model?: unknown } | null;
          if (body && typeof body.model === "string") requestedModel = body.model.trim();
        } catch {
          // No body: the client wants the default model.
        }
        if (requestedModel && !isSupportedLiveModel(requestedModel)) {
          return json({ error: "Unsupported Live model" }, 400, origin, log);
        }
        if (!rateLimit(`user:${session.user.id}`, "gemini:live") || !rateLimit(ip, "gemini:live:ip")) {
          return json({ error: "Too many voice sessions" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        const row = await env.DB.prepare("SELECT gemini_api_key FROM users WHERE id = ?").bind(session.user.id).first<any>();
        const decryptedKey = row?.gemini_api_key ? await decryptField(row.gemini_api_key, env.GEMINI_ENCRYPTION_KEY) : null;
        if (!decryptedKey) return json({ error: "No Gemini API key saved" }, 400, origin, log);
        // 30 minutes of messages, 5 minutes to open the socket (the browser
        // prompts for mic permission first), one session. The client mints a
        // fresh token per voice session, so one use is enough.
        const expireTime = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        const newSessionExpireTime = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        let tokenRes: Response | null = null;
        try {
          tokenRes = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
            method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": decryptedKey },
            body: JSON.stringify({ uses: 1, expireTime, newSessionExpireTime }),
            signal: AbortSignal.timeout(10_000),
          });
        } catch {
          return json({ error: "Could not reach the Gemini token service" }, 502, origin, log);
        }
        if (!tokenRes.ok) {
          const detail = await tokenRes.text().catch(() => "");
          return json({ error: "Gemini token service refused the request", status: tokenRes.status, detail: detail.slice(0, 200) }, 502, origin, log);
        }
        const minted = await tokenRes.json<any>().catch(() => null);
        if (!minted?.name) return json({ error: "Gemini returned no ephemeral token" }, 502, origin, log);
        return json({ token: minted.name, expiresAt: expireTime }, 200, origin, log);
      }

      // ── The student's own plan ──
      //
      // What a student is on, in the unit the admin sold it in, plus how much
      // of today's allowance is gone. Everything here is the same server-side
      // resolution the content gate and the AI budget use: the browser is told
      // an outcome, never asked to work one out. An instance that sells nothing
      // answers `{ plan: null }` without reading a single row, so the app has
      // something honest to render nothing from.
      if (request.method === "GET" && url.pathname === "/v1/me/plan") {
        const billing = billingSettings();
        if (!billing.plans.length) return json({ plan: null, ai: null, storage: null, packs: [] }, 200, origin, log);
        const rows = await readEntitlementsForUser(env.DB, session.user.id, session.user.cohort_id ?? null);
        const access = resolveAccess(rows, billing, Date.now());
        if (!access.plan) return json({ plan: null, ai: null, storage: null, packs: [] }, 200, origin, log);
        const plan = access.plan;
        // The allowance the AI route would enforce, so the card and the refusal
        // can never disagree about what a plan includes.
        const allowance = allowanceForPlan(DEFAULT_ALLOWANCE, access);
        const answersPerDay = plan.answersPerDay ?? Math.round(allowance.tokensPerDay / TOKENS_PER_ANSWER);
        // Instance-funded tokens only: a student's own provider key is their
        // bill, is never counted against the plan, and must not make the card
        // claim they used an allowance they did not touch.
        const tokensUsedToday = await readDailyCounter(env, `ai_tokens_inst:${session.user.id}`);
        const { usedBytes } = await getSyncHead(env, session.user);
        const windows = capWindows(new Date());
        return json(
          {
            plan: {
              id: plan.id,
              name: plan.name,
              priceLabel: plan.priceLabel,
              answersPerDay,
              storageBytes: plan.storageBytes ?? null,
              expiresAt: access.planExpiresAt,
            },
            ai: {
              answersPerDay,
              answersUsedToday: Math.min(answersPerDay, Math.floor(tokensUsedToday / TOKENS_PER_ANSWER)),
              tokensPerDay: allowance.tokensPerDay,
              tokensUsedToday,
              usdPerDay: allowance.usdPerDay,
              resetsAt: windows.dayResetsAt,
            },
            storage: { usedBytes, limitBytes: storageLimitFor(MAX_USER_STORAGE_BYTES, access) },
            packs: [...access.packs],
          },
          200,
          origin,
          log,
        );
      }

      // ── Sync ──
      if (request.method === "GET" && url.pathname === "/v1/sync") {
        // Per-user budget first (one student's burst never eats the room's),
        // loose per-IP ceiling second (abuse). Both 429s carry Retry-After so
        // reconciling clients back off instead of re-hammering the window.
        if (!rateLimitUser(session.user.id, "sync_user") || !rateLimit(ip, "sync_ip")) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        const limitBytes = await userStorageLimit(env, session.user);
        const syncShard = userSyncShard(session.user);
        const isHead = url.searchParams.get("head") === "true" || url.searchParams.get("head") === "1";
        if (isHead) {
          const { timestamps, counts, usedBytes } = await getSyncHead(env, session.user);
          return json({ timestamps, counts, quota: { usedBytes, limitBytes } }, 200, origin, log);
        }
        const requestedKinds = url.searchParams.get("kinds")?.split(",").map(k => k.trim()).filter(Boolean);
        // The batch SELECT already carries raw_bytes, so the storage total comes
        // free with it — but it is the user's REAL total only when the pull
        // covered every kind. A filtered pull reports nothing rather than a
        // flattering partial figure, and it matches the PUT path, which has
        // always excluded retired kinds from the same number.
        const coversAllKinds = !requestedKinds?.length || SYNC_KINDS.every((kind) => requestedKinds.includes(kind));
        const { docs, usedBytes } = requestedKinds && requestedKinds.length > 0
          ? await getSelectedDocuments(env, session.user, requestedKinds)
          : await getAllDocuments(env, session.user);
        return json({
          ...docs,
          ...(coversAllKinds ? { quota: { usedBytes, limitBytes } } : {}),
        }, 200, origin, log);
      }
      if (request.method === "PUT" && url.pathname === "/v1/sync") {
        if (!rateLimitUser(session.user.id, "sync_user") || !rateLimit(ip, "sync_ip")) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        let body: any;
        try {
          body = await readJsonBody(request, MAX_GZIP_BODY_BYTES);
        } catch (error: any) {
          // A malformed, corrupt or oversized sync payload is the client's
          // fault, never a 500: without this the top-level catch answers
          // "our servers hiccuped" for a request that fails identically retry.
          const tooLarge = /too large/i.test(String(error?.message || ""));
          return json(
            { error: tooLarge ? "Request body too large" : "Invalid request" },
            tooLarge ? 413 : 400,
            origin,
            log,
          );
        }
        // Per-kind OCC: the x-sync-since-<kind> value wins; kinds without one
        // fall back to the legacy blanket If-Unmodified-Since header. Kinds
        // with neither push unconditionally (same as absent headers).
        const sinceByKind: Record<string, number> = {};
        const fallbackSince = request.headers.get("If-Unmodified-Since");
        for (const kind of SYNC_KINDS) {
          const raw = request.headers.get(`x-sync-since-${kind}`) ?? fallbackSince;
          const since = Number(raw);
          if (raw != null && !isNaN(since)) sinceByKind[kind] = since;
        }
        // applySyncPush throws SyncPushError for client-side faults (invalid
        // body, conflict, quota) — re-throwing would surface them as a 500
        // from the catch below and send clients into an endless retry loop.
        // Convert to the error's own status + payload instead.
        let pushed: { response: Record<string, any>; quota: { usedBytes: number; limitBytes: number } };
        try {
          pushed = await applySyncPush(env, session.user, body, {
            sinceByKind: Object.keys(sinceByKind).length ? sinceByKind : undefined,
            realtimeConn: request.headers.get("x-osler-realtime-conn"),
            waitUntil: (promise) => ctx.waitUntil(promise),
          });
        } catch (error: any) {
          if (error instanceof SyncPushError) return json(error.payload, error.status, origin, log);
          throw error;
        }
        return json({ ...pushed.response, quota: pushed.quota }, 200, origin, log);
      }

      // A navigation to a path that does not exist gets the export's own 404
      // page; API and XHR misses keep the JSON body the client parses.
      const notFoundPage = await serveNotFoundPage(request, env);
      if (notFoundPage) return notFoundPage;
      return json({ error: "Not found" }, 404, origin, log);
    } catch (error: any) {
      console.error("Unhandled error:", error);
      return json({ error: "Internal server error" }, 500, origin, log);
    }
  },
};
