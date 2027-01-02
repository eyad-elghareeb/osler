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

import {
  b64url,
  unb64url,
  sha256,
  hmac,
  timingSafeEqual,
  passwordHash,
  passwordMatches,
  verifyDummyPassword,
  encryptField,
  decryptField,
  encoder,
  decoder,
  now,
  id,
  parseIntParam,
  conflictingQueryParam,
  caseVariantQueryParam,
} from "./core";
import type { Env, UserRow, SessionRow, Session, Logger } from "./env";
import { syncDbProgressTotals, SYNC_SHARD_COUNT, allSyncDbs, boundSyncDbs, d1ShardCount, D1_FREE_TIER_DB_BYTES, ensureShardSchema, syncDb, syncShardForUserId, telemetryDb, userSyncShard } from "./d1";
import { RATE_LIMIT_WINDOW_MS, adminRateBucket, allowWithAppeal, loginFailureClear, loginFailureRecord, loginLockoutCheck, loginLockoutKeyForUser, LOGIN_LOCKOUT_MS, rateLimit, rateLimitUser } from "./rate-limit";

import {
  createLogger,
  stampServerTiming,
  recastCacheScope,
  json,
  responseHeaders,
  cors,
  requestOrigins,
  requestOrigin,
  originConfigError,
  clientIp,
  requestBodyText,
  readJson,
  bodyFallback,
  BodyRefusalError,
  readBodyOrNull,
  readJsonBody,
  readJsonLarge,
  safeParseJSON,
  jsonDepth,
  SECURITY_HEADERS,
  validate,
} from "./http";

import { SYNC_KINDS, RETIRED_SYNC_KINDS, mergeKind, gzipString, gunzipBytes, gunzipBytesBounded, base64ToBytes, MAX_DOCUMENT_BYTES, MAX_STORED_PAYLOAD_BYTES, parseRequestedSyncKinds, parseSyncSinceHeaders, type SyncKind } from "./sync-docs";
import { instanceHealth } from "./instance-health";
import { reportExamsSchemaDrift } from "./exams-schema";
import { readCurriculumDoc, writeCurriculumDoc } from "./curriculum";
import { handleCohortShellRequest, handleRscAssetRequest, serveNotFoundPage } from "./static-assets";
import { validateContent } from "./content-validation";
import { contentServeDecision, safeRelayContentType } from "./content-serve";
import { percentile } from "./shared/stats";
import { pathUnder } from "./shared/path";
import { SESSION_BEAT_INTERVAL_MS, requireUser, writeSessionHeartbeat } from "./shared/session";
import { resolveSessionCohort, SessionScopeRefused } from "./session-scope";
import { mintRefreshToken } from "./refresh-tokens";
import { setStudentSemester, syncMembership, syncSemester } from "./scope-sync";
import { planSignupChoice, readGuestCohorts, readSignupCohorts, readUserMemberships } from "./cohort-admin";
import { UNAUTH_WRITE_SESSION_RESERVE, unauthWriteDailyCapFor, guestWriteCounter, contentAccessGranted } from "./shared/access";
import { r2Get } from "./shared/r2";
import {
  ANALYTICS_MAX_BATCH,
  ANALYTICS_MAX_DETAIL_BYTES,
  ANALYTICS_MAX_PATH_LEN,
  ANALYTICS_RETENTION_MS,
  QUESTION_QUALITY_SOURCE_RETENTION_MS,
  backfillStoredSessionQuality,
  handleAnalytics,
  handleAnalyticsIngest,
  handleQuestionStatsGet,
  handleQuestionStatsReport,
  questionStatsReadAllowed,
  recordQuestionQuality,
} from "./analytics";
import { fetchCfLiveUsage, r2BucketBytes, type CfLiveUsage, type CfLiveDiag } from "./cloudflare-usage";
import { CONTENT_ANALYTICS_EDGE_TTL_S, ADMIN_ANALYTICS_EDGE_TTL_S, matchCachedAdminJson, putCachedAdminJson, serveCachedAdminJson } from "./shared/edge-json";
import {
  bumpCachedDailyCounter,
  bumpDailyCounter,
  bumpDailyCounters,
  bumpDailyCountersStrict,
  dailyCounterBumpStmt,
  dailyWriteCountOk,
  dailyWriteCountsOk,
  readDailyCounter,
  readDailyCounters,
  readDailyCounterStrict,
  readDailyCountersStrict,
  sumDailyCounters,
  sumDailyCounterPrefixesByDay,
  sumDailyCountersByDay,
  sumDailyCountersByDayStrict,
  sumDailyCountersByDayWithName,
  sumDailyCountersByDayWithNameStrict,
  sumDailyCountersStrict,
  utcDateString,
} from "./shared/daily";
import { readAnalyticsOverviewTelemetry, readAuditTrail } from "./admin-reads";
import {
  SEGMENTED_KINDS,
  splitSegmentKind,
  baseKindOfRow,
  packKindSegments,
  projectUserStorageBytes,
  unchangedSegmentKinds,
  kindRowPredicate,
  kindRowsPredicate,
} from "./sync-orchestrator";
import {
  ingestSessionItemStats,
  backfillQuestionItemStats,
  loadPackAnswerKey,
  QUESTION_QUALITY_SESSIONS_PER_PACK_PER_DAY,
  QUESTION_QUALITY_SESSIONS_PER_USER_PER_DAY,
  type ItemStatsDeps,
} from "./question-quality-ingest";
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
import { availableGoogleUsername, googleAccountExists, markEmailVerified, readEmailVerifyToken, readHandoffUser, spendOauthState, updateAccountProfile } from "./auth-lookups";
import { AccountDeletionRefused, deletionGuardSql, handleMcpRequest, insertUnlessDeleting, listApiTokens, mintApiToken, parseTokenExpiresInDays, revokeApiToken, revokeApiTokens, revokePendingCredentials, touchToken, verifyApiToken, type McpHost } from "./mcp";
import { handleAuthorizeGet, handleAuthorizePost, handleConsentInfo, handleProtectedResource, handleRegister, handleServerMetadata, handleToken, type McpOAuthHost } from "./mcp/oauth";
import { handleMcpUploadRequest } from "./mcp/upload-route";
import { bindingAllowsInstanceRoute } from "./mcp/token-binding";
import { UserSyncHub, mintRealtimeTicket, verifyRealtimeTicket, REALTIME_TICKET_TTL_MS, MAX_REALTIME_POKE_FANOUT } from "./realtime-hub";
import { asTicketSource } from "./support-ticket-sources";
import { planShed, type ShedCandidate } from "./analytics-shed";
import {
  type ChoiceCountRow,
  type ChoiceCounts,
  groupChoiceRows,
  readLiveChoiceRows,
  qstatsMinSample,
  toPercentages,
} from "./question-stats-aggregate";
import { parseHttpRange } from "./http-range";
import { rangeMetadata } from "./media-meta";
import { buildAdminUsersListQuery } from "./admin-users";
import { handleExamRoutes, handleExamAdminRoutes, handleExamAssetRequest, sweepExpiredExamAttempts, examAdminStats, examAttemptsForUser, clearExamAssetAccessCache, type ExamRouteCtx } from "./exams";
import { ensureExamSchema, examDb } from "./exams";
import { handleQuestionBankRoutes, handleQuestionBankStudentRoutes, type QuestionBankCtx } from "./question-banks";
import { handlePluginRoutes } from "./plugins";
import { handleAnkiRoutes } from "./anki";
import { syncPublishedState, resyncFromManifest, refreshCategory, refreshDirtyCategories, publishedPackPaths, searchContent, searchStatus, SEARCH_CATEGORIES } from "./search-index";
import { filterQidIndexEntries, lookupRef, parseRefQuery } from "./ref-lookup";
import { handleQbankAnalysisRoutes, type AnalysisCtx } from "./qbank-analysis";
import { ACCOUNT_DELETION_ATTEMPTS_DELETED_SQL, ACCOUNT_DELETION_DONE_SQL, PENDING_ACCOUNT_DELETION_SQL, accountDeletionCompletionColumns, accountDeletionDetailSnapshot, accountDeletionIntentAuditDetail, accountDeletionResidue, completeAccountDeletion, mergeAccountDeletionDetail, type AccountDeletionIntent, type AccountDeletionMode, type AccountDeletionOutcome } from "./account-deletion";
import { supportThreadsWithMessages } from "./support-threads";
import {
  TICKET_STATUSES,
  handleSupportThreadGet,
  handleSupportThreadUpdate,
  handleSupportThreadsList,
  handleSupportTicketCreate,
  handleSupportTicketsMine,
  handleSupportTicketsStatus,
  mapTicketRow,
} from "./support";
import { countHeadPayload, summarizeHeadMeta, type HeadMetaRow } from "./sync-head";
import { diffPublishedBodies, recordContentEditEvent, listContentEditEvents } from "./content-edit-events";
import { aggregateClsRoutes, aggregateMetrics, aggregateShiftSources, type VitalRow } from "./web-vitals";
import { validGatewayBaseUrl } from "./webhook-url";
import { parseBackfillScope, parseCopyPrefix, ledgerFrom, opReserve, listingPageCap, copyPageSize, isBackfillCategory, escapeLike, BACKFILL_CATEGORIES, MAX_PREFIX_CHARS, type OpLedger } from "./backfill-scope";
import { checkLiveDivergence, liveDivergenceMessage, sha1Hex, syncDraftFromLive } from "./publish-guard";
import { canonicalPushEndpoint, canonicalPushKey, deletePushSubscriptions, fanOut, parsePushPreferenceFlags, pushConfigured, pushCopy, queueAnnouncementPush, readPushConfigState, readPushTestState, upsertPushPreferences } from "./push";
import { adminPushAudienceKinds, isAdminPushAudience, notifyAdmins, parseAdminPushToggles, readAdminPushPreferences, upsertAdminPushPreferences, type AdminPushEvent, type AdminPushNotifyInput } from "./admin-push";
import { adoptOneBackfillFile, ADOPT_IMAGE_LIMIT, metadataForDataFile, mergeFileMetas, type FileMeta } from "./backfill-adopt";
import { measureR2Bytes } from "./r2-size";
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
import { QBANK_STATS_MAX_BATCH, sanitizeStatsId, writeQuestionStats } from "./question-stats-write";
import { RATE_LIMIT_MAX, type RateLimitBucket } from "./rate-buckets";
import { handleVoiceRoutes } from "./voice";
import { callAiWorker, handleAiRoutes, recordUsage, resetAiKeyCaches, saveAccountGeminiSettings, type AiRouteCtx } from "./ai";
import { judgeLegacyGeminiCall, legacyUsageFromText, scanLegacyUsage } from "./legacy-gemini";
import { handleDecisionsGrading } from "./ai-decisions";
import {
  isStagedKey,
  dedupeStagedKeys,
  publishStagedBatch,
  MAX_PUBLISH_PER_RUN,
} from "./publish-staged";
import {
  canonicalCacheKey,
  coalesceScoped,
  etagMatches,
  notModifiedIfMatches,
  quotedEtag,
  servePublicMetadata,
  PUBLIC_METADATA_CACHE_CONTROL,
  weakEtagFor,
  getCacheFlags,
  invalidateWorkerConfigCache,
  mutateWorkerConfig,
  purgePublishedCache,
  readConfigForRequest,
  readR2JsonMemo,
  rangeSliceHit,
  storableRangeSlice,
  resetCacheFlags,
  WORKER_CONFIG_KEY,
} from "./caching";
import { telemetryAnalyticsEnabled, writeAeEvents, type AeEvent } from "./telemetry-ae";
import type { EmailJob } from "./queue";
import { turnstileResponseValid } from "./turnstile-check";
import { GUEST_RENEW_GRACE_MS, GUEST_TOKEN_TTL_MS, guestTokenFromRequest, mediaTokenFromRequest, mintGuestToken, mintMediaToken, verifyGuestToken, verifyMediaToken, type GuestIdentity } from "./guest-credential";
import { MAX_PDF_BYTES, extractPdfPages, looksLikePdf } from "./mcp/pdf-text";
import { BillingConfigUnknownError, refreshWorkerPlan, invalidateWorkerPlan, billingSettings, isBillingConfigKnown, allowedOrigins, emailProviderChoice, engineCategoryEnabled } from "./worker-plan";
import { COHORT_ECHO_HEADER, SEMESTER_ECHO_HEADER, adminCohortScope, cohortEchoFor, semesterEchoFor } from "./admin-cohort";
import { DEFAULT_ALLOWANCE, DEFAULT_VOICE, capWindows, estimateCostMicros, geminiEndpointAllowed, legacyVoiceSessionSeconds, readAiSettings } from "./ai-policy";
import { planCohortMove, type CohortMoveEntitlements } from "./cohort-move";
import { planViewFor } from "./me-plan";
import { TOKENS_PER_ANSWER, allowanceForPlan, billingEnabled, grantEntitlement, hasPaidPacks, isPaidPack, listEntitlements, packAllowed, parseBillingSettings, parseGrant, protectionForPack, protectionHeaderValue, readEntitlementsForUser, resolveAccess, revokeEntitlement, storageLimitFor } from "./entitlements";
import { DEFAULT_COHORT, admittedOrigin, allowedOriginSet, cohortClaimMatches, cohortOf, hostSetOf, mayMintForCohort, originAllowed, studentCohortAllowed, withCohort } from "./tenant";
import { normalizeCohortId, normalizeSemesterId, pathWithoutCohort, scopeFromPath, staffScope } from "./cohort-context";
import { planActiveSemesterSwitch, planCohortSwitch, planSemesterSet } from "./me-scope";
import { createSemesterRequest, readMySemesterChoices } from "./semester-requests";
import { REVIEW_BATCH_MAX, applyReviewBatch, parseReviewItem, type ReviewRequestItem } from "./reviews";
import { ATTEMPT_BATCH_MAX, MIN_PEER_SET, applyAttemptBatch, parseAttemptItem, percentileFor, readScoreBuckets, type AttemptItemInput } from "./attempts";
import { MAX_APKG_EXPORTS_PER_USER, MAX_QUEUED_APKG_EXPORTS_PER_USER, clearAnnouncementsRouteMemo, exportAccess, findExportTwin, parseAnnouncementInput, parseExportRequest, planAnnouncementPlacement, readAnnouncementsMemoised } from "./announcements";
import { blockedSourcePacks, buildApkgExport, type ApkgExportRow } from "./apkg/builder";
import { loadAccessPolicy, loadAccessSettings, loadAccountScope, parseGuestClaimNames, refusalResponse, resolveGuestClaim, resolveRequestScope, withScope } from "./request-scope";
import { blockedPacksFor, filterBlockedEditEvents, filterManifestTree, isStaffRole, packAccessFor, packAccessForUid, paidGuardBucket, readerCoversCohort, requestReader, scopeOfEnv, type ContentReader } from "./pack-access";
import { effectiveRole, isAdminRole, isMissingScopeTable, isRole, parseScopes, roleWritePlan } from "./roles";
import { publicConfig } from "./public-config";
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
import { abandonContentRestore, backupChunk, listContentBackups, restoreContentBackup, startContentBackup, verifyContentBackup } from "./content-backup";
import {
  aeAnalyticsEnabled, aeOverview, aeTimeseries, aeTopPages, aeApiPerformance,
  aeWebVitals, aeErrors, aeAiUsage, aeVisitorsNow, aeActiveSessions,
} from "./ae-analytics";
import { auditLog, makeAuditEntry } from "./audit";
import { beginAccountDeletion, completePersistedAccountDeletion, findAccountDeletionIntent, reconcileAccountDeletions } from "./account-deletion-complete";
import { cleanDisplayName, emailEnv, validDisplayName, validEmail, validPassword, validUsername } from "./request-helpers";
import { reportExamsSchemaDriftCron, runScheduled } from "./cron";
import { closeRealtimeSockets, closeRealtimeSocketsNow, reassignRealtimeSocketsNow } from "./realtime-close";
import { handleAdmin, isAdmin, isAdminOrContent } from "./admin";
import { loadActorScope } from "./staff-scope";
import { MAX_USER_STORAGE_BYTES, applySyncPush, getAllDocuments, getDocumentsBatch, getSelectedDocuments, getSyncHead, splitValidPushKinds, SyncPushError, toSyncPushBody, userStorageLimit, type SyncPushResponse, type SyncUser } from "./sync-store";
import { CATEGORY_TYPE_TO_TYPE, ANNOUNCEMENTS_R2_KEY, announcementsEtag, announcementsForReader, readAnnouncementsRaw, COHORT_CREDENTIAL_REFUSED, CONTENT_NOT_FOUND_EDGE_TTL_S, CONTENT_VERSION_EDGE_TTL_MS, COPY_MARKER_FILE, DAILY_ROLLUP_CRON, GUEST_CHAIN_EXHAUSTED_MESSAGE, MANIFEST_UNVERSIONED_EDGE_TTL_MS, PACK_ASSET_FOLDERS, RANGE_CACHE_MAX_BYTES, UNVERSIONED_JSON_EDGE_TTL_MS, adoptInsertStmt, countInserted, deleteContentObject, deleteManagedBase, hybridPublish, lastAssetCopyReports, propagateContentWrite, publishContentObject, r2Draft, r2Pending, r2Published, r2Put, readContentVersion, regenerateManifestForCategory, regenerateManifestForScope, repointPublishedKeys, staleManifestFolders, unpublishContentObject, updateManifestIncremental, writeImportAssetsHttp } from "./content";
// Durable Object classes must be reachable from the entry module for the
// wrangler migration to bind them.
export { UserSyncHub };
export { VoiceRelay } from "./voice-relay";
export { RateWindow } from "./rate-window";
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
// Reuse-detection grace: two tabs spending the same refresh token race
// within milliseconds, and the loser must not nuke the winner's family.
// A replay older than this is treated as a stolen token resurfacing.
const REFRESH_REUSE_GRACE_MS = 60 * 1000;
const RESET_TTL_MS = 30 * 60 * 1000;
/** Minimum gap between two mails of the same kind to the same account. */
const EMAIL_RESEND_COOLDOWN_MS = 60 * 1000;
// MAX_DOCUMENT_BYTES / MAX_STORED_PAYLOAD_BYTES live in ./sync-docs (shared
// with the segment orchestrator): a segmented kind spreads its merged doc
// across multiple rows, each packing to 85% of the raw ceiling.
// Cap on the decompressed size of an incoming gzip request body (sync PUTs).
const MAX_GZIP_BODY_BYTES = 27_000_000;
const OAUTH_TTL_MS = 10 * 60 * 1000;
const HANDOFF_TTL_MS = 5 * 60 * 1000;
// Leeway for clock skew between Google's certs/token timestamps and the
// Worker's clock when validating `exp` on the Google id_token.
const GOOGLE_CLOCK_SKEW_MS = 60 * 1000;


const MAX_SESSIONS_PER_USER = 12;
// Analytics events are pruned after 30 days - every admin analytics panel
// offers at most a 30d range, so 30 days of raw rows keeps every window
// exact. The prune below removes ~one day of inflow per day; tightening this
// constant does NOT smoothly shrink the table: the first prune after a
// tightening deletes the whole excess at once (~16 days x daily inflow for a
// 30->14 change), which bills tens of thousands of rows written in one day
// against the same account budget this module exists to protect. Shorten the
// retention only as a deliberate, chunked backlog cleanup, never by editing
// this constant alone.
// Per-batch caps for /v1/analytics/events POST - bounds worker CPU time
// AND D1 row-write quota. The D1 free tier allows 100,000 rows written
// per day for the ENTIRE database (auth, sync, content, analytics), and
// it bills index maintenance too - an event row costs ~4 billed rows
// (table + PK + 2 secondary indexes) vs 1 for a presence ping. The caps
// below + the daily global cap keep analytics from starving the rest of
// the app. Larger batches cost fewer WORKER
// requests (the free tier's 100K/day request budget) without changing the
// D1 row math - the client flushes in exactly this batch size.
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

/** Slice of the shared backstop that only signed-in callers may spend.
 *
 *  The backstop is one counter for every caller, so a guest flood could spend
 *  the last row of it and the next thing a signed-in student saw was a 429 on
 *  their own stats — a user-visible failure caused entirely by someone else.
 *  Holding a slice back does not raise the ceiling (the total stays the same),
 *  it only decides who meets it first: guests, who are the cheap surface to
 *  flood and the cheap surface to lose. */

/** The backstop as it applies to this caller: signed-in traffic sees the whole
 *  budget, everyone else sees it minus the reserve. */

/** Daily counter name for one credential's own write budget. Prefixed so it can
 *  never collide with the named caps (`analytics`, `unauth`, …), which are
 *  looked up in the same table. */

/** Minimum gap between `sessions.last_seen_at` heartbeats for one session.
 *  D1 bills the row written, not the query. Keep the cheap freshness check
 *  and the authoritative write predicate on the same interval. */


let googleKeys: { expiresAt: number; keys: JsonWebKey[] } = { expiresAt: 0, keys: [] };

// ─── Env type ────────────────────────────────────────────────────────────────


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









// ─── Utility ─────────────────────────────────────────────────────────────────










// ─── Field-level encryption (AEAD AES-256-GCM) ───────────────────────────────










// ─── Q3: Validation framework ────────────────────────────────────────────────




// ─── Q4: Structured logging ──────────────────────────────────────────────────


// ─── Response helpers ────────────────────────────────────────────────────────




// Sync responses are the app's largest payloads (a full reconcile runs to
// megabytes of JSON), so compressing them is tempting. Don't: the Workers
// runtime treats a response carrying `content-encoding` as *unencoded input*
// and gzips it again on the way out, so the client's single decode leaves raw
// gzip bytes behind and JSON.parse fails on every pull. The runtime already
// negotiates brotli/gzip from the client's `accept-encoding` and compresses
// these responses itself, so `json()` is the whole implementation.


// ─── Q5: CORS hardening ──────────────────────────────────────────────────────





// ─── Rate limiting ───────────────────────────────────────────────────────────

/** Page size for the admin list endpoints (users, tickets, audit).
 *  Client-selectable via Admin Settings -> Behavior; clamped so a bad or
 *  hostile `limit` can't turn one request into a full-table scan.
 *
 *  Delegates the parse/floor/cap to `clampInt` (r2-keys.ts), which is the one
 *  clamp the worker uses. The one thing it keeps for itself: `0` and negatives
 *  fall back to the default rather than clamping to a single row — for a page
 *  size, asking for none is a mistake, not an intent. */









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

async function emailVerificationRequired(env: Env): Promise<boolean> {
  return shouldRequireEmailVerification({
    ownerEnabled: await emailEnabled(env),
    providerReady: emailProviderReady(emailEnv(env)),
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
    if (!(await emailEnabled(env)) || !emailProviderReady(emailEnv(env)) || !env.APP_ORIGIN) return false;
    const address = email.trim().toLowerCase();
    if (!address) return false;
    // Only a token for THIS address can be reused — a stale token for a
    // previous address must never suppress a fresh link for the current one.
    const existing = await env.DB.prepare("SELECT id, created_at FROM email_verify_tokens WHERE user_id = ? AND email = ? AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC").bind(userId, address, now()).first<any>();
    // A still-valid link is enough for the login gate — don't invalidate it
    // on every attempt. Explicit resends must deliver a fresh link instead.
    if (existing && !forceNew) return true;
    // Per-recipient cooldown, even on an explicit resend: a link mailed in
    // the last minute is already in the inbox, and re-mailing only
    // invalidates it and spends provider quota. This is the mail-bomb guard
    // the login-code path already has; the IP limiter alone let one address
    // be flooded from many IPs.
    if (existing && Number(existing.created_at) > now() - EMAIL_RESEND_COOLDOWN_MS) return true;
    const token = `${id()}${id()}`; const expiresAt = now() + RESET_TTL_MS;
    const newId = id();
    const tokenHash = await sha256(token);
    // The cooldown rides in the INSERT itself (the password-reset pattern):
    // the read above cannot stop concurrent resends, each of which saw the
    // old token and mailed its own link. A fresh outstanding link for this
    // address refuses the mint, so exactly one racer mails.
    const stamp = now();
    const inserted = await insertUnlessDeleting((guard) => env.DB.prepare(
      `INSERT INTO email_verify_tokens (id, user_id, token_hash, email, expires_at, created_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM email_verify_tokens
          WHERE user_id = ? AND email = ? AND used_at IS NULL AND expires_at > ? AND created_at > ?
       )${guard ? deletionGuardSql("?") : ""}`,
    ).bind(...(guard
      ? [newId, userId, tokenHash, address, expiresAt, stamp, userId, address, stamp, stamp - EMAIL_RESEND_COOLDOWN_MS, userId]
      : [newId, userId, tokenHash, address, expiresAt, stamp, userId, address, stamp, stamp - EMAIL_RESEND_COOLDOWN_MS])).run());
    // Refused by the cooldown or a deletion intent: read as the cooldown
    // (true, nothing sent) so an unauthenticated caller cannot tell a
    // deleting account from a nonexistent one.
    if (!inserted) return true;
    issuedTokenId = newId;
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


function publicUser(user: UserRow) {
  return { id: user.id, username: user.username, displayName: user.display_name, role: user.role, email: user.email ?? null };
}

// escapeLike lives in backfill-scope.ts (single copy — imported below).

// ─── Session management ──────────────────────────────────────────────────────

/** Worker deployed before migration 0022: no deletion-intent table yet.
 *  Issuance falls back unguarded, matching requireUser/verifyApiToken. */
const deletionTableMissing = (error: unknown) =>
  /no such table: account_deletion_intents/i.test(String((error as any)?.message ?? error));
const deletionGuard = (userExpr: string) =>
  ` AND NOT EXISTS (SELECT 1 FROM account_deletion_intents d WHERE d.user_id = ${userExpr})`;

async function issueSession(user: UserRow, env: Env, userAgent?: string | null) {
  const sessionId = id();
  const expiresAt = now() + SESSION_TTL_MS;
  const ua = typeof userAgent === "string" && userAgent.trim() ? userAgent.trim().slice(0, 300) : null;
  // The batch this session stands in, decided once, here. Every request that
  // carries this session inherits it: a student does not have to name their
  // batch on each call, and a teacher who belongs to three switches with one
  // UPDATE rather than a re-login.
  //
  // A user in no batch, with no instance-wide grant, is refused rather than
  // given a session that reads nothing — see session-scope.ts.
  const scope = await resolveSessionCohort(env.DB, user.id);
  if (scope.why === "none") throw new SessionScopeRefused();
  const payload = b64url(encoder.encode(JSON.stringify({ sub: user.id, sid: sessionId, role: user.role, exp: Math.floor(expiresAt / 1000) })));
  const token = `${payload}.${await hmac(payload, env.JWT_SECRET)}`;
  const tokenHash = await sha256(token);
  const insertCapped = (guard: boolean) => env.DB.prepare(`
    INSERT INTO sessions (id, user_id, active_cohort_id, token_hash, expires_at, created_at, user_agent, last_seen_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?) < ?${guard ? deletionGuard("?") : ""}
  `).bind(...(guard
    ? [sessionId, user.id, scope.cohortId, tokenHash, expiresAt, now(), ua, now(), user.id, now(), MAX_SESSIONS_PER_USER, user.id]
    : [sessionId, user.id, scope.cohortId, tokenHash, expiresAt, now(), ua, now(), user.id, now(), MAX_SESSIONS_PER_USER])).run();
  let result;
  try { result = await insertCapped(true); }
  catch (error) { if (!deletionTableMissing(error)) throw error; result = await insertCapped(false); }
  if ((result.meta?.rows_written ?? 1) === 0) {
    // The cap evicts the user's oldest session. Read it first so its socket can
    // be closed: a device pushed out by a sixth login must not keep receiving
    // pokes. Awaited rather than handed to waitUntil because issueSession has no
    // request context — one hub RPC, on the rare login that hits the cap.
    const evicted = await env.DB.prepare("SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at ASC LIMIT 1").bind(user.id, now()).first<{ id: string }>();
    // Eviction is guarded too: a deletion-refused login must not revoke a
    // live session on its way to being refused.
    // The evicted device's refresh token dies in the same batch,
    // first while the session row still names it: evicting only the
    // session left the refresh path live, so the pushed-out device
    // silently re-authenticated behind the cap (and evicted the
    // next-oldest in turn).
    const evictBatch = (guard: boolean) => env.DB.batch([
      env.DB.prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND session_id IN (SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at ASC LIMIT 1)${guard ? deletionGuard("?") : ""}`)
        .bind(...(guard ? [now(), user.id, now(), user.id] : [now(), user.id, now()])),
      env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE id IN (SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at ASC LIMIT 1)${guard ? deletionGuard("?") : ""}`)
        .bind(...(guard ? [now(), user.id, now(), user.id] : [now(), user.id, now()])),
      env.DB.prepare(`INSERT INTO sessions (id, user_id, active_cohort_id, token_hash, expires_at, created_at, user_agent, last_seen_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE 1 = 1${guard ? deletionGuard("?") : ""}`)
        .bind(...(guard ? [sessionId, user.id, scope.cohortId, tokenHash, expiresAt, now(), ua, now(), user.id] : [sessionId, user.id, scope.cohortId, tokenHash, expiresAt, now(), ua, now()])),
    ]);
    let evictResults;
    try { evictResults = await evictBatch(true); }
    catch (error) { if (!deletionTableMissing(error)) throw error; evictResults = await evictBatch(false); }
    if (Number((evictResults[2] as any)?.meta?.changes ?? 0) === 0) throw new SessionScopeRefused();
    if (evicted?.id) await closeRealtimeSocketsNow(env, user.id, { sessionId: evicted.id });
  }
  return { token, expiresAt, user: publicUser(user) };
}

/** Re-check freshness in the write itself. Concurrent requests may all have
 * seen the same stale row, but only the first may advance it. */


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
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature || !timingSafeEqual(signature, await hmac(payload, env.JWT_SECRET))) return null;
  let claims: any;
  try { claims = JSON.parse(decoder.decode(unb64url(payload))); } catch { return null; }
  if (!claims?.sub || !claims?.sid) return null;
  // One joined read, like requireUser: the session check and the user
  // row it was always followed by were two statements (and two serial
  // round-trips) on every refresh. A deleted user joins to nothing,
  // exactly the old second read's null.
  const user = await env.DB.prepare(
    "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.user_id = ? AND s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?"
  ).bind(claims.sid, claims.sub, await sha256(token), now() - SESSION_REFRESH_GRACE_MS).first<UserRow>();
  if (!user) return null;
  // Spend the access session exactly once. Two tabs racing with the same
  // bearer must not both mint live sessions.
  const spentAt = now();
  // Rotation keeps the device's socket, reassigning it to the replacement
  // session below — left keyed by this spent id, it survived the new
  // session's logout and single-device revocation.
  const spent = await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(spentAt, claims.sid).run();
  if ((spent.meta?.changes ?? 0) < 1) return null;
  try {
    const refreshed = await issueSession(user, env, request.headers.get("user-agent"));
    const refreshedClaims = JSON.parse(decoder.decode(unb64url(refreshed.token.split(".")[0]))) as { sid?: string };
    await reassignRealtimeSocketsNow(env, user.id, claims.sid, refreshedClaims.sid, refreshed.expiresAt);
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
    await env.DB.prepare("UPDATE sessions SET revoked_at = NULL WHERE id = ? AND revoked_at = ? AND NOT EXISTS (SELECT 1 FROM account_deletion_intents d WHERE d.user_id = ?)")
      .bind(claims.sid, spentAt, claims.sub).run()
      .catch(async (error) => {
        if (!deletionTableMissing(error)) return;
        await env.DB.prepare("UPDATE sessions SET revoked_at = NULL WHERE id = ? AND revoked_at = ?")
          .bind(claims.sid, spentAt).run().catch(() => {});
      });
    if (err instanceof SessionScopeRefused) return null;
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
async function issueRefreshToken(env: Env, userId: string, sessionId: string | null, userAgent?: string | null, familyId?: string): Promise<{ refreshToken: string; refreshExpiresAt: number }> {
  const refreshToken = `${id()}${id()}`.replace(/-/g, "");
  const tokenId = id();
  const refreshExpiresAt = now() + REFRESH_TOKEN_TTL_MS;
  const ua = typeof userAgent === "string" && userAgent.trim() ? userAgent.trim().slice(0, 300) : null;
  // Same LRU cap as sessions: a user with more live devices than
  // MAX_SESSIONS_PER_USER loses the OLDEST device's refresh path first, so
  // the table can't grow unboundedly and evicted devices stay evicted
  // instead of silently re-authenticating behind the cap. The cap is
  // decided inside the mint (refresh-tokens.ts): one statement while
  // there is room, the eviction batch only when the cap refuses.
  const minted = await mintRefreshToken(env.DB, {
    id: tokenId,
    // A fresh sign-in starts its own family; rotation passes the spent
    // token's family so reuse of any ancestor revokes the descendant.
    familyId: familyId ?? tokenId,
    userId,
    tokenHash: await sha256(refreshToken),
    sessionId,
    expiresAt: refreshExpiresAt,
    nowMs: now(),
    userAgent: ua,
    cap: MAX_SESSIONS_PER_USER,
  });
  if (!minted) throw new SessionScopeRefused();
  return { refreshToken, refreshExpiresAt };
}

/**
 * Sign-in payload: a short-lived session PLUS the device's refresh token.
 * Every place that creates a session for a device (register, login, Google
 * consume, password change) returns through here so the client can silently
 * re-authenticate within the 30-day refresh-token idle window.
 */
async function issueSessionWithRefresh(user: UserRow, env: Env, userAgent?: string | null, familyId?: string) {
  const session = await issueSession(user, env, userAgent);
  const claims = JSON.parse(decoder.decode(unb64url(session.token.split(".")[0]))) as { sid?: string };
  try {
    const refresh = await issueRefreshToken(env, user.id, claims.sid ?? null, userAgent, familyId);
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
 * opaque token, revoke it (single-use rotation), and return a brand-new
 * session + refresh token pair in the same rotation family. A replayed
 * ancestor past the tab-race grace revokes the whole family and its
 * sessions, so a thief who rotated first loses the descendant when the
 * victim's copy resurfaces.
 * Refresh tokens expire after 30 days without use; successful access-session
 * refreshes extend that idle window.
 * Returns null when the token is unknown, revoked, or past its TTL — the
 * client must then send the user to the login screen for real.
 */
async function rotateViaRefreshToken(refreshToken: string, env: Env, userAgent?: string | null): Promise<Record<string, unknown> | null> {
  if (typeof refreshToken !== "string" || refreshToken.length < 32 || refreshToken.length > 512) return null;
  const refreshHash = await sha256(refreshToken);
  const familyColumnMissing = (error: unknown) => /no such column:[^\n]*family_id|has no column named family_id/i.test(String((error as { message?: string })?.message ?? error));
  // NOTE: rt columns are aliased — a bare `rt.id, u.*` collides on `id`
  // (the driver's object keeps only one), which would revoke nothing and
  // 401 every rotation. Caught by the local lifecycle test.
  const rotateLookup = (guard: boolean, family: boolean) => env.DB.prepare(
    `SELECT rt.id AS token_id, rt.session_id AS token_session_id, ${family ? "rt.family_id AS token_family, " : ""}u.* FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id WHERE rt.token_hash = ? AND rt.revoked_at IS NULL AND rt.expires_at > ? AND rt.last_used_at > ?${guard ? deletionGuard("u.id") : ""}`
  ).bind(refreshHash, now(), now() - REFRESH_TOKEN_TTL_MS).first<Record<string, unknown> & { token_id: string; token_session_id?: string | null; token_family?: string | null }>();
  let row;
  let family = true;
  try { row = await rotateLookup(true, true); }
  catch (error) {
    if (familyColumnMissing(error)) {
      family = false;
      try { row = await rotateLookup(true, false); }
      catch (retryError) { if (!deletionTableMissing(retryError)) throw retryError; row = await rotateLookup(false, false); }
    } else if (!deletionTableMissing(error)) throw error;
    else row = await rotateLookup(false, true);
  }
  if (!row) {
    // Reuse detection: a token that was already spent/revoked resurfacing
    // past the tab-race grace means a copy exists somewhere it should
    // not — whoever rotated first (possibly a thief) holds the live
    // descendant. Revoke the whole family and the sessions minted along
    // it; the legitimate device signs in again, the copy is worthless.
    if (family) {
      const spentRow = await env.DB.prepare(
        "SELECT family_id, user_id FROM refresh_tokens WHERE token_hash = ? AND revoked_at IS NOT NULL AND revoked_at < ? AND family_id IS NOT NULL",
      ).bind(refreshHash, now() - REFRESH_REUSE_GRACE_MS).first<{ family_id: string; user_id: string }>().catch(() => null);
      if (spentRow?.family_id) {
        const stamp = now();
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL AND id IN (SELECT session_id FROM refresh_tokens WHERE family_id = ? AND session_id IS NOT NULL)",
          ).bind(stamp, spentRow.family_id),
          env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL")
            .bind(stamp, spentRow.family_id),
        ]).catch(() => {});
        // The revoked sessions must not keep their live sockets.
        await closeRealtimeSocketsNow(env, spentRow.user_id).catch(() => {});
      }
    }
    return null;
  }
  const { token_id: tokenId, token_family: tokenFamily, token_session_id: tokenSessionId, ...userFields } = row;
  // Legacy rows predate families: the spent row's own id becomes the
  // family name, stamped onto it as it is spent, so its descendant and
  // any later replay of this token share one family.
  const familyId = family ? (tokenFamily ?? tokenId) : undefined;
  // Conditional revoke (compare-and-swap): two tabs racing the same token
  // must not BOTH mint sessions — the loser sees zero changed rows and 401s,
  // and its client retries with the winner's rotated token from storage.
  const spentAt = now();
  const spent = await env.DB.prepare(
    family
      ? "UPDATE refresh_tokens SET revoked_at = ?, family_id = COALESCE(family_id, id) WHERE id = ? AND revoked_at IS NULL"
      : "UPDATE refresh_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
  ).bind(spentAt, tokenId).run();
  if ((spent.meta?.changes ?? 0) === 0) return null;
  try {
    const issued = await issueSessionWithRefresh(userFields as unknown as UserRow, env, userAgent, familyId);
    const issuedClaims = JSON.parse(decoder.decode(unb64url(issued.token.split(".")[0]))) as { sid?: string };
    // Rotation ends the predecessor access session too: left live it
    // answered for its full 7-day TTL, and signing the replacement
    // device out (which kills the descendant refresh token) still
    // left this bearer working. Best-effort — the fresh pair is
    // already minted, and failing the response would strand the
    // device with neither pair.
    if (tokenSessionId && tokenSessionId !== issuedClaims.sid) {
      await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .bind(now(), tokenSessionId).run()
        .catch((error) => console.error("predecessor session revoke failed:", error));
    }
    // The device's socket was keyed by the session this token was minted
    // alongside; move it to the replacement or the new session's logout and
    // single-device revocation would miss it.
    await reassignRealtimeSocketsNow(env, (userFields as unknown as UserRow).id, tokenSessionId, issuedClaims.sid, issued.expiresAt);
    return issued;
  } catch (err) {
    if (err instanceof SessionScopeRefused) return null;
    // Compensation, the refreshSession shape: issuance failed after
    // the CAS spend, so un-spend the token (guarded on the exact
    // spend stamp) and let the device retry instead of stranding it
    // signed out by a transient failure.
    await env.DB.prepare("UPDATE refresh_tokens SET revoked_at = NULL WHERE id = ? AND revoked_at = ?")
      .bind(tokenId, spentAt).run().catch(() => {});
    throw err;
  }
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

/** Fire an admin push event without holding the response: the act that
 *  caused it (a filing, a registration, a sign-in) has already landed,
 *  and notifyAdmins is best-effort by design. */
function adminPush(ctx: ExecutionContext, env: Env, kind: AdminPushEvent, input: AdminPushNotifyInput): void {
  ctx.waitUntil(notifyAdmins(env, kind, input).catch(() => {}));
}

async function googleUser(env: Env, claims: any, cohortId: string = "default", semesterId: string | null = null, source: "invite" | "self" = "self", onRegistered?: (user: UserRow) => void): Promise<UserRow | null> {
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
        .bind(userId, await availableGoogleUsername(env.DB, claims.email, () => `google-${id().slice(0, 8)}`), claims.email.toLowerCase(), cleanDisplayName(claims.name, cleanDisplayName(claims.email.split("@")[0], "Student")), generatedPassword.hash, generatedPassword.salt, syncShardForUserId(userId), now(), now(), now(), cohortId || "default").run();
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
      // The seam resolves from memberships, not the legacy column this
      // insert stamped — without the row, the first login is refused.
      await syncMembership(env.DB, { userId, cohortId: cohortId || "default", source, nowMs: now() });
      if (semesterId) await syncSemester(env.DB, { userId, cohortId: cohortId || "default", semesterId, nowMs: now() });
      onRegistered?.(user);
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

/** The browser-binding nonce shape the client mints before leaving for
 *  Google (src/lib/osler/google-handoff.ts). Anything else is no bind. */
const GOOGLE_BIND_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

async function createAuthHandoff(env: Env, userId: string, bind?: string | null): Promise<string> {
  const ticket = `${id()}${id()}`;
  // Bound to the browser that started the flow: the stored hash mixes
  // in that browser's nonce, so the ticket alone — the login-CSRF link
  // minted in an attacker's browser — cannot consume. An unbound ticket
  // (a client that predates the nonce) keeps the plain hash; the
  // current client refuses to auto-consume those.
  const ticketHash = await sha256(bind ? `${ticket}:${bind}` : ticket);
  const created = await insertUnlessDeleting((guard) =>
    env.DB.prepare(`INSERT INTO auth_handoffs (id, ticket_hash, user_id, expires_at, created_at) SELECT ?, ?, ?, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`)
      .bind(...(guard
        ? [id(), ticketHash, userId, now() + HANDOFF_TTL_MS, now(), userId]
        : [id(), ticketHash, userId, now() + HANDOFF_TTL_MS, now()]))
      .run());
  if (!created) throw new AccountDeletionRefused();
  return ticket;
}

async function accountPayload(env: Env, user: UserRow): Promise<{ user: any; providers: string[] }> {
  const identities = await env.DB.prepare("SELECT provider FROM auth_identities WHERE user_id = ? ORDER BY provider").bind(user.id).all<{ provider: string }>();
  return { user: { ...publicUser(user), hasPassword: Number(user.has_password ?? 1) === 1 }, providers: (identities.results || []).map((i: any) => i.provider) };
}


// ─── M7: Webhook dispatcher ──────────────────────────────────────────────────
// The dispatcher lives in webhook-dispatch.ts and is deliberately not
// wired to any event (Eyad deferred activating admin webhooks). It is
// fail-closed by construction — unsigned/undecryptable hooks are
// skipped, unregistered events fire nothing — so a future call site
// inherits the guards instead of reviving them piecemeal. Do not add
// a caller without Eyad's go-ahead.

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
/** The routes that must not answer while billing is unknown: pack
 *  bytes and manifests, search/edit-event/stats projections of them,
 *  the D1 banks and Anki/apkg doors that re-serve pack content, the
 *  student's own plan view, and MCP (whose student tools read packs
 *  and whose paid tools would act on an empty catalogue). Everything
 *  else — health, auth, account, admin recovery — stays up. */
function billingUnknownBlocksPath(pathname: string): boolean {
  return pathname === "/v1/search"
    || pathname === "/v1/qbank/stats"
    || pathname === "/v1/me/plan"
    || pathname === "/v1/mcp"
    || pathname === "/v1/exports"
    || pathname.startsWith("/v1/content/")
    || pathname.startsWith("/v1/content-manifests/")
    || pathname.startsWith("/v1/exports/")
    || pathname === "/v1/question-banks" || pathname.startsWith("/v1/question-banks/")
    || pathname === "/v1/anki" || pathname.startsWith("/v1/anki/");
}

async function paidContentVerdict(
  request: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
  url: URL,
): Promise<{ paidPack: string | null; allowed: boolean; error?: string; code?: string; status?: number }> {
  const billing = billingSettings();
  if (!hasPaidPacks(billing)) return { paidPack: null, allowed: true };
  let contentPath = url.pathname.slice("/v1/content/".length);
  try {
    contentPath = decodeURIComponent(contentPath);
  } catch {
    return { paidPack: null, allowed: true };
  }
  const reader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
  const verdict = await packAccessFor({ db: env.DB, reader, contentPath, billing, scope: scopeOfEnv(env), request });
  if (verdict.allowed) return { paidPack: verdict.paid ? verdict.packId : null, allowed: true };
  return { paidPack: verdict.packId, allowed: false, status: verdict.status, code: verdict.code, error: verdict.error };
}


/** The cohort this request's env belongs to (see tenant.ts). Envs built by
 *  hand — tests, the cron handler before it scopes an iteration — read as the
 *  default cohort, which is the pre-cohort behaviour. */





/** HEAD is GET without the body (RFC 9110 §9.3.2). The public boot routes
 *  answer it explicitly: a monitor's HEAD used to fall through every GET
 *  route into the auth gate and report a healthy instance as 401. Headers
 *  (ETag, Cache-Control, Content-Length when known) ride unchanged. */
function headOnly(request: Request, response: Response): Response {
  if (request.method !== "HEAD") return response;
  return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// ─── Main fetch handler ─────────────────────────────────────────────────────

// eslint-disable-next-line import/no-anonymous-default-export -- a default-exported handler object is the Cloudflare Workers platform convention.
export default {
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    await runScheduled(event, env, ctx);
  },
  /** Queue consumer: delivers email jobs with the inline provider path. The
   *  bypass flag stops a delivered job from being re-enqueued. */
  async queue(batch: MessageBatch<EmailJob>, env: Env, _ctx: ExecutionContext): Promise<void> {
    const jobs = batch.messages.filter((m) => m.body?.kind === "email" && !!m.body.message?.to);
    if (jobs.length === 0) return;
    // The provider selection lives in the cached config the fetch handler
    // refreshes; a queue invocation never passes through fetch, so refresh
    // here or a cold isolate sends through whatever precedence picks instead
    // of the provider the operator selected.
    await refreshWorkerPlan(env);
    try {
      const result = await sendEmailBatch(
        { ...emailEnv(env), EMAIL_QUEUE_BYPASS: true },
        env.DB,
        jobs.map((m) => m.body.message),
      );
      // Retry exactly the jobs that failed (DLQ after max_retries); ack the
      // rest. The old consumer acked everything because sendEmailBatch never
      // throws, so a provider outage silently dropped queued mail instead
      // of using the retry/DLQ the queue was configured with. Each job's
      // idempotency key rides along, so a retry of a job that actually
      // delivered is deduped by the relay.
      const failed = new Set(result.failed);
      for (const job of jobs) {
        if (failed.has(job.body.message)) job.retry({ delaySeconds: 60 });
        else job.ack();
      }
    } catch (e) {
      // Throwing retries the whole batch (DLQ after max_retries). Per-message
      // delivery failures come back in the result above, so only a genuine
      // infrastructure failure should reach here.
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
    // (slash), or a scoped home (`/c/<batch>/`, where the cohort switcher
    // lands) whose shell is prerendered only as `/c/shared/`. Both are served
    // before the config checks and the scope seam: a page shell needs no
    // database and grants nothing (the seam still decides every API call the
    // shell makes), and a half-configured instance should still render its
    // pages. Without the shell serve, switching cohorts was Page Not Found.
    const cohortShell = await handleCohortShellRequest(request, env);
    if (cohortShell) return cohortShell;
    const rscAsset = await handleRscAssetRequest(request, env);
    if (rscAsset) return rscAsset;
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (!env.DB || !env.JWT_SECRET) return json({ error: "Worker is not configured" }, 503, origin, { requestId: "unconfigured" });
    // Development defaults must not survive into a public deployment. The 503
    // body names the problem, so a monitor sees why the instance is refusing.
    const cfgError = originConfigError(env, request);
    if (cfgError) return json({ error: cfgError }, 503, origin, { requestId: "misconfigured" });

    const url = new URL(request.url);
    // A repeated query parameter with conflicting values is ambiguous:
    // every reader below takes the first value, so ?cohort=all&cohort=2026
    // answered for every cohort while the caller believed 2026 was the
    // filter. Refuse before scope, auth or any scan; an identical repeat
    // is unambiguous and answers as before. chapter/tag are the one
    // multi-value pair (read with getAll on the student questions route).
    const barePath = pathWithoutCohort(url.pathname);
    if (barePath.startsWith("/v1/")) {
      const multiValue = /^\/v1\/question-banks\/[^/]+\/questions$/.test(barePath)
        ? new Set(["chapter", "tag"])
        : undefined;
      const conflict = conflictingQueryParam(url.searchParams, multiValue);
      if (conflict !== null) {
        const named = /^[A-Za-z0-9_-]{1,64}$/.test(conflict) ? conflict : "query parameter";
        return json({ error: `${named} must appear once or with one value` }, 400, origin, { requestId: "ambiguous-query" });
      }
      // Same ambiguity, other spelling: ?Cohort=2026 or ?LIMIT=1 names a
      // known parameter in a case no reader looks up, so it answered
      // unfiltered while the caller believed the filter was on.
      const variant = caseVariantQueryParam(url.searchParams);
      if (variant !== null) {
        return json({ error: `${variant} must use its exact spelling` }, 400, origin, { requestId: "ambiguous-query" });
      }
    }
    // Paid packs are guarded at the binding, not at each route: a key under a
    // paid pack this caller holds no grant for reads as missing, on every route
    // in this handler — including one written after this comment. It costs
    // nothing on an instance that sells nothing, and nothing until the first
    // paid key is touched. /v1/mcp is the exception: its identity is an API
    // token resolved inside the MCP server, which wraps its own bucket once it
    // knows who is calling (see handleMcpRequest).
    // Refresh the cached plan/billing BEFORE scope resolution and before
    // the paid guard below is installed. The guard used to be installed
    // from whatever a cold isolate happened to hold (EMPTY_BILLING,
    // i.e. no guard at all) and only refreshed afterwards, so the first
    // request on an isolate served paid packs unguarded. TTL-bounded:
    // one config read/minute per isolate, not per call. A read that
    // fails on a cold isolate leaves billing UNKNOWN (not empty) and
    // the content doors below answer a retryable 503 until it answers;
    // a missing document is a fresh instance that sells nothing.
    await refreshWorkerPlan(env);
    // ── Scope resolution: one call, before any route ───────────────────────
    // The batch and the semester come from the READER, never from the host, and
    // there is no default cohort to fall back to: a request with no cohort in
    // the path and no credential that carries one is refused here, not guessed.
    //
    // Every route in this handler runs after this line. That is not a comment,
    // it is a check: `npm run check:seam` fails if a route comparison appears
    // above the call, if a second call site is added, or if host resolution
    // comes back.
    const scope = await resolveRequestScope({
      request,
      env,
      url,
      session: () => requireUser(request, env, ctx),
    });
    if (!scope.ok) return refusalResponse(scope.code, cors(origin));
    // The unscoped binding, kept for work that scopes itself per stored row
    // (the .apkg builder): handing it the request-scoped bucket would prefix
    // every key twice.
    const rawEnv = env;
    if (scope.kind === "scoped") env = withScope(env, scope);
    else {
      // Public boot metadata is scope-shaped too: /v1/config embeds the
      // cohort's curriculum, /v1/curriculum is that document, and
      // /v1/content-version is the cohort's publish stamp. These routes
      // are public (no credential to resolve a scope from), so a URL
      // naming a batch/semester binds that scope for the read — the
      // documents are public projections, and without this a scoped
      // page silently got the instance curriculum and another batch's
      // version stamp. Only these three paths: binding a public scope
      // anywhere else would let an anonymous caller name a tenant.
      const named = scopeFromPath(url.pathname);
      const bare = pathWithoutCohort(url.pathname);
      if (named.cohortId && (bare === "/v1/config" || bare === "/v1/curriculum" || bare === "/v1/content-version")) {
        env = withScope(env, { cohortId: named.cohortId, semesterId: named.semesterId });
      }
    }
    // Route on the path with the scope segments removed, so the route table
    // below sees exactly the paths it always saw. Done for public routes too:
    // a prefixed public URL must still answer.
    url.pathname = pathWithoutCohort(url.pathname);
    if (url.pathname !== "/v1/mcp" && env.CONTENT && (hasPaidPacks(billingSettings()) || !isBillingConfigKnown())) {
      env = {
        ...env,
        CONTENT: paidGuardBucket(env.CONTENT, {
          db: env.DB,
          reader: () => requestReader({ request, env, url, session: () => requireUser(request, env, ctx) }),
          scope: scopeOfEnv(env),
          request,
        }),
      };
    }
    const ip = clientIp(request);
    const log: Logger = createLogger(request, ctx);
    // Billing unknown (cold isolate, config unreadable/corrupt): every
    // door onto pack content or paid state fails closed with a
    // retryable 503 rather than reading EMPTY_BILLING as "nothing is
    // sold". Health, auth and the admin config doors stay up so the
    // instance can be diagnosed and repaired; a fresh instance with no
    // config document is known-empty and never lands here.
    if (!isBillingConfigKnown() && billingUnknownBlocksPath(url.pathname)) {
      return json(
        { error: "Billing configuration is unavailable; retry shortly", code: "billing_config_unavailable" },
        503, origin, { ...log, retryAfterSec: 5 },
      );
    }


    try {
      // ── Public health check ──
      // Edge-cached like /v1/config (60s, ETag/304): the body is instance
      // metadata, identical for every caller, and the login screen asks
      // for it on every boot. The Cache API is consulted inside the
      // handler, so a hit still proves the Worker itself is up — it only
      // skips the config read behind `emailCodeEnabled`. Unmetered, as
      // before: a health check that 429s is a false alarm, and the
      // coalesced miss bounds the load a burst can cause.
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/v1/health") {
        const result = await servePublicMetadata({
          key: canonicalCacheKey(url.pathname, env.COHORT, env.COHORT_DEFAULT, env.SEMESTER),
          cache: (await getCacheFlags(env)).enabled ? caches.default : undefined,
          allowMiss: () => true,
          waitUntil: (work) => ctx.waitUntil(work),
          ifNoneMatch: request.headers.get("if-none-match"),
          load: async () => {
            // `emailCodeEnabled` is what the sign-in screen keys the "email
            // me a code" entry on: the option must not appear on an
            // instance that has no way to deliver the mail, or it is a dead
            // end dressed as a feature.
            const body = JSON.stringify({ ok: true, googleEnabled: googleReady(env), turnstileEnabled: env.TURNSTILE_ENABLED === "true", emailCodeEnabled: emailProviderReady(emailEnv(env)) && await emailEnabled(env), buildCommit: typeof env.BUILD_COMMIT === "string" && env.BUILD_COMMIT ? env.BUILD_COMMIT : null });
            return new Response(body, {
              status: 200,
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": PUBLIC_METADATA_CACHE_CONTROL,
                etag: weakEtagFor(body),
                "content-length": String(new TextEncoder().encode(body).length),
                ...cors(origin),
                ...SECURITY_HEADERS,
              },
            });
          },
        });
        return headOnly(request, stampServerTiming(result!.response, log.startedAt, result!.hit ? "HIT" : "MISS", origin));
      }

      // ── The guest picker: which batches/semesters a guest may enter ──
      // ── The signup picker: which batches a new account may choose ──
      // Same edge treatment: the registry read is three D1 queries and the
      // answer is public and identical for every guest, yet it ran per
      // login-screen load. 60s matches the max-age the route already
      // promised browsers; a cohort an admin just opened surfaces within
      // that window. Only the miss is metered. The two lists differ on
      // purpose (cohort-admin.ts): guest-open gates the guest door, not
      // enrolment, and only batches — never groups — are a signup pick.
      if ((request.method === "GET" || request.method === "HEAD") &&
          (url.pathname === "/v1/cohorts" || url.pathname === "/v1/auth/signup-cohorts")) {
        const result = await servePublicMetadata({
          key: canonicalCacheKey(url.pathname, env.COHORT, env.COHORT_DEFAULT, env.SEMESTER),
          cache: (await getCacheFlags(env)).enabled ? caches.default : undefined,
          allowMiss: () => rateLimit(ip, "public:metadata"),
          waitUntil: (work) => ctx.waitUntil(work),
          ifNoneMatch: request.headers.get("if-none-match"),
          load: async () => {
            const body = JSON.stringify({
              cohorts: url.pathname === "/v1/cohorts"
                ? await readGuestCohorts(env.DB)
                : await readSignupCohorts(env.DB),
            });
            return new Response(body, {
              status: 200,
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": PUBLIC_METADATA_CACHE_CONTROL,
                etag: weakEtagFor(body),
                "content-length": String(new TextEncoder().encode(body).length),
                ...cors(origin),
                ...SECURITY_HEADERS,
              },
            });
          },
        });
        if (!result) return headOnly(request, json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 }));
        return headOnly(request, stampServerTiming(result.response, log.startedAt, result.hit ? "HIT" : "MISS", origin));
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
        if (!(await allowWithAppeal(env, clientIp(request), "content:search"))) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        // Absent/blank used to run the index for an empty query and an
        // over-long q clipped at 200 to a different search, both ok.
        const rawQuery = url.searchParams.get("q") ?? "";
        if (!rawQuery.trim() || rawQuery.length > 200) {
          return json({ error: "q must name a search of at most 200 characters" }, 400, origin, log);
        }
        // limit=10abc/1.5 partial-parsed and limit=999/offset=-5
        // clamped: a different window than asked, answering ok.
        const limitParam = parseIntParam(url.searchParams.get("limit"), 1, 50);
        const offsetParam = parseIntParam(url.searchParams.get("offset"), 0, 500);
        if (limitParam === null || offsetParam === null) {
          return json({ error: "limit must be an integer from 1 to 50 and offset from 0 to 500" }, 400, origin, log);
        }
        const limit = limitParam ?? 20;
        const offset = offsetParam ?? 0;
        // A hit inside a paid pack this reader holds no grant for is not shown
        // redacted, it is not shown: the stem in the snippet is the thing being
        // sold. The set is empty on an instance that sells nothing, so the
        // query and its cost are unchanged there.
        const searchBilling = billingSettings();
        // Resolved once per request (requestReader memoises on the Request):
        // the reference path needs the caller's identity for their own tickets
        // even on an instance that sells nothing.
        const searchReader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
        const blocked = hasPaidPacks(searchBilling)
          ? await blockedPacksFor({ db: env.DB, reader: searchReader, billing: searchBilling, scope: scopeOfEnv(env), request })
          : new Set<string>();
        // A typed number is a reference, not text: "1042" is answered by
        // looking it up in both spaces (question, ticket) and labelling each
        // hit, never by guessing which one the reader meant. Text search runs
        // only when the query is not a reference at all.
        const ref = parseRefQuery(rawQuery);
        if (ref) {
          const exact = await lookupRef(env, {
            input: rawQuery,
            categories: SEARCH_CATEGORIES,
            userId: searchReader?.userId ?? null,
            blockedPacks: blocked,
          });
          const items = [
            ...exact.questions.map((q) => ({
              kind: "question" as const,
              category: q.category,
              packUid: q.packUid,
              packTitle: q.packTitle,
              itemId: q.itemId,
              itemIndex: null,
              title: q.packTitle,
              snippet: "",
              score: 1,
              qid: q.qid,
              refNumber: q.number,
              refKind: "question" as const,
            })),
            ...exact.tickets.map((t) => ({
              kind: "ticket" as const,
              category: "support",
              packUid: "",
              packTitle: "",
              itemId: t.ticketId,
              itemIndex: null,
              title: t.subject,
              snippet: "",
              score: 1,
              ticketId: t.ticketId,
              ticketNo: t.ticketNo,
              ticketStatus: t.status,
              refNumber: t.ticketNo,
              refKind: "ticket" as const,
            })),
          ];
          return json({
            query: rawQuery,
            items,
            total: items.length,
            built: true,
            stale: false,
            indexedAt: null,
            corrected: [],
            // What the reader typed, and whether a miss is a real miss: an
            // index that could not be read is not "no such number".
            exact: { kind: ref.kind, number: ref.number, incomplete: exact.incomplete },
          }, 200, origin, { ...log, cacheControl: "no-store" });
        }
        // Identical concurrent searches share one index query: a class
        // typing the same term (or one student's keystroke burst racing
        // itself) used to run the FTS scan once per request. In-flight
        // only — no TTL — so a publish or a grant change is visible on
        // the very next search; the blocked set is part of the key, so
        // two readers with different entitlements never share an answer.
        const outcome = await coalesceScoped(
          env,
          `search|${[...blocked].sort().join(",")}|${limit}|${offset}|${rawQuery}`,
          () => searchContent(env, { query: rawQuery, limit, offset }, { blockedPacks: blocked }),
        );
        if (!outcome.ok) {
          // A failed search is never an empty page. `code` is what the panel
          // branches on, so "could not search" can never render as "no results"
          // — the exact defect this feature replaces. The raw index error
          // (D1 wording, schema names) stays in the log, not the response.
          log.info("search unavailable", { detail: outcome.error });
          return json({ error: "Search is unavailable right now", code: "search_unavailable" }, 503, origin, log);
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
        // Absent is 0 (the first poll); since=garbage used to read as
        // that same 0 and replay the whole feed, and an over-cap
        // cursor clamped to a bound the client never held.
        const sinceParam = parseIntParam(url.searchParams.get("since"), 0, 2_000_000_000);
        if (sinceParam === null) return json({ error: "since must be an integer cursor" }, 400, origin, log);
        const since = sinceParam ?? 0;
        // Concurrent polls at the same cursor share one D1 read. In-flight
        // only, deliberately no TTL: a realtime poke after a publish must
        // see the new event on the poll it triggers, not after a memo
        // window. The shared result is cloned before the per-reader paid
        // filter below mutates its events array.
        const shared = await coalesceScoped(env, `edit-events|${since}`, () => listContentEditEvents(env, since));
        if (!shared) return json({ error: "Edit events unavailable" }, 503, origin, log);
        // A disabled engine's packs are gone from every student surface;
        // an edit event naming one (title, uid, what changed) is that
        // pack in miniature, so it is dropped like a blocked paid pack.
        const result = { ...shared, events: shared.events.filter((e) => engineCategoryEnabled(e.category)) };
        // A changed paid pack is a paid pack: its title, its uid and the fact
        // that it changed are the pack's contents in miniature, so a reader
        // without a grant does not hear about it at all. The event carries a
        // uid and no path, so the manifest is what turns one into the other.
        const editBilling = billingSettings();
        if (hasPaidPacks(editBilling) && result.events.length) {
          const editReader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
          const editBlocked = await blockedPacksFor({ db: env.DB, reader: editReader, billing: editBilling, scope: scopeOfEnv(env), request });
          if (editBlocked.size) {
            const pathsByCategory = new Map<string, Map<string, string> | null>();
            for (const event of result.events) {
              if (!pathsByCategory.has(event.category)) {
                pathsByCategory.set(event.category, await publishedPackPaths(env, event.category));
              }
            }
            const visible = filterBlockedEditEvents(result.events, editBlocked, pathsByCategory);
            // A manifest that could not be read means the paid mapping is
            // unknown: fail closed with a retryable 503 (the client's
            // cursor stays put) rather than naming blocked packs.
            if (!visible) return json({ error: "Edit events unavailable" }, 503, origin, log);
            result.events = visible;
          }
        }
        // The validator hashes the exact filtered body. The old
        // `since-latestId` tag was shared by readers whose paid filtering
        // differed, so a reader whose grant was revoked could 304 against
        // the copy they held while they had it and keep seeing the paid
        // pack's title. `unchanged` still reports 200 to a non-conditional
        // request — answering 304 unconditionally would turn it into a
        // network error for any client that treated it as one.
        const editBody = JSON.stringify(result);
        const etag = weakEtagFor(editBody, `edit-events:${since}`);
        if (etagMatches(request.headers.get("if-none-match"), etag)) {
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
        const editEventsResponse = new Response(editBody, {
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
        // Exam packs are never student content: their body carries the
        // answer key and is served only through /v1/exams/* stripped.
        // The publish core refuses to write them here, but bytes that
        // landed anyway (a staged/copy upload, a pre-guard publish)
        // must still not answer — `exam` is absent from the engine-gate
        // category map below, and an unmapped category is not gated.
        if (contentPath.split("/")[0].toLowerCase() === "exam") return json({ error: "Not found" }, 404, origin, log);
        // A disabled engine is gone from the surface, not hidden behind it: its
        // packs answer 404 exactly like a pack that was never published. The
        // check runs before the paid verdict and before any cache lookup, so a
        // cached copy cannot outlive the switch and a sold pack in a disabled
        // engine stops opening too. `engineCategoryEnabled` reads the isolate's
        // cached config (one read a minute), so this costs no R2 read here.
        if (!engineCategoryEnabled(contentPath.split("/")[0])) return json({ error: "Not found" }, 404, origin, log);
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
          ? { "x-osler-paid": "1", "x-osler-protect": protectionHeaderValue(protectionForPack(billingSettings(), scopeOfEnv(env)?.cohortId, paid.paidPack)), "cache-control": "private, no-store" }
          : {};
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const edgeEnabled = (await getCacheFlags(env)).enabled;
        const r2Key = `content-files/${contentPath}`;
        // The announcements file is answered per reader, before any shared
        // cache: it mixes broadcasts with single-user entries, so the raw
        // object is never a response — not whole, not as a Range slice, and
        // not from a shared edge entry. `announcementsForReader` is the
        // filter, run on every request; no-store is what keeps one reader's
        // answer out of the next reader's browser cache on a shared device.
        // What IS shared is the raw object read: a 60s in-isolate memo (the
        // client's own poll cadence) so a cohort's polls cost one R2 read
        // per isolate per minute instead of one per student. And the answer
        // carries a reader-scoped ETag — the client already stores it and
        // replays If-None-Match — so an unchanged poll is a bodyless 304,
        // while another reader's tag can never match this reader's copy.
        if (r2Key === ANNOUNCEMENTS_R2_KEY) {
          if (!rateLimit(ip, "content")) {
            return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
          }
          const raw = await readAnnouncementsRaw(env);
          if (!raw) return json({ error: "Not found" }, 404, origin, log);
          const reader = await requireUser(request, env, ctx).catch(() => null);
          const body = announcementsForReader(raw.text, reader?.user.username ?? null);
          const etag = announcementsEtag(body, reader?.user.username ?? null);
          const headers = {
            "content-type": "application/json",
            "cache-control": "private, no-store",
            etag,
            ...cors(origin),
            vary: "Origin, authorization, x-osler-guest",
            ...SECURITY_HEADERS,
            "cross-origin-resource-policy": "cross-origin",
          } as any;
          const cacheStatus = raw.memoHit ? "HIT" : "MISS";
          const notModified = notModifiedIfMatches(
            request.headers.get("if-none-match"),
            new Response(null, { headers }),
          );
          if (notModified) return stampServerTiming(notModified, log.startedAt, cacheStatus, origin);
          return stampServerTiming(new Response(body, { status: 200, headers }), log.startedAt, cacheStatus, origin);
        }
        // The qid index is a projection of every pack in its category, so it
        // is answered per reader like the announcements file, before any
        // shared cache: raw, it named withdrawn packs (until the next index
        // rebuild) and blocked paid packs' paths and item ids — the miniature
        // the manifest and search filters withhold. The raw document is the
        // shared R2 JSON memo; the published+blocked filter runs per request,
        // and no-store keeps one reader's filtered copy out of the next
        // reader's browser/service-worker cache on a shared device. A
        // manifest that cannot be read fails closed: an unverifiable index
        // is not served.
        const qidCategory = (SEARCH_CATEGORIES as readonly string[]).includes(contentPath.split("/")[0])
          && contentPath.endsWith("/qid-index.json") && contentPath.split("/").length === 2
          ? contentPath.split("/")[0]
          : null;
        if (qidCategory) {
          if (!rateLimit(ip, "content")) {
            return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
          }
          const rawIndex = await readR2JsonMemo(env, r2Key, {
            slot: url.searchParams.has("v") ? `v:${url.searchParams.get("v") ?? ""}` : "",
          });
          if (rawIndex.status === "missing") return json({ error: "Not found" }, 404, origin, log);
          if (rawIndex.status !== "ok" || !rawIndex.parsed || typeof rawIndex.parsed !== "object") {
            return json({ error: "Question index unavailable" }, 503, origin, log);
          }
          const paths = await publishedPackPaths(env, qidCategory);
          if (!paths) return json({ error: "Question index unavailable" }, 503, origin, log);
          const qidBilling = billingSettings();
          const qidReader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
          const qidBlocked = hasPaidPacks(qidBilling)
            ? await blockedPacksFor({ db: env.DB, reader: qidReader, billing: qidBilling, scope: scopeOfEnv(env), request })
            : new Set<string>();
          const rawEntries = (rawIndex.parsed as { entries?: unknown }).entries;
          const entries = filterQidIndexEntries(
            rawEntries && typeof rawEntries === "object" ? rawEntries as Record<string, unknown> : {},
            qidCategory,
            new Set(paths.values()),
            qidBlocked,
          );
          const body = JSON.stringify({ version: 1, entries });
          const etag = weakEtagFor(body, `qid-index:${qidCategory}:${[...qidBlocked].sort().join(",")}`);
          const headers = {
            "content-type": "application/json",
            "cache-control": "private, no-store",
            etag,
            ...cors(origin),
            vary: "Origin, authorization, x-osler-guest",
            ...SECURITY_HEADERS,
            "cross-origin-resource-policy": "cross-origin",
          } as any;
          const cacheStatus = rawIndex.memoHit ? "HIT" : "MISS";
          const notModified = notModifiedIfMatches(request.headers.get("if-none-match"), new Response(null, { headers }));
          if (notModified) return stampServerTiming(notModified, log.startedAt, cacheStatus, origin);
          return stampServerTiming(new Response(body, { status: 200, headers }), log.startedAt, cacheStatus, origin);
        }
        const ext = contentPath.split(".").pop()?.toLowerCase() ?? "";
        const cacheable = ext !== "json" && ext !== "md";
        // A `?v=<content-version>` request is immutable by construction — a
        // publish or hotfix bumps the version stamp, so the key (which
        // includes the query) can never go stale. Pack JSON/md clients
        // already send it (see content-url.ts), so versioned pack files
        // join the edge cache; unversioned JSON/md stay uncached.
        const versionedJson = url.searchParams.has("v") && (ext === "json" || ext === "md");
        // Unversioned pack JSON/md (fresh boots whose version poll hasn't
        // resolved) join a SHORT edge TTL instead of bypassing the cache
        // entirely — otherwise an exam-start herd is N students × per-request
        // R2 reads. 60s of staleness is invisible next to the 180s client
        // poll cadence, and versioned (`?v=`) clients are unaffected.
        const unversionedJson = !versionedJson && (ext === "json" || ext === "md");
        let useEdgeCache = cacheable || versionedJson || unversionedJson;
        // Paid bytes never enter the shared cache and never read from it.
        if (paid.paidPack) useEdgeCache = false;
        // Normalized cache key: the full request URL fragments the edge on
        // any query variance (trackers, junk `?x=`). Assets key on path
        // alone; versioned JSON keeps its `?v=` (the immutability marker);
        // unversioned JSON strips the query entirely.
        const contentCacheKey = canonicalCacheKey(
          versionedJson
            ? `${url.pathname}?v=${encodeURIComponent(url.searchParams.get("v") ?? "")}`
            : url.pathname,
          env.COHORT,
          env.COHORT_DEFAULT,
          env.SEMESTER,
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
            // `origin` re-stamps ACAO — the entry was keyed on URL alone. A
            // client revalidating with the entry's own ETag gets a bodyless
            // 304 from the cached headers: the conditional logic used to run
            // only on the R2 miss path, so a warm entry always transferred.
            if (cached) {
              const hit = recastCacheScope(cached, "private");
              return stampServerTiming(notModifiedIfMatches(ifNoneMatch, hit) ?? hit, log.startedAt, "HIT", origin);
            }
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
        // metered separately. A cold range pays before fetching metadata;
        // a warm range pays only after its slice-cache lookup: one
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
          const lookup = await rangeMetadata({
            bucket: env.CONTENT, key: r2Key, cohort: cohortOf(env), at: Date.now(),
            allowMiss: () => rateLimit(ip, "media"),
          });
          if (lookup.kind === "throttled") {
            return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
          }
          if (lookup.kind === "missing") {
            // 404s are deliberately NOT cached, here or below. A path
            // uploaded a second later would then 404 for the negative TTL,
            // which is a support ticket; thirty seconds of R2 reads is cheaper.
            return stampServerTiming(json({ error: "Not found" }, 404, origin, log), log.startedAt, "MISS", origin);
          }
          const { size: objectSize, etag: etagHeader } = lookup.meta;
          if (etagMatches(ifNoneMatch, etagHeader)) {
            return stampServerTiming(
              new Response(null, {
                status: 304,
                // paidHeaders last: a paid pack's 304 must repeat the
                // no-store its 200 carried, or the revalidation renews a
                // cached copy the entitlement no longer covers.
                headers: { etag: etagHeader, "cache-control": cacheable ? "private, max-age=86400, immutable" : `private, max-age=${UNVERSIONED_JSON_EDGE_TTL_MS / 1000}`, ...cors(origin), ...SECURITY_HEADERS, ...paidHeaders } as any,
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
          if (range && edgeEnabled && useEdgeCache) {
            try {
              const sliceHit = await caches.default.match(rangeKey);
              if (sliceHit) {
                const hit = rangeSliceHit(recastCacheScope(sliceHit, "private"));
                return stampServerTiming(notModifiedIfMatches(ifNoneMatch, hit) ?? hit, log.startedAt, "HIT", origin);
              }
            } catch {}
          }
          if (!lookup.charged && !rateLimit(ip, "media")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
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
          const rangeServe = contentServeDecision(rangeContentType, ext, rangeContentType);
          const rangeHeaders: Record<string, string> = {
            "content-type": rangeServe.contentType,
            "cache-control": cacheable
              ? "private, max-age=86400, immutable"
              : versionedJson
                ? "private, max-age=31536000, immutable"
                : `private, max-age=${UNVERSIONED_JSON_EDGE_TTL_MS / 1000}, stale-while-revalidate=300`,
            "accept-ranges": "bytes",
            ...(etagHeader ? { etag: etagHeader } : {}),
            ...(rangeServe.contentDisposition ? { "content-disposition": rangeServe.contentDisposition } : {}),
            ...(range
              ? {
                  "content-range": `bytes ${range.start}-${range.end}/${objectSize}`,
                  "content-length": String(range.end - range.start + 1),
                }
              : {}),
            ...cors(origin),
            ...SECURITY_HEADERS,
            // After SECURITY_HEADERS, or its CSP overwrites the SVG serve
            // policy decided above.
            ...(rangeServe.contentSecurityPolicy ? { "content-security-policy": rangeServe.contentSecurityPolicy } : {}),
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
              ctx.waitUntil(caches.default.put(
                range ? rangeKey : contentCacheKey,
                range
                  ? storableRangeSlice(recastCacheScope(rangeResp.clone(), "public"))
                  : recastCacheScope(rangeResp.clone(), "public"),
              ).catch(() => {}));
            }
          } catch {}
          return stampServerTiming(rangeResp, log.startedAt, "BYPASS");
        }
        const obj = await env.CONTENT.get(r2Key);
        if (!obj) {
          // Not cached: see the note on the range 404 above.
          return stampServerTiming(json({ error: "Not found" }, 404, origin, log), log.startedAt, "MISS", origin);
        }
        const objEtagHeader = quotedEtag((obj as unknown as { etag?: unknown }).etag);
        if (etagMatches(ifNoneMatch, objEtagHeader)) {
          return stampServerTiming(
            new Response(null, {
              status: 304,
              headers: { etag: objEtagHeader, "cache-control": cacheable ? "private, max-age=86400, immutable" : versionedJson ? "private, max-age=31536000, immutable" : `private, max-age=${UNVERSIONED_JSON_EDGE_TTL_MS / 1000}`, ...cors(origin), ...SECURITY_HEADERS, ...paidHeaders } as any,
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
        const serve = contentServeDecision(contentType, ext, contentType);
        const cacheControl = cacheable
          ? "private, max-age=86400, immutable"
          : versionedJson
            ? "private, max-age=31536000, immutable"
            : `private, max-age=${UNVERSIONED_JSON_EDGE_TTL_MS / 1000}, stale-while-revalidate=300`;
        const contentHeaders: Record<string, string> = {
          "content-type": serve.contentType,
          "cache-control": cacheControl,
          // Advertise seeking support on full responses so players issue
          // Range requests with confidence instead of downloading whole files.
          "accept-ranges": "bytes",
          ...(objEtagHeader ? { etag: objEtagHeader } : {}),
          ...(serve.contentDisposition ? { "content-disposition": serve.contentDisposition } : {}),
          ...cors(origin),
          ...SECURITY_HEADERS,
          // After SECURITY_HEADERS, or its CSP overwrites the SVG serve
          // policy decided above.
          ...(serve.contentSecurityPolicy ? { "content-security-policy": serve.contentSecurityPolicy } : {}),
          ...paidHeaders,
          // The credential is a header as well as a query param; declare it so
          // no intermediary that does cache can key on the URL alone.
          vary: "x-osler-guest",
          // Override CORP so the Pages site (different origin) can read this.
          "cross-origin-resource-policy": "cross-origin",
        };
        const response = new Response(obj.body, { status: 200, headers: contentHeaders as any });
        // Cache immutable assets, versioned pack files, and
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
          ctx.waitUntil(caches.default.put(contentCacheKey, recastCacheScope(response.clone(), "public")).catch(() => {}));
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
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/v1/content-version") {
        // The route takes no query params — strip them so a junk `?x=` cannot
        // fragment the cache into one entry per unique query string.
        const versionCacheKey = canonicalCacheKey(url.pathname, env.COHORT, env.COHORT_DEFAULT, env.SEMESTER);
        const versionCacheEnabled = (await getCacheFlags(env)).enabled;
        try {
          if (versionCacheEnabled) {
            const cachedVersion = await caches.default.match(versionCacheKey);
            if (cachedVersion) return headOnly(request, stampServerTiming(notModifiedIfMatches(request.headers.get("if-none-match"), cachedVersion) ?? cachedVersion, log.startedAt, "HIT", origin));
          }
        } catch {}
        if (!rateLimit(ip, "public:metadata")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const version = await readContentVersion(env);
        const versionBody = JSON.stringify({ version });
        const versionResponse = new Response(versionBody, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": `public, max-age=${CONTENT_VERSION_EDGE_TTL_MS / 1000}`,
            etag: weakEtagFor(versionBody),
            "content-length": String(new TextEncoder().encode(versionBody).length),
            ...cors(origin),
            ...SECURITY_HEADERS,
            "cross-origin-resource-policy": "cross-origin",
          },
        });
        if (versionCacheEnabled) ctx.waitUntil(caches.default.put(versionCacheKey, versionResponse.clone()).catch(() => {}));
        return headOnly(request, stampServerTiming(notModifiedIfMatches(request.headers.get("if-none-match"), versionResponse) ?? versionResponse, log.startedAt, "MISS"));
      }

      // Public, stable boot metadata. Returning Cache-Control alone does not
      // cache a dynamic Worker response at Cloudflare. Cache only the scrubbed
      // JSON, never the admin representation, under path and cohort alone.
      if ((request.method === "GET" || request.method === "HEAD") && (url.pathname === "/v1/config" || url.pathname === "/v1/curriculum")) {
        if (!env.CONTENT) return headOnly(request, json({ error: "Content storage not configured" }, 503, origin, log));
        const result = await servePublicMetadata({
          key: canonicalCacheKey(url.pathname, env.COHORT, env.COHORT_DEFAULT, env.SEMESTER),
          cache: (await getCacheFlags(env)).enabled ? caches.default : undefined,
          allowMiss: () => rateLimit(ip, "public:metadata"),
          waitUntil: (work) => ctx.waitUntil(work),
          ifNoneMatch: request.headers.get("if-none-match"),
          load: async () => {
            let payload: unknown;
            if (url.pathname === "/v1/curriculum") {
              payload = await readCurriculumDoc(env);
            } else {
              const stored = await readConfigForRequest<Record<string, unknown>>(env);
              if (!stored) return json({ error: "No config yet" }, 404, origin, log);
              let cfg = stored;
              try {
                const { tracks, tree, courses, updatedAt } = await readCurriculumDoc(env);
                cfg = { ...stored, curriculum: { ...(stored.curriculum as Record<string, unknown> | undefined), tracks, tree, courses, updatedAt } };
              } catch { /* serve the original config if curriculum is unavailable */ }
              payload = publicConfig(cfg) ?? {};
            }
            const body = JSON.stringify(payload);
            return new Response(body, {
              status: 200,
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": PUBLIC_METADATA_CACHE_CONTROL,
                // A validator for the revalidation every boot makes after
                // max-age: 304 instead of the whole ~277 KB document.
                etag: weakEtagFor(body),
                "content-length": String(new TextEncoder().encode(body).length),
                ...cors(origin),
                ...SECURITY_HEADERS,
              },
            });
          },
        });
        if (!result) return headOnly(request, json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 }));
        return headOnly(request, stampServerTiming(result.response, log.startedAt, result.hit ? "HIT" : "MISS", origin));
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
        if (!manifestPath || !category || !knownFile || !(Object.hasOwn(CATEGORY_TYPE_MAP, category))) return json({ error: "Not found" }, 404, origin, log);
        if (manifestPath.includes("..") || manifestPath.includes("\\")) return json({ error: "Not found" }, 404, origin, log);
        // Same rule as the content route: a disabled engine's manifest 404s, so
        // the hub cannot list a pack it would refuse to open.
        if (!engineCategoryEnabled(category)) return json({ error: "Not found" }, 404, origin, log);
        // A manifest is a list, and a list has to OMIT what the reader cannot
        // open — a paid pack's title, path and counts are the pack's contents in
        // miniature. Filtering makes the body reader-specific, so on an instance
        // that sells anything this route answers from R2 and never from the
        // shared edge cache: a cached full manifest served to the next caller is
        // the exact mistake this exists to prevent.
        const billing = billingSettings();
        const paidConfigured = hasPaidPacks(billing);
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
          env.SEMESTER,
        );
        try {
          if (manifestCacheEnabled) {
          const cached = await caches.default.match(manifestCacheKey);
          // Stamped like every other edge HIT: the client tells origin reads
          // apart from cache reads, and ACAO is rebuilt for this request's
          // origin instead of replaying the populating request's. A
          // revalidating client holding the entry's ETag gets a 304, not
          // the manifest body again.
          if (cached) {
            const hit = recastCacheScope(cached, "private");
            return stampServerTiming(notModifiedIfMatches(request.headers.get("if-none-match"), hit) ?? hit, log.startedAt, "HIT", origin);
          }
          }
        } catch {}
        if (paidConfigured) {
          // The filtered body is reader-specific and never enters the shared
          // edge cache, but the RAW manifest is the same document for every
          // reader: it is memoised per isolate (30s, coalesced, keyed by
          // scope and by the caller's ?v= stamp so a pre-publish copy can
          // never answer a post-publish stamp) and the per-reader filter
          // runs on top of it per request. Before this, a selling instance
          // paid one R2 get and one JSON.parse per student per hub load —
          // and metered every one of them against the 240/min content
          // budget, so a NATted class mounting five manifests 429ed itself.
          // A memo hit is unmetered, like an edge hit; only the miss is.
          const raw = await readR2JsonMemo(env, `content-manifests/${manifestPath}`, {
            slot: versioned ? `v:${url.searchParams.get("v") ?? ""}` : "",
            allowMiss: () => rateLimit(ip, "content"),
          });
          if (raw.status === "throttled") return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
          if (raw.status === "missing") {
            return stampServerTiming(json({ error: "Not found" }, 404, origin, log), log.startedAt, "MISS", origin);
          }
          if (raw.status === "error") {
            return stampServerTiming(json({ error: "Manifest unavailable" }, 503, origin, log), log.startedAt, "MISS", origin);
          }
          const paidHeaders: Record<string, string> = {
            "content-type": "application/json",
            // Always no-store while anything is for sale, even when this
            // reader is blocked from nothing: the unfiltered tree names
            // every paid pack, and a copy cached while a grant was live
            // must not outlive its revocation on a shared device. The
            // memo above is what makes the re-read cheap; the ETag below
            // is what makes it bodyless for a client that revalidates.
            "cache-control": "private, no-store",
            ...cors(origin),
            ...SECURITY_HEADERS,
            vary: "x-osler-guest",
            "cross-origin-resource-policy": "cross-origin",
          };
          const cacheStatus = raw.memoHit ? "HIT" : "MISS";
          if (!raw.parsed || typeof raw.parsed !== "object") {
            // An unparseable manifest is served as it is — it is already
            // broken, and hiding it would send the app a 500.
            return stampServerTiming(new Response(raw.text, { status: 200, headers: paidHeaders as any }), log.startedAt, cacheStatus, origin);
          }
          const reader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
          const blocked = await blockedPacksFor({ db: env.DB, reader, billing, scope: scopeOfEnv(env), request });
          const { manifest: visible, filtered } = filterManifestTree(raw.parsed, category, blocked);
          const body = filtered ? JSON.stringify(visible) : raw.text;
          // Reader-scoped validator: the body differs by entitlement, so
          // the tag is salted with the blocked set — a reader whose grant
          // was revoked can never 304 against the copy they held while
          // they had it, and two readers never share a tag.
          const etag = weakEtagFor(body, `manifest:${category}:${[...blocked].sort().join(",")}`);
          const headers = { ...paidHeaders, etag };
          const notModified = notModifiedIfMatches(request.headers.get("if-none-match"), new Response(null, { headers: headers as any }));
          if (notModified) return stampServerTiming(notModified, log.startedAt, cacheStatus, origin);
          return stampServerTiming(new Response(body, { status: 200, headers: headers as any }), log.startedAt, cacheStatus, origin);
        }
        // After the lookup, for the same reason as the content route: a class
        // behind one NAT mounting the same 5 category manifests generates
        // hundreds of edge hits in seconds, and charging those to one IP's
        // budget 429s the whole room while the cache is working. Meter the miss
        // — one R2 read per distinct manifest — not the hit.
        if (!rateLimit(ip, "content")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const r2Key = `content-manifests/${manifestPath}`;
        const obj = await env.CONTENT.get(r2Key);
        if (!obj) {
          // Not cached: see the note on the content route's 404s.
          return stampServerTiming(json({ error: "Not found" }, 404, origin, log), log.startedAt, "MISS", origin);
        }
        const manifestEtagHeader = quotedEtag((obj as unknown as { etag?: unknown }).etag);
        const manifestIfNoneMatch = request.headers.get("if-none-match");
        if (etagMatches(manifestIfNoneMatch, manifestEtagHeader)) {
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
        const response = new Response(obj.body, { status: 200, headers: manifestHeaders as any });
        // Both versioned (immutable) and unversioned (short TTL) manifests
        // populate the edge cache after returning the R2 response so cold
        // loads do not pay cache-write latency on the critical path.
        if (manifestCacheEnabled) ctx.waitUntil(caches.default.put(manifestCacheKey, recastCacheScope(response.clone(), "public")).catch(() => {}));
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
        const startFail = (status: number, error: string, code: "google" | "cohort" = "google"): Response => {
          if (validatedReturnTo && originAllowed(validatedReturnTo.origin, requestOrigins(env))) {
            const rt = returnTo.replace(/\/$/, "");
            return Response.redirect(`${rt}${rt.includes("?") ? "&" : "/?"}cloudAuthError=${code}`, 302);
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
        let inviteRow: InviteRow | null = null;
        const submittedInvite = url.searchParams.get("invite") || "";
        if ((await loadAccessSettings(env)).mode === "invite" || submittedInvite.trim()) {
          // A supplied code is validated and parked in open mode too: it
          // names the batch/semester enrolment lands in, and ignoring it
          // would silently enrol the person in the default batch.
          const verdict = inviteVerdict(await findInviteByCode(env.DB, submittedInvite), now());
          if (!verdict.usable) return startFail(403, "This instance is invite-only");
          inviteId = verdict.invite.id;
          inviteRow = verdict.invite;
        }
        // The batch picked on the register form rides the state too.
        // A supplied pick is validated here so a bad one never costs a
        // round trip to Google; naming none is not refused here — an
        // existing account signing in owes no pick, and the callback
        // is where creation is decided.
        const pickedCohort = url.searchParams.get("cohort") || "";
        const pickedSemester = url.searchParams.get("semester") || "";
        let signupChoice: { cohortId: string; semesterId: string | null } | null = null;
        if (pickedCohort || pickedSemester) {
          const choice = planSignupChoice({
            available: await readSignupCohorts(env.DB),
            cohortId: pickedCohort || undefined,
            semesterId: pickedSemester || undefined,
            invite: inviteRow ? { cohortId: inviteRow.cohort_id, semesterId: inviteRow.semester_id ?? null } : null,
          });
          if (!choice.ok) return startFail(400, choice.error, "cohort");
          signupChoice = choice;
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
        if (signupChoice && !inviteRow) {
          // Parked the same way, but a pick that cannot be parked must
          // refuse here: the callback would read no pick and enrol the
          // new account in a batch the student never chose.
          try {
            await env.DB.prepare("UPDATE oauth_states SET signup_cohort_id = ?, signup_semester_id = ? WHERE state = ?")
              .bind(signupChoice.cohortId, signupChoice.semesterId, state).run();
          } catch {
            return startFail(400, "Choose your batch", "cohort");
          }
        }
        // The browser-binding nonce rides the state value itself: the
        // stored row keeps the bare state, Google echoes the whole
        // string back, and the callback splits the nonce off and binds
        // the handoff ticket to it. No column, and a tampered suffix
        // only breaks the tamperer's own sign-in.
        const bindParam = url.searchParams.get("bind") || "";
        const bind = GOOGLE_BIND_SHAPE.test(bindParam) ? bindParam : "";
        const authorize = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        authorize.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID || "", redirect_uri: workerCallback(env), response_type: "code", scope: "openid email profile", state: bind ? `${state}.${bind}` : state, nonce, prompt: "select_account" }).toString();
        return Response.redirect(authorize.toString(), 302);
      }
      if (request.method === "GET" && url.pathname === "/v1/auth/google/callback") {
        const stateValue = url.searchParams.get("state") || "";
        const code = url.searchParams.get("code");
        // The browser-binding nonce rides after the dot (see /start);
        // the stored row is the bare state before it.
        const stateDot = stateValue.indexOf(".");
        const bindSuffix = stateDot >= 0 ? stateValue.slice(stateDot + 1) : "";
        const googleBind = GOOGLE_BIND_SHAPE.test(bindSuffix) ? bindSuffix : "";
        // One statement spends the state and answers with it: a replayed
        // callback racing this one gets nothing (auth-lookups.ts).
        const authState = await spendOauthState(env.DB, stateDot >= 0 ? stateValue.slice(0, stateDot) : stateValue, now());
        // Every failure below redirects back to the app's login screen with a
        // machine-readable error — never a bare 500/JSON on the Worker origin,
        // which would strand the user mid-sign-in with no way back. Prefer the
        // stored return_to (already origin-pinned at /start time); fall back
        // to /login when the state itself is missing or expired.
        const googleFail = (code: "google" | "email_claimed" | "invite" | "cohort"): Response => {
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
          const response = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form, redirect: "manual" });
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
          const signInSettings = await loadAccessSettings(env);
          const accountExists = await googleAccountExists(env.DB, claims);
          {
            const parked = typeof authState.invite_id === "string" && authState.invite_id ? authState.invite_id : "";
            const parkedInvite = parked ? await env.DB.prepare("SELECT * FROM invites WHERE id = ?").bind(parked).first<InviteRow>() : null;
            const gate = googleSignInGate({
              settings: signInSettings,
              accountExists,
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
          // Creation without an invite enrols where the register form's
          // pick said, re-checked against the registry as it stands now
          // (a batch archived mid-round-trip refuses rather than
          // enrolling). Naming none between several batches refuses
          // too — Google is not a way around choosing. An existing
          // account is untouched by any of this.
          let enrolCohort = claimedInvite?.cohort_id;
          let enrolSemester = claimedInvite?.semester_id ?? null;
          if (!claimedInvite && !accountExists) {
            const choice = planSignupChoice({
              available: await readSignupCohorts(env.DB),
              cohortId: typeof authState.signup_cohort_id === "string" && authState.signup_cohort_id ? authState.signup_cohort_id : undefined,
              semesterId: typeof authState.signup_semester_id === "string" && authState.signup_semester_id ? authState.signup_semester_id : undefined,
            });
            if (!choice.ok) {
              log.info("google sign-up refused: batch choice", { code: choice.code });
              return googleFail("cohort");
            }
            enrolCohort = choice.cohortId;
            enrolSemester = choice.semesterId;
          }
          const user = await googleUser(env, claims, enrolCohort, enrolSemester, claimedInvite ? "invite" : "self", (created) =>
            adminPush(ctx, env, "userRegistered", {
              cohortId: enrolCohort || "default", semesterId: enrolSemester, subjectUserId: created.id, excludeUserId: created.id,
              detail: String(created.display_name || created.username || ""), navigate: "/admin/users/",
            }));
          if (!user && claimedInvite) {
            // The account was not created (or the linking guard refused), so
            // the use goes back: a spent use on a single-use invite is a person
            // who cannot join.
            await releaseInviteUse(env.DB, claimedInvite.id).catch(() => {});
            return googleFail("email_claimed");
          }
          if (user && claimedInvite) {
            await env.DB.prepare("INSERT INTO invite_uses (id, invite_id, user_id, used_at) VALUES (?, ?, ?, ?)").bind(id(), claimedInvite.id, user.id, now()).run().catch(() => {});
            await auditLog(env, user.id, "redeem_invite", claimedInvite.id, { cohortId: claimedInvite.cohort_id, semesterId: claimedInvite.semester_id ?? null, via: "google" }, log);
          }
          if (!user) return googleFail("email_claimed");
          const ticket = await createAuthHandoff(env, user.id, googleBind || null);
          // Ticket travels in the URL fragment, not the query — fragments are
          // never sent to servers (no access logs, no Referer leakage).
          // The binding nonce echoes beside it so the app can check the
          // ticket was minted for the browser that started the flow
          // before auto-consuming it.
          const rtHasQuery = authState.return_to.includes("?");
          const rtBase = authState.return_to.replace(/\/$/, "");
          return Response.redirect(`${rtBase}${rtHasQuery ? "" : "/"}#cloudAuth=${encodeURIComponent(ticket)}${googleBind ? `&bind=${encodeURIComponent(googleBind)}` : ""}`, 302);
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
        // A bound ticket's hash mixes in the starting browser's nonce
        // (createAuthHandoff), so presenting the ticket without it —
        // the fixation link — finds no row.
        const bind = typeof body.bind === "string" && GOOGLE_BIND_SHAPE.test(body.bind) ? body.bind : "";
        const handoff = ticket ? await readHandoffUser(env.DB, await sha256(bind ? `${ticket}:${bind}` : ticket), now()) : null;
        if (!handoff) return json({ error: "This sign-in link is invalid or expired" }, 400, origin, log);
        const user = handoff.user;
        // Spend the ticket BEFORE minting, compare-and-swap: minting
        // first let every parallel consume of one ticket mint a live
        // orphan session (evicting the user's real devices at the
        // session cap) while only the winner's was ever returned. A
        // mint failure un-spends, guarded on the exact stamp, so a
        // transient D1 failure still leaves the ticket retryable
        // instead of forcing the user back through Google.
        const spentAt = now();
        const spent = await env.DB.prepare("UPDATE auth_handoffs SET used_at = ? WHERE id = ? AND used_at IS NULL").bind(spentAt, handoff.handoffId).run();
        if ((spent.meta?.changes ?? 0) === 0) return json({ error: "This sign-in link is invalid or expired" }, 400, origin, log);
        let session;
        try {
          session = await issueSessionWithRefresh(user, env, request.headers.get("user-agent"));
        } catch (error) {
          await env.DB.prepare("UPDATE auth_handoffs SET used_at = NULL WHERE id = ? AND used_at = ?")
            .bind(handoff.handoffId, spentAt).run().catch(() => {});
          throw error;
        }
        adminPush(ctx, env, "userLogin", {
          cohortId: user.cohort_id ?? null, subjectUserId: user.id, excludeUserId: user.id,
          detail: String(user.display_name || user.username || ""), navigate: "/admin/users/",
        });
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
        // Present-but-invalid refuses, never coerces or clips: String()
        // filed a numeric username as typed digits, stored an object
        // displayName as "[object Object]", and cut a long name at 80.
        // The register form caps the name; absent still defaults it to
        // the username.
        if ((body.username !== undefined && body.username !== null && typeof body.username !== "string") ||
            (body.email !== undefined && body.email !== null && typeof body.email !== "string") ||
            (body.displayName !== undefined && body.displayName !== null && typeof body.displayName !== "string")) {
          return json({ error: "Invalid registration details" }, 400, origin, log);
        }
        const username = typeof body.username === "string" ? body.username.trim() : "";
        const email = typeof body.email === "string" && body.email.trim() ? body.email.trim().toLowerCase() : null;
        const displayName = typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim() : username;
        if (!validDisplayName(displayName)) return json({ error: "Invalid registration details" }, 400, origin, log);
        if (!validUsername(username) || !validEmail(email) || !validPassword(body.password) || !displayName) return json({ error: "Invalid registration details" }, 400, origin, log);
        // An instance that requires an address refuses here, before Turnstile
        // and before any invite use is claimed: a refusal must not spend a
        // single-use code or a siteverify call on a request that cannot land.
        const emailRefusal = emailRequirementRefusal(await loadAccessSettings(env), email);
        if (emailRefusal) return json(emailRefusal, 400, origin, log);
        if (!await verifyTurnstile(body.turnstileToken, env, "osler-auth")) return json({ error: "Verification failed" }, 400, origin, log);
        // Invite-only mode. Checked after Turnstile (a bot never reaches the
        // invite lookup) and before anything is written. The refusal says the
        // code cannot be used and never whether it exists, so the endpoint is
        // not an oracle for guessing codes.
        let invite: InviteRow | null = null;
        const submittedCode = typeof body.inviteCode === "string" ? body.inviteCode : "";
        if ((await loadAccessSettings(env)).mode === "invite" || submittedCode.trim()) {
          // Open registration still enforces a SUPPLIED code: it is the
          // enrolment instruction (batch + semester), and a bad code must
          // refuse rather than quietly create a default-batch account.
          const verdict = inviteVerdict(await findInviteByCode(env.DB, submittedCode), now());
          if (!verdict.usable) return json({ error: INVITE_REFUSED_MESSAGE, code: "invite_required" }, 403, origin, log);
          invite = verdict.invite;
        }
        // The batch the student picked on the form — or the invite's,
        // which decides when a code was supplied. Validated against the
        // registry here, before the invite use is claimed: a refusal
        // must not spend a single-use code, and a pick the registry
        // does not offer (a group, an archived or unlisted batch, a
        // semester of another batch) must not quietly land in default.
        // An invite with no pick beside it needs no registry read.
        const picked = body.cohortId !== undefined && body.cohortId !== null && body.cohortId !== ""
          || body.semesterId !== undefined && body.semesterId !== null && body.semesterId !== "";
        const choice = planSignupChoice({
          available: invite && !picked ? [] : await readSignupCohorts(env.DB),
          cohortId: body.cohortId,
          semesterId: body.semesterId,
          invite: invite ? { cohortId: invite.cohort_id, semesterId: invite.semester_id ?? null } : null,
        });
        if (!choice.ok) return json({ error: choice.error, code: choice.code }, 400, origin, log);
        if (invite) {
          // Take the use BEFORE creating the account: two people racing for the
          // last use of one code cannot both win, and a use that is taken and
          // then fails is given back below.
          if (!await claimInviteUse(env.DB, invite.id, now())) {
            return json({ error: INVITE_REFUSED_MESSAGE, code: "invite_required" }, 403, origin, log);
          }
        }
        const userId = id(); const password = await passwordHash(body.password);
        try {
          await env.DB.prepare("INSERT INTO users (id, username, email, display_name, password_hash, password_salt, has_password, sync_shard, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)").bind(userId, username, email, displayName, password.hash, password.salt, syncShardForUserId(userId), now(), now(), choice.cohortId).run();
        } catch {
          // The account was not created, so the use it claimed goes back: a
          // spent use on a single-use invite is a person who cannot join.
          if (invite) await releaseInviteUse(env.DB, invite.id).catch(() => {});
          return json({ error: "That username or email is already in use" }, 409, origin, log);
        }
        await syncMembership(env.DB, { userId, cohortId: choice.cohortId, source: invite ? "invite" : "self", nowMs: now() });
        if (choice.semesterId) await syncSemester(env.DB, { userId, cohortId: choice.cohortId, semesterId: choice.semesterId, nowMs: now() });
        if (invite) {
          // The audit row outlives the account: the invite spent a use whether
          // or not that person stays.
          await env.DB.prepare("INSERT INTO invite_uses (id, invite_id, user_id, used_at) VALUES (?, ?, ?, ?)").bind(id(), invite.id, userId, now()).run().catch(() => {});
          await auditLog(env, userId, "redeem_invite", invite.id, { cohortId: invite.cohort_id, semesterId: invite.semester_id ?? null, via: "register" }, log);
        }
        const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<any>();
        adminPush(ctx, env, "userRegistered", {
          // The batch/semester the account actually enrolled in (the
          // form's pick or the invite's): naming "default" here told
          // the default batch's admin about every self-picked signup
          // in another batch.
          cohortId: choice.cohortId, semesterId: choice.semesterId, subjectUserId: userId, excludeUserId: userId,
          detail: displayName, navigate: "/admin/users/",
        });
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
        // The typed identifier is checked first: it is the only key an
        // attempt that resolves to no account ever writes, and a row
        // locked under it before this keying existed still counts.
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
        // Resolved: the account's id is the lockout key, never the
        // spelling that reached it. Username and email attempts against
        // one account now spend one shared failure budget per IP.
        const lockoutKey = loginLockoutKeyForUser(user.id);
        if (!(await loginLockoutCheck(env, lockoutKey, ip))) {
          await verifyDummyPassword(body.password);
          return json({ error: "Too many failed attempts - try again later" }, 429, origin, log);
        }
        if (!(await passwordMatches(body.password, user.password_salt, user.password_hash))) {
          await loginFailureRecord(env, lockoutKey, ip);
          return json({ error: "Invalid username or password" }, 401, origin, log);
        }
        // Clear the account key and every spelling a pre-keying row
        // could still sit under, so a success does not leave a stale
        // near-lock behind for the next typo.
        await loginFailureClear(env, lockoutKey, ip);
        await loginFailureClear(env, identifierKey, ip);
        if (user.username) await loginFailureClear(env, String(user.username).toLowerCase(), ip);
        if (user.email) await loginFailureClear(env, String(user.email).toLowerCase(), ip);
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
        const session = await issueSessionWithRefresh(user, env, request.headers.get("user-agent"));
        adminPush(ctx, env, "userLogin", {
          cohortId: user.cohort_id ?? null, subjectUserId: user.id, excludeUserId: user.id,
          detail: String(user.display_name || user.username || ""), navigate: "/admin/users/",
        });
        return json(session, 200, origin, log);
      }

      // ── Sign in with a one-time code ──
      //
      // An alternative to the password, not a replacement for it: the form
      // keeps the password beside it, and this path never creates an account,
      // so it cannot become a way around an invite-only door.
      if (request.method === "POST" && url.pathname === "/v1/auth/code/request") {
        if (!(await allowWithAppeal(env, ip, "auth:code:request"))) return json({ error: "Too many attempts" }, 429, origin, log);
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
        if (validEmail(address) && emailProviderReady(emailEnv(env))) {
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
        // Completing the code proves the mailbox, so a passwordless
        // account's address is verified now — that is what lets a student
        // whose first verification mail went to spam get in without an
        // operator resetting anything. But while the account holds a
        // password set before mailbox proof, the stamp would activate
        // that password: an account pre-registered with someone else's
        // email and an attacker-chosen password would become the
        // attacker's the moment the mailbox owner signed in by code
        // (the same merge the Google door refuses). The owner still
        // gets their session; verification completes only when the
        // password is proven with the link, or replaced through a
        // mailbox reset.
        const fresh = Number(user.has_password) === 1 && user.email_verified_at == null
          ? user
          : await markEmailVerified(env.DB, user, now());
        const session = await issueSessionWithRefresh(fresh, env, request.headers.get("user-agent"));
        adminPush(ctx, env, "userLogin", {
          cohortId: fresh.cohort_id ?? null, subjectUserId: fresh.id, excludeUserId: fresh.id,
          detail: String(fresh.display_name || fresh.username || ""), navigate: "/admin/users/",
        });
        return json(session, 200, origin, log);
      }

      // ── Logout ──
      if (request.method === "POST" && url.pathname === "/v1/auth/logout") {
        // Unauthenticated by design (it revokes whatever credential it is
        // handed), so it is metered like the rest of the session lifecycle:
        // each call is a hash plus two writes against guessed tokens.
        if (!rateLimit(ip, "auth:refresh")) return json({ error: "Too many attempts" }, 429, origin, log);
        const session = await requireUser(request, env, ctx);
        const logoutBody = await readJson(request).catch(bodyFallback({}));
        // Possession of the refresh token names its owner and bound
        // session even when the bearer no longer does: an expired
        // access session is refused by requireUser yet sits inside
        // the 48-hour refresh grace, so a logout that only revoked
        // what requireUser returned left that session able to mint a
        // fresh one behind the sign-out.
        const logoutRefreshHash = typeof logoutBody.refreshToken === "string" && logoutBody.refreshToken.length >= 32
          ? await sha256(logoutBody.refreshToken) : null;
        const refreshOwner = logoutRefreshHash
          ? await env.DB.prepare("SELECT user_id, session_id FROM refresh_tokens WHERE token_hash = ?")
            .bind(logoutRefreshHash).first<{ user_id: string; session_id: string | null }>().catch(() => null)
          : null;
        const logoutUserId = session?.user.id ?? refreshOwner?.user_id ?? null;
        const logoutSessionIds = [...new Set([session?.sessionId, refreshOwner?.session_id].filter(Boolean))] as string[];
        for (const sid of logoutSessionIds) {
          await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now(), sid).run();
          // The device's live socket dies with the session, not when it next reconnects.
          if (logoutUserId) closeRealtimeSockets(env, ctx, logoutUserId, { sessionId: sid });
        }
        // This device signs out fully: its refresh token dies too, so a
        // sibling tab can't silently re-authenticate behind the logout.
        // Both directions of the binding: the presented token, and any
        // token bound to the presented session (a logout whose body
        // could not carry the raw token still ends silent re-auth).
        if (logoutRefreshHash) {
          await env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL").bind(now(), logoutRefreshHash).run();
        }
        if (session) {
          await env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL").bind(now(), session.sessionId).run();
        }
        // This device stops receiving the account's pushes at logout:
        // on a shared device the next person must not see the previous
        // student's content titles and due counts on the lock screen.
        // Scoped to the account the presented credentials name, so an
        // endpoint already reassigned to a new account on this device
        // is never deleted under them.
        if (logoutUserId && typeof logoutBody.pushEndpoint === "string" && logoutBody.pushEndpoint) {
          const logoutEndpoint = canonicalPushEndpoint(logoutBody.pushEndpoint.slice(0, 1024)) ?? logoutBody.pushEndpoint.slice(0, 1024);
          await env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?")
            .bind(logoutUserId, logoutEndpoint).run().catch(() => {});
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
        if (!(await allowWithAppeal(env, ip, "auth:reset"))) return json({ error: "Too many reset attempts" }, 429, origin, log);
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
          if (user && emailProviderReady(emailEnv(env)) && env.APP_ORIGIN) {
            const token = `${id()}${id()}`; const expiresAt = now() + RESET_TTL_MS;
            const tokenId = id();
            // Per-account cooldown enforced in the INSERT itself (the
            // login-code pattern): if a reset mail went out in the last
            // minute, this request mints nothing and sends nothing — the
            // link already in the inbox stays valid instead of being
            // invalidated by a mail-bomb, and provider quota is not spent.
            // The response below is the same {ok:true} either way.
            const resetHash = await sha256(token);
            const inserted = await insertUnlessDeleting((guard) => env.DB.prepare(
              `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
               SELECT ?, ?, ?, ?, ?
               WHERE NOT EXISTS (
                 SELECT 1 FROM password_reset_tokens WHERE user_id = ? AND created_at > ?
               )${guard ? deletionGuardSql("?") : ""}`,
            ).bind(...(guard
              ? [tokenId, user.id, resetHash, expiresAt, now(), user.id, now() - EMAIL_RESEND_COOLDOWN_MS, user.id]
              : [tokenId, user.id, resetHash, expiresAt, now(), user.id, now() - EMAIL_RESEND_COOLDOWN_MS])).run());
            if (inserted) {
              const link = `${env.APP_ORIGIN.replace(/\/$/, "")}/?reset=${encodeURIComponent(token)}`;
              try {
                const { html, text } = passwordResetEmail(link);
                const sent = await sendEmail(emailEnv(env), env.DB, { to: user.email, subject: "Reset your Osler password", text, html });
                if (!sent.ok) throw new Error(`reset email rejected (HTTP ${sent.status})`);
                // Delivery succeeded: revoke earlier outstanding links so a
                // compromised old link dies now instead of at its TTL. On
                // failure the old link stays alive (below) — revoking first
                // used to strand the user with no working link at all.
                await env.DB.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL AND id != ?")
                  .bind(now(), user.id, tokenId).run().catch(() => {});
              } catch (error) {
                await env.DB.prepare("DELETE FROM password_reset_tokens WHERE id = ?").bind(tokenId).run().catch(() => {});
                // A provider outage must not surface as a 500 — that would flip the
              // always-{ok:true} no-enumeration contract into an account-existence
                // oracle for the outage's duration. The undelivered token is
                // deleted above; the previous link, if any, still works.
                console.error("password-reset email send failed:", error);
              }
            }
          }
        }
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/auth/reset/confirm") {
        if (!(await allowWithAppeal(env, ip, "auth:reset"))) return json({ error: "Too many reset attempts" }, 429, origin, log);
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
          // A stolen session can mint a long-lived api token; recovery
          // that left it live would not be recovery (mcp/auth.ts). Before
          // the batch, so a batch failure leaves the tokens dead while
          // the compensation below re-opens the reset link for a retry.
          await revokeApiTokens(env.DB, row.user_id, now());
          await env.DB.batch([
            // The reset link proves the mailbox and the new password is
            // chosen by whoever holds it, so both proofs arrive together:
            // stamp the address verified (keeping an earlier stamp). For
            // a pre-registered account this is the owner's way in — the
            // password set before mailbox proof is replaced, not
            // activated, and no second verification step remains.
            env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ?, has_password = 1, email_verified_at = CASE WHEN email IS NOT NULL THEN COALESCE(email_verified_at, ?) ELSE email_verified_at END, updated_at = ? WHERE id = ?").bind(password.hash, password.salt, now(), now(), row.user_id),
            env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), row.user_id),
            env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), row.user_id),
          ]);
          await revokePendingCredentials(env.DB, row.user_id);
          // Recovery signs every device out; their push rows go too,
          // or the lost/compromised device keeps receiving the
          // account's notification titles after the reset.
          await deletePushSubscriptions(env.DB, row.user_id);
          closeRealtimeSockets(env, ctx, row.user_id);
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
        // Token and the account's current address ride one JOIN
        // (auth-lookups.ts): the token proves ownership of row.email —
        // not of whatever address the user has since switched to. If
        // the account's current email no longer matches, the link is
        // stale: reject instead of marking an address the user may
        // not own as verified.
        const row = await readEmailVerifyToken(env.DB, await sha256(body.token), now());
        if (!row) return json({ error: "This verification link is invalid or expired" }, 400, origin, log);
        const currentEmail = (row.current_email ?? "").toLowerCase();
        const tokenEmail = String(row.email ?? "").toLowerCase();
        if (!currentEmail || !tokenEmail || currentEmail !== tokenEmail) {
          return json({ error: "This verification link was issued for a different email address" }, 400, origin, log);
        }
        // A password set before mailbox proof must not be activated by
        // the mailbox alone: an account pre-registered with someone
        // else's email would become the registrant's the moment the
        // owner clicked this link (the same merge the Google door
        // refuses). While the address is unverified and the account
        // holds a password, confirming takes that password too — the
        // legitimate registrant knows it; the mailbox owner of a
        // pre-registered account does not, and can instead replace it
        // through a mailbox reset. The token is not spent on refusal,
        // so the owner can retry; guessing is bounded by this route's
        // rate limit and the password hash cost.
        const passwordProofRequired = Number(row.has_password) === 1 && row.email_verified_at == null;
        if (passwordProofRequired) {
          const presented = typeof body.password === "string" ? body.password : "";
          if (!presented || !(await passwordMatches(presented, row.password_salt ?? "", row.password_hash ?? ""))) {
            return json({
              error: presented
                ? "That password does not match this account"
                : "Enter your account password to confirm this email address",
              code: "verify_password_required",
            }, 401, origin, log);
          }
        }
        // Self-validating writes: if the address changed between the check
        // above and here, or another request spent the token first, the
        // guarded UPDATE touches no row and we refuse instead of stamping a
        // different (possibly attacker-controlled) address as verified.
        // When a password was proven, the stamp is guarded on that exact
        // credential still being current, and the token spend on the
        // account still matching — a racing reset cannot be stamped over,
        // and a refused stamp does not burn the link.
        const applied = await env.DB.batch([
          passwordProofRequired
            ? env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ? AND email = ? COLLATE NOCASE AND password_hash = ? AND password_salt = ?")
              .bind(now(), row.user_id, tokenEmail, row.password_hash, row.password_salt)
            : env.DB.prepare("UPDATE users SET email_verified_at = ? WHERE id = ? AND email = ? COLLATE NOCASE")
              .bind(now(), row.user_id, tokenEmail),
          passwordProofRequired
            ? env.DB.prepare(`UPDATE email_verify_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL
                AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email = ? COLLATE NOCASE AND password_hash = ? AND password_salt = ?)`)
              .bind(now(), row.id, row.user_id, tokenEmail, row.password_hash, row.password_salt)
            : env.DB.prepare("UPDATE email_verify_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL")
              .bind(now(), row.id),
        ]);
        if ((applied[0]?.meta?.changes ?? 0) < 1 || (applied[1]?.meta?.changes ?? 0) < 1) {
          return json({ error: "This verification link is invalid or expired" }, 400, origin, log);
        }
        return json({ ok: true, verified: true }, 200, origin, log);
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
        const body = await readJson(request).catch(bodyFallback(null));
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
        const guestSettings = await loadAccessSettings(env);
        const renewalCapMs = guestRenewalCapMs(guestSettings);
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
        if (!renewing && !guestsOpen(guestSettings)) {
          return json({ error: guestSettings.emailRequired ? EMAIL_REQUIRED_GUEST_MESSAGE : "This instance is invite-only. Ask for an invite to read content." }, 403, origin, log);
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
        // What the credential may claim: the batch, and the semester inside it
        // when one was picked. Checked in one place — resolveGuestClaim — because
        // the content gate trusts both claims on their own, so a second mint site
        // that skipped the check would be a second way to mint a claim.
        const namedClaim = parseGuestClaimNames(body);
        if (!namedClaim.ok) {
          return json({ error: namedClaim.field === "cohort" ? "No such batch" : "No such semester in this batch", code: namedClaim.field === "cohort" ? "cohort_unknown" : "semester_unknown" }, 400, origin, log);
        }
        const claim = await resolveGuestClaim(env, {
          instanceCohort: env.COHORT ?? DEFAULT_COHORT,
          namedCohort: namedClaim.namedCohort,
          namedSemester: namedClaim.namedSemester,
          carriedCohort: renewing ? renewing.cohort : null,
          carriedSemester: renewing ? renewing.semester : (mintSession ? mintSession.user.semester_id ?? null : null),
        });
        if (!claim.ok) {
          const message =
            claim.code === "cohort_unknown" ? "No such batch"
            : claim.code === "cohort_guest_closed" ? "This batch is not open to guests"
            : "No such semester in this batch";
          return json({ error: message, code: claim.code }, claim.code === "cohort_unknown" ? 404 : 403, origin, log);
        }
        // The claim has just been resolved; this asks whether THIS identity may
        // be minted for that batch. A credential is never re-stamped onto
        // another cohort — it carries the cohort it was minted for, and the
        // content gate trusts that claim on its own — so the question is only
        // whether the caller could have read that batch with what they hold.
        if (renewing || mintSession) {
          const identity = renewing
            ? { kind: "guest" as const, cohort: renewing.cohort }
            : { kind: "session" as const, cohort: mintSession!.user.cohort_id };
          const allowed = mayMintForCohort({
            staff: !renewing && isAdminOrContent(mintSession),
            ...identity,
            // The batch being minted for, not the instance's. A guest may name
            // any batch that is open to guests (resolveGuestClaim has just
            // checked that); a signed-in caller may only be minted for one of
            // their own, which is what this comparison enforces.
            current: claim.cohort,
            instanceDefault: env.COHORT_DEFAULT ?? DEFAULT_COHORT,
          });
          if (!allowed) return json({ error: COHORT_CREDENTIAL_REFUSED }, 403, origin, log);
        }
        // A renewal keeps the presented credential's contributor id, so stats
        // dedup and presence see one stable guest per device (see mintGuestToken).
        const minted = await mintGuestToken(env, undefined, renewing?.aid, claim.cohort, renewing?.firstIssuedAt, claim.semester);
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
        const verifySettings = await loadAccessSettings(env);
        if (!guestsOpen(verifySettings)) {
          return json({ error: verifySettings.emailRequired ? EMAIL_REQUIRED_GUEST_MESSAGE : "This instance is invite-only. Ask for an invite to read content." }, 403, origin, log);
        }
        if (!rateLimit(ip, "guest")) return json({ error: "Too many requests" }, 429, origin, log);
        const body = await readJson(request).catch(bodyFallback(null));
        if (!body || typeof body.turnstileToken !== "string") return json({ error: "Invalid request" }, 400, origin, log);
        if (!await verifyTurnstile(body.turnstileToken, env, "osler-guest")) return json({ error: "Verification failed" }, 400, origin, log);
        // Same claim rule as /v1/guest/token: this endpoint is the other door to
        // a guest credential, so it must not be the one that skips the check.
        const namedVerifyClaim = parseGuestClaimNames(body);
        if (!namedVerifyClaim.ok) {
          return json({ error: namedVerifyClaim.field === "cohort" ? "No such batch" : "No such semester in this batch", code: namedVerifyClaim.field === "cohort" ? "cohort_unknown" : "semester_unknown" }, 400, origin, log);
        }
        const verifyClaim = await resolveGuestClaim(env, {
          instanceCohort: env.COHORT ?? DEFAULT_COHORT,
          namedCohort: namedVerifyClaim.namedCohort,
          namedSemester: namedVerifyClaim.namedSemester,
          carriedCohort: null,
          carriedSemester: null,
        });
        if (!verifyClaim.ok) {
          const message =
            verifyClaim.code === "cohort_unknown" ? "No such batch"
            : verifyClaim.code === "cohort_guest_closed" ? "This batch is not open to guests"
            : "No such semester in this batch";
          return json({ error: message, code: verifyClaim.code }, verifyClaim.code === "cohort_unknown" ? 404 : 403, origin, log);
        }
        const minted = await mintGuestToken(env, undefined, undefined, verifyClaim.cohort, undefined, verifyClaim.semester);
        return json({ ok: true, ...(minted ? { token: minted.token, expiresAt: minted.expiresAt } : {}) }, 200, origin, log);
      }

      // ── Media token (pre-auth) ──
      // POST /v1/media/token — the credential that rides in a content URL.
      // Minted from a valid session or a valid guest credential, signed rather
      // than stored (no D1 row), valid 15 minutes. The client mints one per
      // open tab roughly every 12 minutes, so this must stay one HMAC.
      if (request.method === "POST" && url.pathname === "/v1/media/token") {
        if (!rateLimit(ip, "media:token")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const presentedGuest = await verifyGuestToken(env, guestTokenFromRequest(request, url));
        // A guest credential for another batch does not shadow the session
        // here either: the scope seam already resolved this request through
        // the session (the guest claim alone would have been refused), so
        // minting from the guest would stamp the wrong identity's aid and
        // semester onto the token.
        const guestCoversScope = !!presentedGuest && (!env.COHORT || (
          normalizeCohortId(presentedGuest.cohort) === normalizeCohortId(env.COHORT)
          && (!env.SEMESTER || normalizeSemesterId(presentedGuest.semester) === normalizeSemesterId(env.SEMESTER))
        ));
        const mediaGuest = guestCoversScope ? presentedGuest : null;
        const mediaSession = mediaGuest ? null : await requireUser(request, env, ctx).catch(() => null);
        if (!mediaGuest && !mediaSession) return json({ error: "Authentication required" }, 401, origin, log);
        // The token is stamped with the RESOLVED scope's cohort
        // (`env.COHORT`, bound by the scope seam), and the content gate
        // accepts a media token on that claim alone — so the stamp has to be
        // a batch this identity was just authorized for. The seam is that
        // authorization: a guest claim equal to the scope, or an account
        // whose memberships/staff grants cover it. Stamping the identity's
        // home/active batch instead minted a token for the wrong batch
        // whenever a multi-batch member browsed a batch that was not their
        // active one, and the gate refused it on the URLs it was minted for.
        // `mediaIdentityCohort` remains the fallback for a request that
        // reached here without a bound scope.
        const mediaIdentityCohort = mediaGuest ? mediaGuest.cohort : (mediaSession!.activeCohortId ?? mediaSession!.user.cohort_id);
        const mediaCohort = env.COHORT || mediaIdentityCohort || DEFAULT_COHORT;
        const mediaAllowed = mayMintForCohort({
          staff: isAdminOrContent(mediaSession),
          kind: mediaGuest ? "guest" : "session",
          // For a guest this is the real check: its claim against the scope
          // being stamped. For a session the seam already proved membership
          // or a staff grant for `mediaCohort`; the account's home/active
          // batch may legitimately name a different batch it also belongs
          // to, so it is not the authority here.
          cohort: mediaGuest ? mediaGuest.cohort : mediaCohort,
          current: mediaCohort,
          instanceDefault: env.COHORT_DEFAULT || DEFAULT_COHORT,
        });
        if (!mediaAllowed) return json({ error: COHORT_CREDENTIAL_REFUSED }, 403, origin, log);
        // A guest keeps its contributor id, the same rule the renewal follows,
        // so stats dedup and presence still see one guest per device.
        // The semester stamped is the resolved scope's, for the same reason
        // as the cohort; the identity's own semester is only the fallback for
        // an unbound scope. No extra read on this path — it mints every
        // twelve minutes per open tab and must stay one HMAC.
        const mediaSemester = env.SEMESTER !== undefined
          ? env.SEMESTER
          : mediaGuest ? mediaGuest.semester : (mediaSession?.user.semester_id ?? null);
        const mintedMedia = await mintMediaToken(env, undefined, mediaGuest?.aid, mediaCohort, mediaSemester);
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
        const body = await readJson(request).catch(bodyFallback(null));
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
        // Refuse, never clip: the panel counted a cut name nobody typed.
        // The cap is the account name's own 80, so a legit long name
        // reports whole instead of failing best-effort.
        const displayName = typeof body?.displayName === "string" ? body.displayName.trim() : "";
        if (!aid || !validDisplayName(displayName)) return json({ error: "Invalid request" }, 400, origin, log);
        // Both budgets are advisory caps: at the ceiling the report is dropped
        // (the panel undercounts) instead of failing the client or eating the
        // write quota login and sync need. The per-credential budget is what
        // stops one device from spending the shared backstop alone.
        const presenceBudget = guestWriteCounter(aid);
        const presenceCapsOk = await dailyWriteCountsOk(env, [
          [presenceBudget, planLimits().guestWriteDailyCap],
          ["unauth", unauthWriteDailyCapFor(!!presenceSession)],
          ["guest_presence", planLimits().guestPresenceDailyWriteCap],
        ]);
        if (presenceCapsOk.some((ok) => !ok)) {
          return json({ ok: true }, 200, origin, log);
        }
        try {
          const t = now();
          // The client throttles to ~once/day per device, but nothing on
          // the server did: every repeat POST billed the presence row,
          // its index and three counter bumps (~5 rows), so one guest
          // credential could spend its whole 3,000/day budget - 15,000
          // billed rows - re-reporting the same name. The upsert is
          // conditional on the name changing or the row being 12h old
          // (the client's daily report always lands past that), and the
          // counters are charged only when a row actually wrote.
          const written = await env.DB.prepare(
            `INSERT INTO guest_presence (aid, display_name, first_seen_at, last_seen_at, report_count) VALUES (?, ?, ?, ?, 1)
             ON CONFLICT(aid) DO UPDATE SET display_name = excluded.display_name, last_seen_at = excluded.last_seen_at, report_count = report_count + 1
             WHERE guest_presence.display_name != excluded.display_name
                OR guest_presence.last_seen_at < excluded.last_seen_at - ?`
          ).bind(aid, displayName, t, t, 12 * 60 * 60 * 1000).run();
          if ((written.meta?.changes ?? 0) > 0) {
            // The counters live in the telemetry database, which is a
            // different D1 binding on a sharded instance — so they cannot
            // ride the upsert's batch. Best-effort, like the row itself.
            await bumpDailyCounters(env, [[presenceBudget, 1], ["unauth", 1], ["guest_presence", 1]]);
          }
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
      //
      // Both doors ask the pack's own rule, not only the credential gate: the
      // numbers are content-derived (per-question choice distributions, option
      // counts, how many students answered), so a paid pack's percentages are
      // its contents in miniature — a guest or an unentitled student who knows
      // the uid may neither read them nor move them. The refusal is the same
      // 404 an unpublished uid gets: this door shows no purchase prompt, so
      // the content route's distinct 403 codes would only confirm to a
      // prober that the paid pack exists (the manifest no longer names it).
      // The uid is resolved
      // through the manifests (uid → path → pack id), the way the edit-event
      // feed resolves it. Nothing here runs on an instance that sells nothing,
      // and a reader blocked from nothing (staff, entitled) pays no manifest
      // read. One helper for both methods — and for the attempts and
      // percentile uid doors below, which share it — so the doors cannot
      // drift apart.
      const packUidRefusal = async (packUidArg: string | null): Promise<Response | null> => {
        const packBilling = billingSettings();
        if (!hasPaidPacks(packBilling) || !packUidArg) return null;
        const packReader = await requestReader({ request, env, url, session: () => requireUser(request, env, ctx) });
        const packBlocked = await blockedPacksFor({ db: env.DB, reader: packReader, billing: packBilling, scope: scopeOfEnv(env), request });
        if (!packBlocked.size) return null;
        const pathsByCategory = new Map<string, Map<string, string> | null>(
          await Promise.all(
            BACKFILL_CATEGORIES.map(async (category) => [category, await publishedPackPaths(env, category)] as const),
          ),
        );
        const verdict = packAccessForUid(packUidArg, packBlocked, pathsByCategory);
        if (verdict.verdict === "blocked" || verdict.verdict === "unknown") {
          // Blocked and unpublished answer identically (see above): a
          // withdrawn pack's counters must not keep answering, a report
          // must not mint new ones, and neither may a paid pack's uid be
          // confirmed by the shape of its refusal.
          return json({ error: "Not found" }, 404, origin, log);
        }
        // A manifest that could not be read means the paid mapping is
        // unknown: fail closed with a retryable 503 rather than serving or
        // accepting percentages that might belong to a pack behind the
        // paywall.
        if (verdict.verdict === "unavailable") {
          return json({ error: "Pack access is unavailable right now", code: "qstats_unavailable" }, 503, origin, log);
        }
        return null;
      };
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
        // The uid lives in the body, so the verdict is asked from inside the
        // report handler, once the uid is parsed and before anything writes.
        return handleQuestionStatsReport(request, env, statsSession, statsGuest, origin, log, packUidRefusal);
      }
      if (request.method === "GET" && url.pathname === "/v1/qbank/stats") {
        if (!rateLimit(ip, "qstats_read")) return json({ error: "Too many requests" }, 429, origin, log);
        // Same credential gate, same order (before any read), as /v1/content
        // and the search index: a student session or a guest credential, never
        // an anonymous caller who happens to hold a pack uid.
        if (!(await questionStatsReadAllowed(request, env, ctx, url))) {
          return json({ error: "Content requires a student session or guest credential" }, 401, origin, log);
        }
        // An over-long/control uid used to clip to a different pack's
        // peer percentages (the admin door was fixed in round 79).
        const rawStatsUid = url.searchParams.get("uid");
        if (rawStatsUid !== null && sanitizeStatsId(rawStatsUid) !== rawStatsUid) {
          return json({ error: "uid must name a pack" }, 400, origin, log);
        }
        const refusal = await packUidRefusal(sanitizeStatsId(rawStatsUid));
        if (refusal) return refusal;
        return handleQuestionStatsGet(url, env, origin, log, request.headers.get("if-none-match"));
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
        // Public card from caller-supplied text. The metadata bucket
        // (600/min per IP) is far above crawler traffic and stops a
        // card-generation loop; it is charged on the edge miss below, so
        // a cached card is free like every other edge hit.
        // Caller text lands in an XML document: a raw C0/C1 control makes
        // the SVG not well-formed (crawlers/browsers parse an error, not a
        // card), and bidi overrides let the rendered title read as text it
        // is not. Strip both before anything is interpolated; the esc()
        // below still handles the markup characters.
        // The invisible/format set identity names refuse
        // (request-helpers validDisplayName), not only bidi overrides:
        // a soft hyphen or Hangul filler in a caller-supplied title
        // renders as nothing while splitting the word a reader sees.
        // ZWNJ/ZWJ stay (orthography/emoji).
        const cardText = (raw: string | null, fallback: string, max: number) =>
          (raw || fallback)
            .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180b-\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\uffa0\ufff0-\ufff8\ufeff\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}]/gu, "")
            .slice(0, max).replace(/[\ud800-\udbff]$/, "");
        const title = cardText(url.searchParams.get("title"), "Osler", 100);
        const sub = cardText(url.searchParams.get("sub"), "", 80);
        const type = url.searchParams.get("type") || "quiz";
        const site = cardText(url.searchParams.get("site"), "Osler", 40);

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

        // Edge-cache the generated card under its sanitised parameters:
        // Cache-Control alone never stored a Worker response, so every
        // crawler hit regenerated the same SVG. The key is built from the
        // sanitised/truncated values (junk params cannot fragment it) and
        // the entry inherits the day-long max-age below.
        const ogKey = canonicalCacheKey(
          `/og?title=${encodeURIComponent(title)}&sub=${encodeURIComponent(sub)}&type=${encodeURIComponent(type)}&site=${encodeURIComponent(site)}`,
          env.COHORT, env.COHORT_DEFAULT, env.SEMESTER,
        );
        const ogCacheEnabled = (await getCacheFlags(env)).enabled;
        if (ogCacheEnabled) {
          try {
            const cached = await caches.default.match(ogKey);
            if (cached) {
              return stampServerTiming(notModifiedIfMatches(request.headers.get("if-none-match"), cached) ?? cached, log.startedAt, "HIT", origin);
            }
          } catch {}
        }
        if (!rateLimit(ip, "public:metadata")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });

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
        // Own-property lookup: ENGINE["constructor"] is a function, not a
        // palette, and its undefined .color was interpolated into the fill.
        const meta = (Object.hasOwn(ENGINE, type) ? ENGINE[type] : undefined) || ENGINE.quiz;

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

        const ogResponse = new Response(svg, {
          status: 200,
          headers: {
            "content-type": "image/svg+xml; charset=utf-8",
            "cache-control": "public, max-age=86400",
            etag: weakEtagFor(svg),
            "x-content-type-options": "nosniff",
            // The card reflects caller text (escaped, but belt and braces):
            // navigated to directly it must not run anything.
            "content-security-policy": "default-src 'none'",
            ...cors(origin),
          } as any,
        });
        if (ogCacheEnabled) ctx.waitUntil(caches.default.put(ogKey, ogResponse.clone()).catch(() => {}));
        return stampServerTiming(notModifiedIfMatches(request.headers.get("if-none-match"), ogResponse) ?? ogResponse, log.startedAt, "MISS", origin);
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
        // Filing is the one pre-auth write that needs no credential at all,
        // and it was not spending the shared unauthenticated-write budget
        // the other pre-auth writes share: 5/min per IP across rotating IPs
        // is unbounded ticket/thread/message rows against the account-wide
        // D1 daily write budget, whose exhaustion takes login and sync down
        // with it. Same counter, same signed-in reserve as qstats/presence;
        // the bump rides a landed filing, not a refused one.
        if (!(await dailyWriteCountOk(env, "unauth", unauthWriteDailyCapFor(!!ticketSession)))) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        const filed = await handleSupportTicketCreate(request, env, ticketSession, origin, log, (work) => ctx.waitUntil(work));
        if (filed.status === 200) await bumpDailyCounter(env, "unauth", 1);
        return filed;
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
        let threadId: string;
        try { threadId = decodeURIComponent(url.pathname.slice("/v1/support/threads/".length)); }
        catch { return json({ error: "Invalid thread" }, 400, origin, log); }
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
        if (url.pathname === "/v1/mcp/oauth/consent-info" && request.method === "POST") return handleConsentInfo(request, env, origin, ip, oauthHost);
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
          deleteObject: async (e, id, act, claim) => deleteContentObject(e, id, act, claim),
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
          mutateConfig: async (e, mutate) => {
            if (!e.CONTENT) throw new Error("Content storage not configured");
            const mutated = await mutateWorkerConfig(e, mutate);
            if (!mutated.ok) {
              throw new Error(mutated.reason === "corrupt" ? "Corrupt config" : "The config changed while saving; retry");
            }
            await invalidateWorkerConfigCache(e);
            resetCacheFlags();
            invalidateWorkerPlan();
          },
          readContentVersion: async (e) => readContentVersion(e),
          getAuditTrail: async (e, opts) => {
            const limit = clampInt(opts.limit, 50, 100);
            const offset = (Math.max(1, opts.page || 1) - 1) * limit;
            return readAuditTrail(e.DB, { action: opts.action, limit, offset });
          },
          getAnalyticsOverview: async (e, days) => {
            const since = Date.now() - days * 86_400_000;
            const since24h = Date.now() - 24 * 60 * 60 * 1000;
            const todayIso = utcDateString(Date.now());
            // Same rollup-backed shape as the HTTP admin overview: volumes
            // for closed days come from analytics_daily, sessions from
            // analytics_day_stats, and only today's tail is a raw scan.
            // Rollup, closed-day sessions and the live edge in ONE
            // statement (efficiency 125; was three parallel reads),
            // range-only as this binding always read it.
            const { rollup: rollupRow, closedSessions, live: row } =
              await readAnalyticsOverviewTelemetry(telemetryDb(e), {
                sinceDay: utcDateString(since),
                todayDay: todayIso,
                liveStart: Math.max(since, Date.parse(todayIso)),
                since24h,
                todayStart: Date.parse(todayIso),
                allTime: false,
              });
            return {
              totalEvents: (Number(rollupRow?.total_events) || 0) + (Number(row.total_events) || 0),
              totalSessions: closedSessions + (Number(row.total_sessions) || 0),
              pageViews: (Number(rollupRow?.page_views) || 0) + (Number(row.page_views) || 0),
              jsErrors: (Number(rollupRow?.js_errors) || 0) + (Number(row.js_errors) || 0),
              webVitals: (Number(rollupRow?.web_vitals) || 0) + (Number(row.web_vitals) || 0),
              apiCalls: (Number(rollupRow?.api_calls) || 0) + (Number(row.api_calls) || 0),
              routeChanges: (Number(rollupRow?.route_changes) || 0) + (Number(row.route_changes) || 0),
              lastEventAt: row.last_event_at ?? null,
              events24h: row.events_24h ?? 0,
              sessions24h: row.sessions_24h ?? 0,
              jsErrors24h: row.js_errors_24h ?? 0,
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
            return { docs, quota: { usedBytes, limitBytes: await userStorageLimit(e as Env, user) } };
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
          deleteObject: async (e, id, act, claim) => deleteContentObject(e, id, act, claim),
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
          mutateConfig: async (e, mutate) => {
            if (!e.CONTENT) throw new Error("Content storage not configured");
            const mutated = await mutateWorkerConfig(e, mutate);
            if (!mutated.ok) {
              throw new Error(mutated.reason === "corrupt" ? "Corrupt config" : "The config changed while saving; retry");
            }
            await invalidateWorkerConfigCache(e);
            resetCacheFlags();
            invalidateWorkerPlan();
          },
          readContentVersion: async (e) => readContentVersion(e),
          getAuditTrail: async (e, opts) => {
            const limit = clampInt(opts.limit, 50, 100);
            const offset = (Math.max(1, opts.page || 1) - 1) * limit;
            return readAuditTrail(e.DB, { action: opts.action, limit, offset });
          },
          getAnalyticsOverview: async (e, days) => {
            const since = Date.now() - days * 86_400_000;
            const since24h = Date.now() - 24 * 60 * 60 * 1000;
            const todayIso = utcDateString(Date.now());
            // Same rollup-backed shape as the HTTP admin overview: volumes
            // for closed days come from analytics_daily, sessions from
            // analytics_day_stats, and only today's tail is a raw scan.
            // Rollup, closed-day sessions and the live edge in ONE
            // statement (efficiency 125; was three parallel reads),
            // range-only as this binding always read it.
            const { rollup: rollupRow, closedSessions, live: row } =
              await readAnalyticsOverviewTelemetry(telemetryDb(e), {
                sinceDay: utcDateString(since),
                todayDay: todayIso,
                liveStart: Math.max(since, Date.parse(todayIso)),
                since24h,
                todayStart: Date.parse(todayIso),
                allTime: false,
              });
            return {
              totalEvents: (Number(rollupRow?.total_events) || 0) + (Number(row.total_events) || 0),
              totalSessions: closedSessions + (Number(row.total_sessions) || 0),
              pageViews: (Number(rollupRow?.page_views) || 0) + (Number(row.page_views) || 0),
              jsErrors: (Number(rollupRow?.js_errors) || 0) + (Number(row.js_errors) || 0),
              webVitals: (Number(rollupRow?.web_vitals) || 0) + (Number(row.web_vitals) || 0),
              apiCalls: (Number(rollupRow?.api_calls) || 0) + (Number(row.api_calls) || 0),
              routeChanges: (Number(rollupRow?.route_changes) || 0) + (Number(row.route_changes) || 0),
              lastEventAt: row.last_event_at ?? null,
              events24h: row.events_24h ?? 0,
              sessions24h: row.sessions_24h ?? 0,
              jsErrors24h: row.js_errors_24h ?? 0,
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
            return { docs, quota: { usedBytes, limitBytes: await userStorageLimit(e as Env, user) } };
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
        // Invalid upgrade traffic must never spend an appeal RPC. Keep the
        // cheap IP gate in front of verification and meter the real account
        // before the session read and the hub upgrade.
        if (!rateLimit(ip, "realtime_upgrade")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const verified = await verifyRealtimeTicket(env, url.searchParams.get("ticket") ?? "");
        if (!verified) return json({ error: "Invalid realtime ticket" }, 401, origin, log);
        if (!rateLimitUser(verified.userId, "realtime_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const row = await env.DB.prepare("SELECT user_id, expires_at FROM sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?").bind(verified.sessionId, now()).first<{ user_id: string; expires_at: number }>();
        if (!row || row.user_id !== verified.userId) return json({ error: "Invalid realtime ticket" }, 401, origin, log);
        const stub = env.USER_SYNC_HUB.getByName(verified.userId);
        // The session id travels with the socket so a later revocation can close
        // exactly this device's sockets (see closeRealtimeSockets), and its
        // expiry so the hub stops poking once the session lapses.
        const hubQuery = `conn=${encodeURIComponent(url.searchParams.get("conn") ?? "")}&sid=${encodeURIComponent(verified.sessionId)}&exp=${encodeURIComponent(String(row.expires_at))}`;
        return stub.fetch(new Request(`https://user-sync-hub.ws/upgrade?${hubQuery}`, { headers: { upgrade: "websocket" } }));
      }

      // ── Exam pack assets (ticket-authed, no bearer) ──
      // <img> tags cannot send Authorization headers, so exam start/resume
      // mints a short-lived HMAC ticket (?t=…) bound to the student AND the
      // exam. Only attempt-holders can read (answer-free) pack assets.
      {
        const examAssetResponse = await handleExamAssetRequest(env, request, url, origin, rateLimit, clientIp, ctx);
        if (examAssetResponse) return examAssetResponse;
      }

      // ── Request access (pre-auth) ──
      // The person who arrives at a private instance without a code. Stored as
      // a row for an admin to work through; nothing here grants anything, and
      // the response never says whether the address is already known.
      if (request.method === "POST" && url.pathname === "/v1/access/request") {
        if (!(await loadAccessSettings(env)).requestsOpen) return json({ error: "This instance is not taking access requests" }, 404, origin, log);
        if (!rateLimit(ip, "access:request")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const body = await readJson(request).catch(bodyFallback(null));
        const parsed = parseAccessRequest(body);
        if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
        if (!await verifyTurnstile(body?.turnstileToken, env, "osler-access")) return json({ error: "Verification failed" }, 400, origin, log);
        // The pending-twin guard rides in the INSERT: checking first let
        // concurrent asks from one address each file a pending row, and
        // every duplicate could be approved into its own invite. The
        // answer stays the same 202 either way.
        await env.DB.prepare(
          `INSERT INTO access_requests (id, name, email, note, status, created_at)
           SELECT ?, ?, ?, ?, 'pending', ?
            WHERE NOT EXISTS (SELECT 1 FROM access_requests WHERE email = ? AND status = 'pending')`,
        ).bind(id(), parsed.value.name, parsed.value.email, parsed.value.note, now(), parsed.value.email).run();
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
        if (!(await allowWithAppeal(env, ip, "pdf:text"))) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        // Per-user half of the same ceiling: the IP bucket alone let one
        // account rotating addresses parse without bound.
        if (!rateLimitUser(pdfSession.user.id, "pdf:text_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const declared = Number(request.headers.get("content-length") ?? "0");
        if (Number.isFinite(declared) && declared > MAX_PDF_BYTES) {
          return json({ error: `PDF too large — the limit is ${MAX_PDF_BYTES / 1e6} MB` }, 413, origin, log);
        }
        let bytes: Uint8Array;
        try {
          bytes = await readBinaryBody(request, MAX_PDF_BYTES);
        } catch (error) {
          if (error instanceof Error && /too large/i.test(error.message)) {
            return json({ error: `PDF too large — the limit is ${MAX_PDF_BYTES / 1e6} MB` }, 413, origin, log);
          }
          return json({ error: "Could not read the upload" }, 400, origin, log);
        }
        if (bytes.length === 0) return json({ error: "No PDF in the request body" }, 400, origin, log);
        if (!looksLikePdf(bytes)) return json({ error: "That does not look like a PDF" }, 400, origin, log);
        // A page cap the caller controls: an import never needs more
        // than a few hundred pages, and an unbounded parse is a way to spend
        // the instance's whole CPU budget in one request. Absent is the
        // 400 cap; maxPages=garbage/-5 used to read as that same full
        // parse and 9999 clamped to it, dearer than asked either way.
        const maxPagesParam = parseIntParam(url.searchParams.get("maxPages"), 1, 400);
        if (maxPagesParam === null) return json({ error: "maxPages must be an integer between 1 and 400" }, 400, origin, log);
        const maxPages = maxPagesParam ?? 400;
        try {
          const result = await extractPdfPages(bytes, maxPages);
          return json(result, 200, origin, log);
        } catch (error: any) {
          const message = String(error?.message ?? "Could not read the PDF");
          log.info("pdf text extraction failed", { message });
          // The parser's own wording is internal detail; the client falls
          // back to its local reader on any refusal either way.
          return json({ error: "Could not read that PDF" }, 422, origin, log);
        }
      }

      // ── Instance endpoints for the operator's desktop app ──
      // The native Instance Manager's upgrade runner makes and verifies the
      // content copy and records the version through these two routes. It
      // holds no browser session, so it authenticates with an admin-scope
      // API token (minted in the admin panel, kept in the operator machine's
      // OS credential vault). The token opens these two routes and nothing
      // else in the admin namespace: every other admin route still needs a
      // signed-in admin session, and a content_admin or student token is
      // refused here exactly as it is by isAdmin inside the handler.
      if (url.pathname === "/v1/admin/instance/version" || url.pathname === "/v1/admin/instance/content-backup") {
        // A token attempt is charged before it costs a database lookup or a
        // body read: the admin bucket inside handleAdmin only meters what
        // gets that far, and a refused token never does. Session requests
        // carry no such header and are charged once, inside, as before.
        const authHeader = (request.headers.get("authorization") ?? "").trim();
        const tokenAttempt = authHeader.startsWith("Bearer ") && authHeader.slice(7).trimStart().startsWith("osler_mcp_");
        if (tokenAttempt && !rateLimit(ip, "admin")) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        const tokenAuth = await verifyApiToken(env, request).catch(() => null);
        if (tokenAuth && tokenAuth.scope === "admin" && tokenAuth.role === "admin"
          && bindingAllowsInstanceRoute(tokenAuth.binding)) {
          // Least privilege inside the endpoint, too: the runner copies and
          // verifies, so a token may not restore over the live bucket. A
          // restore stays a signed-in admin's deliberate act in the panel.
          // This is an allowlist, not a denylist: start/chunk/verify (and a
          // body with no action, which the handler reads as start) are the
          // only actions a token may name — restore, anything unknown, and
          // anything a future action adds are all refused until named here.
          // The body is read through readJson, the handler's own reader, so
          // a gzip body is decoded here exactly as it will be there; a body
          // that cannot be read the same way fails closed.
          if (request.method === "POST" && url.pathname === "/v1/admin/instance/content-backup") {
            const action = await readJson(request.clone()).then((b: any) => b?.action).catch(bodyFallback(Symbol("unreadable")));
            const allowed = action === undefined || action === "start" || action === "chunk" || action === "verify";
            if (!allowed) {
              return json({ error: "An API token may only start, copy and verify a content backup; restoring needs a signed-in admin session" }, 403, origin, log);
            }
          }
          ctx.waitUntil(touchToken(env, tokenAuth.tokenId));
          const tokenSession = {
            sessionId: `api-token:${tokenAuth.tokenId}`,
            user: {
              id: tokenAuth.userId,
              username: tokenAuth.username,
              email: null,
              display_name: tokenAuth.displayName,
              password_hash: "",
              password_salt: "",
              role: "admin",
              created_at: 0,
              updated_at: 0,
              cohort_id: tokenAuth.cohortId,
              sync_shard: tokenAuth.syncShard,
            },
          };
          const adminResponse = await handleAdmin(request, env, tokenSession as any, url, origin, log, ctx);
          if (adminResponse) {
            adminResponse.headers.set(COHORT_ECHO_HEADER, cohortEchoFor(url.pathname, url, env, request.method));
            const semesterEcho = semesterEchoFor(env); if (semesterEcho) adminResponse.headers.set(SEMESTER_ECHO_HEADER, semesterEcho);
            return adminResponse;
          }
          return json({ error: "Not found" }, 404, origin, log);
        }
        // Not a token this route accepts: fall through to the session gate,
        // so a signed-in admin in the browser keeps working unchanged.
      }

      // ── Question banks: student routes (/v1/question-banks*) ──
      // Open banks, their published questions, and grading. The admin
      // registry lives under /v1/admin/question-banks and is not reachable
      // from here. This block sits BEFORE the session gate on purpose: a
      // guest credential is a valid bank identity, and behind the gate the
      // guest branch below could never run — every guest bank read 401'd.
      if (pathUnder(url.pathname, "/v1/question-banks")) {
        const session = await requireUser(request, env, ctx);
        // A guest's tally and rate limits key on its credential id, never on
        // the empty string every guest would otherwise share — "your record
        // in this bank" must not aggregate strangers.
        const bankGuest = session ? null : await verifyGuestToken(env, guestTokenFromRequest(request, url));
        if (!session && !bankGuest) return json({ error: "Authentication required" }, 401, origin, log);
        const bankStudentCtx: QuestionBankCtx = {
          request, env, url, origin, log,
          isAdmin: isAdmin(session),
          userId: session?.user?.id ?? (bankGuest ? `guest:${bankGuest.aid}` : null),
          json, readJson, auditLog, now, r2Get,
          newId: () => id(),
          cohort: env.COHORT ?? DEFAULT_COHORT,
          cohortDefault: env.COHORT_DEFAULT ?? DEFAULT_COHORT,
          // The seam resolved the reader's semester (session pointer or
          // guest claim) onto the env; a semester bank is visible only
          // there, a batch-wide bank everywhere in the cohort.
          semester: env.SEMESTER ?? null,
          // The paid-bank gate resolves the same entitlements as the
          // content route: a guest holds none, staff read across.
          billing: billingSettings(),
          entitlementUserId: session?.user?.id ?? null,
          entitlementCohort: env.COHORT ?? session?.activeCohortId ?? session?.user?.cohort_id ?? null,
          entitlementSemester: env.SEMESTER ?? null,
          isStaff: isStaffRole(session?.user?.role),
          waitUntil: (work) => ctx.waitUntil(work),
        };
        return (await handleQuestionBankStudentRoutes(bankStudentCtx)) ?? json({ error: "Not found" }, 404, origin, log);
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
        // Every authenticated route below is under /v1/, so a non-API path
        // that reached this gate does not exist — a JSON 404, never a 401
        // that reads as a sign-in problem for a mistyped URL.
        if (url.pathname !== "/v1" && !url.pathname.startsWith("/v1/")) {
          return json({ error: "Not found" }, 404, origin, log);
        }
        return json({ error: "Authentication required" }, 401, origin, log);
      }

      // Mint a short-lived ticket for the /v1/realtime WebSocket upgrade. The
      // ticket inherits the session's identity (sub + sid) so the upgrade can
      // re-check the session row without the client exposing its bearer token
      // in a URL.
      if (request.method === "POST" && url.pathname === "/v1/realtime/ticket") {
        if (!(await allowWithAppeal(env, ip, "realtime"))) return json({ error: "Too many requests" }, 429, origin, log);
        const { ticket, expiresAt } = await mintRealtimeTicket(env, session.sessionId, session.user.id);
        return json({ ticket, expiresAt, ttlMs: REALTIME_TICKET_TTL_MS }, 200, origin, log);
      }

      // ── Plugins + Anki (/v1/plugins*, /v1/anki*) ──
      // Personal declarative plugin installs and immediate Osler -> Anki
      // export. Session-only: API tokens never reach these doors.
      if (pathUnder(url.pathname, "/v1/plugins") || pathUnder(url.pathname, "/v1/anki")) {
        const write = request.method !== "GET";
        const bucket = pathUnder(url.pathname, "/v1/anki") ? "anki_export_user" : write ? "plugins_write_user" : "plugins_user";
        if (!rateLimitUser(session.user.id, bucket)) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const pluginCtx = {
          request, env, rawEnv, session, url, origin, log,
          cohortId: env.COHORT ?? session.activeCohortId ?? session.user.cohort_id ?? null,
          semesterId: env.SEMESTER ?? session.activeSemesterId ?? session.user.semester_id ?? null,
          waitUntil: (work: Promise<unknown>) => ctx.waitUntil(work),
        };
        const pluginResponse = await handleAnkiRoutes(pluginCtx) ?? await handlePluginRoutes(pluginCtx);
        return pluginResponse ?? json({ error: "Not found" }, 404, origin, log);
      }

      // ── Exam mode: student routes (/v1/exams*) ──
      // All scoring is server-side (see src/exams.ts); the bearer session
      // identifies the attempt owner.
      if (pathUnder(url.pathname, "/v1/exams")) {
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
      if (pathUnder(url.pathname, "/v1/ai") || pathUnder(url.pathname, "/v1/admin/ai")) {
        const aiCtx: AiRouteCtx = {
          request, env, session, url, origin, log,
          isAdmin: isAdmin(session),
          isAdminOrContent: isAdminOrContent(session),
          ip,
          json, readJson,
          rateLimit: (callerIp: string, bucket) => allowWithAppeal(env, callerIp, bucket),
          rateLimitUser: (userId: string, bucket) => allowWithAppeal(env, userId, bucket, { user: true }),
          readDailyCounter, readDailyCounters, readDailyCounterStrict, readDailyCountersStrict, bumpDailyCounter, bumpDailyCounters, bumpDailyCountersStrict, sumDailyCounters, sumDailyCountersByDay, sumDailyCountersByDayStrict, sumDailyCountersByDayWithName, sumDailyCountersByDayWithNameStrict, sumDailyCounterPrefixesByDay, sumDailyCountersStrict, auditLog,
          waitUntil: (p) => ctx.waitUntil(p),
          readConfig: () => readConfigForRequest<Record<string, unknown>>(env),
          // Built above for the MCP endpoint: the assistant's tools get the
          // same host, so the two paths cannot diverge in what a tool can do.
          mcpHost: mcpHost(),
        };
        // Voice first: it is a different shape of session and lives in its own
        // module, but it is the same identity, funding and ledger.
        const voiceResponse = await handleVoiceRoutes(aiCtx);
        if (voiceResponse) return voiceResponse;
        const aiResponse = await handleAiRoutes(aiCtx);
        if (aiResponse) {
          // Admin AI is an instance surface outside every batch
          // workspace; its echo says so, refusals included, exactly as
          // the admin namespace routes echo (admin-cohort.ts).
          if (pathUnder(url.pathname, "/v1/admin/ai")) {
            aiResponse.headers.set(COHORT_ECHO_HEADER, cohortEchoFor(url.pathname, url, env, request.method));
            const semesterEcho = semesterEchoFor(env); if (semesterEcho) aiResponse.headers.set(SEMESTER_ECHO_HEADER, semesterEcho);
          }
          return aiResponse;
        }
        return json({ error: "Not found" }, 404, origin, log);
      }

      // Admin namespace. POST /v1/admin/announcements is registered with the
      // student announcement read further down, where its placement rule
      // lives; without the exemption this namespace answered it 404 and the
      // route could never be reached by anyone.
      if (pathUnder(url.pathname, "/v1/admin") && !(request.method === "POST" && url.pathname === "/v1/admin/announcements")) {
        // Legacy staff, or a cohort-bound staff grant (batch_admin /
        // scoped content_admin): the panel is theirs too, confined by
        // staff-scope.ts inside handleAdmin.
        if (!isAdminOrContent(session)) {
          const actor = await loadActorScope(env.DB, session.user.id, session.user.role).catch(() => null);
          if (!actor?.isStaff) return json({ error: "Forbidden" }, 403, origin, log);
        }
        const adminResponse = await handleAdmin(request, env, session, url, origin, log, ctx);
        if (adminResponse) {
          // What this read answered for, not what it was asked for (see
          // admin-cohort.ts). The panel renders this, so a worker that ignores
          // `?cohort=` cannot leave a control claiming a scope it never applied.
          adminResponse.headers.set(COHORT_ECHO_HEADER, cohortEchoFor(url.pathname, url, env, request.method));
          const semesterEcho = semesterEchoFor(env); if (semesterEcho) adminResponse.headers.set(SEMESTER_ECHO_HEADER, semesterEcho);
          return adminResponse;
        }
        return json({ error: "Not found" }, 404, origin, log);
      }

      // Deliberate self-service changes are not part of sync or normal
      // foreground pulls. Give their writes and KDF work one user budget.
      if ((url.pathname === "/v1/account" || url.pathname.startsWith("/v1/account/")) && request.method !== "GET"
          && !url.pathname.startsWith("/v1/account/gemini/")
          && !rateLimitUser(session.user.id, "account:mutation")) {
        return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
      }

      // ── Account routes ──
      if (request.method === "GET" && url.pathname === "/v1/auth/me") {
        if (!rateLimitUser(session.user.id, "student_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        return json(await accountPayload(env, session.user), 200, origin, log);
      }

      // ── Session / device management ──
      // Users can list the devices signed in to their account and revoke
      // any of them. Revoking the current session behaves like a logout.
      if (request.method === "GET" && url.pathname === "/v1/account/sessions") {
        if (!rateLimitUser(session.user.id, "student_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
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
        const revokeBody = await readJson(request).catch(bodyFallback({}));
        await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL")
          .bind(now(), session.user.id, session.sessionId).run();
        // Other devices lose their silent re-auth path too — otherwise
        // "sign out all other devices" wouldn't sign them out at all.
        await revokeOtherRefreshTokens(env, session.user.id, revokeBody.refreshToken, session.sessionId);
        // The other devices stop receiving pushes too: signing them
        // out while their subscription rows lived kept the account's
        // titles landing on the very device being signed out. The
        // calling device names its endpoint to keep it; an older
        // client that names none keeps every row (never guess).
        await deletePushSubscriptions(env.DB, session.user.id, revokeBody.pushEndpoint ?? null);
        closeRealtimeSockets(env, ctx, session.user.id, { keepSessionId: session.sessionId });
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
        closeRealtimeSockets(env, ctx, session.user.id, { sessionId: targetId });
        return json({ ok: true }, 200, origin, log);
      }

      // ── Self-service MCP tokens (any signed-in user, own tokens only) ──
      // Students connect their AI assistant through THESE routes — the /v1/admin
      // namespace is admin UI territory. The mint hard-forces the student scope:
      // a study token is bound to the token holder's own identity and data, so
      // this path can never mint authoring powers for anyone, admins included
      // (they pick their scope in the admin panel instead).
      if (request.method === "GET" && url.pathname === "/v1/account/mcp-tokens") {
        if (!rateLimitUser(session.user.id, "student_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        return json({ items: await listApiTokens(env, session.user.id) }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/account/mcp-tokens") {
        if (!rateLimitUser(session.user.id, "mcp_token_mint")) return json({ error: "Too many token requests — try again in a minute" }, 429, origin, log);
        let body: any;
        try { body = await readJson(request); } catch (error) { if (error instanceof BodyRefusalError) throw error; return json({ error: "Invalid JSON body" }, 400, origin, log); }
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!validDisplayName(name)) return json({ error: "Token name required (max 80 chars)" }, 400, origin, log);
        const expiry = parseTokenExpiresInDays(body.expiresInDays);
        if (!expiry.ok) return json({ error: expiry.error }, 400, origin, log);
        const expiresInDays = expiry.days;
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
        if (!(await allowWithAppeal(env, ip, "auth:code:request"))) return json({ error: "Too many attempts" }, 429, origin, log);
        // An instance with no way to send mail cannot ask for this proof. Say
        // who can act instead of offering a send that cannot succeed — the
        // settings screen hides the button on the same signal, and this is the
        // answer if a stale screen asks anyway.
        const cannotProve = addressProofRefusal({ providerReady: emailProviderReady(emailEnv(env)) && await emailEnabled(env), hasPassword: Number(session.user.has_password ?? 1) === 1, purpose: "address" });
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
        // Present-but-invalid refuses instead of keeping the stored
        // value answering ok (a clipped name, an email edit that never
        // landed). Absent keeps stored; email null/blank still clears, as
        // the settings form sends it — blank after trimming, not just "",
        // or a whitespace clear stores "" and collides on the UNIQUE
        // email column where NULL never would (rounds 138). The form
        // caps the name at 80.
        if (body.displayName !== undefined && !validDisplayName(body.displayName)) {
          return json({ error: "Invalid account details" }, 400, origin, log);
        }
        if (body.email !== undefined && body.email !== null && typeof body.email !== "string") {
          return json({ error: "Invalid account details" }, 400, origin, log);
        }
        const displayName = typeof body.displayName === "string" ? body.displayName.trim() : session.user.display_name;
        const email = body.email === null ? null : typeof body.email === "string" ? (body.email.trim() ? body.email.trim().toLowerCase() : null) : session.user.email;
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
        // A blocked address change must not take the name down with it. The
        // person edited two things and one of them is fine to save; refusing
        // the whole request is the "I changed my name and it didn't stick"
        // bug. So the refusal is carried in the response instead of ending the
        // request — and the address is left exactly as it was, never written
        // and reported as written.
        const nameChanged = displayName !== session.user.display_name;
        let addressRefusal: { error: string; code: string } | null = null;
        // The status travels with the refusal so an address-only request keeps
        // the answer it always gave: 403 when the instance cannot send the code
        // at all, 401 when it can and one is needed.
        let addressRefusalStatus = 403;
        if (emailChanged) {
          if (Number(session.user.has_password ?? 1) === 1) {
            // A wrong password is a mistyped field, not a blocked action: the
            // person is mid-proof and will retype it, so nothing is saved and
            // the whole request is refused as before.
            if (!await passwordMatches(String(body.currentPassword || body.password || ""), session.user.password_salt, session.user.password_hash)) {
              return json({ error: "Current password is incorrect" }, 401, origin, log);
            }
          } else {
            const cannotProve = addressProofRefusal({ providerReady: emailProviderReady(emailEnv(env)) && await emailEnabled(env), hasPassword: false, purpose: "address" });
            if (cannotProve) {
              addressRefusal = cannotProve;
            } else {
              const proof = await spendLoginCode(env.DB, { userId: session.user.id, purpose: "verify_address", code: normalizeLoginCode(body.addressCode), nowMs: now() });
              if (!proof.ok) {
                addressRefusal = { error: "Enter the code we sent to your current email address", code: "address_code_required" };
                addressRefusalStatus = 401;
              }
            }
          }
        }
        // Nothing else was asked for, so the refusal is the whole answer.
        if (addressRefusal && !nameChanged) return json(addressRefusal, addressRefusalStatus, origin, log);
        const nextEmail = addressRefusal ? previousEmail : email;
        const nextVerifiedAt = emailChanged && !addressRefusal ? null : session.user.email_verified_at ?? null;
        // UPDATE … RETURNING answers with the fresh row for the payload
        // below, so the save no longer pays a re-read (auth-lookups.ts).
        // Guarded on the session snapshot (rounds 119): absent fields
        // were filled from it, so a bare write let a stale name-only
        // save restore an address another request had just moved away
        // from — verified stamp included, no proof asked. Null means
        // the account moved under this save: refuse before any of the
        // address-change side effects below can run.
        let updatedUser: UserRow | null;
        try {
          updatedUser = await updateAccountProfile(env.DB, {
            userId: session.user.id, displayName, email: nextEmail,
            emailVerifiedAt: nextVerifiedAt, nowMs: now(),
            expected: {
              displayName: session.user.display_name,
              email: session.user.email ?? null,
              emailVerifiedAt: session.user.email_verified_at ?? null,
              updatedAt: session.user.updated_at ?? null,
            },
          });
        } catch { return json({ error: "That email is already in use" }, 409, origin, log); }
        if (!updatedUser) {
          return json(
            { error: "This account changed since you read it. Reload it and re-apply your edit.", code: "account_changed" },
            409, origin, log,
          );
        }
        if (emailChanged && !addressRefusal) {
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
          closeRealtimeSockets(env, ctx, session.user.id, { keepSessionId: session.sessionId });
          await revokeOtherRefreshTokens(env, session.user.id, body.refreshToken, session.sessionId);
          await deletePushSubscriptions(env.DB, session.user.id, body.pushEndpoint ?? null);
          // The recovery anchor just moved; credentials minted under the
          // old one (api tokens, pending codes/links) do not carry over.
          await revokeApiTokens(env.DB, session.user.id, now());
          await revokePendingCredentials(env.DB, session.user.id);
          // A changed address must be re-verified before the next password
          // login — send the link now so the user isn't locked out without one.
          if (email) await issueVerifyEmail(env, session.user.id, email, true);
        }
        const payload = await accountPayload(env, updatedUser);
        // `addressChange` appears only when an address change was refused, so
        // every other caller sees the shape it has always seen. A 200 with this
        // field means exactly one thing: the rest was saved, the address was
        // not, and here is why.
        return json(addressRefusal ? { ...payload, addressChange: addressRefusal } : payload, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/account/reset/request") {
        if (!(await allowWithAppeal(env, ip, "auth:reset"))) return json({ error: "Too many reset attempts" }, 429, origin, log);
        if (!(await emailEnabled(env))) return json({ error: "Email is disabled" }, 400, origin, log);
        const address = String(session.user.email || "").trim().toLowerCase();
        if (!validEmail(address)) return json({ error: "No email address on this account" }, 400, origin, log);
        if (emailProviderReady(emailEnv(env)) && env.APP_ORIGIN) {
          const token = `${id()}${id()}`; const expiresAt = now() + RESET_TTL_MS;
          const tokenId = id();
          // The unauthenticated request's shape, whole: the per-account
          // cooldown rides in the INSERT (this door had none, so a loop
          // mailed on every call and revoked the owner's outstanding
          // link each time), earlier links are revoked only after the
          // fresh one is delivered, and an undelivered token is deleted
          // instead of sitting live beside a dead old link.
          const resetHash = await sha256(token);
          const inserted = await insertUnlessDeleting((guard) => env.DB.prepare(
            `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
             SELECT ?, ?, ?, ?, ?
             WHERE NOT EXISTS (
               SELECT 1 FROM password_reset_tokens WHERE user_id = ? AND created_at > ?
             )${guard ? deletionGuardSql("?") : ""}`,
          ).bind(...(guard
            ? [tokenId, session.user.id, resetHash, expiresAt, now(), session.user.id, now() - EMAIL_RESEND_COOLDOWN_MS, session.user.id]
            : [tokenId, session.user.id, resetHash, expiresAt, now(), session.user.id, now() - EMAIL_RESEND_COOLDOWN_MS])).run());
          if (inserted) {
            const link = `${env.APP_ORIGIN.replace(/\/$/, "")}/?reset=${encodeURIComponent(token)}`;
            try {
              const { html, text } = passwordResetEmail(link);
              const sent = await sendEmail(emailEnv(env), env.DB, { to: address, subject: "Reset your Osler password", text, html });
              if (!sent.ok) throw new Error(`reset email rejected (HTTP ${sent.status})`);
              await env.DB.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL AND id != ?")
                .bind(now(), session.user.id, tokenId).run().catch(() => {});
            } catch (error) {
              await env.DB.prepare("DELETE FROM password_reset_tokens WHERE id = ?").bind(tokenId).run().catch(() => {});
              console.error("account password-reset email send failed:", error);
            }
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
          const cannotProve = addressProofRefusal({ providerReady: emailProviderReady(emailEnv(env)) && await emailEnabled(env), hasPassword: false, purpose: "password" });
          if (cannotProve) return json(cannotProve, 403, origin, log);
          const proof = await spendLoginCode(env.DB, { userId: session.user.id, purpose: "verify_address", code: normalizeLoginCode(body.addressCode), nowMs: now() });
          if (!proof.ok) return json({ error: "Enter the code we sent to your email address", code: "address_code_required" }, 401, origin, log);
        }
        const password = await passwordHash(body.password);
        await revokeApiTokens(env.DB, session.user.id, now());
        await env.DB.batch([
          env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ?, has_password = 1, updated_at = ? WHERE id = ?").bind(password.hash, password.salt, now(), session.user.id),
          env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?").bind(now(), session.user.id, session.sessionId),
        ]);
        await revokePendingCredentials(env.DB, session.user.id);
        closeRealtimeSockets(env, ctx, session.user.id, { keepSessionId: session.sessionId });
        // A password change signs out every other device completely — its
        // silent re-auth path dies here. This device gets a fresh pair
        // below, so its OLD refresh token dies too: keeping the
        // presented token (the revoke-others shape) left a stolen copy
        // of it live through the very change meant to end it.
        await revokeOtherRefreshTokens(env, session.user.id);
        await deletePushSubscriptions(env.DB, session.user.id, body.pushEndpoint ?? null);
        const reissued = await issueSessionWithRefresh(await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(session.user.id).first<any>(), env, request.headers.get("user-agent"));
        // This device continues on the reissued session; its socket was keyed
        // by the pre-change session and must follow, or the new session's
        // logout would leave it receiving pokes.
        const reissuedClaims = JSON.parse(decoder.decode(unb64url(reissued.token.split(".")[0]))) as { sid?: string };
        // The pre-change session itself ends now that its replacement
        // exists (kept until here so a failed reissue still leaves
        // this device signed in): left live, the old bearer answered
        // for its full TTL behind the password change.
        if (reissuedClaims.sid && reissuedClaims.sid !== session.sessionId) {
          await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
            .bind(now(), session.sessionId).run()
            .catch((error) => console.error("predecessor session revoke failed:", error));
        }
        await reassignRealtimeSocketsNow(env, session.user.id, session.sessionId, reissuedClaims.sid, reissued.expiresAt);
        return json(reissued, 200, origin, log);
      }
      if (request.method === "GET" && url.pathname === "/v1/account/export") {
        if (!rateLimitUser(session.user.id, "account:export")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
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
        if (Number(session.user.has_password ?? 1) === 1) {
          if (!await passwordMatches(String(body.password || ""), session.user.password_salt, session.user.password_hash)) return json({ error: "Current password is incorrect" }, 401, origin, log);
        } else {
          // A passwordless (Google-created) account has no password to
          // offer, and DELETE typed into a stolen session must not be
          // enough to erase it — the same proof an address move and a
          // first password already demand: a code mailed to the address
          // on the account. No provider to send it means an admin
          // deletes instead; the wall stands either way.
          const cannotProve = addressProofRefusal({ providerReady: emailProviderReady(emailEnv(env)) && await emailEnabled(env), hasPassword: false, purpose: "deletion" });
          if (cannotProve) return json(cannotProve, 403, origin, log);
          const proof = await spendLoginCode(env.DB, { userId: session.user.id, purpose: "verify_address", code: normalizeLoginCode(body.addressCode), nowMs: now() });
          if (!proof.ok) return json({ error: "Enter the code we sent to your email address", code: "address_code_required" }, 401, origin, log);
        }
        if (env.EXAMS_DB) await ensureExamSchema(env);
        const intent = await beginAccountDeletion(env, session.user, session.user.id, "self");
        await completePersistedAccountDeletion(env, intent);
        closeRealtimeSockets(env, ctx, session.user.id);
        return json({ ok: true }, 200, origin, log);
      }

      // ── Gemini API key management ──
      if (request.method === "GET" && url.pathname === "/v1/account/gemini-key") {
        if (!rateLimitUser(session.user.id, "student_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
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
        // Present-but-invalid refuses before the write: an over-long key
        // used to be clipped at 200 chars and stored as a credential
        // that could never work (hasKey still true), a non-string key
        // read as "keep the stored one", and maxWait was clamped, so
        // 300 stored 120 answering ok. Absent/null/empty key keeps the
        // stored one (the model-only save below); absent/null model and
        // maxWait keep theirs.
        if (body.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== "string") return json({ error: "apiKey must be a string" }, 400, origin, log);
        if (typeof body.apiKey === "string" && body.apiKey.trim().length > 200) return json({ error: "apiKey must be at most 200 characters" }, 400, origin, log);
        if (body.model !== undefined && body.model !== null && typeof body.model !== "string") return json({ error: "model must be a string" }, 400, origin, log);
        if (typeof body.model === "string" && body.model.trim().length > 80) return json({ error: "model must be at most 80 characters" }, 400, origin, log);
        if (body.maxWait !== undefined && body.maxWait !== null && (!Number.isFinite(body.maxWait) || body.maxWait < 5 || body.maxWait > 120)) return json({ error: "maxWait must be a number between 5 and 120" }, 400, origin, log);
        const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        const model = typeof body.model === "string" ? body.model.trim() || null : null;
        const maxWait = Number.isFinite(body.maxWait) ? body.maxWait : null;
        // A model / max-wait-only save sends no key. That must NOT wipe an
        // existing saved key — clearing is explicit via the DELETE endpoint.
        // COALESCE(?, gemini_api_key) keeps the stored key when the bound
        // value is NULL.
        const storedKey = apiKey ? await encryptField(apiKey, env.GEMINI_ENCRYPTION_KEY, "gemini-api-key") : null;
        const hasKey = await saveAccountGeminiSettings(env.DB, session.user.id, { storedKey, model, maxWait, nowMs: now() });
        return json({ ok: true, hasKey }, 200, origin, log);
      }
      if (request.method === "DELETE" && url.pathname === "/v1/account/gemini-key") {
        await env.DB.prepare("UPDATE users SET gemini_api_key = NULL, gemini_model = NULL, gemini_max_wait = NULL, updated_at = ? WHERE id = ?").bind(now(), session.user.id).run();
        return json({ ok: true }, 200, origin, log);
      }

      // ── Web Push ──
      if (request.method === "GET" && url.pathname === "/v1/push/config") {
        if (!rateLimitUser(session.user.id, "student_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const state = await readPushConfigState(env.DB, session.user.id);
        // Staff who hold a people queue also choose which instance
        // events reach them (admin-push.ts); everyone else gets null
        // and Settings draws no admin card.
        const adminEventKinds = await adminPushAudienceKinds(env.DB, session.user.id, session.user.role);
        const adminEvents = adminEventKinds.length
          ? await readAdminPushPreferences(env.DB, session.user.id)
          : null;
        return json({ enabled: pushConfigured(env), publicKey: pushConfigured(env) ? env.VAPID_PUBLIC_KEY : null, subscriptions: state.subscriptions, preferences: state.preferences, adminEvents, adminEventKinds }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/push/subscriptions") {
        if (!pushConfigured(env)) return json({ error: "Push notifications are not configured on this instance" }, 503, origin, log);
        const body = await readBodyOrNull(request);
        // Over-long refuses, never clips: a cut endpoint/key stored a
        // subscription that could never deliver, answering ok.
        const rawEndpoint = typeof body?.endpoint === "string" ? body.endpoint : "";
        const rawP256dh = typeof body?.keys?.p256dh === "string" ? body.keys.p256dh : "";
        const rawAuth = typeof body?.keys?.auth === "string" ? body.keys.auth : "";
        if (rawEndpoint.length > 1024 || rawP256dh.length > 256 || rawAuth.length > 256) {
          return json({ error: "Invalid push subscription" }, 400, origin, log);
        }
        if (!rateLimit(`user:${session.user.id}`, "push:test")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        // Canonicalise before the proof is decided: the upsert keys
        // reassignment on the endpoint string and compares key
        // strings, so a respelled endpoint (fragment, host case,
        // :443, percent-encoded unreserved) or a re-encoded key must
        // not become a second row for the same device.
        const endpoint = canonicalPushEndpoint(rawEndpoint);
        const p256dh = canonicalPushKey(rawP256dh);
        const auth = canonicalPushKey(rawAuth);
        const decodedLength = (value: string) => { try { return atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4)).length; } catch { return 0; } };
        if (!endpoint || !p256dh || !auth || decodedLength(p256dh) !== 65 || decodedLength(auth) < 16) return json({ error: "Invalid push subscription" }, 400, origin, log);
        const stamp = now();
        // Reassignment proof is decided inside the upsert (see the
        // ON CONFLICT … WHERE): the owner may rotate keys, another
        // account may take the endpoint only by presenting its keys.
        // The ten-device cap is decided inside the inserting statement,
        // counting the student's OTHER endpoints so re-subscribing a
        // device they already hold still lands at the cap. A count read
        // before the insert let concurrent subscribes from distinct
        // devices each see room and all land past ten.
        const subscribed = await insertUnlessDeleting((guard) => env.DB.prepare(
          `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ? AND endpoint != ?) < 10${guard ? deletionGuardSql("?") : ""}
           ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent, updated_at = excluded.updated_at
           WHERE push_subscriptions.user_id = excluded.user_id
              OR (push_subscriptions.p256dh = excluded.p256dh AND push_subscriptions.auth = excluded.auth)`,
        ).bind(...(guard
          ? [crypto.randomUUID(), session.user.id, endpoint, p256dh, auth, (request.headers.get("user-agent") || "").slice(0, 256), stamp, stamp, session.user.id, endpoint, session.user.id]
          : [crypto.randomUUID(), session.user.id, endpoint, p256dh, auth, (request.headers.get("user-agent") || "").slice(0, 256), stamp, stamp, session.user.id, endpoint])).run());
        if (!subscribed) {
          // An endpoint held by another account moves only with proof of
          // possession — the subscription's own keys, which only the
          // browser that created it can present (shared device, second
          // account). Knowing the endpoint URL alone must not reassign
          // (and silence) someone else's device.
          const existing = await env.DB.prepare("SELECT user_id, p256dh, auth FROM push_subscriptions WHERE endpoint = ?").bind(endpoint).first<any>().catch(() => null);
          if (existing && existing.user_id !== session.user.id && (existing.p256dh !== p256dh || existing.auth !== auth)) {
            return json({ error: "Push subscription belongs to another device" }, 409, origin, log);
          }
          // Refused by the cap or by a deletion in flight: only the cap
          // is the student's to hear about.
          const held = await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ? AND endpoint != ?").bind(session.user.id, endpoint).first<any>().catch(() => null);
          if (Number(held?.n ?? 0) >= 10) return json({ error: "Too many devices subscribed" }, 400, origin, log);
          return json({ ok: true }, 200, origin, log);
        }
        await env.DB.prepare("INSERT OR IGNORE INTO push_preferences (user_id, updated_at) VALUES (?, ?)").bind(session.user.id, stamp).run();
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "DELETE" && url.pathname === "/v1/push/subscriptions") {
        if (!rateLimitUser(session.user.id, "push:write")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const body = await readBodyOrNull(request);
        // A present-but-invalid endpoint refuses: it used to read as
        // absent and delete EVERY subscription the student held. Absent
        // keeps the delete-all contract; the client always names one.
        if (body && body.endpoint !== undefined &&
            (typeof body.endpoint !== "string" || !body.endpoint || body.endpoint.length > 1024)) {
          return json({ error: "Invalid push subscription" }, 400, origin, log);
        }
        const rawEndpoint = typeof body?.endpoint === "string" ? body.endpoint : "";
        const endpoint = rawEndpoint ? (canonicalPushEndpoint(rawEndpoint) ?? rawEndpoint) : "";
        if (endpoint) await env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?").bind(session.user.id, endpoint).run();
        else await env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").bind(session.user.id).run();
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "PUT" && url.pathname === "/v1/push/preferences") {
        // Without VAPID keys the feature is off: refuse before the
        // write, or the client's hourly due-count report spends a D1
        // row per student forever on instances that never send a push.
        if (!pushConfigured(env)) return json({ error: "Push notifications are not configured on this instance" }, 503, origin, log);
        if (!rateLimitUser(session.user.id, "push:write")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        // Partial updates: a field that is absent keeps its stored
        // value. The due-count report sends only {dueCount} and must
        // never reset the student's choices (bind raw NULLs and guard
        // on the bound params, not on excluded.* which COALESCE in
        // VALUES would make non-null).
        const hasPrefs = body.contentEnabled !== undefined || body.reviewEnabled !== undefined || body.reminderTime !== undefined;
        const hasReminder = body.reminderTime !== undefined;
        const reminderTime = typeof body.reminderTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(body.reminderTime) ? body.reminderTime : null;
        if (body.reminderTime !== undefined && body.reminderTime !== null && body.reminderTime !== "" && !reminderTime) return json({ error: "Invalid reminder time" }, 400, origin, log);
        const flags = parsePushPreferenceFlags(body, reminderTime, hasReminder);
        if (!flags.ok) return json({ error: `${flags.field} must be a boolean` }, 400, origin, log);
        const { contentEnabled, reviewEnabled } = flags;
        // Present-but-invalid refuses: an unlisted language, a non-string
        // timezone and a non-number dueCount all used to read as "keep
        // the stored value" (COALESCE below) answering ok, so the
        // student's reminder stayed in the old language/timezone while
        // the save reported success. Absent/null still keeps stored.
        if (body.timezone !== undefined && body.timezone !== null && typeof body.timezone !== "string") return json({ error: "timezone must be a string" }, 400, origin, log);
        if (typeof body.timezone === "string" && body.timezone.length > 64) return json({ error: "Invalid timezone" }, 400, origin, log);
        const timezone = typeof body.timezone === "string" && body.timezone ? body.timezone : null;
        try { if (timezone) new Intl.DateTimeFormat("en", { timeZone: timezone }); } catch { return json({ error: "Invalid timezone" }, 400, origin, log); }
        if (body.language !== undefined && body.language !== null && body.language !== "ar" && body.language !== "en") return json({ error: "language must be en or ar" }, 400, origin, log);
        const language = body.language === "ar" || body.language === "en" ? body.language : null;
        if (body.dueCount !== undefined && body.dueCount !== null && (!Number.isFinite(body.dueCount) || body.dueCount < 0 || body.dueCount > 100000)) return json({ error: "dueCount must be a number between 0 and 100000" }, 400, origin, log);
        const dueCount = Number.isFinite(body.dueCount) ? Math.floor(body.dueCount) : null;
        // No VAPID keys, no write: the flashcard due report fires for
        // every student who opens the deck, and on an instance without
        // push that was an hourly D1 write per student for a reminder
        // that can never send. Same for a due-only report from a
        // student with no subscribed device.
        if (!pushConfigured(env)) return json({ ok: true }, 200, origin, log);
        // A due-only report from a student with no subscribed device
        // writes nothing: the EXISTS guard inside the upsert decides
        // that in the same statement (it was a probe, then the write).
        await upsertPushPreferences(env.DB, {
          userId: session.user.id,
          contentEnabled,
          reviewEnabled,
          reminderTime,
          hasReminder,
          timezone,
          dueCount,
          language,
          stamp: now(),
          requireSubscription: dueCount !== null && !hasPrefs && !timezone && !language,
        });
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "PUT" && url.pathname === "/v1/push/admin-preferences") {
        if (!pushConfigured(env)) return json({ error: "Push notifications are not configured on this instance" }, 503, origin, log);
        if (!rateLimitUser(session.user.id, "push:write")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        if (!(await isAdminPushAudience(env.DB, session.user.id, session.user.role))) {
          return json({ error: "Forbidden" }, 403, origin, log);
        }
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const toggles = parseAdminPushToggles(body);
        if (!toggles.ok) return json({ error: `${toggles.field} must be a boolean` }, 400, origin, log);
        const adminEvents = await upsertAdminPushPreferences(env.DB, session.user.id, toggles.value, now());
        return json({ ok: true, adminEvents }, 200, origin, log);
      }
      if (request.method === "POST" && url.pathname === "/v1/push/test") {
        if (!pushConfigured(env)) return json({ error: "Push notifications are not configured on this instance" }, 503, origin, log);
        if (!rateLimit(`user:${session.user.id}`, "push:test")) return json({ error: "Too many test notifications" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const { subscriptions, language } = await readPushTestState(env.DB, session.user.id);
        const copy = pushCopy(language, "test", "");
        const counts = await fanOut(env, subscriptions, { title: copy.title, body: copy.body, navigate: "/" });
        return json({ ok: counts.sent > 0, ...counts }, 200, origin, log);
      }

      if (request.method === "POST" && url.pathname === "/v1/account/gemini/proxy") {
        // Every call spends the user's own quota and holds this invocation open
        // for the upstream round trip, so cap it per user and per IP.
        if (!rateLimit(`user:${session.user.id}`, "gemini:proxy") || !rateLimit(ip, "gemini:proxy:ip")) {
          return json({ error: "Too many AI requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        const row = await env.DB.prepare("SELECT gemini_api_key, gemini_model, gemini_max_wait FROM users WHERE id = ?").bind(session.user.id).first<any>();
        const decryptedKey = row?.gemini_api_key ? await decryptField(row.gemini_api_key, env.GEMINI_ENCRYPTION_KEY, "gemini-api-key") : null;
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        // Decisions grading is the one endpoint that no longer requires the
        // student's own key: it is an admin-configured AI feature funded
        // student-key-first, then by the instance, through the gateway
        // (ai-decisions.ts). Every other endpoint here still spends the
        // caller's own quota and still refuses without their key.
        const decisionsEndpoint = geminiEndpointAllowed(body.endpoint) && body.endpoint === "decisions";
        if (!decryptedKey && !decisionsEndpoint) return json({ error: "No Gemini API key saved" }, 400, origin, log);
        // The endpoint is interpolated into the upstream URL (`models/<m>:<endpoint>`),
        // so it is an allowlist, not free text: an unchecked value lets a caller
        // aim the instance's fetch (and their own key) at any path on the gateway
        // host. Unknown values refuse: falling back to generateContent turned
        // the saved-key test (`models`) into a generation call.
        if (!geminiEndpointAllowed(body.endpoint)) {
          return json({ error: "Unknown Gemini endpoint", code: "ai_endpoint_not_allowed" }, 400, origin, log);
        }
        const endpoint = body.endpoint;
        const model = (typeof body.model === "string" && body.model.trim()) || row.gemini_model || "gemini-3.5-flash-lite";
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
        if (!validGatewayBaseUrl(gatewayBase).ok) {
          return json({ error: "The configured AI gateway URL must be a public https URL" }, 500, origin, log);
        }
        if (decisionsEndpoint) {
          const response = await handleDecisionsGrading({
            env,
            userId: String(session.user.id),
            settings: readAiSettings(cfg),
            body: body.body,
            legacyKey: decryptedKey,
            gatewayBase,
            origin,
            log,
            json,
            readDailyCounter,
            readDailyCounters,
            readDailyCounterStrict,
            readDailyCountersStrict,
            sumDailyCounters,
            sumDailyCountersByDay,
            sumDailyCountersByDayStrict,
            sumDailyCountersByDayWithNameStrict,
            bumpDailyCounter,
            bumpDailyCounters,
            bumpDailyCountersStrict,
            waitUntil: (promise) => ctx.waitUntil(promise),
          });
          // Same response hardening as every other proxy answer.
          const headers = new Headers(response.headers);
          for (const [name, value] of Object.entries({ ...cors(origin), ...SECURITY_HEADERS })) headers.set(name, String(value));
          return new Response(response.body, { status: response.status, headers });
        }
        // The user's max-wait setting is an IDLE timeout on the client, so the
        // server's ceiling has to be much longer than it or a healthy long
        // answer gets cut mid-stream: 4x the idle window, floored at 60s and
        // capped at 240s so a stalled upstream cannot hang the invocation.
        const waitSec = Math.min(120, Math.max(5, Number(row.gemini_max_wait) || 30));
        const hardTimeoutMs = Math.min(240_000, Math.max(60_000, waitSec * 4000));
        const upstream = async (target: string, init: RequestInit) => {
          try {
            return await fetch(target, { ...init, redirect: "manual", signal: AbortSignal.timeout(hardTimeoutMs) });
          } catch {
            return null;
          }
        };
        // Streaming call sites parse `data:` lines, and Google's default for
        // streamGenerateContent is a JSON array, so ask for SSE explicitly.
        const streamQuery = endpoint === "streamGenerateContent" ? "?alt=sse" : "";
        const upstreamHeaders = {
          "content-type": "application/json",
          // Non-null here: the no-key refusal above covers every endpoint
          // that reaches this point (decisions returned earlier).
          "x-goog-api-key": decryptedKey as string,
        };
        // The legacy gate: studentKeyProviders, the named feature's
        // switch, the model allowlist, and the body shape - the same
        // configuration every other AI surface obeys (legacy-gemini.ts).
        const settings = readAiSettings(cfg);
        const verdict = judgeLegacyGeminiCall({
          settings,
          endpoint,
          model,
          feature: body.feature,
          isStaff: isStaffRole(session.user.role),
          body: body.body,
        });
        if (!verdict.ok) return json({ error: verdict.error, code: verdict.code }, verdict.status, origin, log);
        // A provider error body can echo the key back. Every buffered
        // answer is stripped before it reaches the browser; a streaming
        // error is buffered for the same reason (a key split across
        // chunks cannot be stripped in flight), while a streaming
        // success is the student's own answer and relays as before.
        const stripKey = (text: string) =>
          decryptedKey ? text.split(decryptedKey).join("[redacted]") : text;
        if (endpoint === "models") {
          const r = await upstream(`${gatewayBase}/models`, { method: "GET", headers: upstreamHeaders });
          if (!r) return json({ error: "Gemini request timed out" }, 504, origin, log);
          return new Response(stripKey(await r.text()), { status: r.status, headers: { "content-type": safeRelayContentType(r.headers.get("content-type"), true), "cache-control": "no-store", ...cors(origin), ...SECURITY_HEADERS } as any });
        }
        const url2 = `${gatewayBase}/models/${model}:${endpoint}${streamQuery}`;
        const r = await upstream(url2, { method: "POST", headers: upstreamHeaders, body: JSON.stringify(verdict.body) });
        if (!r) return json({ error: "Gemini request timed out" }, 504, origin, log);
        // Record the spend in the student's own ledger, like every
        // other surface: tokens from the response's usageMetadata,
        // priced at the catalog estimate. A failed call records
        // nothing.
        const recordLegacy = (usage: { input: number; output: number; cachedInput: number }) => {
          if (!r.ok) return;
          recordUsage(
            { env, bumpDailyCounter, bumpDailyCounters, waitUntil: (promise) => ctx.waitUntil(promise) },
            "student",
            String(session.user.id),
            {
              ...usage,
              costUsd: estimateCostMicros([`google/${model}`], usage.input, usage.output, settings.customProviders) / 1_000_000,
            },
            verdict.feature ?? undefined,
          );
        };
        const responseHeaders = { "content-type": safeRelayContentType(r.headers.get("content-type"), true), "cache-control": "no-store", ...cors(origin), ...SECURITY_HEADERS } as any;
        if (endpoint === "streamGenerateContent" && r.body && r.ok) {
          return new Response(scanLegacyUsage(r.body, recordLegacy), { status: r.status, headers: responseHeaders });
        }
        const text = stripKey(await r.text());
        recordLegacy(legacyUsageFromText(text));
        return new Response(text, { status: r.status, headers: responseHeaders });
      }
      // ── Voice relay upgrade ──
      // The browser cannot set an Authorization header on a WebSocket, so the
      // ticket minted by /v1/ai/voice/session is the credential here. It is
      // single-use and the object validates it against its own stored state, so
      // this route does no D1 read: a bad ticket costs one object wake, not a
      // query.
      if (request.method === "GET" && url.pathname.startsWith("/v1/ai/voice/") && url.pathname.endsWith("/stream")) {
        const id = url.pathname.slice("/v1/ai/voice/".length, -"/stream".length);
        if (!/^[A-Za-z0-9]{8,64}$/.test(id)) return json({ error: "Not found" }, 404, origin, log);
        if (!env.VOICE_RELAY) return json({ error: "Voice relay is not configured" }, 503, origin, log);
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return json({ error: "WebSocket upgrade required" }, 426, origin, log);
        }
        if (!rateLimit(ip, "voice_upgrade")) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        return env.VOICE_RELAY.getByName(id).fetch(request);
      }

      // ── Gemini Live ephemeral token (legacy shim) ──
      // The Live API is a WebSocket, and a browser cannot set an Authorization
      // header on `new WebSocket()`. This route used to mint Google's token
      // here, which made it a second implementation of the same mint, with its
      // own copy of the model list and its own key column. It now goes through
      // the voice seam in the AI worker, which owns the catalog and the mint.
      //
      // Kept, unchanged in shape, so a client that still speaks Google's
      // protocol directly keeps working while the app moves to
      // /v1/ai/voice/session. Student-funded only, like it always was: a client
      // that never reports a duration must not spend the instance's money.
      if (request.method === "POST" && url.pathname === "/v1/account/gemini/live-token") {
        // Meter before the body: this route used to buffer an unbounded
        // JSON body first and only then ask the limiter.
        if (!rateLimit(`user:${session.user.id}`, "gemini:live") || !rateLimit(ip, "gemini:live:ip")) {
          return json({ error: "Too many voice sessions" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        let requestedModel = "";
        const liveBody = (await readBodyOrNull(request)) as { model?: unknown } | null;
        if (liveBody && typeof liveBody.model === "string") requestedModel = liveBody.model.trim();
        if (requestedModel && !isSupportedLiveModel(requestedModel)) {
          return json({ error: "Unsupported Live model" }, 400, origin, log);
        }
        const row = await env.DB.prepare("SELECT gemini_api_key FROM users WHERE id = ?").bind(session.user.id).first<any>();
        const decryptedKey = row?.gemini_api_key ? await decryptField(row.gemini_api_key, env.GEMINI_ENCRYPTION_KEY, "gemini-api-key") : null;
        if (!decryptedKey) return json({ error: "No Gemini API key saved" }, 400, origin, log);
        const aiSettings = readAiSettings(await readConfigForRequest<Record<string, unknown>>(env));
        const voiceSettings = aiSettings.voice ?? DEFAULT_VOICE;
        // The admin's voice switch and model bind the legacy shim too:
        // it used to mint any Live model with voice turned off.
        if (!voiceSettings.enabled) return json({ error: "Voice is turned off on this instance", code: "voice_off" }, 403, origin, log);
        // So do the student-key provider allowlist and the daily minutes
        // cap: the shim bypassed both, minting unlimited sessions on the
        // legacy key while the real route enforced them.
        if (!(aiSettings.studentKeyProviders ?? []).includes("google")) {
          return json({ error: "Student keys are not allowed for voice on this instance", code: "voice_student_key_off" }, 403, origin, log);
        }
        // The legacy column is a Gemini key and this shim has no other
        // key to spend: a non-Google configured voice model must refuse
        // here, before minutes are reserved, rather than present the
        // student's Gemini key to that provider.
        if (!voiceSettings.model.startsWith("google/")) {
          return json({ error: "Voice is not available for this account", code: "ai_off", canAddKey: true }, 403, origin, log);
        }
        const voiceMsCounter = `ai_voice_ms_own:${session.user.id}`;
        const voiceMsInstCounter = `ai_voice_ms_inst:${session.user.id}`;
        // Reserve-then-recheck, like chat: the old shape read the
        // minutes, reserved through the best-effort bump (which
        // swallowed D1 failures), and never re-read - so parallel
        // mints each passed the same pre-read and spent the day
        // several times over, and alternating with instance-funded
        // voice (whose minutes this route never read) spent it again.
        // Now the clamped ceiling lands through the strict bump, both
        // funding sides count, and a refusal only contention caused
        // retries with jitter. Refunded below when no token leaves.
        let sessionSeconds = 0;
        let reserveMs = 0;
        let reserved = false;
        for (let attempt = 0; attempt < 4 && !reserved; attempt += 1) {
          let usedMs: number;
          try {
            const [ownMs, instMs] = await readDailyCountersStrict(env, [voiceMsCounter, voiceMsInstCounter]);
            usedMs = ownMs + instMs;
          } catch {
            return json({ error: "Voice budget is temporarily unavailable", code: "ai_budget_unavailable", canAddKey: true }, 503, origin, log);
          }
          sessionSeconds = legacyVoiceSessionSeconds(
            usedMs, voiceSettings.minutesPerDayPerStudent, voiceSettings.maxSecondsPerSession,
          );
          if (!sessionSeconds) {
            return json({ error: "You have reached today's voice minutes", code: "ai_voice_minutes_reached" }, 429, origin, log);
          }
          reserveMs = sessionSeconds * 1000;
          try {
            await bumpDailyCountersStrict(env, [[voiceMsCounter, reserveMs]]);
          } catch {
            return json({ error: "Voice budget is temporarily unavailable", code: "ai_budget_unavailable", canAddKey: true }, 503, origin, log);
          }
          if (voiceSettings.minutesPerDayPerStudent === null) { reserved = true; break; }
          let totalMs: number;
          try {
            const [ownMs, instMs] = await readDailyCountersStrict(env, [voiceMsCounter, voiceMsInstCounter]);
            totalMs = ownMs + instMs;
          } catch {
            await bumpDailyCounters(env, [[voiceMsCounter, -reserveMs]]);
            return json({ error: "Voice budget is temporarily unavailable", code: "ai_budget_unavailable", canAddKey: true }, 503, origin, log);
          }
          if (totalMs <= voiceSettings.minutesPerDayPerStudent * 60_000) { reserved = true; break; }
          // Over the cap with this reservation in: another mint's
          // reservation is in there too. Refund and retry - it may
          // settle or refund below the cap; a settled overage refuses
          // on the next pass's clamp.
          await bumpDailyCounters(env, [[voiceMsCounter, -reserveMs]]);
          if (attempt === 3) {
            return json({ error: "You have reached today's voice minutes", code: "ai_voice_minutes_reached" }, 429, origin, log);
          }
          await new Promise((resolve) => setTimeout(resolve, 30 + Math.random() * 120 * (attempt + 1)));
        }
        if (!reserved) {
          return json({ error: "You have reached today's voice minutes", code: "ai_voice_minutes_reached" }, 429, origin, log);
        }
        const refundReserve = () => bumpDailyCounters(env, [[voiceMsCounter, -reserveMs]]);
        const minted = await callAiWorker(env, "/voice/session", {
          method: "POST",
          body: JSON.stringify({
            contract: 1,
            userId: session.user.id,
            funding: "student",
            feature: "voice",
            model: voiceSettings.model,
            maxSeconds: sessionSeconds,
            legacyKey: decryptedKey,
          }),
        });
        if (!minted) { await refundReserve(); return json({ error: "AI is not configured on this instance" }, 503, origin, log); }
        const plan = (await minted.json().catch(() => null)) as
          | { credential?: string; expiresAt?: string; message?: string }
          | null;
        if (!minted.ok || !plan?.credential) {
          await refundReserve();
          return json({ error: plan?.message ?? "Could not start a voice session" }, minted.status === 409 ? 409 : 502, origin, log);
        }
        // Deletion may have landed during the mint; the token must not
        // outlive the account. Missing intents table = pre-0022 instance.
        let deleting: unknown = null;
        try {
          deleting = await env.DB.prepare(
            "SELECT 1 AS ok FROM account_deletion_intents WHERE user_id = ?",
          ).bind(session.user.id).first();
        } catch (e) {
          if (!/no such table: account_deletion_intents/i.test(String((e as any)?.message ?? e))) {
            await refundReserve();
            return json({ error: "Voice budget is temporarily unavailable", code: "ai_budget_unavailable", canAddKey: true }, 503, origin, log);
          }
        }
        if (deleting) { await refundReserve(); return json({ error: "This account is being deleted", code: "account_deleting" }, 409, origin, log); }
        return json({ token: plan.credential, expiresAt: plan.expiresAt ?? null }, 200, origin, log);
      }

      // ── The student's own plan ──
      //
      // What a student is on, in the unit the admin sold it in, plus how much
      // of today's allowance is gone. Everything here is the same server-side
      // resolution the content gate and the AI budget use: the browser is told
      // an outcome, never asked to work one out. An instance that sells nothing
      // answers `{ plan: null }` without reading a single row, so the app has
      // something honest to render nothing from.
      // ── Announcements ──
      // GET /v1/announcements — this batch's, narrowed by the semester the reader
      // is in: batch-wide ones always, semester ones only for that semester.
      if (request.method === "GET" && url.pathname === "/v1/announcements") {
        const resolution = scope.ok && scope.kind === "scoped" ? scope.resolution : null;
        if (!resolution) return json({ error: "Authentication required" }, 401, origin, log);
        if (!rateLimitUser(session.user.id, "student_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        // Memoised per cohort+semester, bounded by the next scheduled
        // publish/expire instant so the window semantics stay exact
        // (see readAnnouncementsMemoised).
        const announcements = await readAnnouncementsMemoised({
          db: env.DB,
          cohortId: resolution.cohortId,
          semesterId: resolution.semesterId,
          nowMs: now(),
        });
        return json({ announcements }, 200, origin, log);
      }

      // POST /v1/admin/announcements — the author's scope decides where it lands.
      // Registered outside the admin namespace, so it sets the cohort
      // echo itself: an authoring write that landed in a batch must
      // say so, exactly as the namespace routes do.
      if (request.method === "POST" && url.pathname === "/v1/admin/announcements") {
        const announce = (response: Response): Response => {
          response.headers.set(COHORT_ECHO_HEADER, cohortEchoFor(url.pathname, url, env, request.method));
          const semesterEcho = semesterEchoFor(env); if (semesterEcho) response.headers.set(SEMESTER_ECHO_HEADER, semesterEcho);
          return response;
        };
        const session = await requireUser(request, env, ctx);
        if (!session) return announce(json({ error: "Authentication required" }, 401, origin, log));
        if (!rateLimitUser(session.user.id, "announcements_user")) return announce(json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 }));
        const resolution = scope.ok && scope.kind === "scoped" ? scope.resolution : null;
        if (!resolution) return announce(json({ error: "Authentication required" }, 401, origin, log));
        const parsed = parseAnnouncementInput(await readJson(request).catch(bodyFallback(null)));
        if (!parsed.ok) return announce(json({ error: parsed.code, code: parsed.code }, 400, origin, log));
        const actorRows = await loadAccountScope(env, session.user.id, session.sessionId, { request, known: { semesterId: session.user.semester_id ? session.user.semester_id : null, emailVerified: session.user.email_verified_at != null, activeCohortId: session.activeCohortId ?? null, activeSemesterId: session.activeSemesterId ?? null } });
        const actorScope = staffScope({ kind: "account", userId: session.user.id, memberships: actorRows.memberships, grants: actorRows.grants, emailVerified: actorRows.emailVerified });
        // Placement follows the workspace, not the author's own
        // semester pointer: a named semester posts into that slice,
        // a semester-bound author into their grant's slice, and a
        // whole-batch/global author naming only the batch posts
        // batch-wide — never into whichever semester they happen to
        // be enrolled/active in.
        const placementSemester = resolution.workspaceSemesterNamed || !actorScope.covers(resolution.cohortId, null)
          ? resolution.semesterId
          : null;
        const placement = planAnnouncementPlacement({
          scopeCohort: resolution.cohortId,
          scopeSemester: placementSemester,
          mayPost: actorScope.covers(resolution.cohortId, placementSemester),
        });
        if (!placement.ok) return announce(json({ error: "You cannot post in this batch", code: placement.code }, 403, origin, log));
        const item = parsed.item;
        const id = crypto.randomUUID();
        const at = now();
        await env.DB.prepare(
          `INSERT INTO announcements (id, cohort_id, semester_id, title, body_md, level, status, pinned, publish_at, expires_at, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          id, placement.cohortId, placement.semesterId, item.title, item.bodyMd, item.level,
          item.publish ? "published" : "draft", item.pinned ? 1 : 0, item.publishAt, item.expiresAt,
          session.user.id, at, at,
        ).run();
        clearAnnouncementsRouteMemo(placement.cohortId);
        // Published announcements also push (Eyad, 2026-12-30), scoped
        // to the same cohort/semester slice the placement decided; a
        // scheduled one queues at its publish instant. Drafts never do.
        if (item.publish) {
          await queueAnnouncementPush(env, {
            id, title: item.title, body: item.bodyMd,
            cohortId: placement.cohortId, semesterId: placement.semesterId,
            publishAt: item.publishAt, expiresAt: item.expiresAt,
          }).catch(() => {});
        }
        return announce(json({ ok: true, id, cohort: placement.cohortId, semester: placement.semesterId, status: item.publish ? "published" : "draft" }, 201, origin, log));
      }

      // ── apkg exports ──
      // POST /v1/exports — queue an export of this reader's own cards. The row
      // carries the scope it was built in; the file is the owner's to download.
      if (request.method === "POST" && url.pathname === "/v1/exports") {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        // Each queued export is a build job and an R2 object; meter it per
        // user before any row is written.
        if (!rateLimitUser(session.user.id, "exports_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const resolution = scope.ok && scope.kind === "scoped" ? scope.resolution : null;
        if (!resolution) return json({ error: "Authentication required" }, 401, origin, log);
        const parsed = parseExportRequest(await readJson(request).catch(bodyFallback(null)));
        if (!parsed.ok) return json({ error: parsed.code, code: parsed.code }, 400, origin, log);
        // Bound the queue this route feeds: each row is a build job and an
        // R2 object. An identical pending export is the same job asked
        // twice: answer with the row that already exists instead of
        // queueing a twin.
        const readPending = () => env.DB.prepare(
          "SELECT id, scope, scope_ref, include_media, cohort_id, semester_id, status FROM apkg_exports WHERE user_id = ? AND status IN ('queued', 'building') ORDER BY created_at ASC LIMIT 6",
        ).bind(session.user.id).all<{ id: string; scope: string; scope_ref: string | null; include_media: number | null; cohort_id: string; semester_id: string | null; status: string }>();
        const pendingRows = (await readPending()).results ?? [];
        const twin = findExportTwin(pendingRows, parsed.request, resolution.cohortId, resolution.semesterId);
        if (twin) return json({ ok: true, id: twin.id, status: twin.status, scope: parsed.request.scope, scopeRef: parsed.request.scopeRef, deduplicated: true }, 202, origin, log);
        if (pendingRows.length >= MAX_QUEUED_APKG_EXPORTS_PER_USER) return json({ error: "Too many exports already queued", code: "export_queue_full" }, 429, origin, log);
        // Ready files are held storage, not finished business: they count
        // toward the per-user total until they expire, or the queue cap
        // could be walked around five ready files at a time.
        const held = await env.DB.prepare(
          `SELECT COUNT(*) AS n FROM apkg_exports
            WHERE user_id = ? AND (status IN ('queued', 'building')
               OR (status = 'ready' AND (expires_at IS NULL OR expires_at > ?)))`,
        ).bind(session.user.id, now()).first<{ n: number }>();
        if (Number(held?.n ?? 0) >= MAX_APKG_EXPORTS_PER_USER) {
          return json({ error: "Too many exports already held; download or let one expire first", code: "export_queue_full" }, 429, origin, log);
        }
        const id = crypto.randomUUID();
        const at = now();
        // The read above cannot hold either bound: concurrent identical
        // requests (a double-tap, the client retrying a slow POST) all read
        // "no twin, queue has room" and each queued its own build, and
        // concurrent distinct ones walked past the cap the same way. The
        // twin test and the cap are therefore re-decided inside the one
        // statement that writes — the twin predicate mirrors findExportTwin
        // exactly, NULLs included — and a refused insert re-reads the queue
        // to answer with whichever bound now stands.
        const inserted = await env.DB.prepare(
          `INSERT INTO apkg_exports (id, user_id, cohort_id, semester_id, scope, scope_ref, status, created_at, include_media)
           SELECT ?, ?, ?, ?, ?, ?, 'queued', ?, ?
            WHERE (SELECT COUNT(*) FROM apkg_exports WHERE user_id = ? AND status IN ('queued', 'building')) < ${MAX_QUEUED_APKG_EXPORTS_PER_USER}
              AND (SELECT COUNT(*) FROM apkg_exports
                    WHERE user_id = ? AND (status IN ('queued', 'building')
                       OR (status = 'ready' AND (expires_at IS NULL OR expires_at > ?)))) < ${MAX_APKG_EXPORTS_PER_USER}
              AND NOT EXISTS (
                SELECT 1 FROM apkg_exports
                 WHERE user_id = ? AND status IN ('queued', 'building')
                   AND scope = ? AND scope_ref IS ? AND cohort_id = ? AND semester_id IS ?
                   AND (include_media IS NULL OR include_media <> 0) = ?
              )
           RETURNING id`,
        ).bind(
          id, session.user.id, resolution.cohortId, resolution.semesterId, parsed.request.scope, parsed.request.scopeRef, at, parsed.request.includeMedia ? 1 : 0,
          session.user.id,
          session.user.id, at,
          session.user.id, parsed.request.scope, parsed.request.scopeRef, resolution.cohortId, resolution.semesterId, parsed.request.includeMedia ? 1 : 0,
        ).first<{ id: string }>();
        if (!inserted) {
          const racedRows = (await readPending()).results ?? [];
          const racedTwin = findExportTwin(racedRows, parsed.request, resolution.cohortId, resolution.semesterId);
          if (racedTwin) return json({ ok: true, id: racedTwin.id, status: racedTwin.status, scope: parsed.request.scope, scopeRef: parsed.request.scopeRef, deduplicated: true }, 202, origin, log);
          return json({ error: "Too many exports already queued", code: "export_queue_full" }, 429, origin, log);
        }
        // Build promptly after the response; the hourly cron claims whatever
        // this attempt could not finish, so a dropped waitUntil is a delay,
        // never a lost export.
        ctx.waitUntil(buildApkgExport(rawEnv, id).catch((error) => console.error("apkg export build failed", id, error)));
        return json({ ok: true, id, status: "queued", scope: parsed.request.scope, scopeRef: parsed.request.scopeRef }, 202, origin, log);
      }

      // GET /v1/exports/<id> — status for the owner, in every state, so a
      // client can poll queued → building → ready/failed honestly.
      // GET /v1/exports/<id>/download — the built file itself, owner-only,
      // with entitlement re-checked against the packs it was built from.
      if (request.method === "GET" && url.pathname.startsWith("/v1/exports/")) {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        if (!rateLimitUser(session.user.id, "exports_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const rest = url.pathname.slice("/v1/exports/".length);
        const download = rest.endsWith("/download");
        const id = download ? rest.slice(0, -"/download".length) : rest;
        if (!id || id.includes("/")) return json({ error: "Not found" }, 404, origin, log);
        const row = await env.DB.prepare("SELECT * FROM apkg_exports WHERE id = ?").bind(id).first<ApkgExportRow>();
        // `export_unknown` covers "not yours" on purpose: a student should not
        // be able to probe for other students' export ids.
        if (!row || row.user_id !== session.user.id) {
          return json({ error: "export_unknown", code: "export_unknown" }, 404, origin, log);
        }
        if (!download) {
          const expired = row.status === "expired" || (row.expires_at !== null && row.expires_at <= now());
          return json({
            ok: true,
            status: expired && row.status === "ready" ? "expired" : row.status,
            scope: row.scope, scopeRef: row.scope_ref,
            bytes: row.bytes, cards: row.card_count, media: row.media_count,
            error: row.error, expiresAt: row.expires_at,
            download: row.status === "ready" && !expired ? `/v1/exports/${row.id}/download` : null,
          }, 200, origin, log);
        }
        const access = exportAccess({
          row: { userId: row.user_id, status: row.status, r2Key: row.r2_key, expiresAt: row.expires_at },
          callerUserId: session.user.id,
          nowMs: now(),
        });
        if (!access.ok) {
          const status = access.code === "export_unknown" ? 404 : access.code === "export_expired" ? 410 : 409;
          return json({ error: access.code, code: access.code }, status, origin, log);
        }
        // A grant revoked after the build must not keep serving paid cards
        // until the seven-day expiry runs out.
        const blocked = await blockedSourcePacks(rawEnv, row);
        if (blocked.length) {
          return json({ error: "This export includes a pack you no longer have access to", code: "export_entitlement_revoked" }, 403, origin, log);
        }
        const scoped = withScope(rawEnv, { cohortId: row.cohort_id, semesterId: row.semester_id });
        const object = scoped.CONTENT && row.r2_key ? await scoped.CONTENT.get(row.r2_key) : null;
        if (!object) return json({ error: "export_file_missing", code: "export_file_missing" }, 410, origin, log);
        return new Response(object.body, {
          headers: {
            ...cors(origin),
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename="osler-${row.scope}.apkg"`,
            "cache-control": "private, no-store",
            ...(row.bytes ? { "content-length": String(row.bytes) } : {}),
          },
        });
      }

      // ── Attempt ingest, and the percentile it feeds ──
      // POST /v1/attempts — one finished session: its items, the pack score, the
      // histogram bucket and the per-question counters, all stamped with the
      // scope the student is studying in.
      if (request.method === "POST" && url.pathname === "/v1/attempts") {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        // Ingest writes a row per item plus derived counters. Meter the burst
        // per user and the day against the plan's ingest budget, before the
        // body is read: this route previously carried no meter at all, so one
        // account could spend the instance's whole D1 write day here.
        if (!rateLimitUser(session.user.id, "attempts_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        if (!(await dailyWriteCountOk(env, "ingest", planLimits().ingestDailyWriteCap))) return json({ error: "Daily ingest limit reached", code: "ingest_daily_cap" }, 429, origin, log);
        // Answering happens IN a semester: the attempt, the score and the
        // histogram are all keyed by it, and `semester_id` is NOT NULL on every
        // one of those tables. A batch-level scope has nowhere to put the row,
        // so it is refused with a code rather than guessed at.
        const resolution = scope.ok && scope.kind === "scoped" ? scope.resolution : null;
        const scopeSemester = resolution?.semesterId ?? null;
        if (!resolution || !scopeSemester) return json({ error: "Pick a semester before answering", code: "semester_required" }, 409, origin, log);
        const body = await readJson(request).catch(bodyFallback(null));
        const rawItems = Array.isArray(body?.items) ? body.items : null;
        // Practice sessions only. Official exams are graded server-side in
        // the exams DB and no client reports them here, so a batch claiming
        // source="exam" is a fabricated official attempt with a
        // client-typed percent/correctness; it refuses like any other
        // invalid source (applyAttemptBatch holds the same line).
        const source = body?.source === "session" ? "session" : null;
        const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
        const packUid = typeof body?.packUid === "string" ? body.packUid : "";
        if (!rawItems || !source || !sessionId || !packUid) return json({ error: "Invalid session", code: "invalid_body" }, 400, origin, log);
        if (rawItems.length > ATTEMPT_BATCH_MAX) return json({ error: `At most ${ATTEMPT_BATCH_MAX} items per request`, code: "batch_too_large" }, 413, origin, log);
        // Same paid verdict as the qbank-stats doors: an unentitled student
        // must not move a paid pack's counters (or mint a score that unlocks
        // its percentile below) for a pack they cannot open.
        const attemptsRefusal = await packUidRefusal(packUid);
        if (attemptsRefusal) return attemptsRefusal;
        // A present percent must mean what it says: percent was clamped in
        // applyAttemptBatch (150 stored as a perfect 100 in the score and
        // histogram, -5 as 0), answering ok. Absent/null is the one
        // "not reported" spelling. An examId names an official exam this
        // door never accepts (see source above), so a present one refuses
        // rather than being stored as a fabricated linkage.
        if (body?.percent !== undefined && body?.percent !== null && (!Number.isFinite(body.percent) || body.percent < 0 || body.percent > 100)) {
          return json({ error: "percent must be a number between 0 and 100", code: "invalid_percent" }, 400, origin, log);
        }
        if (body?.examId !== undefined && body?.examId !== null) {
          return json({ error: "examId is not accepted on practice-session ingest", code: "invalid_exam_id" }, 400, origin, log);
        }
        const items: AttemptItemInput[] = [];
        const refused: { itemId: string; code: string }[] = [];
        for (const raw of rawItems) {
          const one = parseAttemptItem(raw);
          if (one.ok) items.push({ ...one.item, sessionId, packUid, source });
          else refused.push({ itemId: typeof raw?.itemId === "string" ? raw.itemId : "", code: one.code });
        }
        const applied = await applyAttemptBatch({
          db: env.DB,
          userId: session.user.id,
          cohortId: resolution.cohortId,
          semesterId: scopeSemester,
          source,
          sessionId,
          packUid,
          examId: typeof body?.examId === "string" ? body.examId : null,
          percent: Number.isFinite(body?.percent) ? body.percent : null,
          items,
          nowMs: now(),
        });
        if (applied.inserted > 0) await bumpDailyCounter(env, "ingest", applied.inserted);
        return json({ ok: true, ...applied, refused: [...refused, ...applied.refused] }, 200, origin, log);
      }

      // GET /v1/stats/percentile?pack=<uid> — the number that replaces the
      // fabricated one. The peer set is this batch, this semester and this pack;
      // under MIN_PEER_SET students there is no number, and the response says so
      // instead of rendering something that looks like a statistic.
      if (request.method === "GET" && url.pathname === "/v1/stats/percentile") {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        if (!rateLimitUser(session.user.id, "student_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const resolution = scope.ok && scope.kind === "scoped" ? scope.resolution : null;
        const cohortId = resolution?.cohortId ?? null;
        const semesterId = resolution?.semesterId ?? null;
        const packUid = url.searchParams.get("pack") ?? "";
        if (!cohortId || !semesterId) return json({ error: "Pick a semester first", code: "semester_required" }, 409, origin, log);
        if (!packUid) return json({ error: "pack is required", code: "invalid_body" }, 400, origin, log);
        // The peer histogram is the paid pack's contents in miniature, the
        // same reason the qbank-stats read asks this verdict.
        const percentileRefusal = await packUidRefusal(packUid);
        if (percentileRefusal) return percentileRefusal;
        const own = await env.DB.prepare(
          "SELECT last_percent FROM pack_scores WHERE user_id = ? AND cohort_id = ? AND semester_id = ? AND pack_uid = ?",
        ).bind(session.user.id, cohortId, semesterId, packUid).first<{ last_percent: number | null }>();
        if (!own || own.last_percent === null || own.last_percent === undefined) {
          return json({ percentile: null, peers: 0, reason: "no_score" }, 200, origin, log);
        }
        // Peer histogram through the 60s memo (attempts.ts): identical
        // for the whole cohort/semester, while `own` above stays fresh.
        const buckets = await readScoreBuckets(env.DB, cohortId, semesterId, packUid);
        const peers = buckets.reduce((sum: number, n: number) => sum + n, 0);
        const percentile = percentileFor({ percent: Number(own.last_percent), buckets, peers });
        return json({ percentile, peers, ...(percentile === null ? { reason: peers < MIN_PEER_SET ? "peer_set_too_small" : "histogram_mismatch" } : {}) }, 200, origin, log);
      }

      // ── Review outbox ──
      // POST /v1/reviews — a device that reviewed offline sends the batch.
      //
      // Three answers per review, and they are different on purpose: a duplicate
      // is success-shaped so the outbox clears it, a refusal is permanent so it
      // stops retrying, and a stale review is recorded in the history without
      // rewinding the card. The scope is the CARD's, never the reader's current
      // one: a student in semester 8 reviewing a semester-7 card records it
      // against 7, which is what makes last term's statistics correct.
      if (request.method === "POST" && url.pathname === "/v1/reviews") {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        // Same ingest meter as /v1/attempts: one row per accepted review plus
        // the card update, previously unmetered.
        if (!rateLimitUser(session.user.id, "reviews_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        if (!(await dailyWriteCountOk(env, "ingest", planLimits().ingestDailyWriteCap))) return json({ error: "Daily ingest limit reached", code: "ingest_daily_cap" }, 429, origin, log);
        const body = await readJson(request).catch(bodyFallback(null));
        if (!Array.isArray(body?.reviews)) return json({ error: "reviews must be an array", code: "invalid_body" }, 400, origin, log);
        if (body.reviews.length > REVIEW_BATCH_MAX) {
          return json({ error: `At most ${REVIEW_BATCH_MAX} reviews per request`, code: "batch_too_large" }, 413, origin, log);
        }
        const parsed: ReviewRequestItem[] = [];
        const refused: { cardId: string; code: string }[] = [];
        for (const raw of body.reviews) {
          const one = parseReviewItem(raw);
          if (one.ok) parsed.push(one.item);
          else refused.push({ cardId: typeof raw?.cardId === "string" ? raw.cardId : "", code: one.code });
        }
        // The cohorts this reader may see. A card from another batch is refused
        // rather than stored: it would be a row the reader's own lists could
        // never show them again.
        const reviewResolution = scope.ok && scope.kind === "scoped" ? scope.resolution : null;
        const readableCohorts = reviewResolution?.readableCohorts ?? [];
        const applied = await applyReviewBatch({
          db: env.DB,
          userId: session.user.id,
          readableCohorts,
          reviews: parsed,
          nowMs: now(),
        });
        if (applied.accepted > 0) await bumpDailyCounter(env, "ingest", applied.accepted);
        return json({
          ok: true,
          accepted: applied.accepted,
          duplicates: applied.duplicates,
          stale: applied.stale,
          refused: [...refused, ...applied.refused],
        }, 200, origin, log);
      }

      // ── The two pointers the seam reads ──
      // PUT /v1/me/cohort — which batch this session is working in.
      // PUT /v1/me/semester — which semester this student is studying in (and,
      // for staff, moving a student inside a batch they cover).
      //
      // Neither is a permission: the session's batch has to be one of the
      // reader's live memberships, and the semester has to belong to a batch
      // they are in. The decision is `planCohortSwitch` / `planSemesterSet`,
      // pure functions, so the rule is testable without a database; the schema's
      // triggers refuse the same two things a second time, which makes a plan
      // that disagrees with the rule a loud failure instead of a quiet write.
      // GET /v1/me/cohorts — the memberships an admin checked for this
      // student, primary first, and which one this session is acting in.
      // This is what the student's cohort switcher renders; it grants
      // nothing by itself (the seam re-checks membership on every
      // request, and PUT below only moves the pointer among these rows).
      //
      // Each membership also carries its `semesters`: the choices inside
      // that cohort for the one cohort→semester menu — `open` ones the
      // seam already lets them read, `requestable` ones they may ask
      // for (with their latest request's status), home flagged. The
      // top level names the active cohort+semester (what this session
      // is reading) and the home cohort+semester (where enrolment put
      // them; approval never moves it). All additive: the membership
      // rows keep every field they had.
      if (request.method === "GET" && url.pathname === "/v1/me/cohorts") {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        if (!rateLimitUser(session.user.id, "student_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const memberships = await readUserMemberships(env.DB, session.user.id);
        const active = session.activeCohortId && memberships.some((m) => m.cohortId === session.activeCohortId)
          ? session.activeCohortId
          : memberships.find((m) => m.isPrimary)?.cohortId ?? memberships[0]?.cohortId ?? null;
        const homeSemesterId = session.user.semester_id ? session.user.semester_id : null;
        const choices = await readMySemesterChoices(env.DB, {
          userId: session.user.id,
          memberships,
          homeSemesterId,
        });
        const primary = memberships.find((m) => m.isPrimary) ?? memberships[0] ?? null;
        const activeMembership = memberships.find((m) => m.cohortId === active) ?? null;
        // The semester this request resolved to, when it resolved inside
        // the active cohort (a `/c/<cohort>/s/<semester>/` read); else
        // the active membership's own pointer, then the home pointer
        // when it belongs to the active cohort.
        const sessionSemesterId = session.activeSemesterId ?? null;
        const sessionSemesterOpen = sessionSemesterId !== null &&
          (choices.get(active ?? "") ?? []).some((c: any) => c.id === sessionSemesterId && c.access === "open");
        const activeSemesterId =
          scope.ok && scope.kind === "scoped" && scope.cohortId === active && scope.semesterId
            ? scope.semesterId
            : sessionSemesterOpen
              ? sessionSemesterId
              : activeMembership?.semesterId ??
                (activeMembership?.isPrimary ? homeSemesterId : null);
        return json({
          memberships: memberships.map((m) => ({ ...m, semesters: choices.get(m.cohortId) ?? [] })),
          activeCohortId: active,
          activeSemesterId,
          homeCohortId: primary?.cohortId ?? null,
          homeSemesterId: primary?.semesterId ?? homeSemesterId,
        }, 200, origin, log);
      }

      // POST /v1/me/semester-request — ask staff to open a semester of a
      // cohort this student already belongs to. The ask grants nothing;
      // approval (Access panel) writes the history row that opens the
      // content, without moving the student's home cohort/semester.
      // Idempotent while pending, so a double press or a retry answers
      // with the standing request instead of queueing a second one.
      if (request.method === "POST" && url.pathname === "/v1/me/semester-request") {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        // A queue a human works through: the same deliberate
        // self-service budget as the cohort/semester pointer writes.
        if (!rateLimitUser(session.user.id, "account:mutation")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const body = await readJson(request).catch(bodyFallback(null));
        const cohortId = normalizeCohortId(body?.cohortId);
        if (!cohortId) return json({ error: "Invalid batch", code: "cohort_unknown" }, 400, origin, log);
        const semesterId = normalizeSemesterId(body?.semesterId);
        if (!semesterId) return json({ error: "Invalid semester", code: "semester_unknown" }, 400, origin, log);
        const result = await createSemesterRequest(env.DB, {
          userId: session.user.id,
          cohortId,
          semesterId,
          homeSemesterId: session.user.semester_id ? session.user.semester_id : null,
          nowMs: now(),
          newId: () => id(),
        });
        switch (result.kind) {
          case "created":
            adminPush(ctx, env, "semesterRequest", {
              cohortId, semesterId, subjectUserId: session.user.id, excludeUserId: session.user.id,
              detail: `${String(session.user.display_name || session.user.username || "")} · ${cohortId}`,
              navigate: "/admin/access/",
            });
            return json({ ok: true, status: "pending", requestId: result.requestId, cohortId, semesterId, createdAt: result.createdAt }, 201, origin, log);
          case "already_pending":
            return json({ ok: true, status: "pending", requestId: result.requestId, cohortId, semesterId, createdAt: result.createdAt, alreadyPending: true }, 200, origin, log);
          case "already_open":
            return json({ ok: true, status: "open", cohortId, semesterId, alreadyOpen: true }, 200, origin, log);
          case "not_a_member":
            return json({ error: "You are not a member of that batch", code: "not_a_member" }, 403, origin, log);
          case "cohort_archived":
            return json({ error: "That batch is archived", code: "cohort_archived" }, 403, origin, log);
          case "semester_unknown":
            return json({ error: "No such semester in that batch", code: "semester_unknown" }, 404, origin, log);
          case "too_many_pending":
            return json({ error: "Too many pending semester requests", code: "too_many_pending_requests" }, 429, origin, log);
        }
      }

      if (request.method === "PUT" && url.pathname === "/v1/me/cohort") {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        // A write plus a full account-scope load, previously unmetered:
        // it spends the same account-mutation budget as the other
        // deliberate self-service changes.
        if (!rateLimitUser(session.user.id, "account:mutation")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const body = await readJson(request).catch(bodyFallback(null));
        const requested = normalizeCohortId(body?.cohort);
        if (!requested) return json({ error: "Invalid batch", code: "cohort_unknown" }, 400, origin, log);
        // The semester half of the switch. Absent = keep the enrolled
        // semester of the target cohort; null = batch-wide; a named one
        // must already be open to this student (planActiveSemesterSwitch).
        // A present-but-malformed name refuses rather than widening to
        // batch-wide, the same rule every scope selector follows.
        const semesterNamed = body && typeof body === "object" && "semesterId" in body;
        const requestedSemester = semesterNamed && body.semesterId !== null
          ? normalizeSemesterId(body.semesterId)
          : null;
        if (semesterNamed && body.semesterId !== null && !requestedSemester) {
          return json({ error: "Invalid semester", code: "semester_unknown" }, 400, origin, log);
        }
        const rows = await loadAccountScope(env, session.user.id, session.sessionId, { request, known: { semesterId: session.user.semester_id ? session.user.semester_id : null, emailVerified: session.user.email_verified_at != null, activeCohortId: session.activeCohortId ?? null, activeSemesterId: session.activeSemesterId ?? null } });
        const plan = planCohortSwitch({ memberships: rows.memberships, requested });
        if (!plan.ok) {
          // `single_membership` is the ordinary answer for a student checked
          // into one cohort: there is no switch to make, so a client should
          // not offer one. The route says which case it is rather than a
          // bare refusal, because a control that always refuses is worse than no
          // control at all.
          const message = plan.code === "single_membership"
            ? "You belong to one cohort; an admin adds cohorts for you"
            : "You are not a member of that batch";
          return json({ error: message, code: plan.code }, 403, origin, log);
        }
        const membership = rows.memberships.find((m) => m.cohortId === plan.cohortId);
        const homeSemesterId = session.user.semester_id ? session.user.semester_id : null;
        const semesterPlan = planActiveSemesterSwitch({
          cohortId: plan.cohortId,
          semesterId: semesterNamed ? requestedSemester : membership?.semesterId ?? null,
          membershipSemesterId: membership?.semesterId ?? null,
          homeSemesterId: rows.semesterCohorts[homeSemesterId ?? ""] === plan.cohortId || membership?.isPrimary ? homeSemesterId : null,
          semesterHistory: rows.semesterHistory,
          semesterCohorts: rows.semesterCohorts,
        });
        if (!semesterPlan.ok) {
          return json({ error: "That semester is not open to you in that batch", code: semesterPlan.code }, 403, origin, log);
        }
        // Both pointers move in one statement, so no request can resolve
        // the new cohort with the old cohort's semester. The trigger
        // refuses a batch that is not a live membership, so a write that
        // reports no change means the membership vanished between the
        // read and the write. Report that instead of claiming success.
        // A pre-0070 database has no semester column: the cohort pointer
        // still moves and the scoped URL carries the semester, as before.
        let applied: { meta?: { changes?: number } };
        try {
          applied = await env.DB.prepare(
            "UPDATE sessions SET active_cohort_id = ?, active_semester_id = ? WHERE id = ? AND revoked_at IS NULL AND (active_cohort_id <> ? OR active_semester_id IS NOT ?)",
          ).bind(plan.cohortId, semesterPlan.semesterId, session.sessionId, plan.cohortId, semesterPlan.semesterId).run();
        } catch (error) {
          if (!/no such column: active_semester_id/i.test(error instanceof Error ? error.message : String(error))) throw error;
          applied = await env.DB.prepare(
            "UPDATE sessions SET active_cohort_id = ? WHERE id = ? AND revoked_at IS NULL AND active_cohort_id <> ?",
          ).bind(plan.cohortId, session.sessionId, plan.cohortId).run();
        }
        if ((applied.meta?.changes ?? 0) < 1) {
          const current = await env.DB.prepare("SELECT active_cohort_id FROM sessions WHERE id = ?").bind(session.sessionId).first<{ active_cohort_id: string }>();
          if (current?.active_cohort_id !== plan.cohortId) return json({ error: "You are not a member of that batch", code: "not_a_member" }, 403, origin, log);
        }
        return json({ ok: true, cohort: plan.cohortId, semesterId: semesterPlan.semesterId }, 200, origin, log);
      }

      if (request.method === "PUT" && url.pathname === "/v1/me/semester") {
        const session = await requireUser(request, env, ctx);
        if (!session) return json({ error: "Authentication required" }, 401, origin, log);
        if (!rateLimitUser(session.user.id, "account:mutation")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const body = await readJson(request).catch(bodyFallback(null));
        const targetUserId = typeof body?.user === "string" && body.user ? body.user : null;
        if (!targetUserId) return json({ error: "Name the student to move", code: "user_required" }, 400, origin, log);
        const requested = normalizeSemesterId(body?.semester);
        if (!requested) return json({ error: "Invalid semester", code: "semester_unknown" }, 400, origin, log);
        const rows = await loadAccountScope(env, session.user.id, session.sessionId, { request, known: { semesterId: session.user.semester_id ? session.user.semester_id : null, emailVerified: session.user.email_verified_at != null, activeCohortId: session.activeCohortId ?? null, activeSemesterId: session.activeSemesterId ?? null } });
        const actorScope = staffScope({ kind: "account", userId: session.user.id, memberships: rows.memberships, grants: rows.grants, emailVerified: rows.emailVerified });
        const holdsPeople = actorScope.global || actorScope.batches.some((c) => actorScope.holds("batch_admin", c));
        // Nobody moves their own semester: the invite sets it at enrolment and
        // staff move it after. A student who could move their own pointer could
        // open next semester's material before the college publishes it for
        // their group, and access should not depend on publication timing when
        // the enrolment record already knows the answer.
        const semesterRow = await env.DB.prepare("SELECT id, cohort_id, status FROM semesters WHERE id = ?")
          .bind(requested).first<{ id: string; cohort_id: string; status: string }>();
        const targetRows = await loadAccountScope(env, targetUserId, null, { request });
        const plan = planSemesterSet({
          target: { memberships: targetRows.memberships },
          semester: semesterRow ? { id: semesterRow.id, cohortId: semesterRow.cohort_id, status: semesterRow.status } : null,
          actorHoldsPeople: holdsPeople,
          // A role that HOLDS PEOPLE, not merely one that covers the batch:
          // content_admin manages content and must not move a student.
          mayMoveStudents: (cohortId) => actorScope.holds("batch_admin", cohortId) || actorScope.holds("instance_admin", cohortId),
        });
        if (!plan.ok) {
          const status = plan.code === "semester_unknown" ? 404 : plan.code === "staff_only" ? 403 : 403;
          const message = plan.code === "semester_unknown" ? "No such semester"
            : plan.code === "semester_not_yours" ? "That student is not in that batch"
            : plan.code === "staff_only" ? "An admin moves a student's semester"
            : "You do not hold that batch";
          return json({ error: message, code: plan.code }, status, origin, log);
        }
        // The per-membership pointer is what the seam reads first, and
        // the global pointer belongs to the primary cohort: both rules
        // live in setStudentSemester so this route cannot drift from
        // the checklist writer again.
        await setStudentSemester(env.DB, {
          userId: targetUserId,
          cohortId: plan.cohortId,
          semesterId: plan.semesterId,
          nowMs: now(),
        });
        return json({ ok: true, user: targetUserId, semester: plan.semesterId, cohort: plan.cohortId }, 200, origin, log);
      }

      if (request.method === "GET" && url.pathname === "/v1/me/plan") {
        if (!rateLimitUser(session.user.id, "student_read_user")) return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        const billing = billingSettings();
        // Paid packs without plans still resolve: a student who bought a
        // pack outright on an instance that sells no plan owns it, and
        // this card must not claim otherwise.
        if (!billingEnabled(billing)) return json({ plan: null, ai: null, storage: null, packs: [] }, 200, origin, log);
        const rows = await readEntitlementsForUser(env.DB, session.user.id, env.COHORT ?? session.activeCohortId ?? session.user.cohort_id ?? null, env.SEMESTER ?? null);
        const access = resolveAccess(rows, billing, Date.now());
        // Derived from the same ResolvedAccess the content routes enforce, so
        // the card cannot claim the student owns nothing while the pack they
        // bought still opens. A lapsed plan no longer blanks the whole answer:
        // the free tier and any owned pack are still real.
        const view = planViewFor(access, MAX_USER_STORAGE_BYTES);
        // Instance-funded tokens only: a student's own provider key is their
        // bill, is never counted against the plan, and must not make the card
        // claim they used an allowance they did not touch.
        const tokensUsedToday = await readDailyCounter(env, `ai_tokens_inst:${session.user.id}`);
        const { usedBytes } = await getSyncHead(env, session.user);
        const windows = capWindows(new Date());
        return json(
          {
            plan: view.plan,
            ai: view.ai
              ? {
                  ...view.ai,
                  answersUsedToday: Math.min(view.ai.answersPerDay, Math.floor(tokensUsedToday / TOKENS_PER_ANSWER)),
                  tokensUsedToday,
                  resetsAt: windows.dayResetsAt,
                }
              : null,
            storage: view.storage ? { usedBytes, limitBytes: view.storage.limitBytes } : null,
            packs: view.packs,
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
        if (!(await allowWithAppeal(env, session.user.id, "sync_user", { user: true })) || !(await allowWithAppeal(env, ip, "sync_ip"))) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        const limitBytes = await userStorageLimit(env, session.user);
        const syncShard = userSyncShard(session.user);
        // head/kinds name the pull's shape: head=garbage used to pay
        // the full pull, kinds= widened to every kind, and an unknown
        // kind answered an empty document set as if nothing was stored.
        const headParam = url.searchParams.get("head");
        if (headParam !== null && headParam !== "true" && headParam !== "1" && headParam !== "false" && headParam !== "0") {
          return json({ error: "head must be true or false" }, 400, origin, log);
        }
        const requestedKinds = parseRequestedSyncKinds(url.searchParams.get("kinds"));
        if (requestedKinds === null) return json({ error: "kinds must name known sync kinds" }, 400, origin, log);
        const isHead = headParam === "true" || headParam === "1";
        if (isHead) {
          const { timestamps, counts, usedBytes } = await getSyncHead(env, session.user);
          return json({ timestamps, counts, quota: { usedBytes, limitBytes } }, 200, origin, log);
        }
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
        if (!(await allowWithAppeal(env, session.user.id, "sync_user", { user: true })) || !(await allowWithAppeal(env, ip, "sync_ip"))) {
          return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
        }
        // Per-kind OCC: the x-sync-since-<kind> value wins; kinds without one
        // fall back to the legacy blanket If-Unmodified-Since header. Kinds
        // with neither push unconditionally (same as absent headers). A
        // present token that cannot be read refuses — Number() + a NaN
        // filter used to drop it and push unconditionally, removing the
        // very guard the caller asked for — and it refuses before the
        // body is read, so a bad token never pays for decompression.
        const parsedSince = parseSyncSinceHeaders(request.headers);
        if (!parsedSince.ok) return json({ error: parsedSince.error }, 400, origin, log);
        let body: any;
        try {
          body = await readJsonBody(request, MAX_GZIP_BODY_BYTES);
        } catch (error: any) {
          // A malformed, corrupt or oversized sync payload is the client's
          // fault, never a 500: without this the top-level catch answers
          // "our servers hiccuped" for a request that fails identically retry.
          if (error instanceof BodyRefusalError) return json({ error: error.message }, error.status, origin, log);
          return json(
            { error: "Invalid request" },
            400,
            origin,
            log,
          );
        }
        // applySyncPush throws SyncPushError for client-side faults (invalid
        // body, conflict, quota) — re-throwing would surface them as a 500
        // from the catch below and send clients into an endless retry loop.
        // Convert to the error's own status + payload instead.
        let pushed: { response: SyncPushResponse; quota: { usedBytes: number; limitBytes: number } };
        try {
          pushed = await applySyncPush(env, session.user, body, {
            sinceByKind: parsedSince.sinceByKind,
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
      // A login that cannot be given a batch is a refusal the person can act on
      // ("ask an admin to add you to a batch"), not a server error.
      // A body refusal is the caller's fault with a nameable cause
      // (duplicate key, case-variant field, oversized) — answer it as
      // itself, never as a 500 and never swallowed into defaults.
      if (error instanceof BodyRefusalError) {
        return json({ error: error.message }, error.status, origin, log);
      }
      if (error instanceof BillingConfigUnknownError) {
        return json({ error: "Billing configuration is unavailable; retry shortly", code: error.code }, 503, origin, { ...log, retryAfterSec: 5 });
      }
      if (error instanceof SessionScopeRefused || error instanceof AccountDeletionRefused) {
        return json({ error: error.message, code: error.code }, 403, origin, log);
      }
      console.error("Unhandled error:", error);
      return json({ error: "Internal server error" }, 500, origin, log);
    }
  },
};
