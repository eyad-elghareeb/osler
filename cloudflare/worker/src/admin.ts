/**
 * The admin handler: every route under /v1/admin, plus the helpers only it uses.
 *
 * It is one function on purpose - the admin surface shares one session check,
 * one audit trail and one notion of what an admin may do, and splitting the
 * dispatch from the checks is how those three drift apart. What it does not
 * share is the file: at 3,481 lines it was most of index.ts, and everything it
 * needs now lives in a module below it.
 */
import { accessPreview, generateInviteCode, inviteCodeHash, parseMintInvite } from "./access";
import { deletionGuardSql, insertUnlessDeleting } from "./mcp/auth";
import { effectiveRole, isAdminRole, isMissingScopeTable, isRole, isStaffRole, parseScopes, roleWritePlan, userSnapshotGuard } from "./roles";
import { clearLegacyGlobalTier, setMemberships, syncMembership, syncStaffGrant } from "./scope-sync";
import { adminCohortScope, cohortParamHonoured, cohortParamValid } from "./admin-cohort";
import { parseCohortPatch, parseCreateCohort, parseCreateSemester, planMembershipChecklist, readCohortRegistry, readUserMemberships, type CohortPatch } from "./cohort-admin";
import { normalizeCohortId, normalizeSemesterId, SHARED_COHORT } from "./cohort-context";
import { ADMIN_STATS_CONTENT_SQL, ADMIN_STATS_PEOPLE_SQL, ADMIN_STATS_TICKETS_SQL, adminAuditCountQuery, adminAuditTotalCache, adminAuditTotalKey, ADMIN_ACCESS_PREVIEW_SQL, adminBadgesSql, adminStatsCache, readAdminContentPage, readAdminEmailLog, readAdminGuestPage, readAdminTicketPage, readAdminUserPage, readAdminUserSessionsAndContent, shouldCountContent } from "./admin-reads";
import { closeRealtimeSockets } from "./realtime-close";
import { beginAccountDeletion, completePersistedAccountDeletion, findAccountDeletionIntent } from "./account-deletion-complete";
import { buildAdminUsersListQuery, validateAdminUsersListParams } from "./admin-users";
import { handleAnalytics, questionPackKeyLoader } from "./analytics";
import { auditLog } from "./audit";
import { ADOPT_IMAGE_LIMIT, adoptOneBackfillFile } from "./backfill-adopt";
import { BACKFILL_CATEGORIES, MAX_PREFIX_CHARS, copyPageSize, escapeLike, ledgerFrom, listingPageCap, opReserve, parseBackfillScope, parseCopyPrefix, type OpLedger } from "./backfill-scope";
import { WORKER_CONFIG_KEY, invalidateWorkerConfigCache, mutateWorkerConfig, readConfigForRequest, resetCacheFlags } from "./caching";
import { applyConfigPatch, changedConfigKeys, isConfigRecord, validateConfigDocument, validateConfigPatch } from "./config-validation";
import { planCohortMove, type CohortMoveEntitlements } from "./cohort-move";
import { CATEGORY_TYPE_TO_TYPE, COPY_MARKER_FILE, PACK_ASSET_FOLDERS, adoptInsertStmt, claimPublish, countInserted, deleteContentObject, deleteManagedBase, finishPublishClaim, lastAssetCopyReports, hybridPublish, parseAnnouncementTarget, propagateContentWrite, publishContentObject, purgeAssetEdges, r2Draft, r2Pending, r2Published, r2Put, regenerateManifestForCategory, regenerateManifestForScope, repointPublishedKeys, revertPublishClaim, staleManifestFolders, updateManifestIncremental, writeImportAssetsHttp } from "./content";
import { abandonContentRestore, backupChunk, contentBackupWarnings, listContentBackups, restoreContentBackup, startContentBackup, verifyContentBackup } from "./content-backup";
import { batchBackupKey, planUndo, type BatchItemFacts, undoCategories } from "./content-batch-undo";
import { DRY_RUN_ITEM_LIMIT, dryRunContent, dryRunVerdict, stagedRelative, type StagedFacts } from "./content-pipeline";
import { contentServeDecision } from "./content-serve";
import { validateContent } from "./content-validation";
import { decryptField, encryptPluginField, hmac, id, now, parseBooleanFlag, parseContentLanguage, parseExpectedUpdatedAt, parseIntParam, parseOptionalEnum, passwordHash, safeDecodePathSegment } from "./core";
import { readCurriculumDoc, writeCurriculumDoc } from "./curriculum";
import { telemetryDb } from "./d1";
import { emailProviderName, emailProviderReady, sendEmail, testEmail } from "./email";
import { MAX_PRICE_LABEL, grantEntitlement, listEntitlements, normalizePackId, packIdFromContentPath, packScopeKey, parseBillingSettings, parseGrant, parseProtection, readEntitlementsForUser, resolveAccess, revokeEntitlement, validateBillingSettings } from "./entitlements";
import { Env, Logger, Session, SessionRow, UserRow } from "./env";
import { ensureExamSchema, examAdminStats, examAttemptsForUser, examDb, handleExamAdminRoutes, type ExamRouteCtx } from "./exams";
import { SECURITY_HEADERS, clientIp, cors, json, bodyFallback, BodyRefusalError, readBodyOrNull, readJson, rethrowBodyRefusal, readJsonBody, readJsonLarge, requestBodyText, safeParseJSON, validate } from "./http";
import { imageCeilingRefusal } from "./image-probe";
import { instanceHealth } from "./instance-health";
import { isVersionString, readInstanceVersionSnapshot, recordVersion } from "./instance-version";
import { listApiTokens, mintApiToken, parseTokenExpiresInDays, revokeApiToken, revokeApiTokens, revokePendingCredentials } from "./mcp";
import { parseTokenPermissions } from "./mcp/token-binding";
import { decideApproval, ensureApprovalSchema, listApprovals } from "./mcp/approvals";
import { copyPackAssets } from "./pack-assets";
import { syncDraftFromLive } from "./publish-guard";
import { deletePushSubscriptions, queueAnnouncementPush, queueContentPublished, queueTicketPush } from "./push";
import { MAX_PUBLISH_PER_RUN, dedupeStagedKeys, isStagedKey, publishStagedBatch } from "./publish-staged";
import { handleQbankAnalysisRoutes, type AnalysisCtx } from "./qbank-analysis";
import { featureConfig, readAiSettings } from "./ai-policy";
import {
  countQuestionFlags, listQuestionFlags, parseQuestionFlagSettingsPatch,
  readQuestionFlag, readQuestionFlagSettings, recomputeQuestionFlags,
  updateQuestionFlagSettings, updateQuestionFlagStatus,
  type QuestionFlagStatus,
} from "./question-flags";
import { handleQuestionBankRoutes, type QuestionBankCtx } from "./question-banks";
import { CATEGORY_TO_DEFAULT_TYPE, CATEGORY_TYPE_MAP, MAX_DRAFT_BODY_BYTES, ROUNDTRIP_MAX_ASSETS, assertImportAssetShape, guessImageContentType, isArticleMetaFileName, r2KeyTooLong } from "./r2-keys";
import { RATE_LIMIT_WINDOW_MS, adminRateBucket, rateLimit, rateLimitUser } from "./rate-limit";
import { emailEnv, validDisplayName, validPassword } from "./request-helpers";
import { SEARCH_CATEGORIES, refreshCategory, searchStatus } from "./search-index";
import { utcDateString } from "./shared/daily";
import { r2Get } from "./shared/r2";
import { pathUnder } from "./shared/path";
import { TICKET_STATUSES, handleSupportThreadUpdate, mapTicketRow } from "./support";
import { SYNC_KINDS } from "./sync-docs";
import { getAllDocuments, type SyncUser } from "./sync-store";
import { DEFAULT_COHORT, cohortOf } from "./tenant";
import { AssetBodyTooLargeError, MAX_UPLOAD_BYTES, MULTIPART_DEFAULT_PART_BYTES, MULTIPART_MAX_PARTS, MULTIPART_MAX_PART_BYTES, MULTIPART_MIN_PART_BYTES, completePartsError, contentWriteKeyError, planParts, prepareBoundedAssetBody, readBinaryBody } from "./upload-multipart";
import { claimUploadSlot, deleteUploadTracking, findUploadForAdmin, recordStagedPart, uploadScopeMismatch } from "./upload-slots";
import { billingSettings, cohortSettings, invalidateWorkerPlan, isBillingConfigKnown, isPaidPlan } from "./worker-plan";
import { loadAccessSettings, rebindScope } from "./request-scope";
import { confinePairsToNamed, contentCohortColumn, grantView, namedPairCovers, GRANT_TARGET_NOT_MEMBER, isMissingUserCohortsTable, loadActorScope, pairClause, parseGrantInput, semesterInCohort, targetHoldsStaffPower, targetInSemester, targetIsCohortMember, ticketScopePredicate, usersPairPredicate, type ActorScope, type ScopePair } from "./staff-scope";
import { decideSemesterRequest, isMissingSemesterRequestsTable, listSemesterRequests, pendingSemesterRequestsScope, semesterRequestBatches, semesterRequestPairs } from "./semester-requests";
import { parseWebhookEvents, validGatewayBaseUrl, validWebhookUrl, WEBHOOK_EVENT_NAMES } from "./webhook-url";
import { MAX_ADMIN_WEBHOOKS } from "./webhook-dispatch";
// ─── Admin helpers ───────────────────────────────────────────────────────────

export function isAdmin(session: SessionRow | null): boolean { return isAdminRole(session?.user?.role); }

/** A bulk run's window off the wire, same contract the MCP twins
 *  enforce through parseWindowArg: absent is the door's default, an
 *  in-range integer is itself, and every other present spelling is
 *  null — the caller refuses. These doors used to clamp or default
 *  (limit:999 ran 40, limit:"20"/1.5/null ran the default), answering
 *  ok for a run the caller never asked for, on routes that write. */
function parseBulkLimit(value: unknown, fallback: number, max = 40): number | null {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null;
}

/** A content-backup walk's resume cursor, same contract with one
 *  difference: null is page one here, because that is what the panel,
 *  the CLI and the trial all send for the first page. Absent is page
 *  one too, a non-empty string resumes, and every other present
 *  spelling is null — the caller refuses instead of silently
 *  restarting a chunk, a verify, or a restore that re-writes the
 *  bucket from the top. */
function parseBackupCursor(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** A bulk walk's resume cursor, same contract: absent starts from
 *  the top, a non-empty string resumes, and every other present
 *  spelling is null — the caller refuses instead of silently
 *  restarting the walk and re-adopting/re-copying from page one. */
function parseBulkCursor(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "string" && value.trim() ? value : null;
}

/** A staged-key list, whole or not at all: a non-empty array whose
 *  every entry the door can act on, or null — the caller refuses
 *  instead of filtering the list down and answering complete for
 *  the subset it ran. Publish entries must pass isStagedKey, except
 *  folder placeholders (trailing `/`, `/.keep`) a folder publish
 *  collects beside the files and dedupeStagedKeys drops by design.
 *  Discard keeps its own wider rule — a staged draft is discardable
 *  even though it must never publish. */
function parseStagedKeys(value: unknown, door: "publish" | "discard"): string[] | null {
  if (!Array.isArray(value) || !value.length) return null;
  const usable = door === "publish"
    ? (k: unknown) => isStagedKey(k) || (typeof k === "string" && k.endsWith("/") && isStagedKey(k.slice(0, -1)))
    : (k: unknown) => typeof k === "string" && k.startsWith("content-staging/") && !k.includes("..") && !k.includes("\\");
  return value.every(usable) ? (value as string[]) : null;
}
export function isAdminOrContent(session: SessionRow | null): boolean { return isStaffRole(session?.user?.role); }
/** Rows per keyset page in verifyAuditChain. The table keeps a year of
 *  admin actions; one unbounded SELECT materialised all of it (detail
 *  blobs included) in one isolate and then awaited one WebCrypto HMAC per
 *  row in series — at 100k rows that is 100k sequential crypto ops and a
 *  multi-MB result set for a single admin click. */
export const AUDIT_VERIFY_PAGE_ROWS = 500;



/** A content_admin stages; only an instance admin publishes. The upload
 *  routes accept both roles because the panel dropzone stages through them,
 *  but the key decides what the write IS: content-files/ and
 *  content-manifests/ are what students read, so writing there is the
 *  publish/approve act the capabilities in /v1/admin/me reserve to admins.
 *  Without this, a content_admin could replace a published pack, a manifest
 *  or the announcements object directly and skip review entirely. */
function uploadKeyspaceRefusal(session: SessionRow, key: string, actor?: ActorScope, cohort?: string, semester?: string | null): boolean {
  const mayPublish = actor && cohort ? actor.canPublish(cohort, semester ?? null) : isAdmin(session);
  return !mayPublish && !key.startsWith("content-staging/");
}

/** A destination-relative upload path the duplicate check will judge: the
 *  same canonical shape the preview writes — NFC, no empty/dot/hidden/
 *  reserved segments, no backslash or bidi/zero-width spoofing characters.
 *  Returns the normalized path or null. */
function normalizedUploadRelPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.normalize("NFC").trim();
  if (!trimmed || trimmed.includes("\\") || /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069?#%]/.test(trimmed)) return null;
  const segments = trimmed.split("/").map((segment) => segment.trim()).filter(Boolean);
  if (!segments.length) return null;
  const reserved = (segment: string) => {
    const lower = segment.toLowerCase();
    return segment.startsWith(".") || lower === "__drafts__" || lower === "thumbs.db" || lower === "desktop.ini";
  };
  if (segments.some((segment) => segment === "." || segment === ".." || reserved(segment))) return null;
  return segments.join("/");
}
export async function verifyAuditChain(env: Env): Promise<{ valid: boolean; totalRows: number; checkedRows: number; firstBreak: number | null }> {
  const auditKey = env.AUDIT_HMAC_KEY || env.JWT_SECRET;
  // totalRows is a COUNT, not the materialised table: the break report
  // needs the denominator even when verification stops at the first page.
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_audit").first<{ n: number }>();
  const totalRows = Number(countRow?.n ?? 0);
  if (totalRows === 0) return { valid: true, totalRows: 0, checkedRows: 0, firstBreak: null };
  // Retention pruning removes older rows, so the surviving suffix starts at
  // an arbitrary prev_hash. Seed from the first survivor rather than "" —
  // otherwise every verify fails one year after the first audit entry.
  let expectedPrev: string | null = null;
  let checkedRows = 0;
  let lastRowid = 0;
  for (;;) {
    // rowid order = insert order; created_at ties must not fork the chain.
    const rows = await env.DB.prepare(
      "SELECT rowid AS _rowid, id, actor_id, action, target_id, detail, prev_hash, row_hash, created_at FROM admin_audit WHERE rowid > ? ORDER BY rowid ASC LIMIT ?",
    ).bind(lastRowid, AUDIT_VERIFY_PAGE_ROWS).all<any>();
    const page = rows.results || [];
    if (page.length === 0) break;
    if (expectedPrev === null) expectedPrev = page[0].prev_hash || "";
    // Each row's hash input is its OWN stored prev_hash, so the page's
    // HMACs are independent and run in parallel; the linkage check
    // (prev_hash == previous row_hash) stays sequential and exact, and
    // firstBreak still names the first broken row in chain order.
    const hashes = await Promise.all(page.map(async (r: any) =>
      String(r.row_hash || "").startsWith("v2:")
        ? "v2:" + await hmac(JSON.stringify([r.prev_hash || "", r.id, r.actor_id, r.action, r.target_id, r.detail, r.created_at]), auditKey)
        : hmac((r.prev_hash || "") + (r.action || "") + (r.target_id || "") + (r.detail || "") + String(r.created_at), auditKey),
    ));
    for (let i = 0; i < page.length; i++) {
      const r = page[i];
      if (r.prev_hash !== expectedPrev || r.row_hash !== hashes[i]) {
        return { valid: false, totalRows, checkedRows, firstBreak: checkedRows };
      }
      expectedPrev = r.row_hash;
      checkedRows += 1;
    }
    lastRowid = Number(page[page.length - 1]._rowid);
    if (page.length < AUDIT_VERIFY_PAGE_ROWS) break;
  }
  return { valid: true, totalRows, checkedRows, firstBreak: null };
}

function isManagedOnly(env: Env): boolean {
  return env.CONTENT_ONLY_MANAGED === "true" || env.CONTENT_ONLY_MANAGED === "1" || env.CONTENT_ONLY_MANAGED === true;
}
/** The public shape of an account. `role` is the EFFECTIVE role: a content
 *  admin's tier is a `user_scopes` row and the column underneath says
 *  `student`. A row that did not join the scopes reports the column, which is
 *  what an account without a tier is anyway. */
function adminPublicUser(user: UserRow & { _scopes?: unknown }) {
  const role = effectiveRole(user.role, parseScopes(user._scopes));
  return { id: user.id, username: user.username, displayName: user.display_name, role, email: user.email ?? null, cohortId: user.cohort_id ?? null, createdAt: user.created_at, updatedAt: user.updated_at ?? user.created_at };
}
/**
 * Which cohorts a content backup has to cover, and whether the shared
 * tree holds anything. The registry (`cohorts`, active rows) is the
 * authority, unioned with the config's host map and the cohorts the
 * content registry names — a batch created in the panel, a cohort that
 * only exists as a host mapping, and a tree that only exists as
 * published rows are all real trees a run has to cover. Each read
 * fails soft on its own: a database that predates the cohort tables
 * still gets the config set, never an error where a warning belongs.
 * `sharedHasContent` comes from the content registry because the
 * handler only ever holds a cohort-scoped bucket and cannot list the
 * shared tree; content that reached that tree without a registry row
 * does not raise the warning (the documented limit).
 */
async function backupCohortCoverage(env: Env): Promise<{ knownCohorts: string[]; sharedHasContent: boolean }> {
  const settings = cohortSettings();
  const known = new Set<string>([settings.defaultCohort, ...settings.ids, "shared"]);
  let sharedHasContent = false;
  try {
    const rows = await env.DB.prepare(
      "SELECT id FROM cohorts WHERE status = 'active'",
    ).all<{ id: string }>();
    for (const row of rows.results ?? []) if (row.id) known.add(row.id);
  } catch { /* pre-0044: no registry table */ }
  try {
    const rows = await env.DB.prepare(
      "SELECT cohort_id, COUNT(*) AS n FROM content_objects WHERE cohort_id IS NOT NULL GROUP BY cohort_id",
    ).all<{ cohort_id: string; n: number }>();
    for (const row of rows.results ?? []) {
      if (!row.cohort_id) continue;
      known.add(row.cohort_id);
      if (row.cohort_id === "shared" && Number(row.n) > 0) sharedHasContent = true;
    }
  } catch { /* no cohort column yet: registry and config still answer */ }
  return { knownCohorts: [...known], sharedHasContent };
}

export interface AdminStatsCore {
  userCount: number;
  sessionCount: number;
  contentCount: number;
  pendingCount: number;
  publishedCount: number;
  draftCount: number;
  guestCount: number;
  ticketCount: number;
  ticketTotalCount: number;
  stalestActiveTicketAt: number | null;
}

/**
 * The core half of GET /v1/admin/stats in one statement. People,
 * content, tickets and guests were four parallel statements behind
 * the 60s cache; each table still scans once, as its own CTE built
 * from the same aggregate SQL the separate reads used, so the rows
 * read do not move — only the statements do (four to one). A
 * database without `guest_presence` (migration 0005 pending) retries
 * without the guest CTE and reads zero guests, exactly as the
 * separate guest count degraded; any other failure still throws, as
 * the people/content/ticket reads did.
 */
export async function readAdminStatsCore(db: D1Database, nowMs: number): Promise<AdminStatsCore> {
  const read = (withGuests: boolean) =>
    db
      .prepare(
        `WITH people AS (${ADMIN_STATS_PEOPLE_SQL}),
              content AS (${ADMIN_STATS_CONTENT_SQL}),
              tickets AS (${ADMIN_STATS_TICKETS_SQL})${withGuests ? `,
              guests AS (SELECT COUNT(*) AS n FROM guest_presence)` : ""}
         SELECT people.user_count, people.session_count,
                content.total AS content_total, content.pending, content.published, content.draft,
                tickets.active AS ticket_active, tickets.total AS ticket_total, tickets.stalest_at,
                ${withGuests ? "guests.n" : "0"} AS guest_count
           FROM people, content, tickets${withGuests ? ", guests" : ""}`,
      )
      .bind(nowMs)
      .first<{
        user_count: number;
        session_count: number;
        content_total: number;
        pending: number;
        published: number;
        draft: number;
        ticket_active: number;
        ticket_total: number;
        stalest_at: number | null;
        guest_count: number;
      }>();
  let row: Awaited<ReturnType<typeof read>>;
  try {
    row = await read(true);
  } catch (error) {
    if (!/no such table:\s*guest_presence\b/i.test(error instanceof Error ? error.message : String(error))) throw error;
    row = await read(false);
  }
  return {
    userCount: Number(row?.user_count ?? 0),
    sessionCount: Number(row?.session_count ?? 0),
    contentCount: Number(row?.content_total ?? 0),
    pendingCount: Number(row?.pending ?? 0),
    publishedCount: Number(row?.published ?? 0),
    draftCount: Number(row?.draft ?? 0),
    guestCount: Number(row?.guest_count ?? 0),
    ticketCount: Number(row?.ticket_active ?? 0),
    ticketTotalCount: Number(row?.ticket_total ?? 0),
    stalestActiveTicketAt: row?.stalest_at ?? null,
  };
}

/**
 * The same dashboard counts, confined to a scoped admin's pairs:
 * people by live membership, content and tickets by their cohort
 * predicates. Guest presence carries no cohort, so a scoped admin
 * reads zero guests rather than the instance's anonymous tier.
 */
export async function readScopedStatsCore(db: D1Database, nowMs: number, pairs: ScopePair[]): Promise<AdminStatsCore> {
  const people = usersPairPredicate(pairs);
  const tickets = ticketScopePredicate(pairs);
  const content = pairClause(pairs, contentCohortColumn("cohort_id"), "semester_id");
  const row = await db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM users WHERE 1 = 1${people.clause}) AS user_count,
       (SELECT COUNT(*) FROM sessions s JOIN users ON users.id = s.user_id
         WHERE s.revoked_at IS NULL AND s.expires_at > ?${people.clause}) AS session_count,
       (SELECT COUNT(*) FROM content_objects WHERE 1 = 1${content.clause}) AS content_total,
       (SELECT COUNT(*) FROM content_objects WHERE status = 'pending'${content.clause}) AS pending,
       (SELECT COUNT(*) FROM content_objects WHERE status = 'published'${content.clause}) AS published,
       (SELECT COUNT(*) FROM content_objects WHERE status = 'draft'${content.clause}) AS draft,
       (SELECT COUNT(*) FROM support_tickets t WHERE t.deleted_at IS NULL AND t.status IN ('open', 'in_progress')${tickets.clause}) AS ticket_active,
       (SELECT COUNT(*) FROM support_tickets t WHERE t.deleted_at IS NULL${tickets.clause}) AS ticket_total,
       (SELECT MIN(t.updated_at) FROM support_tickets t WHERE t.deleted_at IS NULL AND t.status IN ('open', 'in_progress')${tickets.clause}) AS stalest_at`,
  ).bind(
    ...people.params, nowMs, ...people.params,
    ...content.params, ...content.params, ...content.params, ...content.params,
    ...tickets.params, ...tickets.params, ...tickets.params,
  ).first<Record<string, number | null>>();
  return {
    userCount: Number(row?.user_count ?? 0),
    sessionCount: Number(row?.session_count ?? 0),
    contentCount: Number(row?.content_total ?? 0),
    pendingCount: Number(row?.pending ?? 0),
    publishedCount: Number(row?.published ?? 0),
    draftCount: Number(row?.draft ?? 0),
    guestCount: 0,
    ticketCount: Number(row?.ticket_active ?? 0),
    ticketTotalCount: Number(row?.ticket_total ?? 0),
    stalestActiveTicketAt: row?.stalest_at ?? null,
  };
}

export async function handleAdmin(request: Request, env: Env, session: Session, url: URL, origin: string, log: Logger, ctx: ExecutionContext): Promise<Response | null> {
  const path = url.pathname;
  // The family is a segment, not a string prefix: /v1/adminXYZ is an unknown
  // path, and it must not spend the admin bucket or the actor-scope read
  // below on its way to the same 404 (see shared/path.ts). The dispatcher
  // asks the same question; asking it here too keeps the boundary true for
  // any caller that dispatches loosely.
  if (!pathUnder(path, "/v1/admin")) return null;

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
  // The actor's reach, once: legacy tier + cohort-bound staff grants
  // (staff-scope.ts). Every gate below asks this, so a batch_admin or a
  // cohort-bound content_admin is confined to their batch on lists AND
  // by-id reads, while a legacy admin/content_admin keeps global reach.
  const actor: ActorScope = await loadActorScope(env.DB, session.user.id, session.user.role);
  const forbidden = () => json({ error: "Forbidden", code: "cohort_forbidden" }, 403, origin, log);
  // The named workspace (`/c/<batch>/…` or `?cohort=<batch>`, bound by
  // the seam as WORKSPACE_NAMED) confines even an instance admin:
  // people/access lists filter to it, by-id rows outside it refuse,
  // and a body cohort id naming another batch (or the null/global
  // spelling) refuses instead of escaping the workspace the URL
  // named. Pathless is the instance/global door, unchanged.
  const namedWorkspace: string | null = (env as { WORKSPACE_NAMED?: boolean }).WORKSPACE_NAMED ? cohortOf(env) : null;
  // A named SEMESTER (`/c/<batch>/s/<semester>/…`) confines the same
  // surfaces one slice down: content/users/tickets/badges answer for
  // that semester alone, as exams/banks already did, instead of the
  // whole batch under a semester URL. `env.SEMESTER` alone cannot
  // spell this — in a batch-only workspace it carries the reader's
  // own active/enrolled fallback, which must not slice the batch
  // workspace Eyad chose (super admin switches batches at the top).
  // Batch-wide rows stay in the batch workspace (pair rule,
  // staff-scope.ts); question flags keep their documented exception.
  const namedSemester: string | null = namedWorkspace && (env as { WORKSPACE_SEMESTER_NAMED?: boolean }).WORKSPACE_SEMESTER_NAMED
    ? (env as { WORKSPACE_SEMESTER?: string | null }).WORKSPACE_SEMESTER ?? env.SEMESTER ?? null
    : null;
  const namedPair: ScopePair | null = namedWorkspace ? { cohortId: namedWorkspace, semesterId: namedSemester } : null;
  const outsideNamed = (cohortId: string | null | undefined): boolean =>
    namedWorkspace !== null && cohortId !== namedWorkspace;
  /** A body/row semester outside the named slice: a sibling, or the
   *  batch-wide null spelling inside a named semester. */
  const outsideNamedSemester = (semesterId: string | null | undefined): boolean =>
    namedSemester !== null && semesterId !== namedSemester;
  const namedRefusal = (what: string) => json(
    { error: `${what} is outside the named workspace (${namedSemester ? `${namedWorkspace}/s/${namedSemester}` : namedWorkspace}). Use the pathless instance door, or name that ${namedSemester ? "semester" : "batch"}'s workspace.`, code: "cohort_forbidden" },
    403, origin, log,
  );
  // General AI/System live outside every batch workspace, super admin
  // only (Eyad, 2026-12-28): in a named workspace these instance
  // surfaces refuse even a super admin, who must use the explicit
  // pathless instance door; cohort admins are refused by each route's
  // own instance gate as before. The echo on these routes stays
  // `instance` (admin-cohort.ts) — refusal included. Billing-plan
  // reads stay reachable named: the entitlement form needs the terms,
  // and reading them changes nothing; writing them is instance-door.
  const instanceDoorOnly =
    path === "/v1/admin/health" ||
    path.startsWith("/v1/admin/analytics/") ||
    path === "/v1/admin/audit" || path === "/v1/admin/audit/verify" ||
    path.startsWith("/v1/admin/instance/") ||
    path === "/v1/admin/access" ||
    path === "/v1/admin/email" || path === "/v1/admin/email/test" ||
    path === "/v1/admin/webhooks" || path.startsWith("/v1/admin/webhooks/") ||
    path === "/v1/admin/config" ||
    path === "/v1/admin/guest/revoke" ||
    path === "/v1/admin/notifications/push" ||
    path === "/v1/admin/question-flags/settings" ||
    (path === "/v1/admin/billing/plans" && request.method !== "GET") ||
    (path === "/v1/admin/cohorts" && request.method === "POST");
  if (namedWorkspace && instanceDoorOnly) {
    return json(
      { error: "This is an instance-wide system surface and lives outside a batch workspace. Use the pathless instance door.", code: "instance_door_required" },
      403, origin, log,
    );
  }
  // A present-but-blank/malformed ?cohort= on a read that honours it
  // used to widen to every cohort / my batches / the home cohort, or
  // silently answer for home under a typo. Refuse before any scan or
  // write; absent and `all` keep each read's default, and reads that
  // ignore the parameter are not refused for carrying it.
  if (cohortParamHonoured(path) && !cohortParamValid(url.searchParams.get("cohort"))) {
    return json({ error: "cohort must name a cohort, all, or be omitted" }, 400, origin, log);
  }

  /* ── Instance health (admin only): /v1/admin/health ── */
  if (request.method === "GET" && path === "/v1/admin/health") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const health = await instanceHealth(env);
    // An exams database behind its migrations keeps serving (see
    // exams-schema.ts): the divergence is on the response, and the hourly cron
    // is what says it in the log, once per change rather than once per request.
    // No cache: the point of asking is to see the instance as it is now.
    return json(health, 200, origin, { ...log, cacheControl: "no-store" });
  }

  /* ── Question banks (admin only): /v1/admin/question-banks* ──
   * The D1 question-bank registry. Mounted before the generic admin handler so
   * its own namespace is not swallowed. */
  if (pathUnder(path, "/v1/admin/question-banks")) {
    const bankCtx: QuestionBankCtx = {
      request, env, url, origin, log,
      isAdmin: actor.isInstance || actor.publishPairs.length > 0,
      actorBatches: (env as any).WORKSPACE_NAMED ? [cohortOf(env)] : actor.isInstance ? null : actor.batches.filter((c) => actor.canPublish(c)),
      actorPairs: confinePairsToNamed(actor.isInstance ? null : actor.publishPairs, namedPair),
      userId: session?.user?.id ?? null,
      json, readJson, readJsonLarge, auditLog, now, r2Get,
      newId: () => id(),
      // A bank belongs to a cohort like the rest of the tenant data, so the
      // registry needs the request's cohort on every call. `?cohort=all` is how
      // staff take the cross-cohort view - and it carries writes too, on
      // purpose: an admin is cohort-exempt here as on the content layer, so the
      // same scope decides the by-id PATCH and the backfill apply. The role gate
      // (isAdmin, inside the handler) is what keeps that narrow.
      cohort: env.COHORT ?? DEFAULT_COHORT,
      cohortDefault: env.COHORT_DEFAULT ?? DEFAULT_COHORT,
      semester: env.SEMESTER ?? null,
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
  if (pathUnder(path, "/v1/admin/search")) {
    if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
    if (request.method === "GET" && path === "/v1/admin/search/status") {
      // The ceiling is the free plan's by default; a paid instance sets
      // D1_SIZE_CEILING_MB so the warning keeps meaning something.
      const ceilingMb = Number.parseInt(String((env as any).D1_SIZE_CEILING_MB ?? ""), 10);
      const ceilingBytes = Number.isFinite(ceilingMb) && ceilingMb > 0 ? ceilingMb * 1024 * 1024 : undefined;
      return json(await searchStatus(env.DB, cohortOf(env), { ceilingBytes }), 200, origin, { ...log, cacheControl: "no-store" });
    }
    if (request.method === "POST" && path === "/v1/admin/search/reindex") {
      const body = await readJson(request).catch(bodyFallback({} as any));
      // Absent is every category; a present-but-unusable category used
      // to widen to that same all-categories rebuild (the D1-write burn
      // naming one category exists to avoid) answering ok.
      if (body?.category !== undefined && (typeof body.category !== "string" || !body.category.trim())) {
        return json({ error: "category must name a search category or be omitted" }, 400, origin, log);
      }
      const requested = typeof body?.category === "string" ? body.category.trim() : "";
      const categories = requested ? [requested] : [...SEARCH_CATEGORIES];
      const results: Array<Record<string, unknown>> = [];
      // One ledger for the whole click: the op budget and the D1 write cap
      // are per pass, not per category, so reindexing every category cannot
      // bill three passes' worth of rows in one request. Each category gets
      // an equal share of what is left; a category that stops partial stays
      // dirty and the next click (or the hourly cron) resumes its delta.
      // The daily search-refresh cap applies here too, inside
      // refreshCategory: a manual reindex charges the same
      // `search_refresh` daily counter as the cron, and a click after the
      // day's budget is spent answers `daily_budget` per category instead
      // of reopening the burn by hand.
      const ledger = ledgerFrom(env);
      let remainingCategories = categories.length;
      for (const category of categories) {
        remainingCategories -= 1;
        if (!(SEARCH_CATEGORIES as readonly string[]).includes(category)) {
          results.push({ category, error: "not_searchable" });
          continue;
        }
        const reserve = opReserve(ledger.cap);
        const wall = ledger.used + Math.max(1, Math.floor(Math.max(0, ledger.cap - reserve - ledger.used) / (remainingCategories + 1)));
        const writeWall = (ledger.rowsWritten ?? 0) + Math.max(1, Math.floor(Math.max(0, (ledger.rowsWriteCap ?? 0) - (ledger.rowsWritten ?? 0)) / (remainingCategories + 1)));
        results.push({ ...(await refreshCategory(env, category, { ledger, wall, writeWall })) });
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
  if (pathUnder(path, "/v1/admin/qbank-analysis")) {
    const cfg = await readConfigForRequest<{ worker?: { ai?: { gatewayUrl?: unknown } } }>(env);
    const rawGateway = cfg?.worker?.ai?.gatewayUrl;
    const gatewayBase =
      typeof rawGateway === "string" && rawGateway.trim()
        ? rawGateway.trim().replace(/\/+$/, "")
        : "https://generativelanguage.googleapis.com/v1beta";
    // The admin's own Gemini key rides to this host; a config stored before
    // the write-side check (or written around it) must not aim that key at
    // a private address or a userinfo-disguised host.
    if (!validGatewayBaseUrl(gatewayBase).ok) {
      return json({ error: "The configured AI gateway URL must be a public https URL", code: "invalid_gateway_url" }, 500, origin, log);
    }
    const analysisCtx: AnalysisCtx = {
      request, env, url, origin, log,
      isAdmin: actor.canPublish(cohortOf(env), env.SEMESTER ?? null),
      actorBatches: (env as any).WORKSPACE_NAMED ? [cohortOf(env)] : actor.isInstance ? null : actor.batches.filter((c) => actor.canPublish(c)),
      actorPairs: confinePairsToNamed(actor.isInstance ? null : actor.publishPairs, namedPair),
      userId: session?.user?.id ?? null,
      json, readJson, auditLog, now,
      newId: () => id(),
      decryptField,
      gatewayBase,
      // The run honors the decisions feature's switch and model.
      decisions: (() => {
        const feature = featureConfig(readAiSettings(cfg), "decisions");
        return { enabled: feature?.enabled !== false, model: feature?.model ?? "" };
      })(),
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
  if (pathUnder(path, "/v1/admin/exams")) {
    const examCtx: ExamRouteCtx = {
      request, env, session, url, origin, log,
      cohort: cohortOf(env),
      semester: env.SEMESTER ?? null,
      isAdmin: actor.isInstance || actor.publishPairs.length > 0,
      actorBatches: (env as any).WORKSPACE_NAMED ? [cohortOf(env)] : actor.isInstance ? null : actor.batches.filter((c) => actor.canPublish(c)),
      actorPairs: confinePairsToNamed(actor.isInstance ? null : actor.publishPairs, namedPair),
      json, readJson, r2Get, r2Put, auditLog, id, now,
      rateLimitUser,
      // Release emails outlive the HTTP response (bounded, best-effort).
      waitUntil: (p) => ctx.waitUntil(p),
    };
    const examResponse = await handleExamAdminRoutes(examCtx);
    if (examResponse) return examResponse;
    return json({ error: "Not found" }, 404, origin, log);
  }


  /* ── Suspicious-question flags: /v1/admin/question-flags* ──
   * Auto-flagged questions with a very low correct rate (possible
   * wrong key), from tutor and exam aggregates separately
   * (question-flags.ts). Unlike the analytics panels this is NOT
   * instance-only: fixing questions is scoped staff work, so any staff
   * tier reads and acts inside its own cohort/semester pairs and never
   * sees another batch's flags. The settings (threshold, minimum
   * attempts, instance on/off) are instance-level: only an instance
   * admin changes them. */
  if (pathUnder(path, "/v1/admin/question-flags")) {
    if (!actor.isStaff) return forbidden();
    // The pairs this request answers for: global actor = all (or the
    // named cohort), scoped actor = their author pairs, narrowed by
    // ?cohort= and refused outside them.
    const requestedCohort = url.searchParams.get("cohort");
    let flagPairs: ScopePair[] | null;
    if (actor.scope.global) {
      // A named workspace confines even the global actor (the seam
      // injects ?cohort=<batch>; namedWorkspace is the same fact if
      // the parameter ever fails to survive), and a named semester
      // confines it to that slice — batch-wide flags still show
      // there (questionFlagScopeClause: shared content is the
      // semester's to fix too), sibling-semester flags do not.
      const named = (requestedCohort ?? "").trim().toLowerCase() || namedWorkspace || "";
      flagPairs = confinePairsToNamed(
        !named || named === "all" ? null : [{ cohortId: named, semesterId: null }],
        namedPair,
      );
    } else if ((requestedCohort && requestedCohort.trim().toLowerCase() !== "all") || namedWorkspace) {
      const named = (requestedCohort ?? "").trim().toLowerCase() === "all" ? namedWorkspace! : (requestedCohort ?? "").trim().toLowerCase() || namedWorkspace!;
      flagPairs = confinePairsToNamed(actor.authorPairs.filter((pair) => pair.cohortId === named), namedPair);
      if (!flagPairs?.length) return forbidden();
    } else {
      flagPairs = actor.authorPairs;
    }
    const coversFlag = (cohortId: string, semesterId: string) =>
      flagPairs === null
      || flagPairs.some((pair) => pair.cohortId === cohortId
        && (pair.semesterId === null || semesterId === "" || pair.semesterId === semesterId));

    if (request.method === "GET" && path === "/v1/admin/question-flags") {
      const rawStatus = url.searchParams.get("status") ?? "active";
      const statusMap: Record<string, QuestionFlagStatus[]> = {
        active: ["open", "confirmed"],
        open: ["open"],
        confirmed: ["confirmed"],
        fixed: ["fixed"],
        false_positive: ["false_positive"],
        all: ["open", "confirmed", "fixed", "false_positive"],
      };
      const statuses = statusMap[rawStatus];
      if (!statuses) return json({ error: "status must be active, open, confirmed, fixed, false_positive or all" }, 400, origin, log);
      const [settings, counts, flags] = await Promise.all([
        readQuestionFlagSettings(env.DB),
        countQuestionFlags(env.DB, flagPairs),
        listQuestionFlags(env.DB, { pairs: flagPairs, statuses }),
      ]);
      // Pack titles for the page being shown (one bounded IN read).
      const packUids = [...new Set(flags.map((flag) => flag.packUid))];
      const titles = new Map<string, string | null>();
      for (let i = 0; i < packUids.length; i += 90) {
        const chunk = packUids.slice(i, i + 90);
        const rows = await env.DB.prepare(
          `SELECT id, title FROM content_objects WHERE id IN (${chunk.map(() => "?").join(", ")})`,
        ).bind(...chunk).all<any>().catch(() => ({ results: [] as any[] }));
        for (const row of rows.results ?? []) titles.set(String(row.id), row.title ?? null);
      }
      return json({
        settings,
        canConfigure: actor.isInstance,
        counts,
        flags: flags.map((flag) => ({ ...flag, packTitle: titles.get(flag.packUid) ?? null })),
      }, 200, origin, { ...log, cacheControl: "no-store" });
    }

    if (request.method === "PUT" && path === "/v1/admin/question-flags/settings") {
      if (!actor.isInstance) return forbidden();
      const body = await readJson(request).catch(bodyFallback(null));
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "settings object required" }, 400, origin, log);
      }
      const parsed = parseQuestionFlagSettingsPatch(body);
      if (!parsed.ok) return json({ error: `invalid ${parsed.field}` }, 400, origin, log);
      const settings = await updateQuestionFlagSettings(env.DB, parsed.value, session.user.id, now());
      await auditLog(env, session.user.id, "question_flag_settings", null, { ...settings }, log);
      return json({ ok: true, settings }, 200, origin, log);
    }

    if (request.method === "POST" && path === "/v1/admin/question-flags/recompute") {
      const result = await recomputeQuestionFlags(env, questionPackKeyLoader(env), {
        now: now(), pairs: flagPairs,
      });
      await auditLog(env, session.user.id, "question_flag_recompute", null, {
        scanned: result.scanned, created: result.created, reopened: result.reopened,
      }, log);
      return json({ ok: true, ...result }, 200, origin, log);
    }

    if (request.method === "PATCH" && path === "/v1/admin/question-flags/status") {
      const body = await readJson(request).catch(bodyFallback(null));
      const identity = {
        source: body?.source === "exam" ? "exam" as const : body?.source === "tutor" ? "tutor" as const : null,
        cohortId: typeof body?.cohortId === "string" ? body.cohortId : null,
        semesterId: typeof body?.semesterId === "string" ? body.semesterId : null,
        packUid: typeof body?.packUid === "string" && body.packUid ? body.packUid : null,
        itemId: typeof body?.itemId === "string" && body.itemId ? body.itemId : null,
      };
      const status = ["open", "false_positive", "confirmed", "fixed"].includes(body?.status)
        ? body.status as QuestionFlagStatus
        : null;
      if (!identity.source || identity.cohortId === null || identity.semesterId === null
        || !identity.packUid || !identity.itemId || !status) {
        return json({ error: "source, cohortId, semesterId, packUid, itemId and a valid status are required" }, 400, origin, log);
      }
      if (body?.note !== undefined && body.note !== null && typeof body.note !== "string") {
        return json({ error: "note must be a string or null" }, 400, origin, log);
      }
      if (outsideNamed(identity.cohortId)) return namedRefusal("That flag");
      if (!coversFlag(identity.cohortId, identity.semesterId)) return forbidden();
      const existing = await readQuestionFlag(env.DB, {
        source: identity.source, cohortId: identity.cohortId,
        semesterId: identity.semesterId, packUid: identity.packUid, itemId: identity.itemId,
      });
      if (!existing) return json({ error: "No such flag", code: "question_flag_unknown" }, 404, origin, log);
      const flag = await updateQuestionFlagStatus(env.DB, existing, {
        status, note: body?.note === undefined ? undefined : body.note,
      }, session.user.id, now());
      await auditLog(env, session.user.id, "question_flag_status",
        `${identity.packUid}/${identity.itemId}`,
        { source: identity.source, cohortId: identity.cohortId, semesterId: identity.semesterId, from: existing.status, to: status }, log);
      return json({ ok: true, flag }, 200, origin, log);
    }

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
  /* ── Cohorts this instance knows (admin only): /v1/admin/cohorts ──
   *
   * The panel needs two facts it cannot derive: which cohorts exist, and which
   * one this request resolved to. Without them a cohort control would have to
   * guess a default, and a guessed default is a screen that shows less than it
   * claims. `current` is the host-resolved cohort, not a request parameter. */
  if (path === "/v1/admin/cohorts" || path.startsWith("/v1/admin/cohorts/") || path.startsWith("/v1/admin/semesters/")) {
    if (!actor.isStaff) return forbidden();
    const settings = cohortSettings();
    if (request.method === "GET" && path === "/v1/admin/cohorts") {
      // The registry is the authority; the config host map is unioned in so
      // a cohort that exists only as a hostname still shows, and a batch
      // created in the panel shows even though no host names it. `cohorts`
      // stays the flat id list older panels read; `registry` carries the
      // rows with their semesters nested.
      const full = await readCohortRegistry(env.DB);
      // A scoped admin's registry is their batches (with semesters): naming
      // every other batch, its member count and its semesters is already a
      // leak, even with no edit power behind it.
      const registry = actor.scope.global ? full : full.filter((c) => actor.covers(c.id));
      const ids = actor.scope.global
        ? [...new Set([...settings.ids, ...registry.filter((c) => c.kind !== "instance").map((c) => c.id)])]
        : registry.map((c) => c.id);
      return json({ current: cohortOf(env), default: settings.defaultCohort, cohorts: ids, registry, scope: { global: actor.scope.global, batches: actor.batches, pairs: actor.pairs, grants: actor.grants, instance: actor.isInstance } }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/cohorts") {
      if (!actor.isInstance) return forbidden();
      const parsed = parseCreateCohort(await readJson(request).catch(bodyFallback(null)));
      if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
      const value = parsed.value;
      const at = now();
      // Guarded insert: a concurrent create of the same id landed between
      // the old clash read and this write, and the primary key turned the
      // loser into a 500 instead of the 409 the read promised.
      const inserted = await env.DB.prepare(
        `INSERT INTO cohorts (id, label, kind, listed, guest_open, starts_on, ends_on, sort_order, created_at, updated_at, created_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM cohorts WHERE id = ?)`,
      ).bind(value.id, value.label, value.kind, value.listed ? 1 : 0, value.guestOpen ? 1 : 0, value.startsOn, value.endsOn, value.sortOrder, at, at, session.user.id, value.id).run();
      if ((inserted.meta?.changes ?? 0) === 0) return json({ error: "A cohort with that id already exists", code: "cohort_exists" }, 409, origin, log);
      await auditLog(env, session.user.id, "create_cohort", value.id, { label: value.label, kind: value.kind }, log);
      const registry = await readCohortRegistry(env.DB);
      return json({ ok: true, cohort: registry.find((c) => c.id === value.id) ?? null }, 201, origin, log);
    }
    const semesterCreate = path.match(/^\/v1\/admin\/cohorts\/([^/]+)\/semesters$/);
    if (request.method === "POST" && semesterCreate) {
      const cohortId = normalizeCohortId(safeDecodePathSegment(semesterCreate[1]));
      if (cohortId && outsideNamed(cohortId)) return namedRefusal("That cohort");
      // Creating a semester is a batch-workspace act: inside a named
      // semester it would mint a sibling slice from within this one.
      if (namedSemester) return namedRefusal("Creating a semester");
      if (!cohortId || !actor.canManageBatch(cohortId)) return forbidden();
      if (!cohortId || cohortId === SHARED_COHORT) return json({ error: "No such cohort", code: "cohort_unknown" }, 404, origin, log);
      const cohort = await env.DB.prepare("SELECT id, status FROM cohorts WHERE id = ?").bind(cohortId).first<{ id: string; status: string }>().catch(() => null);
      if (!cohort) return json({ error: "No such cohort", code: "cohort_unknown" }, 404, origin, log);
      const parsed = parseCreateSemester(await readJson(request).catch(bodyFallback(null)), cohortId);
      if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
      const value = parsed.value;
      const at = now();
      // Guarded insert, as cohort create above: the clash is decided in
      // the statement, so a racing create answers 409, not a unique-index
      // 500.
      const inserted = await env.DB.prepare(
        `INSERT INTO semesters (id, cohort_id, slug, label, starts_on, ends_on, listed, guest_open, sort_order, created_at, updated_at, created_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM semesters WHERE id = ? OR (cohort_id = ? AND slug = ?))`,
      ).bind(value.id, cohortId, value.slug, value.label, value.startsOn, value.endsOn, value.listed ? 1 : 0, value.guestOpen ? 1 : 0, value.sortOrder, at, at, session.user.id, value.id, cohortId, value.slug).run();
      if ((inserted.meta?.changes ?? 0) === 0) return json({ error: "A semester with that id or slug already exists", code: "semester_exists" }, 409, origin, log);
      await auditLog(env, session.user.id, "create_semester", value.id, { cohortId, slug: value.slug, label: value.label }, log);
      const registry = await readCohortRegistry(env.DB);
      return json({ ok: true, semester: registry.find((c) => c.id === cohortId)?.semesters.find((x) => x.id === value.id) ?? null }, 201, origin, log);
    }
    const applyPatch = async (
      table: "cohorts" | "semesters",
      rowId: string,
      patch: CohortPatch,
      window: { starts_on: string | null; ends_on: string | null },
    ): Promise<"landed" | "gone" | "changed"> => {
      const columns: Array<[keyof CohortPatch, string]> = [
        ["label", "label"], ["status", "status"], ["listed", "listed"], ["guestOpen", "guest_open"],
        ["startsOn", "starts_on"], ["endsOn", "ends_on"], ["sortOrder", "sort_order"],
      ];
      const sets: string[] = [];
      const binds: unknown[] = [];
      for (const [key, column] of columns) {
        if (patch[key] === undefined) continue;
        sets.push(`${column} = ?`);
        binds.push(typeof patch[key] === "boolean" ? (patch[key] ? 1 : 0) : patch[key]);
      }
      sets.push("updated_at = ?");
      binds.push(now(), rowId);
      // A patch naming one end of the window was validated against the
      // stored other end, so the window it read rides in the statement:
      // two admins moving opposite ends each validated against the old
      // window and together stored an inverted one answering ok. IS
      // keeps a cleared (NULL) end comparable. A patch naming no date
      // read nothing it writes back, so it still lands beside a racing
      // rename — only the window is guarded, not the whole row.
      const touchesWindow = patch.startsOn !== undefined || patch.endsOn !== undefined;
      const guard = touchesWindow ? " AND starts_on IS ? AND ends_on IS ?" : "";
      if (touchesWindow) binds.push(window.starts_on ?? null, window.ends_on ?? null);
      const updated = await env.DB.prepare(
        `UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?${guard}`,
      ).bind(...binds).run();
      if (Number((updated as any)?.meta?.changes ?? 0) > 0) return "landed";
      // Zero rows: the row was deleted under the edit, or its window
      // moved. Re-read to tell them apart — gone is the 404 the read
      // above would have answered, and neither writes an audit row for
      // an edit that landed nowhere (the old write ignored its row
      // count and answered 200 with a null cohort/semester).
      const current = await env.DB.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(rowId).first().catch(() => null);
      return current ? "changed" : "gone";
    };
    const cohortPatch = path.match(/^\/v1\/admin\/cohorts\/([^/]+)$/);
    if (request.method === "PATCH" && cohortPatch) {
      const cohortId = normalizeCohortId(safeDecodePathSegment(cohortPatch[1]));
      if (cohortId && outsideNamed(cohortId)) return namedRefusal("That cohort");
      // A batch_admin edits their own batch's label/flags; archiving a batch
      // (status) stays an instance act.
      if (!cohortId || !actor.canManageBatch(cohortId)) return forbidden();
      if (!cohortId || cohortId === SHARED_COHORT) return json({ error: "No such cohort", code: "cohort_unknown" }, 404, origin, log);
      const existing = await env.DB.prepare("SELECT id, starts_on, ends_on FROM cohorts WHERE id = ?").bind(cohortId).first<{ id: string; starts_on: string | null; ends_on: string | null }>().catch(() => null);
      if (!existing) return json({ error: "No such cohort", code: "cohort_unknown" }, 404, origin, log);
      const parsed = parseCohortPatch(await readJson(request).catch(bodyFallback(null)), { startsOn: existing.starts_on, endsOn: existing.ends_on });
      if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
      if (parsed.value.status !== undefined && !actor.isInstance) return forbidden();
      const landed = await applyPatch("cohorts", cohortId, parsed.value, existing);
      if (landed === "gone") return json({ error: "No such cohort", code: "cohort_unknown" }, 404, origin, log);
      if (landed === "changed") {
        return json(
          { error: "This cohort changed since you read it. Reload it and re-apply your edit.", code: "cohort_changed" },
          409, origin, log,
        );
      }
      await auditLog(env, session.user.id, "update_cohort", cohortId, parsed.value as Record<string, unknown>, log);
      const registry = await readCohortRegistry(env.DB);
      return json({ ok: true, cohort: registry.find((c) => c.id === cohortId) ?? null }, 200, origin, log);
    }
    const semesterPatch = path.match(/^\/v1\/admin\/semesters\/([^/]+)$/);
    if (request.method === "PATCH" && semesterPatch) {
      const semesterId = normalizeSemesterId(safeDecodePathSegment(semesterPatch[1]));
      if (!semesterId) return json({ error: "No such semester", code: "semester_unknown" }, 404, origin, log);
      const existing = await env.DB.prepare("SELECT id, cohort_id, starts_on, ends_on FROM semesters WHERE id = ?").bind(semesterId).first<{ id: string; cohort_id: string; starts_on: string | null; ends_on: string | null }>().catch(() => null);
      if (!existing) return json({ error: "No such semester", code: "semester_unknown" }, 404, origin, log);
      if (outsideNamed(existing.cohort_id)) return namedRefusal("That semester");
      if (outsideNamedSemester(existing.id)) return namedRefusal("That semester");
      if (!actor.canManageBatch(existing.cohort_id, existing.id)) return forbidden();
      const parsed = parseCohortPatch(await readJson(request).catch(bodyFallback(null)), { startsOn: existing.starts_on, endsOn: existing.ends_on });
      if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
      const landed = await applyPatch("semesters", semesterId, parsed.value, existing);
      if (landed === "gone") return json({ error: "No such semester", code: "semester_unknown" }, 404, origin, log);
      if (landed === "changed") {
        return json(
          { error: "This semester changed since you read it. Reload it and re-apply your edit.", code: "semester_changed" },
          409, origin, log,
        );
      }
      await auditLog(env, session.user.id, "update_semester", semesterId, { cohortId: existing.cohort_id, ...parsed.value }, log);
      const registry = await readCohortRegistry(env.DB);
      return json({ ok: true, semester: registry.find((c) => c.id === existing.cohort_id)?.semesters.find((x) => x.id === semesterId) ?? null }, 200, origin, log);
    }
    return json({ error: "Not found" }, 404, origin, log);
  }

  /* ── Staff grants: who administers which batch ──
   * The write side of staff-scope.ts. Granting is strictly downward
   * (mayGrant): instance_admin grants anything, a batch_admin grants
   * content_admin inside their own batch, a content_admin grants nothing.
   * Lists are scoped the same way: a batch_admin sees their batch's grants,
   * never another batch's staff roster. */
  if (path === "/v1/admin/staff-grants" || path.startsWith("/v1/admin/staff-grants/")) {
    if (!actor.isStaff) return forbidden();
    if (request.method === "GET" && path === "/v1/admin/staff-grants") {
      const userId = url.searchParams.get("userId");
      // Absent is every grant in scope; userId= used to drop the filter
      // and list the whole staff roster answering ok.
      if (userId !== null && !userId.trim()) return json({ error: "userId must name a user or be omitted" }, 400, origin, log);
      const cohort = actor.pairFilterFor("g.cohort_id", "g.semester_id", url.searchParams.get("cohort"), "manage", namedPair);
      if (!cohort.ok) return forbidden();
      // A global grant has no cohort: only the pathless/all instance
      // door lists those. The OR used to ride along under a named
      // workspace filter, so batch-61's staff page listed every
      // global grant beside its own.
      const cohortSelection = (url.searchParams.get("cohort") ?? "").trim().toLowerCase();
      const globalClause = actor.isInstance && !namedWorkspace && (!cohortSelection || cohortSelection === "all")
        ? " OR g.cohort_id IS NULL" : "";
      const rows = await env.DB.prepare(
        `SELECT g.*, u.username, u.display_name FROM staff_grants g JOIN users u ON u.id = g.user_id
          WHERE g.revoked_at IS NULL AND (1 = 1${cohort.clause}${globalClause})${userId ? " AND g.user_id = ?" : ""}
          ORDER BY g.cohort_id, g.role, u.username LIMIT 500`,
      ).bind(...cohort.params, ...(userId ? [userId] : [])).all<Record<string, unknown>>().catch(() => ({ results: [] as Record<string, unknown>[] }));
      return json({ grants: (rows.results ?? []).map(grantView), scope: { global: actor.scope.global, batches: actor.batches, pairs: actor.pairs, grants: actor.grants, instance: actor.isInstance } }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/staff-grants") {
      const parsed = parseGrantInput(await readJson(request).catch(bodyFallback(null)));
      if (!parsed.ok) return json({ error: parsed.error, code: parsed.code }, 400, origin, log);
      const grant = parsed.value;
      if (outsideNamed(grant.cohortId)) return namedRefusal("That grant");
      // A whole-batch (or sibling-semester) grant minted inside a
      // named semester would escape the slice the URL named.
      if (outsideNamedSemester(grant.semesterId)) return namedRefusal("That grant");
      if (!actor.mayGrant(grant.role, grant.cohortId, grant.semesterId)) return forbidden();
      // The panel names a username; API callers may name the id. Either
      // resolves to the same row, and the grant always stores the id.
      let target = await adminUserRow(env, grant.userId);
      if (!target) {
        const byName = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(grant.userId).first<{ id: string }>().catch(() => null);
        if (byName) { grant.userId = byName.id; target = await adminUserRow(env, grant.userId); }
      }
      if (!target) return json({ error: "User not found" }, 404, origin, log);
      if (grant.cohortId) {
        const cohortRow = await env.DB.prepare("SELECT id, status FROM cohorts WHERE id = ?").bind(grant.cohortId).first<{ id: string; status: string }>().catch(() => null);
        if (!cohortRow && grant.cohortId !== cohortSettings().defaultCohort) return json({ error: "No such cohort", code: "cohort_unknown" }, 404, origin, log);
        if (cohortRow && cohortRow.status !== "active") return json({ error: "That cohort is archived", code: "cohort_archived" }, 400, origin, log);
        // A scoped grantor may only appoint from inside the batch: the grant
        // alone opens the batch (every semester) to its holder, so naming a
        // non-member would bypass the membership checklist. An instance
        // admin, who controls membership itself, may appoint an external
        // teacher with no membership. See targetIsCohortMember.
        if (!actor.isInstance && !(await targetIsCohortMember(env.DB, grant.userId, grant.cohortId))) {
          return json({ error: GRANT_TARGET_NOT_MEMBER, code: "grant_target_not_member" }, 403, origin, log);
        }
        if (grant.semesterId) {
          if (!(await semesterInCohort(env.DB, grant.cohortId, grant.semesterId))) {
            return json({ error: "No such semester in that cohort", code: "grant_semester_unknown" }, 400, origin, log);
          }
          // A grantor whose reach is only this semester appoints from
          // inside it: naming a sibling-semester student would pull
          // them into this semester's staff past its people boundary.
          if (!actor.isInstance && !actor.canManageBatch(grant.cohortId)
            && !(await targetInSemester(env.DB, grant.userId, grant.cohortId, grant.semesterId))) {
            return json({ error: GRANT_TARGET_NOT_MEMBER, code: "grant_target_not_member" }, 403, origin, log);
          }
        }
      }
      const findExisting = async (): Promise<{ id: string } | null> => {
        try {
          return await env.DB.prepare(
            "SELECT id FROM staff_grants WHERE user_id = ? AND role = ? AND revoked_at IS NULL AND ((cohort_id IS NULL AND ? IS NULL) OR cohort_id = ?) AND ((semester_id IS NULL AND ? IS NULL) OR semester_id = ?)",
          ).bind(grant.userId, grant.role, grant.cohortId, grant.cohortId, grant.semesterId, grant.semesterId).first<{ id: string }>();
        } catch (error) {
          // Pre-0073 the column is absent and every grant is whole-batch;
          // a semester grant cannot be minted there at all.
          if (grant.semesterId || !/no such column:[^\n]*semester_id/i.test(error instanceof Error ? error.message : String(error))) throw error;
          return env.DB.prepare(
            "SELECT id FROM staff_grants WHERE user_id = ? AND role = ? AND revoked_at IS NULL AND ((cohort_id IS NULL AND ? IS NULL) OR cohort_id = ?)",
          ).bind(grant.userId, grant.role, grant.cohortId, grant.cohortId).first<{ id: string }>().catch(() => null);
        }
      };
      const grantViewOf = (grantIdValue: string) => grantView({ id: grantIdValue, user_id: grant.userId, username: target.username, display_name: target.display_name, role: grant.role, cohort_id: grant.cohortId, semester_id: grant.semesterId, note: grant.note, granted_at: now() });
      const existing = await findExisting().catch(() => null);
      if (existing) return json({ ok: true, id: existing.id, alreadyGranted: true, grant: grantViewOf(existing.id) }, 200, origin, log);
      const grantId = id();
      // Guarded insert: a concurrent duplicate grant lands between the
      // read above and this write, and the live-grant unique index turned
      // the loser into a 500 (or a duplicate row where the index is not
      // yet adopted). The loser inserts nothing and reports the winner.
      const inserted = grant.semesterId
        ? await env.DB.prepare(
          `INSERT INTO staff_grants (id, user_id, cohort_id, semester_id, role, granted_by, granted_at, note)
           SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS
             (SELECT 1 FROM staff_grants WHERE user_id = ? AND role = ? AND revoked_at IS NULL
                AND cohort_id = ? AND semester_id = ?)`,
        ).bind(grantId, grant.userId, grant.cohortId, grant.semesterId, grant.role, session.user.id, now(), grant.note,
          grant.userId, grant.role, grant.cohortId, grant.semesterId).run()
        : await env.DB.prepare(
          `INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_by, granted_at, note)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS
             (SELECT 1 FROM staff_grants WHERE user_id = ? AND role = ? AND revoked_at IS NULL
                AND ((cohort_id IS NULL AND ? IS NULL) OR cohort_id = ?) AND semester_id IS NULL)`,
        ).bind(grantId, grant.userId, grant.cohortId, grant.role, session.user.id, now(), grant.note,
          grant.userId, grant.role, grant.cohortId, grant.cohortId).run().catch(async (error) => {
          // Pre-0073: no semester column, and every grant is whole-batch.
          if (!/no such column:[^\n]*semester_id/i.test(error instanceof Error ? error.message : String(error))) throw error;
          return env.DB.prepare(
            `INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_by, granted_at, note)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS
               (SELECT 1 FROM staff_grants WHERE user_id = ? AND role = ? AND revoked_at IS NULL
                  AND ((cohort_id IS NULL AND ? IS NULL) OR cohort_id = ?))`,
          ).bind(grantId, grant.userId, grant.cohortId, grant.role, session.user.id, now(), grant.note,
            grant.userId, grant.role, grant.cohortId, grant.cohortId).run();
        });
      if ((inserted.meta?.changes ?? 0) === 0) {
        const winner = await findExisting().catch(() => null);
        if (winner) return json({ ok: true, id: winner.id, alreadyGranted: true, grant: grantViewOf(winner.id) }, 200, origin, log);
        return json({ error: "That grant raced a revoke; retry", code: "grant_raced_revoke" }, 409, origin, log);
      }
      // A cohort-bound grant replaces the legacy GLOBAL content tier: leaving
      // the user_scopes row would keep the holder global and the separation
      // would be a label, not a boundary. That replacement is a demotion of a
      // global holder, so only an instance admin may trigger it: a batch_admin
      // granting content_admin in their own batch must not be able to strip a
      // global content_admin down to that one batch (the scoped grant simply
      // adds nothing the holder does not already reach).
      let clearedLegacy = false;
      if (actor.isInstance && grant.cohortId && grant.role !== "instance_admin") {
        const cleared = await env.DB.prepare("DELETE FROM user_scopes WHERE user_id = ? AND scope = 'content_admin'").bind(grant.userId).run().catch(() => null);
        clearedLegacy = Number(cleared?.meta?.changes ?? 0) > 0;
        if (clearedLegacy) {
          await env.DB.prepare("UPDATE staff_grants SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND cohort_id IS NULL AND role = 'content_admin' AND revoked_at IS NULL")
            .bind(now(), session.user.id, grant.userId).run().catch(() => undefined);
        }
      }
      await auditLog(env, session.user.id, "grant_staff", grant.userId, { role: grant.role, cohortId: grant.cohortId, semesterId: grant.semesterId, clearedLegacyGlobal: clearedLegacy }, log);
      return json({ ok: true, id: grantId, clearedLegacyGlobal: clearedLegacy, grant: grantViewOf(grantId) }, 201, origin, log);
    }
    const revokeMatch = path.match(/^\/v1\/admin\/staff-grants\/([^/]+)$/);
    if (request.method === "DELETE" && revokeMatch) {
      const grantId = safeDecodePathSegment(revokeMatch[1]);
      const row = await env.DB.prepare("SELECT * FROM staff_grants WHERE id = ? AND revoked_at IS NULL").bind(grantId)
        .first<{ id: string; user_id: string; cohort_id: string | null; semester_id?: string | null; role: string }>().catch(() => null);
      if (!row) return json({ error: "No such grant", code: "grant_unknown" }, 404, origin, log);
      if (outsideNamed(row.cohort_id) || outsideNamedSemester(row.semester_id ?? null)) return json({ error: "No such grant", code: "grant_unknown" }, 404, origin, log);
      // Revoking needs the same reach granting did, and never your own
      // instance grant (an instance must not lock itself out by accident).
      if (row.user_id === session.user.id && row.role === "instance_admin") return json({ error: "You cannot revoke your own instance admin grant" }, 400, origin, log);
      const role = row.role as "instance_admin" | "batch_admin" | "content_admin";
      if (!actor.isInstance && !actor.mayGrant(role, row.cohort_id, row.semester_id ?? null)) return forbidden();
      // The revoke is the claim (round 136): the guarded UPDATE already
      // stopped a second revoke moving revoked_at, but its row count
      // was ignored, so a racing revoke answered ok with a second
      // audit attributing the removal to an admin who removed
      // nothing. Only a landed claim audits; one landing nowhere
      // answers the same not-found a grant read already-revoked gets.
      const claimed = await env.DB.prepare("UPDATE staff_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL")
        .bind(now(), session.user.id, grantId).run();
      if (Number(claimed?.meta?.changes ?? 0) === 0) return json({ error: "No such grant", code: "grant_unknown" }, 404, origin, log);
      // A global grant's legacy mirror is the same power spelled the old
      // way; leaving it re-added the tier on the next request and the
      // revoke changed nothing (scope-sync.ts).
      if (row.cohort_id === null) {
        await clearLegacyGlobalTier(env.DB, { userId: row.user_id, role: row.role, nowMs: now() });
      }
      await auditLog(env, session.user.id, "revoke_staff", row.user_id, { role: row.role, cohortId: row.cohort_id, semesterId: row.semester_id ?? null }, log);
      return json({ ok: true }, 200, origin, log);
    }
    return json({ error: "Not found" }, 404, origin, log);
  }

  if (request.method === "GET" && path === "/v1/admin/me") {
    const anyBatch = actor.isInstance || actor.managePairs.length > 0;
    const wholeBatch = actor.isInstance || actor.batches.some((c) => actor.canManageBatch(c));
    return json({ user: adminPublicUser(session.user), scope: {
      global: actor.scope.global, instance: actor.isInstance, batches: actor.batches,
      pairs: actor.pairs, grants: actor.grants, cohort: cohortOf(env), semester: env.SEMESTER ?? null,
    }, capabilities: {
      manageUsers: anyBatch, manageContent: actor.isStaff,
      approveContent: anyBatch, publishDirect: anyBatch,
      // Stats are cohort-counted for a scoped admin (their batches only),
      // so the dashboard is a batch surface; audit has no cohort
      // dimension and stays instance-only.
      viewStats: anyBatch, viewAudit: actor.isInstance, manageSessions: anyBatch,
      // Bulk storage: adopt-folder, backfill, copy-prefix, gc-orphans,
      // discard-staged, manifest rebuilds. Every one writes straight to
      // the content R2 bucket — through the cohort-scoped bucket view,
      // so publish-tier in a batch is confined to that batch's prefix
      // and the routes gate on exactly that. The studio needs its own
      // name for it — gating these on `manageUsers` was a proxy that
      // read as a coincidence and would break silently if the
      // capability set were ever split.
      bulkStorage: wholeBatch,
      // The instance-owner surfaces: audit, analytics, health, email,
      // config, billing plans, AI settings. Every one is gated behind
      // isAdmin on its route, and the admin nav used to say `isAdmin`
      // itself. One flag for the group, for the same reason
      // `bulkStorage` exists: a gate that names the thing it needs does
      // not read as a coincidence, and the nav stops caring what a role
      // is called.
      manageInstance: actor.isInstance,
    },
    // The one `worker.*` fact the panel itself needs, projected as a single
    // boolean to signed-in staff only (this whole namespace is gated by
    // isAdminOrContent in index.ts; students and anonymous callers never
    // reach here, and /v1/config still drops `worker` whole). Deferred
    // admin sections auto-load on arrival when this is true and the admin
    // has not explicitly turned auto-load off — a paid account's quota
    // carries idle admin visits, a free one keeps the click-to-load bar.
    instance: { paidPlan: isPaidPlan() },
    }, 200, origin, log);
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
      // One statement for the three answers (instance-version.ts);
      // a half-migrated database keeps the per-table fallbacks there.
      const { recorded, schema, upgrades } = await readInstanceVersionSnapshot(env.DB, 10);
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
      // A present-but-invalid note refuses: it used to clip at 500 or
      // drop to null while the version record answered ok.
      if (body?.note !== undefined && body?.note !== null && (typeof body.note !== "string" || body.note.length > 500)) {
        return json({ error: "note must be a string of at most 500 characters" }, 400, origin, log);
      }
      const note = typeof body?.note === "string" ? body.note : null;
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
        warnings: [],
        setup: {
          command: "npx wrangler r2 bucket create osler-content-backup",
          config: "[[r2_buckets]]\nbinding = \"CONTENT_BACKUP\"\nbucket_name = \"osler-content-backup\"",
          note: "Create the bucket, add that block to cloudflare/worker/wrangler.toml, and redeploy. Until then content has no second copy.",
        },
      }, 200, origin, log);
    }
    const listed = await listContentBackups(env);
    if (!listed.ok) return json({ error: listed.message, reason: listed.reason }, 409, origin, log);
    // The listing alone cannot say a cohort was never run, or that a run
    // names a cohort nobody knows (a typo, listing as complete). The
    // warnings say both, beside the runs they qualify.
    const coverage = await backupCohortCoverage(env);
    const warnings = contentBackupWarnings({ ...coverage, runs: listed.runs });
    return json({ ok: true, binding: true, runs: listed.runs, warnings }, 200, origin, log);
  }

  if (path === "/v1/admin/instance/content-backup" && request.method === "POST") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    const body = await readJson(request);
    // Absent/non-string action used to mean "start": a malformed call
    // minted a backup run instead of refusing. Only a named action acts.
    const action = parseOptionalEnum(body?.action, ["start", "chunk", "verify", "restore", "restore-dry-run", "restore-abandon"] as const);
    if (action === "start") {
      const runId = id();
      const started = await startContentBackup(env, { runId, now: now() });
      if (!started.ok) return json({ error: started.message, reason: started.reason }, 409, origin, log);
      // A mistyped cohort in the path starts happily and finishes as a
      // config-only run that lists as complete. It is not refused — the
      // registry may lag a real tree, and a copy beats no copy — but it
      // is named at the moment it starts, not discovered at restore.
      const cohort = cohortOf(env);
      const coverage = await backupCohortCoverage(env);
      const warning = coverage.knownCohorts.includes(cohort)
        ? null
        : {
            code: "unknown_cohort_run" as const,
            cohort,
            runId,
            message: `Cohort ${cohort} is not one this instance knows. If that name is a typo, this run will copy only the instance config and still list as complete, covering no real tree.`,
          };
      await auditLog(env, String(session.user.id), "content_backup_started", null, { runId, cohort, unknownCohort: Boolean(warning) }, log);
      return json({ ok: true, runId, cohort, cursor: null, done: false, objects: 0, bytes: 0, ...(warning ? { warning } : {}) }, 200, origin, log);
    }
    if (action === "chunk") {
      const runId = typeof body?.runId === "string" ? body.runId.trim() : "";
      if (!runId) return json({ error: "runId is required" }, 400, origin, log);
      const cursor = parseBackupCursor(body?.cursor);
      if (cursor === undefined) return json({ error: "cursor must be a non-empty string or null" }, 400, origin, log);
      const limit = parseBulkLimit(body?.limit, 20);
      if (limit === null) return json({ error: "limit must be an integer from 1 to 40" }, 400, origin, log);
      const chunk = await backupChunk(env, { runId, cursor, limit, now: now() });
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
      const runId = typeof body?.runId === "string" ? body.runId.trim() : "";
      if (!runId) return json({ error: "runId is required" }, 400, origin, log);
      const cursor = parseBackupCursor(body?.cursor);
      if (cursor === undefined) return json({ error: "cursor must be a non-empty string or null" }, 400, origin, log);
      const limit = parseBulkLimit(body?.limit, 128, 128);
      if (limit === null) return json({ error: "limit must be an integer from 1 to 128" }, 400, origin, log);
      // A page is asked for by naming a cursor OR a limit: limit alone
      // used to be ignored and the full read-back ran. Neither named
      // keeps the legacy whole-run verify (which still refuses past
      // one page inside verifyContentBackup).
      const page = body?.cursor !== undefined || body?.limit !== undefined ? { cursor, limit } : undefined;
      const verified = await verifyContentBackup(env, runId, page);
      if (!verified.ok) return json({ error: verified.message, reason: verified.reason }, 409, origin, log);
      await auditLog(env, String(session.user.id), verified.done && !page?.cursor ? "content_backup_verified" : "content_backup_verify_page", null, {
        runId,
        checked: verified.checked,
        hashed: verified.hashed,
        sizeChecked: verified.sizeChecked,
        missing: verified.missing.length,
        mismatched: verified.mismatched.length,
        cursor: page?.cursor ?? null,
        nextCursor: verified.nextCursor,
        complete: verified.complete,
      }, log);
      return json({ ...verified, ok: true }, 200, origin, log);
    }
    if (action === "restore-abandon") {
      // The escape hatch for a restore that died: clear the marker on purpose,
      // having said out loud that the objects already written are not reverted.
      const abandoned = await abandonContentRestore(env);
      if (!abandoned.ok) return json({ error: abandoned.message, reason: abandoned.reason }, 409, origin, log);
      if (abandoned.abandoned) {
        await auditLog(env, String(session.user.id), "content_restore_abandoned", null, {
          runId: abandoned.abandoned.runId,
          cursor: abandoned.abandoned.cursor,
          restored: abandoned.abandoned.restored,
        }, log);
      }
      return json({ ok: true, abandoned: abandoned.abandoned }, 200, origin, log);
    }
    if (action === "restore" || action === "restore-dry-run") {
      const runId = typeof body?.runId === "string" ? body.runId.trim() : "";
      if (!runId) return json({ error: "runId is required" }, 400, origin, log);
      const cursor = parseBackupCursor(body?.cursor);
      if (cursor === undefined) return json({ error: "cursor must be a non-empty string or null" }, 400, origin, log);
      const limit = parseBulkLimit(body?.limit, 20);
      if (limit === null) return json({ error: "limit must be an integer from 1 to 40" }, 400, origin, log);
      const dryRun = action === "restore-dry-run";
      const restored = await restoreContentBackup(env, { runId, dryRun, cursor, limit });
      if (!restored.ok) {
        return json({
          error: restored.message,
          reason: restored.reason,
          // A refusal that knows what failed says so: "nothing restored" with
          // the corrupt list is actionable, the same refusal without it is a
          // dead end.
          ...(restored.corrupted ? { corrupted: restored.corrupted, skipped: restored.skipped, restored: restored.restored, nextCursor: restored.nextCursor, done: restored.done, total: restored.total } : {}),
          ...(restored.cursor !== undefined ? { cursor: restored.cursor, unfinishedRunId: restored.unfinishedRunId ?? null } : {}),
        }, 409, origin, log);
      }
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
    return json({ error: "action must be start, chunk, verify, restore, restore-dry-run or restore-abandon" }, 400, origin, log);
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
      if (!emailProviderReady(emailEnv(env)) || !env.APP_ORIGIN) return json({ error: "Email is not configured" }, 400, origin, log);
      let to: string | null = session.user.email;
      try {
        const body = (await readBodyOrNull(request)) as { to?: unknown } | null;
        // Absent is the admin's own address; a present-but-unusable
        // recipient used to fall back to that same address and send
        // answering ok — a send nobody addressed.
        if (body !== null && (typeof body !== "object" || Array.isArray(body))) {
          return json({ error: "Invalid email address" }, 400, origin, log);
        }
        if (body?.to !== undefined) {
          if (typeof body.to !== "string" || body.to.trim() === "") {
            return json({ error: "Invalid email address" }, 400, origin, log);
          }
          const candidate = body.to.trim().toLowerCase();
          if (!/^[^\s@<>,;:"']+@[^\s@<>,;:"']+\.[^\s@<>,;:"']+$/.test(candidate) || candidate.length > 254) {
            return json({ error: "Invalid email address" }, 400, origin, log);
          }
          to = candidate;
        }
      } catch (error) {
        // A body refusal (duplicate/case-variant key) names a recipient
        // the caller sent; swallowing it sent to the admin instead.
        rethrowBodyRefusal(error);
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
      // Stats and log ride one statement (admin-reads.ts); the relay
      // health probe is the only parallel read left.
      const [{ stats: statsRow, log: logRows }, relayHealth] = await Promise.all([
        readAdminEmailLog(env.DB, todayMs).catch(() => ({ stats: null, log: [] })),
        (async () => {
          try {
            if (env.EMAIL) {
              const r = await env.EMAIL.fetch("https://osler-email/health", { signal: AbortSignal.timeout(5000) });
              return { ok: r.ok, status: r.status };
            }
            if (env.EMAIL_WORKER_URL) {
              const r = await fetch(`${env.EMAIL_WORKER_URL.trim().replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(5000), redirect: "manual" });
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
          mode: emailProviderName(emailEnv(env)),
          binding: !!env.EMAIL,
          relayUrl: env.EMAIL_WORKER_URL ?? null,
          resendConfigured: !!(env.RESEND_API_KEY && env.EMAIL_FROM),
          ready: emailProviderReady(emailEnv(env)),
        },
        relayHealth,
        stats: {
          total: Number(statsRow?.total) || 0,
          today: Number(statsRow?.today) || 0,
          failed: Number(statsRow?.failed) || 0,
          lastSentAt: statsRow?.last_at ? Number(statsRow.last_at) : null,
        },
        log: logRows.map((r: any) => ({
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

  /* ── Nav badges ──
   *
   * The shell's two counts (pending review, open tickets) in one query.
   * This replaces a full pending-queue fetch (no LIMIT, every column, a
   * users JOIN) plus a ticket-list page on every admin navigation. The
   * pending half honours ?cohort= exactly like /content/pending, and
   * in a named workspace the ticket/semester counts confine to that
   * batch too — the badge used to count every batch's queue under a
   * batch URL while the echo named the batch. */
  if (request.method === "GET" && path === "/v1/admin/badges") {
    if (!actor.isStaff) return forbidden();
    const cohort = actor.pairFilterFor(contentCohortColumn("co.cohort_id"), "co.semester_id", url.searchParams.get("cohort") ?? namedWorkspace, "publish", namedPair);
    if (!cohort.ok) return forbidden();
    // Semester requests are a people queue: the count is scoped to the
    // batches this actor holds people in (semester-requests.ts), so a
    // scoped admin's badge never counts another batch's asks and a
    // content_admin — who cannot decide them — sees zero. It rides the
    // badges statement as a third scalar subquery instead of a second
    // sequential read; an actor holding no batch spends no clause.
    const semesterScope = pendingSemesterRequestsScope(
      semesterRequestBatches(actor),
      confinePairsToNamed(semesterRequestPairs(actor), namedPair),
    );
    // The ticket badge counts the queue this actor can actually work:
    // every ticket for the pathless instance admin, the named batch's
    // in a named workspace, their batches' for a batch_admin, none for
    // a content_admin (no people tier).
    const ticketScope = ticketScopePredicate(
      confinePairsToNamed(actor.isInstance ? null : actor.managePairs, namedPair),
    );
    type BadgeRow = { pending_count: number; open_ticket_count: number; semester_request_count?: number };
    let row: BadgeRow | null;
    try {
      row = await env.DB.prepare(adminBadgesSql(cohort.clause, semesterScope?.sql, ticketScope.clause))
        .bind(...cohort.params, ...ticketScope.params, ...(semesterScope?.params ?? []))
        .first<BadgeRow>();
    } catch (error) {
      // A schema predating the ticket cohort stamp (no support_threads,
      // or no thread_id/user_id on tickets) cannot answer the scoped
      // ticket count; it reads zero and the other badges still answer.
      const ticketSchemaMissing = !!ticketScope.clause
        && /no such (table|column):\s*(support_threads|user_cohorts|t\.(thread_id|user_id))\b/i.test(error instanceof Error ? error.message : String(error));
      if (ticketSchemaMissing) {
        try {
          row = await env.DB.prepare(adminBadgesSql(cohort.clause, semesterScope?.sql, " AND 1 = 0"))
            .bind(...cohort.params, ...(semesterScope?.params ?? [])).first<BadgeRow>();
        } catch (retryError) {
          if (!semesterScope || !isMissingSemesterRequestsTable(retryError)) throw retryError;
          row = await env.DB.prepare(adminBadgesSql(cohort.clause, undefined, " AND 1 = 0"))
            .bind(...cohort.params).first<BadgeRow>();
        }
      } else {
        // Pre-0061 database: no semester queue yet, so its count is zero
        // and the other two badges still answer, exactly as the separate
        // count read behaved.
        if (!semesterScope || !isMissingSemesterRequestsTable(error)) throw error;
        row = await env.DB.prepare(adminBadgesSql(cohort.clause, undefined, ticketScope.clause))
          .bind(...cohort.params, ...ticketScope.params).first<BadgeRow>();
      }
    }
    const semesterRequestCount = Number(row?.semester_request_count ?? 0);
    return json({ pendingCount: Number(row?.pending_count ?? 0), openTicketCount: Number(row?.open_ticket_count ?? 0), semesterRequestCount, semesterRequests: semesterRequestCount }, 200, origin, log);
  }

  /* ── Stats ──
   *
   * Conditional aggregates: one scan per table instead of twelve COUNTs,
   * behind a 60s per-binding cache (admin-reads.ts). The payload is
   * unchanged; a count can lag a write by at most the TTL. */
  if (request.method === "GET" && path === "/v1/admin/stats") {
    if (!actor.isInstance && !actor.managePairs.length) return forbidden();
    // A named workspace confines even a super admin's stats to that
    // batch (the scoped core), never the instance aggregate under a
    // batch URL; pathless is the instance door.
    const statsPairs = confinePairsToNamed(actor.isInstance ? null : actor.managePairs, namedPair);
    // The cache key names the scope: a scoped payload must never answer
    // the instance admin (or another slice's admin) from the same slot.
    const cacheKey = statsPairs === null ? "stats" : `stats:${statsPairs.map((pair) => `${pair.cohortId}/${pair.semesterId ?? ""}`).sort().join(",")}`;
    const cached = adminStatsCache.get(env.DB, cacheKey, now());
    if (cached) return json(cached, 200, origin, log);
    // The core counts are one statement (readAdminStatsCore, or its
    // batch-confined twin); the exam counters stay beside it on their
    // own database and degrade to zero when the tables are absent — an
    // older Worker keeps working.
    const [core, exams] = await Promise.all([
      statsPairs === null ? readAdminStatsCore(env.DB, now()) : readScopedStatsCore(env.DB, now(), statsPairs),
      examAdminStats(env, statsPairs),
    ]);
    const payload = {
      userCount: core.userCount,
      sessionCount: core.sessionCount,
      contentCount: core.contentCount,
      pendingCount: core.pendingCount,
      publishedCount: core.publishedCount,
      draftCount: core.draftCount,
      guestCount: core.guestCount,
      ticketCount: core.ticketCount,
      ticketTotalCount: core.ticketTotalCount,
      // The longest-untouched active ticket, as a bare timestamp: the
      // assistant's stale-ticket card shows an age and a count, never a
      // subject, a message, or who filed it.
      stalestActiveTicketAt: core.stalestActiveTicketAt,
      activeExams: exams.activeExams,
      pendingGrading: exams.pendingGrading,
    };
    adminStatsCache.set(env.DB, cacheKey, payload, now());
    return json(payload, 200, origin, log);
  }

  /* ── Audit log ── */
  if (request.method === "GET" && path === "/v1/admin/audit") {
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    // A present-but-unusable page/limit refuses: clampInt read
    // page=garbage as page 1 and limit=9999 as 100, answering ok
    // with a different window than the one asked for (round 101,
    // the doors round 99 did not reach). Absent keeps 1/50.
    const pageParam = parseIntParam(url.searchParams.get("page"), 1, 100000);
    if (pageParam === null) return json({ error: "page must be an integer from 1 to 100000" }, 400, origin, log);
    const page = pageParam ?? 1;
    const action = (url.searchParams.get("action") || "").trim();
    // Actor/target search + date range. `q` matches actor username, actor
    // display name, target id, and action via LIKE; `from`/`to` are ms-epoch
    // bounds on created_at (same unit the audit writer stores).
    const q = (url.searchParams.get("q") || "").trim();
    // A clipped search matched a different actor set than the one typed,
    // and a garbage/negative/fractional bound read as "no bound" — the
    // whole log answering ok under a filter the admin believed was on.
    if (q.length > 100) return json({ error: "q must be at most 100 characters" }, 400, origin, log);
    // Absent is the whole log; a present-but-blank action/q/from/to
    // used to drop its constraint and answer that same whole log.
    const blankFilter = ["action", "q", "from", "to"].find((name) => {
      const raw = url.searchParams.get(name);
      return raw !== null && !raw.trim();
    });
    if (blankFilter) return json({ error: `${blankFilter} must name a value or be omitted` }, 400, origin, log);
    const bound = (name: string): number | null => {
      const raw = url.searchParams.get(name);
      if (raw === null) return 0;
      // Canonical digits only: Number() read from=1e3 and to=0x10 as
      // bounds nobody typed, answering ok under a different range.
      if (!/^(0|[1-9]\d*)$/.test(raw)) return null;
      const n = Number(raw);
      return Number.isSafeInteger(n) ? n : null;
    };
    const from = bound("from");
    const to = bound("to");
    if (from === null || to === null) return json({ error: "from and to must be non-negative ms-epoch integers" }, 400, origin, log);
    if (from > 0 && to > 0 && from > to) return json({ error: "from must not be after to" }, 400, origin, log);
    // Page size is client-selectable (Admin Settings → Behavior). Defaults to
    // the previous hardcoded 50 so existing links are unchanged.
    const limitParam = parseIntParam(url.searchParams.get("limit"), 1, 100);
    if (limitParam === null) return json({ error: "limit must be an integer from 1 to 100" }, 400, origin, log);
    const limit = limitParam ?? 50;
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
    // The total is counted without the users JOIN (an IN-subquery carries
    // the actor-name match) and cached for 60s per filter: paging through
    // the log no longer rescans it for a number that barely moves. The row
    // query keeps its JOIN — it is LIMITed and needs the actor names.
    const totalKey = adminAuditTotalKey({ action, q, from, to });
    const cachedTotal = adminAuditTotalCache.get(env.DB, totalKey, now());
    const countQuery = adminAuditCountQuery({ action, q, from, to, like: q ? `%${escapeLike(q)}%` : null });
    const [rows, total] = await Promise.all([
      env.DB.prepare(`SELECT a.*, u.username as actor_username, u.display_name as actor_display_name FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id ${where} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`).bind(...args, limit, offset).all(),
      cachedTotal !== undefined
        ? Promise.resolve(cachedTotal)
        : env.DB.prepare(countQuery.sql).bind(...countQuery.args).first<{ n: number }>()
            .then((r) => {
              const n = Number(r?.n ?? 0);
              adminAuditTotalCache.set(env.DB, totalKey, n, now());
              return n;
            }),
    ]);
    return json({ items: (rows.results || []).map((r: any) => ({ id: r.id, actorId: r.actor_id, actorUsername: r.actor_username ?? null, actorDisplayName: r.actor_display_name ?? null, action: r.action, targetId: r.target_id ?? null, detail: parseAuditDetail(r.detail), createdAt: r.created_at })), total, page, limit }, 200, origin, log);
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

  /* ── Manual announcement push ──
   * The admin-menu broadcast lives in R2 (in-app center); this queues
   * the same announcement as a push event (Eyad, 2026-12-30).
   * Super-admin only, instance door only, deduplicated by the
   * announcement id the panel minted, and a targeted announcement
   * resolves its username server-side so the push can only ever
   * reach that one account. */
  if (request.method === "POST" && path === "/v1/admin/notifications/push") {
    if (!isAdmin(session)) return forbidden();
    if (!rateLimitUser(session.user.id, "announcements_user")) {
      return json({ error: "Too many requests" }, 429, origin, { ...log, retryAfterSec: RATE_LIMIT_WINDOW_MS / 1000 });
    }
    const body = await readBodyOrNull(request);
    if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
    const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
    const announcementId = text(body.id, 80);
    const title = text(body.title, 160);
    const pushBody = text(body.body, 2000);
    if (!/^[A-Za-z0-9_-]+$/.test(announcementId) || !title || !pushBody) {
      return json({ error: "id, title and body are required" }, 400, origin, log);
    }
    let targetUserId: string | null = null;
    // The audience field fails closed (parseAnnouncementTarget, the
    // file filter's own parser): a present-but-unreadable target —
    // an array, a number — used to read as absent through text(),
    // and absent is the broadcast, so a push meant for one student
    // queued for everyone. Absent/null/blank stays the broadcast.
    const audience = parseAnnouncementTarget(body.targetUsername);
    if (!audience.ok) {
      return json({ error: "targetUsername must be a username, or omitted for a broadcast", code: "invalid_target" }, 400, origin, log);
    }
    const targetUsername = audience.target ?? "";
    if (targetUsername) {
      const row = await env.DB.prepare(
        "SELECT id FROM users WHERE lower(username) = lower(?) LIMIT 1",
      ).bind(targetUsername).first<{ id: string }>().catch(() => null);
      if (!row) return json({ error: "Target user not found", code: "target_not_found" }, 404, origin, log);
      targetUserId = row.id;
    }
    const queued = await queueAnnouncementPush(env, {
      id: announcementId,
      title,
      titleAr: text(body.titleAr, 160) || null,
      body: pushBody,
      bodyAr: text(body.bodyAr, 2000) || null,
      userId: targetUserId,
    }).catch(() => false);
    await auditLog(env, session.user.id, "announcement.push", announcementId, {
      targeted: targetUserId !== null, queued,
    });
    return json({ ok: true, queued }, 200, origin, log);
  }

/* ── Support tickets ── */
  if (pathUnder(path, "/v1/admin/tickets")) {
    // A batch_admin works their own batches' queue; the ticket cohort
    // predicate (thread stamp, else reporter membership) confines the
    // list and every by-id read/write. A content_admin has no people
    // tier and stays out.
    if (!actor.isInstance && !actor.managePairs.length) return forbidden();
    // A named workspace confines even an instance admin's queue to
    // that batch, exactly as the MCP ticket tools already did;
    // pathless is the instance/global door.
    const ticketScope = ticketScopePredicate(
      confinePairsToNamed(actor.isInstance ? null : actor.managePairs, namedPair),
    );
    const ticketInScope = async (ticketId: string): Promise<boolean> => {
      if (actor.isInstance && !namedWorkspace) return true;
      const row = await env.DB.prepare(`SELECT 1 AS ok FROM support_tickets t WHERE t.id = ?${ticketScope.clause}`)
        .bind(ticketId, ...ticketScope.params).first<any>().catch(() => null);
      return !!row;
    };
    const ticketPatch = path.match(/^\/v1\/admin\/tickets\/([^/]+)$/);
    const ticketThread = path.match(/^\/v1\/admin\/tickets\/([^/]+)\/thread$/);
    if (request.method === "GET" && ticketThread) {
      const tid = safeDecodePathSegment(ticketThread[1]);
      const rows = await env.DB.prepare(
        `SELECT t.* FROM support_tickets t WHERE (t.thread_id = ? OR t.id = ?) AND t.deleted_at IS NULL${ticketScope.clause} ORDER BY t.created_at ASC`
      ).bind(tid, tid, ...ticketScope.params).all();
      // Fail closed: a scoped admin (or a named workspace) naming a
      // thread outside the batches in scope (or one that does not
      // exist) gets the same refusal, never an empty list that reads
      // as "no such conversation".
      if ((!actor.isInstance || namedWorkspace) && !(rows.results || []).length) return forbidden();
      return json({ tickets: (rows.results || []).map(mapTicketRow) }, 200, origin, log);
    }
    if (request.method === "PATCH" && ticketPatch) {
      const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
      if (!Number.isInteger(body.expectedVersion)) return json({ error: "expectedVersion is required" }, 400, origin, log);
      const expectedVersion = body.expectedVersion as number;
      // Present-but-unknown status/reply used to be dropped while the
      // other half landed and the version bumped; an absent reply
      // cleared the stored one (only explicit null clears now), and an
      // over-long reply was silently cut at 2000 chars.
      const status = parseOptionalEnum(body.status, ["open", "in_progress", "resolved"] as const) ?? null;
      if (status === null && body.status !== undefined) return json({ error: "status must be open, in_progress or resolved" }, 400, origin, log);
      if (body.reply !== undefined && body.reply !== null && typeof body.reply !== "string") return json({ error: "reply must be a string or null" }, 400, origin, log);
      if (typeof body.reply === "string" && body.reply.trim().length > 2000) return json({ error: "reply must be at most 2000 characters" }, 400, origin, log);
      const reply = body.reply === undefined ? undefined : body.reply === null ? null : body.reply.trim() || null;
      if (!status && reply === undefined) return json({ error: "Nothing to update" }, 400, origin, log);
      const tid = safeDecodePathSegment(ticketPatch[1]);
      const existing = await env.DB.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(tid).first<any>();
      if (!existing || existing.deleted_at) return json({ error: "Ticket not found" }, 404, origin, log);
      if (!(await ticketInScope(tid))) return forbidden();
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
      // The owner hears about the update by push too, not only in-app
      // (Eyad, 2026-12-30). Subject only — never the reply text.
      if (existing.user_id && (nextReply != null || nextStatus !== existing.status)) {
        await queueTicketPush(env, {
          ticketId: tid,
          version: expectedVersion + 1,
          userId: existing.user_id,
          subject: String(existing.subject ?? ""),
        }).catch(() => {});
      }
      const joined = await env.DB.prepare(
        `SELECT t.*, u.username AS acct_username, u.display_name AS acct_display_name, u.email AS acct_email, u.role AS acct_role, u.created_at AS acct_created_at
         FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = ?`
      ).bind(tid).first<any>();
      return json({ ticket: mapTicketRow(joined ? { ...joined, status: nextStatus, reply: nextReply, updated_at: t, resolved_at: nextStatus === "resolved" ? t : null } : { ...existing, status: nextStatus, reply: nextReply, updated_at: t }) }, 200, origin, log);
    }
    if (request.method === "DELETE" && ticketPatch) {
      // Only resolved tickets may be deleted — an open report is actionable.
      const tid = safeDecodePathSegment(ticketPatch[1]);
      const existing = await env.DB.prepare("SELECT status, thread_id, deleted_at, version FROM support_tickets WHERE id = ?").bind(tid).first<{ status: string; thread_id: string | null; deleted_at: number | null; version: number | null }>();
      if (!existing || existing.deleted_at) return json({ error: "Ticket not found" }, 404, origin, log);
      if (!(await ticketInScope(tid))) return forbidden();
      const existingThreadId = existing.thread_id ?? tid;
      if (existing.status !== "resolved") return json({ error: "Only resolved tickets can be deleted" }, 409, origin, log);
      const t = now();
      // The soft-delete is the claim, guarded on the snapshot the
      // refusal above read — still resolved, undeleted, same version
      // the PATCH door bumps. Unguarded, a ticket reopened in the
      // window deleted past the only-resolved refusal, a reply edited
      // while resolved deleted unseen, and a racing delete answered
      // ok with a second audit. A claim landing nowhere re-reads and
      // answers the refusal now true; nothing is written or audited.
      const claimed = await env.DB.prepare(
        "UPDATE support_tickets SET deleted_at = ?, updated_at = ?, version = COALESCE(version, 0) + 1 WHERE id = ? AND status = 'resolved' AND deleted_at IS NULL AND COALESCE(version, 1) = ?"
      ).bind(t, t, tid, Number(existing.version ?? 1)).run();
      if ((claimed.meta?.changes ?? 0) === 0) {
        const current = await env.DB.prepare("SELECT status, deleted_at FROM support_tickets WHERE id = ?").bind(tid).first<{ status: string; deleted_at: number | null }>();
        if (!current || current.deleted_at) return json({ error: "Ticket not found" }, 404, origin, log);
        if (current.status !== "resolved") return json({ error: "Only resolved tickets can be deleted" }, 409, origin, log);
        return json({ error: "Ticket changed; reload before saving" }, 409, origin, log);
      }
      try {
        // Guarded the same way: a student follow-up reopens only the
        // thread, so a thread no longer resolved holds a live message
        // this delete must not hide.
        await env.DB.prepare("UPDATE support_threads SET deleted_at = ?, updated_at = ? WHERE id = ? AND status = 'resolved' AND deleted_at IS NULL").bind(t, t, existingThreadId).run();
      } catch (normalizedError) {
        log.warn("support thread compatibility delete skipped", { error: String(normalizedError) });
      }
      await auditLog(env, session.user.id, "ticket.delete", ticketPatch[1], null);
      return json({ ok: true }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/admin/tickets") {
      const pageParam = parseIntParam(url.searchParams.get("page"), 1, 100000);
      if (pageParam === null) return json({ error: "page must be an integer from 1 to 100000" }, 400, origin, log);
      const page = pageParam ?? 1;
      const statusParam = url.searchParams.get("status") || "";
      // Absent is every ticket; status= used to widen to that same list.
      if (url.searchParams.get("status") !== null && statusParam !== "active" && statusParam !== "all" && !TICKET_STATUSES.has(statusParam)) {
        return json({ error: "status must be active, open, in_progress, resolved or all" }, 400, origin, log);
      }
      const limitParam = parseIntParam(url.searchParams.get("limit"), 1, 100);
      if (limitParam === null) return json({ error: "limit must be an integer from 1 to 100" }, 400, origin, log);
      const limit = limitParam ?? 25;
      const sortParam = url.searchParams.get("sort");
      // Present-but-unknown sort refuses like status above, instead of
      // silently answering newest-first for a queue asked oldest-first.
      if (sortParam !== null && sortParam !== "newest" && sortParam !== "oldest" && sortParam !== "updated") {
        return json({ error: "sort must be newest, oldest or updated" }, 400, origin, log);
      }
      const offset = (page - 1) * limit;
      const activeOnly = statusParam === "active";
      const where = (activeOnly
        ? "WHERE t.status IN ('open', 'in_progress') AND t.deleted_at IS NULL"
        : TICKET_STATUSES.has(statusParam) ? "WHERE t.status = ? AND t.deleted_at IS NULL" : "WHERE t.deleted_at IS NULL") + ticketScope.clause;
      const binds: unknown[] = [...(!activeOnly && TICKET_STATUSES.has(statusParam) ? [statusParam] : []), ...ticketScope.params];
      // The filtered total and the open count are conditional
      // aggregates over one scan (admin-reads.ts), not two COUNT
      // statements over the same table.
      const countsFilter = activeOnly
        ? " AND status IN ('open', 'in_progress')"
        : TICKET_STATUSES.has(statusParam) ? " AND status = ?" : "";
      // Page and counts ride one statement (admin-reads.ts), empty
      // pages past the end included.
      const ticketPage = await readAdminTicketPage(env.DB, { where, countsFilter, ticketClause: ticketScope.clause, binds, limit, offset, sort: (sortParam ?? "newest") as "newest" | "oldest" | "updated" });
      return json({
        items: ticketPage.rows.map(mapTicketRow),
        total: ticketPage.total,
        openCount: ticketPage.openCount,
        page,
        limit,
      }, 200, origin, log);
    }
  }


  /* ── Users ── */
  if (pathUnder(path, "/v1/admin/users")) {
    if (!actor.isInstance && !actor.managePairs.length) return forbidden();
    // A scoped batch_admin may only touch people in their batches, and never
    // another staff member's account powers (role/password/sessions of an
    // admin are instance acts). Membership is the authority; the legacy
    // cohort column covers pre-0044 rows.
    const targetInScope = async (targetId: string): Promise<boolean> => {
      // A named workspace confines even an instance admin's people
      // by-id access to accounts in that batch; pathless is the
      // instance/global door (the MCP people tools mirror this).
      if (namedWorkspace) {
        // Named semester: the account's current slice must be that
        // semester; batch-wide/no-semester accounts stay in the
        // batch workspace, as the users list slices them.
        return namedSemester
          ? targetInSemester(env.DB, targetId, namedWorkspace, namedSemester).catch(() => false)
          : targetIsCohortMember(env.DB, targetId, namedWorkspace).catch(() => false);
      }
      if (actor.isInstance) return true;
      const memberships = await readUserMemberships(env.DB, targetId).catch(() => []);
      if (memberships.some((m) => actor.canManageBatch(m.cohortId, m.semesterId))) return true;
      // The membership pointer may be unset while the legacy mirror
      // names the pair's semester (usersPairPredicate's rule).
      for (const pair of actor.managePairs) {
        if (pair.semesterId && await targetInSemester(env.DB, targetId, pair.cohortId, pair.semesterId).catch(() => false)) return true;
      }
      // Legacy mirror only where no membership row exists for that
      // batch: a left row is a removal the mirror must not resurrect
      // (targetIsCohortMember states the rule once).
      for (const cohortId of actor.batches) {
        if (actor.canManageBatch(cohortId) && await targetIsCohortMember(env.DB, targetId, cohortId).catch(() => false)) return true;
      }
      return false;
    };
    // Credential/membership edits on a staff account are instance acts,
    // however the account also sits in the actor's batch as a student:
    // a scoped admin resetting the instance admin's password (or signing
    // them out, unverifying their address, re-homing their membership)
    // is a takeover, not people management. Plain students in scope
    // stay manageable; the instance admin is never refused here.
    const staffTargetRefused = async (targetId: string): Promise<boolean> =>
      !actor.isInstance && await targetHoldsStaffPower(env.DB, targetId);
    if (request.method === "GET" && path === "/v1/admin/users") {
      // Same refusal as the audit/ticket windows: a clamped page or
      // limit still paid this list's scans for a window nobody asked
      // for. Absent keeps 1/25, and the guest window below defaults
      // to the account window only when it is absent.
      const pageParam = parseIntParam(url.searchParams.get("page"), 1, 100000);
      if (pageParam === null) return json({ error: "page must be an integer from 1 to 100000" }, 400, origin, log);
      const page = pageParam ?? 1;
      const limitParam = parseIntParam(url.searchParams.get("limit"), 1, 100);
      if (limitParam === null) return json({ error: "limit must be an integer from 1 to 100" }, 400, origin, log);
      const limit = limitParam ?? 25;
      const guestPageParam = parseIntParam(url.searchParams.get("guestPage"), 1, 100000);
      if (guestPageParam === null) return json({ error: "guestPage must be an integer from 1 to 100000" }, 400, origin, log);
      const guestLimitParam = parseIntParam(url.searchParams.get("guestLimit"), 1, 100);
      if (guestLimitParam === null) return json({ error: "guestLimit must be an integer from 1 to 100" }, 400, origin, log);
      const offset = (page - 1) * limit;
      // Attribute filters + sort live in admin-users.ts (pure, unit-tested).
      // Every filter is tri-state ("1" / "0" / absent); a present-but-
      // unknown role/flag/sort refuses instead of dropping its
      // constraint and listing everybody answering ok.
      const usersParams = {
        q: url.searchParams.get("q"),
        role: url.searchParams.get("role"),
        hasPassword: url.searchParams.get("hasPassword"),
        hasGoogle: url.searchParams.get("hasGoogle"),
        hasEmail: url.searchParams.get("hasEmail"),
        hasKey: url.searchParams.get("hasKey"),
        verified: url.searchParams.get("verified"),
        sort: url.searchParams.get("sort"),
      };
      const usersFilterError = validateAdminUsersListParams(usersParams);
      if (usersFilterError) return json({ error: usersFilterError }, 400, origin, log);
      const guestsOnlyParam = url.searchParams.get("guestsOnly");
      if (guestsOnlyParam !== null && guestsOnlyParam !== "1" && guestsOnlyParam !== "0") {
        return json({ error: "guestsOnly must be 1 or 0" }, 400, origin, log);
      }
      // Membership, not the home-cohort column: a student checked into a
      // second batch lists there too (usersFilterFor). A database that has
      // not applied the cohort chain has no user_cohorts, so the same list
      // retries on the legacy column alone instead of 500ing.
      const listQuery = (membership: boolean) => buildAdminUsersListQuery({
        ...usersParams,
        // Absent narrows nothing: the list answered for every cohort before the
        // parameter existed, and it still does.
        cohort: (() => { const f = actor.usersFilterFor(url.searchParams.get("cohort"), cohortOf(env), membership, "manage", namedPair); return f.ok ? { all: !f.clause, cohort: f.cohort, clause: f.clause, params: f.params } : { all: false, cohort: "none", clause: " AND 1 = 0", params: [] }; })(),
      });
      // Page and total ride one statement (admin-reads.ts), scopes
      // included so a content admin is not listed as a student; the
      // pre-migration no-scopes shape is the reader's own retry.
      const runList = (membership: boolean) => {
        const { where, binds, orderBy } = listQuery(membership);
        return readAdminUserPage(env.DB, { where, binds, orderBy, limit, offset });
      };
      // Guest pagination refetches guests alone; skipping the account
      // queries keeps a guest page turn from re-reading the users list.
      const guestsOnly = guestsOnlyParam === "1";
      const { rows, total } = guestsOnly ? { rows: [], total: 0 } : await runList(true)
        .catch((error) => {
          if (!isMissingUserCohortsTable(error)) throw error;
          return runList(false);
        });
      // Guests (local-only sessions, reported via /v1/guest/presence) ride
      // along so the admin Users section shows every learner by name.
      // guest_presence lives in core; each guest's answered-question count
      // joins respondents on aid in the telemetry shard (core when
      // unsharded) — two queries because D1 can't join across databases.
      // Missing table (migration 0005 pending) yields an empty list, never
      // a 500.
      let guests: Array<{ aid: string; displayName: string; firstSeenAt: number; lastSeenAt: number; answers: number }> = [];
      // Guest presence carries no cohort stamp the writer fills, so a
      // named workspace (or an explicit ?cohort=<batch> selection)
      // cannot show its guests honestly — it shows none, rather than
      // every batch's anonymous tier under a batch URL. The
      // pathless/all instance door still lists them.
      const cohortSelection = (url.searchParams.get("cohort") ?? "").trim().toLowerCase();
      const showGuests = actor.isInstance && !namedWorkspace && (!cohortSelection || cohortSelection === "all");
      let guestTotal = 0;
      // Guests paginate independently of the account list: their own page,
      // page size defaulting to the account page size.
      const guestPage = guestPageParam ?? 1;
      const guestLimit = guestLimitParam ?? limit;
      const guestOffset = (guestPage - 1) * guestLimit;
      try {
        if (!showGuests) throw new Error("guests are instance-wide");
        const guestQ = (url.searchParams.get("q") || "").trim();
        const like = guestQ ? `%${escapeLike(guestQ)}%` : null;
        const where = like ? "WHERE display_name LIKE ? ESCAPE '\\' " : "";
        const binds: unknown[] = like ? [like] : [];
        // Page and total ride one statement (admin-reads.ts).
        const guestPageRead = await readAdminGuestPage(env.DB, { where, binds, limit: guestLimit, offset: guestOffset });
        const growsResults = guestPageRead.rows as Array<{ aid: string; display_name: string; first_seen_at: number; last_seen_at: number }>;
        guestTotal = guestPageRead.total;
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
      return json({ users: (rows as any[]).map(adminPublicUser), total, page, limit, guests, guestTotal, guestPage, guestLimit }, 200, origin, log);
    }
    const sessionsMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/sessions$/);
    if (sessionsMatch && request.method === "GET") {
      const targetId = sessionsMatch[1];
      if (!(await targetInScope(targetId))) return forbidden();
      const user = await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(targetId).first();
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      const rows = await env.DB.prepare("SELECT id, expires_at, created_at, revoked_at FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").bind(targetId).all();
      return json({ sessions: rows.results || [] }, 200, origin, log);
    }
    if (sessionsMatch && request.method === "DELETE") {
      const targetId = sessionsMatch[1];
      if (!(await targetInScope(targetId))) return forbidden();
      if (await staffTargetRefused(targetId)) return forbidden();
      const user = await adminUserRow(env, targetId);
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), targetId).run();
      await env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), targetId).run();
      // Sign-out-everywhere includes the long-lived api tokens, or the
      // offboarded/lost device keeps answering through MCP — and the
      // pending artifacts that mint fresh ones (an unexchanged OAuth
      // code, a handoff ticket, a login code, a reset link), and the
      // push rows that keep delivering titles to the signed-out
      // device.
      await revokeApiTokens(env.DB, targetId, now());
      await revokePendingCredentials(env.DB, targetId);
      await deletePushSubscriptions(env.DB, targetId);
      closeRealtimeSockets(env, ctx, targetId);
      await auditLog(env, session.user.id, "revoke_sessions", targetId, { username: user.username }, log);
      return json({ ok: true }, 200, origin, log);
    }
    const progressMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/progress$/);
    if (progressMatch && request.method === "GET") {
      const targetId = progressMatch[1];
      if (!(await targetInScope(targetId))) return forbidden();
      const targetUser = await env.DB.prepare("SELECT id, sync_shard FROM users WHERE id = ?").bind(targetId).first<SyncUser>();
      if (!targetUser) return json({ error: "User not found" }, 404, origin, log);
      const { docs } = await getAllDocuments(env, targetUser);
      const summary: Record<string, { recordCount: number; updatedAt: number }> = {};
      for (const kind of SYNC_KINDS) summary[kind] = { recordCount: Object.keys(docs[kind].records).length, updatedAt: docs[kind].updatedAt };
      return json(summary, 200, origin, log);
    }
    const cohortsMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/cohorts$/);
    if (cohortsMatch && request.method === "PUT") {
      // The membership checklist: the ONLY writer of a student's cohort
      // set. Students switch between what is checked here; they cannot
      // add themselves (PUT /v1/me/cohort only moves the session pointer
      // among live memberships). Instance admins only — the users block
      // above already refused everyone else.
      const targetId = cohortsMatch[1];
      if (!(await targetInScope(targetId))) return forbidden();
      if (await staffTargetRefused(targetId)) return forbidden();
      const body = await readBodyOrNull(request);
      if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
      const user = await adminUserRow(env, targetId);
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      const [registry, current] = await Promise.all([
        readCohortRegistry(env.DB),
        readUserMemberships(env.DB, targetId),
      ]);
      const plan = planMembershipChecklist({
        requested: body.cohortIds,
        primaryId: body.primaryId,
        registry,
        current: current.map((m) => m.cohortId),
      });
      if (!plan.ok) return json({ error: plan.error, code: plan.code }, 400, origin, log);
      if (!actor.isInstance && [...plan.added, ...plan.removed].some((c) => !actor.canManageBatch(c))) return forbidden();
      if (namedWorkspace && [...plan.added, ...plan.removed].some((c) => c !== namedWorkspace)) return namedRefusal("That membership change");
      if (namedWorkspace && plan.primaryId !== (user.cohort_id?.trim() || "default") && plan.primaryId !== namedWorkspace) return namedRefusal("That primary cohort");
      // Removing a cohort strands an in-progress exam attempt in it the
      // same way a move did: refuse, naming the exam, changing nothing.
      if (plan.removed.length > 0 && env.EXAMS_DB) {
        await ensureExamSchema(env);
        const rows = await examDb(env)
          .prepare(
            `SELECT e.title AS title, e.cohort_id AS cohort_id
               FROM exam_attempts a JOIN exams e ON e.id = a.exam_id
              WHERE a.user_id = ? AND a.status = 'in_progress'`,
          )
          .bind(targetId)
          .all<any>()
          .catch(() => ({ results: [] as any[] }));
        const blocking = (rows.results ?? []).filter((row: any) => plan.removed.includes(String(row.cohort_id ?? "default")));
        if (blocking.length > 0) {
          const named = blocking.slice(0, 3).map((row: any) => String(row.title ?? "an exam")).join(", ");
          return json({
            error: `This student has an exam attempt in progress on ${named}, so that cohort cannot be removed yet. Nothing was changed. Ask the student to submit, or wait for the attempt's deadline.`,
            code: "attempt_in_progress",
            exams: blocking.map((row: any) => String(row.title ?? "an exam")),
          }, 409, origin, log);
        }
      }
      await setMemberships(env.DB, {
        userId: targetId,
        cohortIds: plan.cohortIds,
        primaryId: plan.primaryId,
        grantedBy: session.user.id,
        nowMs: now(),
      });
      await auditLog(env, session.user.id, "change_cohorts", targetId, {
        username: user.username,
        cohortIds: plan.cohortIds,
        primaryId: plan.primaryId,
        added: plan.added,
        removed: plan.removed,
      }, log);
      const memberships = await readUserMemberships(env.DB, targetId);
      return json({ ok: true, cohortId: plan.primaryId, memberships, added: plan.added, removed: plan.removed }, 200, origin, log);
    }
    const userIdMatch = path.match(/^\/v1\/admin\/users\/([^/]+)$/);
    const resetPasswordMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/reset-password$/);
    const geminiKeyMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/gemini-key$/);
    const emailVerifyMatch = path.match(/^\/v1\/admin\/users\/([^/]+)\/email-verification$/);
    if (userIdMatch) {
      const targetId = userIdMatch[1];
      if (!(await targetInScope(targetId))) return forbidden();
      if (request.method === "GET") {
        const user = await adminUserRow(env, targetId);
        if (!user) return json({ error: "User not found" }, 404, origin, log);
        // Session count and recent content in one statement (was two
        // parallel reads); a scoped admin's content stays in his
        // publish batches.
        const { activeSessionCount, content } = await readAdminUserSessionsAndContent(env.DB, {
          targetId,
          nowMs: now(),
          cohorts: namedWorkspace ? [namedWorkspace] : actor.isInstance ? null : actor.batches.filter((c) => actor.canPublish(c)),
          pairs: confinePairsToNamed(actor.isInstance ? null : actor.publishPairs, namedPair),
        });
        // Latest exam attempts (exams DB; empty list on older Workers or
        // missing tables — never a 500 on the user detail view).
        const examAttempts = await examAttemptsForUser(env, targetId, 10, confinePairsToNamed(actor.isInstance ? null : actor.publishPairs, namedPair));
        // Every live membership, primary first: the checklist the panel
        // edits. `cohortId` above stays the primary (legacy mirror).
        const allMemberships = await readUserMemberships(env.DB, targetId);
        const memberships = namedWorkspace ? allMemberships.filter((m) => m.cohortId === namedWorkspace) : allMemberships;
        return json({ ...adminPublicUser(user), memberships, hasPassword: !!user.has_password, hasGeminiKey: !!user.gemini_api_key, geminiModel: user.gemini_model ?? null, geminiMaxWait: user.gemini_max_wait ?? null, emailVerified: !!user.email_verified_at && user.email_verified_at > 0, activeSessionCount, content: content.map((c: any) => ({ id: c.id, title: c.title, status: c.status, contentType: c.content_type, updatedAt: c.updated_at })), examAttempts }, 200, origin, log);
      }
      if (request.method === "PATCH") {
        const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
        const user = await adminUserRow(env, targetId);
        if (!user) return json({ error: "User not found" }, 404, origin, log);
        if (targetId === session.user.id && body.role && body.role !== "admin") return json({ error: "You cannot demote yourself" }, 400, origin, log);
        // The fallback is the EFFECTIVE role, never the stored column: a
        // content_admin is stored as `student` plus a user_scopes row, so
        // falling back to `user.role` turned every name/cohort-only edit
        // into a silent demotion (scope row deleted below, global staff
        // grant revoked by the sync) — including by a batch_admin, who may
        // not touch role tiers at all. An unknown role word is refused for
        // the same reason: silently keeping "the current role" while the
        // caller believes they set one is how the demotion hid.
        const currentRole = effectiveRole(user.role, parseScopes(user._scopes));
        if (body.role !== undefined && !isRole(body.role)) return json({ error: "role must be one of: student, content_admin, admin", code: "invalid_role" }, 400, origin, log);
        const newRole = isRole(body.role) ? body.role : currentRole;
        // Role tiers are instance acts (staff grants are the scoped path);
        // a batch_admin edits name/cohort inside their batches only.
        if (!actor.isInstance && newRole !== currentRole) return forbidden();
        // Present-but-invalid refuses (rounds 62-70): a non-string or
        // empty displayName kept the old name and an over-long one was
        // clipped, both answering ok while the role/cohort edit landed.
        if (body.displayName !== undefined && !validDisplayName(body.displayName)) {
          return json({ error: "displayName must contain 1-80 characters", code: "invalid_display_name" }, 400, origin, log);
        }
        const newName = typeof body.displayName === "string" ? body.displayName.trim() : user.display_name;
        const fromCohort = user.cohort_id?.trim() || "default";
        let cohortId = fromCohort;
        if (body.cohortId !== undefined) {
          if (body.cohortId === null) cohortId = "default";
          else if (typeof body.cohortId === "string" && body.cohortId.trim().length > 0 && body.cohortId.trim().length <= 80) cohortId = body.cohortId.trim();
          else return json({ error: "cohortId must be null or contain 1–80 characters" }, 400, origin, log);
        }
        // A cohort change is not a role edit with one more column: everything
        // in the instance resolves against the CURRENT cohort, so the move has
        // to be checked before the column moves. An in-progress attempt on an
        // exam in the old cohort blocks it (the student could no longer submit
        // it, and expiring it would grade their mark for them), and the admin is
        // told which grants the move adds and drops rather than finding out from
        // a support ticket. See src/cohort-move.ts.
        const cohortChanged = cohortId !== fromCohort;
        if (body.cohortId !== undefined && outsideNamed(cohortId)) return namedRefusal("That cohort move");
        if (!actor.isInstance && cohortChanged && !(actor.canManageBatch(fromCohort) && actor.canManageBatch(cohortId))) return forbidden();
        // A cohort move is a membership edit (the checklist's other door).
        if (cohortChanged && await staffTargetRefused(targetId)) return forbidden();
        let cohortMove: CohortMoveEntitlements | null = null;
        if (cohortChanged) {
          if (env.EXAMS_DB) await ensureExamSchema(env);
          const move = await planCohortMove({
            db: env.DB,
            examsDb: env.EXAMS_DB ? examDb(env) : null,
            billing: billingSettings(),
            nowMs: now(),
            userId: targetId,
            fromCohort,
            toCohort: cohortId,
          });
          if (!move.ok) return json({ error: move.error, code: move.code, exams: move.exams }, 409, origin, log);
          cohortMove = move.entitlements;
        }
        if (body.reason !== undefined && body.reason !== null &&
            (typeof body.reason !== "string" || body.reason.trim().length > 200)) {
          return json({ error: "reason must be text of at most 200 characters", code: "invalid_reason" }, 400, origin, log);
        }
        const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : null;
        const plan = roleWritePlan(newRole);
        // Guarded on the snapshot read above (roles.ts): absent fields
        // were filled from that row, so a bare WHERE id = ? let a stale
        // PATCH overwrite an edit that landed in between — a name-only
        // edit racing a demotion re-promoted the account, re-synced its
        // staff grant and audited it as this admin's change. Zero rows
        // changed is a 409, and nothing below (scope row, syncs, audit)
        // runs.
        const guard = userSnapshotGuard(user);
        const written = await env.DB.prepare(
          `UPDATE users SET role = ?, display_name = ?, cohort_id = ?, updated_at = ? WHERE id = ? AND ${guard.clause}`,
        ).bind(plan.storedRole, newName, cohortId, now(), targetId, ...guard.binds).run();
        if (((written as any)?.meta?.changes ?? 0) === 0) {
          return json(
            { error: "This account changed since you read it. Reload it and re-apply your edit.", code: "user_changed" },
            409, origin, log,
          );
        }
        // The tier `users.role` cannot hold. A delete is cleanup of a grant that
        // is already gone from the effective role, so it is best-effort; an
        // insert is the grant itself, so a failure there is the admin's to see.
        if (plan.scope) {
          await env.DB.prepare("INSERT OR IGNORE INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?, ?, ?, ?)").bind(targetId, plan.scope, now(), session.user.id).run();
        } else {
          await env.DB.prepare("DELETE FROM user_scopes WHERE user_id = ?").bind(targetId).run().catch(() => undefined);
        }
        // The seam reads memberships and grants, not the legacy mirrors
        // above — keep both halves of the account in step (scope-sync.ts),
        // but only for what this edit actually decided. Syncing on every
        // edit let a name-only PATCH by a scoped batch_admin strip staff
        // power held only as a staff_grants row: the absent role filled
        // from the legacy tier reads such an account as "student", and
        // the sync revoked its global grant. A cohort sync on an edit
        // that named no move likewise re-asserted the mirror as primary
        // (resurrecting a left membership) outside the actor's batches.
        if (cohortChanged) {
          await syncMembership(env.DB, { userId: targetId, cohortId, source: "manual", grantedBy: session.user.id, nowMs: now() });
        }
        if (newRole !== currentRole) {
          await syncStaffGrant(env.DB, { userId: targetId, role: newRole, grantedBy: session.user.id, nowMs: now() });
        }
        await auditLog(env, session.user.id, "change_role", targetId, cohortChanged
          ? { from: currentRole, to: newRole, displayName: newName, cohortId, cohortFrom: fromCohort, cohortTo: cohortId, reason, entitlements: cohortMove }
          : { from: currentRole, to: newRole, displayName: newName, cohortId }, log);
        // adminUserRow, not a bare SELECT *: the response reports the
        // effective role, and a bare row has no _scopes, so a content_admin
        // came back as "student" even when the edit preserved the tier.
        const updated = await adminUserRow(env, targetId);
        return json(cohortChanged ? { ...adminPublicUser(updated), cohortMove } : adminPublicUser(updated), 200, origin, log);
      }
      if (request.method === "DELETE") {
        if (!actor.isInstance) return forbidden();
        if (targetId === session.user.id) return json({ error: "Cannot delete your own account" }, 400, origin, log);
        if (env.EXAMS_DB) await ensureExamSchema(env);
        let intent = await findAccountDeletionIntent(env, targetId);
        if (!intent) {
          const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(targetId).first<UserRow>();
          if (!user) return json({ error: "User not found" }, 404, origin, log);
          intent = await beginAccountDeletion(env, user, session.user.id, "admin");
        }
        await completePersistedAccountDeletion(env, intent);
        // A deleted account's devices must stop receiving pokes now, not when
        // they next try to connect: the sockets outlive the rows.
        closeRealtimeSockets(env, ctx, targetId);
        return json({ ok: true }, 200, origin, log);
      }
    }
    if (resetPasswordMatch && request.method === "POST") {
      const targetId = resetPasswordMatch[1];
      if (!(await targetInScope(targetId))) return forbidden();
      if (await staffTargetRefused(targetId)) return forbidden();
      const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
      const password = typeof body.password === "string" && validPassword(body.password) ? body.password : null;
      if (!password) return json({ error: "Password must be at least 8 characters with 2 character classes" }, 400, origin, log);
      const user = await adminUserRow(env, targetId);
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      const hashed = await passwordHash(password);
      await revokeApiTokens(env.DB, targetId, now());
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ?, has_password = 1, updated_at = ? WHERE id = ?").bind(hashed.hash, hashed.salt, now(), targetId),
        env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), targetId),
        env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now(), targetId),
      ]);
      await revokePendingCredentials(env.DB, targetId);
      await deletePushSubscriptions(env.DB, targetId);
      closeRealtimeSockets(env, ctx, targetId);
      await auditLog(env, session.user.id, "reset_password", targetId, { username: user.username }, log);
      return json({ ok: true }, 200, origin, log);
    }
    if (geminiKeyMatch && request.method === "DELETE") {
      if (!actor.isInstance) return forbidden();
      const targetId = geminiKeyMatch[1];
      if (!(await targetInScope(targetId))) return forbidden();
      const user = await adminUserRow(env, targetId);
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      if (!user.gemini_api_key) return json({ error: "User has no Gemini API key stored" }, 404, origin, log);
      // The clear is the claim (round 135): guarded on the key, model
      // and max-wait just read, so a student save landing in the window
      // — a new key, or a model-only save keeping the old one — is
      // never wiped unseen by an admin who saw only the old settings,
      // and a racing clear is neither answered ok nor re-audited as
      // this one. IS ? so a NULL model/max-wait compares instead of
      // never matching. A claim landing nowhere re-reads to answer
      // gone 404 (already cleared) or moved 409, writing nothing.
      const claimed = await env.DB.prepare(
        "UPDATE users SET gemini_api_key = NULL, gemini_model = NULL, gemini_max_wait = NULL, updated_at = ? WHERE id = ? AND gemini_api_key IS ? AND gemini_model IS ? AND gemini_max_wait IS ?",
      ).bind(now(), targetId, user.gemini_api_key, user.gemini_model ?? null, user.gemini_max_wait ?? null).run();
      if (Number(claimed?.meta?.changes ?? 0) === 0) {
        const current = await env.DB.prepare("SELECT gemini_api_key FROM users WHERE id = ?").bind(targetId).first<any>();
        if (!current?.gemini_api_key) return json({ error: "User has no Gemini API key stored" }, 404, origin, log);
        return json(
          { error: "This account changed since you read it. Reload it and re-apply your edit.", code: "user_changed" },
          409, origin, log,
        );
      }
      await auditLog(env, session.user.id, "clear_gemini_key", targetId, { username: user.username }, log);
      return json({ ok: true }, 200, origin, log);
    }
    // Manual email-verification flip. The operator vouches for the address —
    // for instances without a transactional email provider (Resend) there is
    // no other way to mark an address verified, and an unverified email
    // blocks Google sign-in linking (anti-account-jacking guard).
    if (emailVerifyMatch && request.method === "PATCH") {
      if (!(await targetInScope(emailVerifyMatch[1]))) return forbidden();
      const targetId = emailVerifyMatch[1];
      if (await staffTargetRefused(targetId)) return forbidden();
      const body = await readBodyOrNull(request);
        if (!body) return json({ error: "Malformed request body" }, 400, origin, log);
      if (typeof body.verified !== "boolean") return json({ error: "verified boolean required" }, 400, origin, log);
      const user = await adminUserRow(env, targetId);
      if (!user) return json({ error: "User not found" }, 404, origin, log);
      if (!user.email && body.verified) return json({ error: "User has no email address to verify" }, 400, origin, log);
      const verifiedAt = body.verified ? now() : null;
      // The flip is the claim (round 133): guarded on the address and
      // stamp just read, so an address change landing in the window -
      // the profile door moves the address and nulls the stamp in one
      // write - is never stamped verified by an operator who vouched
      // only for the old address, and a token verification landing in
      // the window is neither overwritten nor re-audited as this flip.
      // IS ? so a NULL address/stamp compares instead of never matching.
      const claimed = await env.DB.prepare(
        "UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ? AND email IS ? AND email_verified_at IS ?",
      ).bind(verifiedAt, now(), targetId, user.email ?? null, user.email_verified_at ?? null).run();
      if (Number(claimed?.meta?.changes ?? 0) === 0) {
        return json(
          { error: "This account changed since you read it. Reload it and re-apply your edit.", code: "user_changed" },
          409, origin, log,
        );
      }
      await auditLog(env, session.user.id, body.verified ? "verify_email" : "unverify_email", targetId, { username: user.username, email: user.email }, log);
      return json({ ok: true, emailVerifiedAt: verifiedAt }, 200, origin, log);
    }
  }

  /* ── Content ──
   * The bulk/storage routes below gate on publish-tier in the RESOLVED
   * cohort, not on the legacy admin role: env.CONTENT is already the
   * cohort-scoped bucket view (tenants/<cohort>/, request-scope.ts), so
   * a batch_admin's r2-keys/publish-staged/backfill can only ever name
   * keys inside their own batch's prefix, exactly as the MCP publish
   * tools already allowed. A content_admin still stages only. */
  if (pathUnder(path, "/v1/admin/content")) {
    if (!actor.isStaff) return forbidden();
    if (request.method === "POST" && path === "/v1/admin/content/upload-file") {
      // Same gate as the multipart sibling and as the block above: a content
      // author stages files, and the MCP upload route has always allowed a
      // content_admin token (mcp/upload-route.ts). Requiring admin here meant a
      // content_admin was refused by the panel's own dropzone while the same
      // account could stage through MCP - one capability, two answers.
      // Staff SOMEWHERE is not staff HERE: an unscoped request resolves to
      // the caller's student membership, so a content_admin of another
      // batch reached this route scoped to a batch they only study in and
      // staged files into its bucket. The cohort being written is the
      // authority, exactly as create/import already ask canAuthor.
      if (!actor.isStaff || !actor.canAuthor(cohortOf(env), env.SEMESTER ?? null)) return forbidden();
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
      if (uploadKeyspaceRefusal(session, key, actor, cohortOf(env), env.SEMESTER ?? null)) return json({ error: "Content admins upload to content-staging/ only; publishing is an admin action" }, 403, origin, log);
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
        // Refuse the absurd before it reaches storage: a small PNG can
        // declare gigapixels, and every reader's browser then pays for it.
        const tooLargeImage = imageCeilingRefusal(bytes);
        if (tooLargeImage) return json({ error: tooLargeImage }, 400, origin, log);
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
      // Staged files are not student-visible and publish_staged audits the
      // publish act; a per-file row here burned ~5 billed D1 writes per
      // file of a folder upload. Direct content-files writes still audit.
      if (!key.startsWith("content-staging/")) {
        await auditLog(env, session.user.id, "content_upload_file", null, { key, bytes: writtenBytes }, log);
      }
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
    if (pathUnder(path, "/v1/admin/content/upload-multipart")) {
      // Same cohort authority as upload-file above: staging into a batch
      // needs a grant in that batch, not a grant in some other one.
      if (!actor.isStaff || !actor.canAuthor(cohortOf(env), env.SEMESTER ?? null)) return forbidden();
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const action = path.slice("/v1/admin/content/upload-multipart".length);
      // The upload's parts live under the prefix of the workspace that
      // minted it. Acting from another workspace would aim R2 at a prefix
      // where the upload does not exist — and the old complete/abort then
      // deleted the tracking anyway, orphaning the staged bytes. Refuse
      // with the tracking intact; the admin reopens the right workspace.
      const scopeRefusal = (tracked: { cohort_id: string | null; semester_id: string | null }) =>
        uploadScopeMismatch(tracked, cohortOf(env), env.SEMESTER ?? null)
          ? json({ error: "This upload belongs to another workspace; reopen it there to finish or abort it", code: "upload_scope_mismatch" }, 409, origin, log)
          : null;

      if (action === "" && request.method === "POST") {
        let body: any;
        try { body = await readJson(request); } catch (error) { rethrowBodyRefusal(error); return json({ error: "Invalid JSON body" }, 400, origin, log); }
        const key = typeof body.key === "string" ? body.key.trim() : "";
        const keyError = contentWriteKeyError(key);
        if (keyError) return json({ error: keyError }, 400, origin, log);
        if (uploadKeyspaceRefusal(session, key, actor, cohortOf(env), env.SEMESTER ?? null)) return json({ error: "Content admins upload to content-staging/ only; publishing is an admin action" }, 403, origin, log);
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
            // The scope is part of the tracking: the parts live under this
            // workspace's prefix, and a complete/abort/sweep that cannot
            // name it aims at the wrong prefix and orphans them.
            cohortId: cohortOf(env),
            semesterId: env.SEMESTER ?? null,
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
        // Canonical digits only: Number() read partNumber=1e1/0x2/+2
        // as parts 10/2/2, staging bytes under a part nobody named.
        const partNumberParam = parseIntParam(url.searchParams.get("partNumber"), 1, MULTIPART_MAX_PARTS);
        const partNumber = partNumberParam ?? 0;
        const keyError = contentWriteKeyError(key);
        if (keyError) return json({ error: keyError }, 400, origin, log);
        if (uploadKeyspaceRefusal(session, key, actor, cohortOf(env), env.SEMESTER ?? null)) return json({ error: "Content admins upload to content-staging/ only; publishing is an admin action" }, 403, origin, log);
        if (!uploadId) return json({ error: "uploadId required" }, 400, origin, log);
        if (partNumberParam === null || partNumberParam === undefined) {
          return json({ error: "partNumber must be an integer between 1 and " + MULTIPART_MAX_PARTS }, 400, origin, log);
        }
        // The upload must be one this server is tracking: an unknown uploadId
        // used to fall through to R2 and surface as a 500. The row also binds
        // the upload to its key, so staging under one key and completing under
        // another fails here instead of deep inside R2.
        const tracked = await findUploadForAdmin(env.DB, uploadId, session.user.id).catch(() => null);
        if (!tracked) return json({ error: "unknown upload" }, 404, origin, log);
        if (tracked.r2_key !== key) return json({ error: "upload does not match key" }, 400, origin, log);
        const partScopeRefusal = scopeRefusal(tracked);
        if (partScopeRefusal) return partScopeRefusal;
        let bytes: Uint8Array;
        try {
          bytes = await readBinaryBody(request, MULTIPART_MAX_PART_BYTES);
        } catch {
          return json({ error: "Part body exceeds the per-request limit" }, 413, origin, log);
        }
        if (bytes.byteLength === 0) return json({ error: "empty part" }, 400, origin, log);
        // Part 1 begins the file, so the image header is in hand even though the
        // upload is streamed: probe it before the bytes reach R2. Later parts
        // are past the header and would tell us nothing.
        if (partNumber === 1) {
          const tooLargeImage = imageCeilingRefusal(bytes);
          if (tooLargeImage) return json({ error: tooLargeImage }, 400, origin, log);
        }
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
        // replaces its row instead of inflating the staged total. The cap
        // is re-decided inside the record: the SUM above is a read, and
        // concurrent parts each passed it while together staging past
        // MAX_UPLOAD_BYTES. A refused record means this part crossed the
        // ceiling — abort the whole upload so the over-cap staging is
        // released rather than billed until the sweep, and forget the
        // tracking only once that abort is confirmed. A tracking failure
        // fails the part (the client retries it) rather than leaving
        // staged bytes the complete leg cannot see.
        let recorded: boolean;
        try {
          recorded = await recordStagedPart(env.DB, uploadId, partNumber, bytes.byteLength, now());
          if (recorded) {
            await env.DB.prepare("UPDATE content_uploads SET touched_at = ? WHERE upload_id = ?").bind(now(), uploadId).run();
          }
        } catch {
          return json({ error: "part tracking failed" }, 500, origin, log);
        }
        if (!recorded) {
          try {
            await env.CONTENT.resumeMultipartUpload(key, uploadId).abort();
            await deleteUploadTracking(env.DB, uploadId, session.user.id).catch(() => {});
          } catch { /* tracking stays: the sweep retries the abort */ }
          return json({ error: "upload exceeds the size limit" }, 413, origin, log);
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
        if (uploadKeyspaceRefusal(session, key, actor, cohortOf(env), env.SEMESTER ?? null)) return json({ error: "Content admins upload to content-staging/ only; publishing is an admin action" }, 403, origin, log);
        if (!uploadId) return json({ error: "uploadId required" }, 400, origin, log);
        const tracked = await findUploadForAdmin(env.DB, uploadId, session.user.id).catch(() => null);
        if (!tracked) return json({ error: "unknown upload" }, 404, origin, log);
        if (tracked.r2_key !== key) return json({ error: "upload does not match key" }, 400, origin, log);
        const statusScopeRefusal = scopeRefusal(tracked);
        if (statusScopeRefusal) return statusScopeRefusal;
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
        try { body = await readJson(request); } catch (error) { rethrowBodyRefusal(error); return json({ error: "Invalid JSON body" }, 400, origin, log); }
        const key = typeof body.key === "string" ? body.key.trim() : "";
        const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
        const keyError = contentWriteKeyError(key);
        if (keyError) return json({ error: keyError }, 400, origin, log);
        if (uploadKeyspaceRefusal(session, key, actor, cohortOf(env), env.SEMESTER ?? null)) return json({ error: "Content admins upload to content-staging/ only; publishing is an admin action" }, 403, origin, log);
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
        const completeScopeRefusal = scopeRefusal(trackedComplete);
        if (completeScopeRefusal) return completeScopeRefusal;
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
        const deleteTracking = () => deleteUploadTracking(env.DB, uploadId).catch(() => {});
        try {
          await env.CONTENT.resumeMultipartUpload(key, uploadId).complete(normalized);
        } catch {
          // It can never complete (or R2 is down) — either way release the
          // staged parts now rather than billing them until the cron sweep.
          // The tracking is forgotten only once the abort is confirmed:
          // deleting it after a failed abort (wrong scope, R2 outage)
          // orphaned parts nothing could find again. Kept tracking means
          // the sweep retries the abort in the upload's own scope.
          try {
            await env.CONTENT.resumeMultipartUpload(key, uploadId).abort();
            await deleteTracking();
          } catch { /* tracking stays for the sweep */ }
          return json({ error: "could not complete upload" }, 500, origin, log);
        }
        await deleteTracking();
        // Same staleness contract as the single-request path: the assembled
        // bytes must move the content version.
        await propagateContentWrite(env, key);
        if (!key.startsWith("content-staging/")) {
          await auditLog(env, session.user.id, "content_upload_file", null, { key, parts: normalized.length, multipart: true }, log);
        }
        return json({ ok: true, key }, 200, origin, log);
      }

      if (action === "/abort" && request.method === "POST") {
        let body: any;
        try { body = await readJson(request); } catch (error) { rethrowBodyRefusal(error); return json({ error: "Invalid JSON body" }, 400, origin, log); }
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
          // The tracked key is the upload's identity, exactly as on the
          // part/status/complete legs: aborting under a different key aimed
          // R2 at an upload that is not this one, and the tracking was
          // deleted regardless — the real parts billed on, unfindable.
          if (trackedAbort.r2_key !== key) return json({ error: "upload does not match key" }, 400, origin, log);
          const abortScopeRefusal = scopeRefusal(trackedAbort);
          if (abortScopeRefusal) return abortScopeRefusal;
          // Abort first, forget the tracking only once R2 confirms: an
          // aborted upload must not count against the per-admin in-flight
          // cap, but a failed abort must keep its row so the sweep can
          // retry in the upload's own scope instead of orphaning parts.
          try {
            await env.CONTENT.resumeMultipartUpload(key, uploadId).abort();
          } catch {
            return json({ error: "could not abort upload" }, 500, origin, log);
          }
          await deleteUploadTracking(env.DB, uploadId, session.user.id).catch(() => {});
        }
        return json({ ok: true }, 200, origin, log);
      }

      // Unknown action or method under /upload-multipart/*: explicit 404
      // rather than falling through to the generic handler.
      return json({ error: "Not found" }, 404, origin, log);
    }

    if (request.method === "POST" && path === "/v1/admin/content/upload-duplicates") {
      // The folder-upload preview's duplicate check. Staff who may author in
      // this cohort may ask "do these exact paths already exist?" — the
      // answer names only paths the caller supplied, so unlike r2-keys it
      // never enumerates another batch's filenames, and a content_admin's
      // draft upload is no longer blocked by an instance-only listing.
      if (!actor.isStaff || !actor.canAuthor(cohortOf(env), env.SEMESTER ?? null)) return forbidden();
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const destination = normalizedUploadRelPath(body.destination);
      const rawPaths = Array.isArray(body.paths) ? body.paths : null;
      if (!destination || !(Object.hasOwn(CATEGORY_TYPE_MAP, destination.split("/")[0])) || !rawPaths || rawPaths.length > 1000) {
        return json({ error: "destination and up to 1000 paths required" }, 400, origin, log);
      }
      const paths: string[] = [];
      for (const raw of rawPaths) {
        const normalized = normalizedUploadRelPath(raw);
        if (!normalized || r2KeyTooLong(`content-staging/${destination}/${normalized}`)) {
          return json({ error: "Invalid upload path" }, 400, origin, log);
        }
        paths.push(normalized);
      }
      // Group candidates by parent folder and list each parent once per
      // keyspace (immediate children only, via delimiter): a 1,000-file
      // folder is a handful of lists, not 2,000 heads, and a huge category
      // root no longer truncates the check for a five-file drop. Ancestor
      // folders are listed too, so a file/folder collision (candidate
      // `cardio` beside existing `cardio/heart.json`, or candidate
      // `cardio/heart.json` where a file `cardio` sits) is reported
      // instead of creating a shadow node. In a semester scope the
      // batch-wide bucket is listed as well: semester readers see
      // batch-wide content, so a semester upload must be asked before it
      // shadows it. The list budget keeps one request inside the free-plan
      // subrequest cap; past it the answer is honestly `truncated` and
      // the client blocks saving (and chunks by parent to stay under it).
      const parentSet = new Set<string>();
      for (const path of paths) {
        const parts = path.split("/");
        for (let i = 0; i < parts.length; i += 1) parentSet.add(parts.slice(0, i).join("/"));
      }
      const parents = [...parentSet];
      const wanted = new Map<string, string>();
      for (const p of paths) wanted.set(p.toLowerCase(), p);
      const found: Record<"content-staging" | "content-files", Set<string>> = {
        "content-staging": new Set(),
        "content-files": new Set(),
      };
      const buckets = env.CONTENT_SHARED && env.CONTENT_SHARED !== env.CONTENT
        ? [env.CONTENT, env.CONTENT_SHARED]
        : [env.CONTENT];
      const ancestorOf = new Map<string, string[]>();
      for (const path of paths) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i += 1) {
          const ancestor = parts.slice(0, i).join("/").toLowerCase();
          const list = ancestorOf.get(ancestor) ?? [];
          list.push(path);
          ancestorOf.set(ancestor, list);
        }
      }
      let listOps = 0;
      let truncated = false;
      const tasks: Array<{ bucket: typeof env.CONTENT; scope: "content-staging" | "content-files"; parent: string }> = [];
      for (const bucket of buckets) {
        for (const scope of ["content-staging", "content-files"] as const) {
          // Batch-wide staged drafts are not reader-visible and are not
          // shadowed by a semester upload; only published shadowing is real.
          if (bucket !== env.CONTENT && scope === "content-staging") continue;
          for (const parent of parents) tasks.push({ bucket, scope, parent });
        }
      }
      let taskCursor = 0;
      const workers = Array.from({ length: Math.min(8, tasks.length) }, async () => {
        while (taskCursor < tasks.length) {
          const task = tasks[taskCursor];
          taskCursor += 1;
          const prefix = `${task.scope}/${destination}/${task.parent ? `${task.parent}/` : ""}`;
          let cursor: string | undefined;
          do {
            if (listOps >= 40) { truncated = true; break; }
            listOps += 1;
            const listed: any = await task.bucket.list({ prefix, limit: 1000, cursor, delimiter: "/" });
            for (const object of listed.objects || []) {
              const key = String(object.key || "");
              if (!key.startsWith(prefix)) continue;
              const rel = `${task.parent ? `${task.parent}/` : ""}${key.slice(prefix.length)}`;
              const candidate = wanted.get(rel.normalize("NFC").toLowerCase());
              if (candidate) found[task.scope].add(candidate);
              // An existing file that is an ancestor of a candidate blocks
              // the whole subtree under it.
              for (const path of ancestorOf.get(rel.normalize("NFC").toLowerCase()) ?? []) {
                found[task.scope].add(path);
              }
            }
            for (const delimited of listed.delimitedPrefixes || []) {
              const key = String(delimited || "");
              if (!key.startsWith(prefix)) continue;
              const rel = `${task.parent ? `${task.parent}/` : ""}${key.slice(prefix.length).replace(/\/$/, "")}`;
              const candidate = wanted.get(rel.normalize("NFC").toLowerCase());
              if (candidate) found[task.scope].add(candidate);
            }
            cursor = listed.truncated ? listed.cursor : undefined;
          } while (cursor);
        }
      });
      await Promise.all(workers);
      return json({
        ok: true,
        staged: [...found["content-staging"]],
        published: [...found["content-files"]],
        truncated,
      }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/admin/content/r2-keys") {
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      // Absent lists the whole tree; prefix= used to do the same
      // answering ok, a listing nobody asked to widen.
      if (url.searchParams.get("prefix") !== null && !(url.searchParams.get("prefix") || "").trim()) {
        return json({ error: "prefix must name a prefix or be omitted" }, 400, origin, log);
      }
      const category = (url.searchParams.get("prefix") || "").trim();
      // "content" lists managed draft bases (content/<type>/<uuid>/…) for
      // the bundle export's image pass — read-only like the other scopes.
      // An unknown scope used to list content-files, answering a listing
      // of a different tree than the one named.
      const scope = parseOptionalEnum(url.searchParams.get("scope") ?? undefined, ["content-files", "content-staging", "content"] as const);
      if (scope === null) return json({ error: 'scope must be "content-files", "content-staging" or "content"' }, 400, origin, log);
      if (category.includes("..") || category.includes("\\")) return json({ error: "Invalid prefix" }, 400, origin, log);
      // A present-but-blank cursor used to restart at the first page
      // answering ok, so a walk that lost its cursor looped silently.
      const r2Cursor = url.searchParams.get("cursor");
      if (r2Cursor !== null && !r2Cursor) return json({ error: "cursor must be a listing cursor or be omitted" }, 400, origin, log);
      const listed = await env.CONTENT.list({ prefix: (scope ?? "content-files") + "/" + category, limit: 1000, cursor: r2Cursor || undefined });
      return json({ items: (listed.objects || []).map((o: any) => ({ key: o.key, size: o.size, uploaded: o.uploaded?.toISOString?.() ?? null })), cursor: listed.truncated ? listed.cursor : null }, 200, origin, log);
    }
    if (request.method === "DELETE" && path === "/v1/admin/content/r2-key") {
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const key = (url.searchParams.get("key") || "").trim();
      if (!key || (!key.startsWith("content-files/") && !key.startsWith("content-staging/") && !key.startsWith("content-manifests/"))) return json({ error: "Invalid key" }, 400, origin, log);
      // raw=yes used to fall through to the text wrapper, returning
      // binary bytes as corrupted text answering ok. Refuse before
      // the R2 read, not after it.
      const rawParam = url.searchParams.get("raw");
      if (rawParam !== null && rawParam !== "1" && rawParam !== "0") {
        return json({ error: "raw must be 1 or 0" }, 400, origin, log);
      }
      const obj = await env.CONTENT.get(key);
      if (!obj) return json({ error: "Not found" }, 404, origin, log);
      // `?raw=1` returns the object's bytes as-is (with its real content
      // type) instead of decoding to text — used by the admin content browser
      // to preview staged binary assets like images, which would otherwise
      // come back as corrupted text via the JSON wrapper.
      if (rawParam === "1") {
        // Streamed, not buffered: a staged video preview can be hundreds of
        // megabytes the worker could never hold in memory.
        if (!obj.body) return json({ error: "Empty object" }, 404, origin, log);
        // The stored type is the uploader's: serving it verbatim made this
        // preview a stored-XSS door (an HTML object rendered in the worker
        // origin, a JS object became a same-origin script). The decision
        // every other byte route makes applies here too — HTML/script
        // download, SVG carries its no-script policy, images preview as
        // before. Decision headers land after SECURITY_HEADERS so its CSP
        // cannot overwrite the SVG policy.
        const rawServe = contentServeDecision(obj.httpMetadata?.contentType, key);
        return new Response(obj.body, {
          status: 200,
          headers: {
            ...cors(origin),
            ...SECURITY_HEADERS,
            "content-type": rawServe.contentType,
            "cache-control": "no-store",
            ...(rawServe.contentDisposition ? { "content-disposition": rawServe.contentDisposition } : {}),
            ...(rawServe.contentSecurityPolicy ? { "content-security-policy": rawServe.contentSecurityPolicy } : {}),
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request).catch(bodyFallback(null));
      // Absent keys in an object body is the discovery run; a present
      // but unusable keys — or a malformed/non-object body, which the
      // fallback above reads as null — must refuse instead of widening
      // to every staged file. A string key that cannot publish is not
      // refused here: reporting it blocked is the dry run's job.
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "keys must be a non-empty list of staged key strings or be omitted" }, 400, origin, log);
      }
      if ("keys" in body && (!Array.isArray(body.keys) || !body.keys.length || !body.keys.every((k: unknown) => typeof k === "string"))) {
        return json({ error: "keys must be a non-empty list of staged key strings or be omitted" }, 400, origin, log);
      }
      const ledger: OpLedger = ledgerFrom(env);
      // Two heads per key (staged + published) and one body read for a JSON
      // pack, so three subrequests a key with headroom left for the response.
      const maxKeys = Math.max(1, Math.min(DRY_RUN_ITEM_LIMIT, Math.floor((ledger.cap - opReserve(ledger.cap) - 6) / 3)));
      let keys: string[] = Array.isArray(body.keys) ? body.keys.slice(0, maxKeys) : [];
      let discovered = false;
      // Partial means the budget left files unchecked. An exact fit is not
      // partial: `keys.length >= maxKeys` said it was, and sent the admin
      // re-running a dry run that had already checked everything. One
      // extra listed key is the proof there is more.
      let partial = Array.isArray(body.keys) && body.keys.length > maxKeys;
      if (!keys.length) {
        const listed = await env.CONTENT.list({ prefix: "content-staging/", limit: Math.min(maxKeys + 1, 1000) });
        const found = (listed.objects ?? []).map((o) => o.key);
        partial = found.length > maxKeys;
        keys = found.slice(0, maxKeys);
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
      const report = dryRunContent(facts, (cat) => Object.hasOwn(CATEGORY_TYPE_MAP, cat));
      await auditLog(env, session.user.id, "content_dry_run", null, { checked: keys.length, publishable: report.counts.publishable, blocked: report.counts.blocked }, log);
      return json({
        ok: true,
        checked: keys.length,
        discovered,
        // True when the ledger stopped the run short: the screen says so rather
        // than implying the tree was checked whole.
        partial,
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const requested = parseStagedKeys(body?.keys, "publish");
      if (!requested) return json({ error: "keys must be a non-empty list of staged keys" }, 400, origin, log);
      const keys = dedupeStagedKeys(requested);
      if (!keys.length) return json({ error: "keys must name at least one staged file" }, 400, origin, log);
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
        isCategory: (cat) => Object.hasOwn(CATEGORY_TYPE_MAP, cat),
        contentTypeFor: (rel) => guessImageContentType(rel),
        onError: (key, e) => console.error("publish-batch copy failed:", key, e),
      });
      // Record what the batch actually put there, so an undo can prove the file
      // is still this batch's before it touches it.
      // One batch for every status write: row-by-row spent a subrequest
      // per file on top of the R2 heads, against the same invocation wall
      // the ledger sizes the run by.
      const statusStatements: any[] = [];
      for (const dstKey of outcome.published) {
        const after = await env.CONTENT.head(dstKey);
        statusStatements.push(
          env.DB.prepare("UPDATE content_publish_batch_items SET status = 'published', new_etag = ?, new_size = ? WHERE batch_id = ? AND dst_key = ?")
            .bind(after?.etag ?? null, after?.size ?? null, batchId, dstKey),
        );
      }
      for (const key of outcome.failedKeys) {
        statusStatements.push(env.DB.prepare("UPDATE content_publish_batch_items SET status = 'failed' WHERE batch_id = ? AND staged_key = ?").bind(batchId, key));
      }
      for (const key of outcome.skippedKeys) {
        statusStatements.push(env.DB.prepare("UPDATE content_publish_batch_items SET status = 'skipped' WHERE batch_id = ? AND staged_key = ?").bind(batchId, key));
      }
      if (statusStatements.length) await env.DB.batch(statusStatements);
      // Reported, not swallowed: publish-staged and undo both answer
      // manifestStale, and this route silently dropping it left the panel
      // claiming a clean publish over a tree students cannot see whole.
      let manifestStale = false;
      for (const cat of outcome.categories) {
        try { await regenerateManifestForCategory(env, cat, batchLedger); } catch (e) { console.error("manifest regen failed:", { category: cat, error: String(e) }); manifestStale = true; }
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
        manifestStale,
      }, 200, origin, log);
    }

    {
      const undoMatch = /^\/v1\/admin\/content\/batches\/([A-Za-z0-9_-]{1,64})\/undo$/.exec(path);
      if (undoMatch && request.method === "POST") {
        if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
        if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const batchId = undoMatch[1];
        const batch = await env.DB.prepare("SELECT * FROM content_publish_batches WHERE id = ?").bind(batchId).first<any>();
        if (!batch) return json({ error: "No such batch" }, 404, origin, log);
        // No cohort on the row: a scoped admin undoes only their own
        // runs (the bucket view already confines the bytes to their
        // batch, but another admin's batch is not theirs to revert).
        if (!actor.isInstance && batch.actor_id !== session.user.id) return forbidden();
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
        const undoneEntries = [...plan.restore, ...plan.delete];
        if (undoneEntries.length) {
          await env.DB.batch(undoneEntries.map((entry) =>
            env.DB.prepare("UPDATE content_publish_batch_items SET status = 'undone' WHERE batch_id = ? AND dst_key = ?").bind(batchId, entry.dstKey),
          ));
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      // A publish batch row carries no cohort, so a scoped admin sees
      // only their own runs; the instance admin keeps the whole list.
      const rows = actor.isInstance
        ? await env.DB.prepare("SELECT id, actor_id, created_at, files, published, failed, status, undone_at FROM content_publish_batches ORDER BY created_at DESC LIMIT 20").all<any>()
        : await env.DB.prepare("SELECT id, actor_id, created_at, files, published, failed, status, undone_at FROM content_publish_batches WHERE actor_id = ? ORDER BY created_at DESC LIMIT 20").bind(session.user.id).all<any>();
      return json({ batches: rows.results ?? [] }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/publish-staged") {
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const keys = parseStagedKeys(body?.keys, "publish");
      if (!keys) return json({ error: "keys must be a non-empty list of staged keys" }, 400, origin, log);
      if (!dedupeStagedKeys(keys).length) return json({ error: "keys must name at least one staged file" }, 400, origin, log);
      // deferManifest: "true" used to rebuild the whole category
      // manifest after every head-batch — the cost deferring avoids.
      const deferManifest = parseBooleanFlag(body.deferManifest, false);
      if (deferManifest === null) return json({ error: "deferManifest must be a boolean" }, 400, origin, log);
      // Head-batch sized from the invocation ledger (3 R2 ops per key):
      // free-safe runs move a few keys and converge via pending-only
      // re-sends; the manifest regen below shares the same ledger.
      const pubLedger: OpLedger = ledgerFrom(env);
      const pubReserve = opReserve(pubLedger.cap);
      const outcome = await publishStagedBatch(env.CONTENT, keys, {
        maxPerRun: Math.min(MAX_PUBLISH_PER_RUN, Math.max(1, Math.floor((pubLedger.cap - pubReserve - (deferManifest ? 0 : 12)) / 3))),
        isCategory: (cat) => Object.hasOwn(CATEGORY_TYPE_MAP, cat),
        contentTypeFor: (rel) => guessImageContentType(rel),
        onError: (key, e) => console.error("publish-staged copy failed:", key, e),
      });
      pubLedger.used += (outcome.published.length + outcome.failedKeys.length) * 3 + outcome.skippedKeys.length;
      let manifestStale = false;
      // A folder publish loops this route per head-batch; regenerating the
      // whole category manifest after every batch made a 1,000-file publish
      // pay ~72 full rebuilds. The looping client defers and rebuilds once
      // at the end; a caller that does not defer keeps the old behaviour.
      if (!deferManifest) {
        for (const cat of outcome.categories) {
          try { await regenerateManifestForCategory(env, cat, pubLedger); } catch (e) { console.error("manifest regen failed:", e); manifestStale = true; }
        }
      }
      await auditLog(env, session.user.id, "publish_staged", null, { keys: dedupeStagedKeys(keys).length, published: outcome.published.length, failed: outcome.failed }, log);
      return json({ ok: true, published: outcome.published, remaining: outcome.remaining, complete: outcome.complete, failed: outcome.failed, failedKeys: outcome.failedKeys, skippedKeys: outcome.skippedKeys, manifestStale }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/discard-staged") {
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const keys = parseStagedKeys(body?.keys, "discard");
      if (!keys) return json({ error: "keys must be a non-empty list of staged keys" }, 400, origin, log);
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const prefix = typeof body.prefix === "string" ? body.prefix.trim().replace(/^\/+|\/+$/g, "") : "";
      if (!prefix || prefix.includes("..") || prefix.includes("\\")) return json({ error: "Invalid prefix" }, 400, origin, log);
      const cat = prefix.split("/")[0];
      if (!cat || !(Object.hasOwn(CATEGORY_TYPE_MAP, cat))) return json({ error: "Invalid prefix" }, 400, origin, log);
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
        const rows = await env.DB.prepare("SELECT id, r2_key_base, published_r2_key, cohort_id FROM content_objects WHERE published_r2_key LIKE ? ESCAPE '\\' AND cohort_id = ?").bind(escapeLike(fullPrefix) + "/%", cohortOf(env)).all<any>();
        const doomed = (rows.results || []).slice(0, Math.max(0, MAX_DELETE_PER_RUN - deleted));
        remaining += Math.max(0, (rows.results || []).length - doomed.length);
        for (const row of doomed) {
          // Claim the row before deleting any bytes, guarded on the
          // snapshot above (IS-compared, so NULLs match NULLs): a pack
          // moved, republished, unpublished or re-cohorted since the
          // snapshot is no longer this folder's to delete, and deleting
          // its base first would orphan the file it was kept at. A row
          // that moved is skipped — not doomed, not audited, and not
          // counted as remaining, since a re-run's snapshot no longer
          // lists it under this folder.
          const claimed = await env.DB.prepare(
            "DELETE FROM content_objects WHERE id = ? AND published_r2_key IS ? AND cohort_id IS ? AND r2_key_base IS ?",
          ).bind(row.id, row.published_r2_key ?? null, row.cohort_id ?? null, row.r2_key_base ?? null).run();
          if (Number((claimed as any)?.meta?.changes ?? 0) !== 1) continue;
          if (row.r2_key_base) await deleteManagedBase(env, row.r2_key_base, runLedger);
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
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
      if (!cat || !(Object.hasOwn(CATEGORY_TYPE_MAP, cat))) return json({ error: "Invalid prefix" }, 400, origin, log);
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);

      // Optional folder scope: { prefix: "content-files/qbank/cardio/", limit: 20 }.
      // The library outgrew whole-bucket sweeps — every full run re-lists all
      // five categories from scratch, so adopting one exploded folder at a
      // time is the only way to make progress without burning the invocation
      // budget on listing. The frontend loops until `complete`.
      let scope: string | null = null;
      let scopeCat = "";
      // An EMPTY body is the documented whole-bucket run (the operator
      // script sends no body at all). A present body that is malformed,
      // not an object, or carries a blank/null prefix used to fall
      // through to that same unscoped sweep — a scoped run whose body
      // was garbled widened instead of refusing, and a duplicate-key
      // refusal was swallowed with it. Present means parsed and
      // honoured exactly, or a 400 before any scan or write.
      const bodyText = await requestBodyText(request, 1_000_000);
      let raw: any = {};
      if (bodyText.trim()) {
        try {
          raw = safeParseJSON(bodyText, 32);
        } catch (error) {
          rethrowBodyRefusal(error);
          return json({ error: "Invalid JSON body" }, 400, origin, log);
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return json({ error: "backfill body must be an object — omit the body for a whole-bucket run" }, 400, origin, log);
        }
      }
      if (raw.prefix !== undefined && (typeof raw.prefix !== "string" || !raw.prefix.trim())) {
        return json({ error: "prefix must name a folder or be omitted for a whole-bucket run" }, 400, origin, log);
      }
      try {
        const parsed = parseBackfillScope(raw.prefix);
        if (parsed) {
          scope = parsed.scope;
          scopeCat = parsed.cat;
        }
      } catch (err: any) {
        return json({ error: err instanceof Error ? err.message : "Invalid prefix" }, 400, origin, log);
      }
      const maxFilesThisRun = parseBulkLimit(raw.limit, 8);
      if (maxFilesThisRun === null) {
        return json({ error: "limit must be an integer from 1 to 40 — omit it for the default (8)" }, 400, origin, log);
      }

      // Exact-match registry only. A previous version ALSO matched on the bare
      // tail filename (content-files/<cat>/<tail>.json), which collides the
      // moment two folders hold the same filename — e.g. every chapter folder
      // carrying pack.json: the second file "matched" the first object and
      // had its published_r2_key rewritten onto the wrong record. Rows whose
      // published key is missing are adopted fresh instead of guessed at; a
      // rare duplicate is strictly better than silent record corruption.
      // Scoped to what this run can adopt: the unscoped read billed every
      // registry row (every cohort, every category) on every run, and the
      // client loops this endpoint until complete — adopting 1,000 packs
      // at 40/run re-read a ~1,500-row registry 25 times. Only the key is
      // read; existence is all the walk checks.
      const existingRows = scope
        ? await env.DB.prepare("SELECT published_r2_key FROM content_objects WHERE published_r2_key LIKE ? ESCAPE '\\' AND cohort_id = ?").bind(`${escapeLike(scope)}%`, cohortOf(env)).all<any>()
        : await env.DB.prepare("SELECT published_r2_key FROM content_objects WHERE published_r2_key LIKE 'content-files/%' AND cohort_id = ?").bind(cohortOf(env)).all<any>();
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
                adoptInsertStmt(env).bind(adopted.objectId, adopted.r2Base, adopted.contentType, adopted.title, key, key, session.user.id, adoptNow, adoptNow, session.user.id, adoptNow, cohortOf(env), key, cohortOf(env))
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      let raw: any = {};
      try { raw = await readJson(request); } catch (error) { rethrowBodyRefusal(error); raw = {}; }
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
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
      if (cat !== "all" && !(Object.hasOwn(CATEGORY_TYPE_MAP, cat))) return json({ error: "Invalid category" }, 400, origin, log);
      if (cat.includes("..") || cat.includes("\\")) return json({ error: "Invalid category" }, 400, origin, log);
      // One ledger shared across categories: later categories draw from what
      // is left (converging via the per-file cache) instead of each spending
      // a full free-plan budget and dying together.
      const routeLedger: OpLedger = ledgerFrom(env);
      const categories = cat === "all" ? [...BACKFILL_CATEGORIES] : [cat];
      const results: Record<string, string> = {};
      const details: Record<string, { status: "complete" | "partial" | "truncated" | "incomplete" | "error"; staleFolderCount: number; staleFolders: string[] }> = {};
      for (const c of categories) {
        try {
          const report: { listingTruncated?: boolean } = {};
          const manifest = await regenerateManifestForCategory(env, c, routeLedger, { report });
          const staleFolders = staleManifestFolders(manifest);
          const status = !manifest ? "incomplete" : staleFolders.length ? "partial" : report.listingTruncated ? "truncated" : "complete";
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
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      let raw: any = {};
      try { raw = await readJson(request); } catch (error) { rethrowBodyRefusal(error); raw = {}; }
      let scope: { scope: string; cat: string } | null = null;
      try {
        scope = parseBackfillScope(raw?.prefix);
      } catch (err: any) {
        return json({ error: err instanceof Error ? err.message : "Invalid prefix" }, 400, origin, log);
      }
      if (!scope) return json({ error: "prefix required, e.g. content-files/qbank/cardio/" }, 400, origin, log);
      const maxFilesThisRun = parseBulkLimit(raw?.limit, 20);
      if (maxFilesThisRun === null) {
        return json({ error: "limit must be an integer from 1 to 40 — omit it for the default (20)" }, 400, origin, log);
      }
      const resumeCursor = parseBulkCursor(raw?.cursor);
      if (resumeCursor === null) {
        return json({ error: "cursor must be a non-empty string — omit it to start from the top" }, 400, origin, log);
      }
      // Shared invocation ledger (free-safe by default): listing, registry,
      // adopts and the manifest rebuild below all draw from it, so a free
      // plan adopts a few files per run and converges instead of 500ing.
      const ledger: OpLedger = ledgerFrom(env);
      const reserve = opReserve(ledger.cap);
      const keys: string[] = [];
      // Cursor-resumed listing: enormous prefixes converge across runs
      // instead of re-scanning the same head forever. The registry check
      // below makes re-seen keys harmless.
      let cursor: string | undefined = resumeCursor;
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
            adoptInsertStmt(env).bind(adopted.objectId, adopted.r2Base, adopted.contentType, adopted.title, key, key, session.user.id, t, t, session.user.id, t, cohortOf(env), key, cohortOf(env))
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
      let manifestListingTruncated = false;
      try {
        const folder = scope.scope.slice(`content-files/${scope.cat}/`.length).replace(/\/+$/g, "");
        const res = await regenerateManifestForScope(env, scope.cat, folder, preloaded, ledger);
        manifest = res.manifest ? "ok" : "empty";
        manifestPartial = res.partial;
        manifestListingTruncated = res.listingTruncated;
        if (manifestPartial) manifest = "partial";
        else if (manifestListingTruncated) manifest = "truncated";
      } catch (e: any) {
        manifest = "error: " + (e?.message ?? e);
      }
      // Complete only when the listing exhausted AND adoption AND the
      // manifest all converged. A listing that stopped early (budget or
      // 40-page cap) resumes from nextCursor — but only when nothing seen
      // was left unadopted; limit-cut leftovers rescan from the top (the
      // registry skips adopted keys, so rescans converge instead of looping).
      if (remaining > 0) nextCursor = undefined;
      const complete = nextCursor === undefined && remaining <= 0 && !manifestPartial && !manifestListingTruncated;
      await auditLog(env, session.user.id, "adopt_folder", null, { prefix: scope.scope, backfilled, remaining, manifestPartial, manifestListingTruncated, complete, manifest }, log);
      return json({ ok: true, scope: scope.scope, category: scope.cat, nextCursor, verified: { keys: keys.length, dataFiles: dataFiles.length, imageFiles: imageFiles.length, truncated }, backfilled, errors: errors.slice(0, 50), manifest, manifestPartial, manifestListingTruncated, complete, remaining: complete ? 0 : Math.max(remaining, truncated || manifestPartial || manifestListingTruncated ? 1 : 0) }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/copy-prefix") {
      // Server-side `rclone copy`: duplicate every key under one content-files/
      // folder to another path without round-tripping bytes through the
      // client. Pure file op (admin only) — D1 records are NOT repointed, so
      // run backfill/adopt-folder on the destination to adopt the copies.
      // Manifests for both touched categories regenerate on completion.
      if (!actor.canPublish(cohortOf(env))) return json({ error: "Forbidden" }, 403, origin, log);
      if (isManagedOnly(env)) return json({ error: "Direct R2 operations disabled in managed-only mode" }, 403, origin, log);
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      let raw: any = {};
      try { raw = await readJson(request); } catch (error) { rethrowBodyRefusal(error); raw = {}; }
      let parsed: { from: string; to: string; fromCat: string; toCat: string };
      try {
        parsed = parseCopyPrefix(raw?.from, raw?.to);
      } catch (err: any) {
        return json({ error: err instanceof Error ? err.message : "Invalid prefix" }, 400, origin, log);
      }
      const maxKeys = parseBulkLimit(raw?.limit, 15);
      if (maxKeys === null) {
        return json({ error: "limit must be an integer from 1 to 40 — omit it for the default (15)" }, 400, origin, log);
      }
      const resumeCursor = parseBulkCursor(raw?.cursor);
      if (resumeCursor === null) {
        return json({ error: "cursor must be a non-empty string — omit it to start from the top" }, 400, origin, log);
      }
      // Shared invocation ledger: get+put per key plus listing pages draw
      // from it, so free plans copy a few keys per run and converge via the
      // cursor instead of dying on the cap.
      const cpLedger: OpLedger = ledgerFrom(env);
      const cpReserve = opReserve(cpLedger.cap);
      let copied = 0;
      let skippedLongKeys = 0;
      // A destination key that already exists is never replaced by accident.
      // This loop is the one content write that goes around the guards every
      // publish obeys - no ownership check, no divergence check, no move guard -
      // so an unguarded put here overwrites a live pack's body for students and
      // leaves no record of it. Existing keys are counted and reported instead;
      // replacing them takes an explicit overwrite:true.
      const overwrite = parseBooleanFlag(raw?.overwrite, false);
      if (overwrite === null) return json({ error: "overwrite must be a boolean" }, 400, origin, log);
      let skippedExisting = 0;
      let overwritten = 0;
      let cursor: string | undefined = resumeCursor;
      let complete = false;
      const markerKey = `${parsed.to}${COPY_MARKER_FILE}`;
      // Abandoning a copy has to be possible: the marker blocks manifest
      // rebuilds for this category, so an operator who gives up on a copy needs
      // a way to say so. It is audited like any other content change.
      const abandon = parseBooleanFlag(raw?.abandon, false);
      if (abandon === null) return json({ error: "abandon must be a boolean" }, 400, origin, log);
      if (abandon) {
        await env.CONTENT.delete(markerKey);
        await auditLog(env, session.user.id, "copy_prefix_abandon", null, { to: parsed.to, marker: markerKey }, log);
        return json({ ok: true, abandoned: true, to: parsed.to, marker: markerKey }, 200, origin, log);
      }
      // Mark the destination before the first byte lands: a copy that dies
      // halfway must not be publishable, and the manifest rebuild refuses a
      // category whose destination carries this marker.
      await env.CONTENT.put(markerKey, JSON.stringify({ from: parsed.from, to: parsed.to, startedAt: now(), by: session.user.id }), { httpMetadata: { contentType: "application/json" } });
      cpLedger.used += 1;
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
          const existing = await env.CONTENT.head(dstKey);
          cpLedger.used += 1;
          if (existing) {
            if (!overwrite) { skippedExisting += 1; continue; }
            overwritten += 1;
          }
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
      if (complete) {
        // The destination is whole: drop the marker before the rebuild that
        // would otherwise refuse it.
        try { await env.CONTENT.delete(markerKey); cpLedger.used += 1; } catch { /* the rebuild below will refuse, which is the safe direction */ }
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
      await auditLog(env, session.user.id, "copy_prefix", null, { from: parsed.from, to: parsed.to, copied, skippedLongKeys, skippedExisting, overwritten, overwrite, complete }, log);
      return json({
        ok: true,
        from: parsed.from,
        to: parsed.to,
        copied,
        skippedLongKeys,
        // Counted, not swallowed: an operator who meant to replace a pack has
        // to find out here, not from a student reporting the wrong content.
        skippedExisting,
        overwritten,
        overwrite,
        ...(skippedExisting > 0 ? { warning: `${skippedExisting} key(s) already existed at the destination and were left alone. Re-run with overwrite:true to replace them.` } : {}),
        complete,
        remaining: complete ? 0 : 1,
        cursor,
        manifestStale,
      }, 200, origin, log);
    }
    if (request.method === "POST" && path === "/v1/admin/content/validate") {
      if (!actor.isStaff) return forbidden();
      // Same large-body budget as create: validating a multi-MB pack must not
      // 500 on the 1MB readJson cap.
      let body: any;
      try {
        body = await readJsonLarge(request);
      } catch (err: any) {
        if (err instanceof Error && /too large/i.test(err.message)) {
          return json({ errors: ["Request body exceeds the 30MB limit"] }, 200, origin, log);
        }
        return json({ errors: [err instanceof BodyRefusalError ? err.message : "Invalid JSON body"] }, 200, origin, log);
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
      if (!actor.isInstance && !actor.publishPairs.length) return forbidden();
      const cohort = actor.pairFilterFor(contentCohortColumn("co.cohort_id"), "co.semester_id", url.searchParams.get("cohort") ?? namedWorkspace, "publish", namedPair);
      if (!cohort.ok) return forbidden();
      const rows = await env.DB.prepare("SELECT co.*, u.username as creator_username, u.display_name as creator_display_name FROM content_objects co JOIN users u ON u.id = co.created_by WHERE co.status = 'pending'" + cohort.clause + " ORDER BY co.submitted_at ASC").bind(...cohort.params).all();
      return json({ items: rows.results || [] }, 200, origin, log);
    }
    if (request.method === "GET" && path === "/v1/admin/content") {
      // Absent is published; status= refuses in the enum check below
      // instead of listing published answering ok.
      const status = url.searchParams.get("status") ?? "published";
      const q = (url.searchParams.get("q") || "").trim();
      const pageParam = parseIntParam(url.searchParams.get("page"), 1, 100000);
      if (pageParam === null) return json({ error: "page must be an integer from 1 to 100000" }, 400, origin, log);
      const page = pageParam ?? 1;
      const limitParam = parseIntParam(url.searchParams.get("limit"), 1, 100);
      if (limitParam === null) return json({ error: "limit must be an integer from 1 to 100" }, 400, origin, log);
      const limit = limitParam ?? 50;
      const offset = (page - 1) * limit;
      // An unknown status used to list published packs answering ok.
      if (!["draft","pending","published","rejected","all"].includes(status)) {
        return json({ error: "status must be draft, pending, published, rejected or all" }, 400, origin, log);
      }
      const safeStatus = status;
      const like = q ? "%" + escapeLike(q) + "%" : null;
      const where: string[] = []; const params: any[] = [];
      // A content admin sees only what he created. Listing every object meant
      // an exam pack's id, status and title were one request away, and the
      // body read below was the only thing left to fix. Admin keeps the whole
      // index; content admins get their own shelf.
      if (!actor.isInstance) {
        if (actor.publishPairs.length === 0) { where.push("co.created_by = ?"); params.push(session.user.id); }
        else {
          const shelf = pairClause(actor.publishPairs, contentCohortColumn("co.cohort_id"), "co.semester_id");
          where.push(`(co.created_by = ?${shelf.clause.replace(/^ AND /, " OR (")}))`);
          params.push(session.user.id, ...shelf.params);
        }
      }
      if (safeStatus !== "all") { where.push("co.status = ?"); params.push(safeStatus); }
      if (like) { where.push("co.title LIKE ? ESCAPE '\\'"); params.push(like); }
      // Cohort: absent means every cohort's rows - the staff cross-cohort view
      // this list has always been - and `?cohort=` only ever narrows it.
      const cohort = actor.pairFilterFor(contentCohortColumn("co.cohort_id"), "co.semester_id", url.searchParams.get("cohort") ?? namedWorkspace, "author", namedPair);
      if (!cohort.ok) return forbidden();
      if (cohort.clause) { where.push(cohort.clause.replace(/^ AND /, "")); params.push(...cohort.params); }
      // Absent is every semester; semester= must not widen to it.
      const semesterRaw = url.searchParams.get("semester");
      if (semesterRaw !== null && !semesterRaw.trim()) return json({ error: "semester must name a semester or be omitted" }, 400, origin, log);
      const semesterParam = (semesterRaw || "").trim().toLowerCase();
      // Inside a named semester the selector may only restate it: a
      // sibling or the batch-wide spelling would widen the slice the
      // URL named, so it refuses instead of intersecting to empty.
      if (namedSemester && semesterParam && semesterParam !== namedSemester) return namedRefusal("That semester filter");
      if (semesterParam === "batch") where.push("co.semester_id IS NULL");
      else if (semesterParam) { where.push("co.semester_id = ?"); params.push(semesterParam); }
      // Absent is the whole shelf; q= used to drop the search and list
      // it answering ok. Checked here, still before the scan.
      if (url.searchParams.get("q") !== null && !q) return json({ error: "q must name a search or be omitted" }, 400, origin, log);
      const whereSql = where.length ? " WHERE " + where.join(" AND ") : "";
      // The total is counted without the creator JOIN, and only when a
      // caller can use it: page 1 (where the studio walk reads it) or an
      // explicit count=1. Later pages answer total: null instead of paying
      // a full filtered scan per page of a catalog walk.
      // count=yes used to read as "not asked" and skip the total on
      // later pages answering ok; the flag is 1, 0 or absent.
      const countParam = url.searchParams.get("count");
      if (countParam !== null && countParam !== "1" && countParam !== "0") {
        return json({ error: "count must be 1 or 0" }, 400, origin, log);
      }
      const wantCount = shouldCountContent(page, countParam);
      // Page and total in one statement when a total is wanted (was
      // two parallel reads); the total still counts without the
      // creator JOIN.
      const { rows, total } = await readAdminContentPage(env.DB, { whereSql, params, limit, offset, wantCount });
      return json({ items: rows, total, page, limit }, 200, origin, log);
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
        return json({ error: err instanceof BodyRefusalError ? err.message : "Invalid JSON body" }, 400, origin, log);
      }
      if (!body.contentType || !["quiz","bank","flashcard","written","mixed","osce","library","video","exam"].includes(body.contentType)) return json({ error: "Invalid content type" }, 400, origin, log);
      // A named scope that is not a string used to read as unnamed, so
      // the pack was created in this scope answering ok — filed where
      // the author did not ask, invisible where they did.
      if (body.cohortId !== undefined && body.cohortId !== null && body.cohortId !== "" && typeof body.cohortId !== "string") return json({ error: "cohortId must be a string" }, 400, origin, log);
      if (body.semesterId !== undefined && body.semesterId !== null && body.semesterId !== "" && typeof body.semesterId !== "string") return json({ error: "semesterId must be a string" }, 400, origin, log);
      if (typeof body.cohortId === "string" && body.cohortId && normalizeCohortId(body.cohortId) !== cohortOf(env)) return forbidden();
      if (typeof body.semesterId === "string" && body.semesterId && normalizeSemesterId(body.semesterId) !== (env.SEMESTER ?? null)) return forbidden();
      if (!actor.canAuthor(cohortOf(env), env.SEMESTER ?? null)) return forbidden();
      const language = parseContentLanguage(body.language);
      if (language === null) return json({ error: 'language must be "en" or "ar"' }, 400, origin, log);
      if (body.content !== undefined && body.content !== null && typeof body.content !== "string") {
        return json({ error: "content must be a string" }, 400, origin, log);
      }
      const objectId = id();
      const r2Base = "content/" + body.contentType + "/" + objectId;
      // Title/targetPath refuse present-but-invalid: a clipped title
      // filed the pack under a name nobody typed, and a non-string
      // targetPath silently filed it at the category root.
      if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.trim().length > 200)) return json({ error: "title must be a string of at most 200 characters" }, 400, origin, log);
      if (body.targetPath !== undefined && body.targetPath !== null && typeof body.targetPath !== "string") return json({ error: "targetPath must be a string" }, 400, origin, log);
      const title = typeof body.title === "string" ? body.title.trim() || null : null;
      const rawTarget = typeof body.targetPath === "string" ? body.targetPath.trim().replace(/^\/+|\/+$/g, "") : "";
      if (rawTarget.length > 200) return json({ error: "Invalid targetPath" }, 400, origin, log);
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
        await env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, target_path, created_by, created_at, updated_at, cohort_id, semester_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)").bind(objectId, r2Base, body.contentType, title, language, targetPathVal, session.user.id, now(), now(), cohortOf(env), env.SEMESTER ?? null).run();
      } catch {
        // Pre-migration DB without target_path column — fall back to the old shape.
        await env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)").bind(objectId, r2Base, body.contentType, title, language, session.user.id, now(), now(), cohortOf(env)).run();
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
      if (!actor.isStaff || !actor.canAuthor(cohortOf(env), env.SEMESTER ?? null)) return forbidden();
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      let payload: any;
      try {
        payload = await readJsonBody(request, 12_000_000);
      } catch (err: any) {
        if (err instanceof Error && /too large/i.test(err.message)) {
          return json({ error: "Request body exceeds the 12MB limit — import in smaller batches" }, 413, origin, log);
        }
        return json({ error: err instanceof BodyRefusalError ? err.message : "Invalid JSON body" }, 400, origin, log);
      }
      const packs: unknown[] = Array.isArray(payload?.packs) ? payload.packs : [];
      if (!packs.length || packs.length > 10) return json({ error: "packs must be an array of 1-10 bundle entries" }, 400, origin, log);
      // A preview spelled "true" must not write, and "false" must
      // not validate: present-but-not-boolean refuses before any pack.
      const validateFirst = parseBooleanFlag(payload?.validateFirst, true);
      const dryRun = parseBooleanFlag(payload?.dryRun, false);
      if (validateFirst === null || dryRun === null) {
        return json({ error: "validateFirst and dryRun must be booleans" }, 400, origin, log);
      }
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
          if (obj && !namedPairCovers(namedPair, (typeof obj.cohort_id === "string" && obj.cohort_id.trim()) ? obj.cohort_id.trim() : DEFAULT_COHORT, obj.semester_id ?? null)) throw new Error("Content object not found");
          if (obj && !actor.covers(obj.cohort_id ?? cohortOf(env), obj.semester_id ?? null)) throw new Error("Forbidden");
          if (obj && !actor.canPublish(obj.cohort_id ?? cohortOf(env), obj.semester_id ?? null) && obj.created_by !== session.user.id) throw new Error("Forbidden");
          const contentType = obj ? obj.content_type : String(spec.contentType ?? "");
          if (!["quiz", "bank", "flashcard", "written", "mixed", "osce", "library", "video", "exam"].includes(contentType)) throw new Error("Invalid content type");
          const language = parseContentLanguage(spec.language);
          if (language === null) throw new Error('language must be "en" or "ar"');
          // A named identity/path that is not a string used to read as
          // unnamed: id: 123 created a duplicate instead of updating,
          // targetPath: {} filed at the root, an over-long title
          // clipped — each entry answering ok.
          for (const field of ["id", "publishedKey", "targetPath"] as const) {
            if (spec[field] !== undefined && spec[field] !== null && spec[field] !== "" && typeof spec[field] !== "string") {
              throw new Error(`${field} must be a string`);
            }
          }
          // A present-but-unminted token ("" / null / "123") used to
          // read as "no token" and blind-overwrite; refuse the item
          // here so a dry-run preview cannot bless it either.
          const expectedToken = parseExpectedUpdatedAt(spec.expectedUpdatedAt);
          if (expectedToken === null) throw new Error("expectedUpdatedAt must be an integer stamp");
          if (spec.title !== undefined && spec.title !== null && (typeof spec.title !== "string" || spec.title.trim().length > 200)) {
            throw new Error("title must be a string of at most 200 characters");
          }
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
            results.push({ ok: true, id: obj?.id ?? null, action: obj ? "updated" : "created", title: obj?.title ?? (typeof spec.title === "string" ? spec.title.trim() : "Untitled"), valid: validationErrors.length === 0, errors: validationErrors, ...(previewFailedAssets.length ? { failedAssets: previewFailedAssets } : {}) });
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
            if (expectedToken !== undefined) {
              const num = expectedToken;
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
            const title = typeof spec.title === "string" ? spec.title.trim() : "";
            if (!title) throw new Error("title required for newly created packs");
            const objectId = id();
            const r2Base = "content/" + contentType + "/" + objectId;
            const rawTarget = typeof spec.targetPath === "string" ? spec.targetPath.trim().replace(/^\/+|\/+$/g, "") : "";
            if (rawTarget.length > 200 || rawTarget.includes("..") || rawTarget.includes("\\")) throw new Error("Invalid targetPath");
            await r2Put(env, r2Draft(r2Base), text);
            const createdAssets = await writeImportAssetsHttp(env, r2Base, spec.assets);
            try {
              await env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, target_path, created_by, created_at, updated_at, cohort_id, semester_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)").bind(objectId, r2Base, contentType, title, language, rawTarget || null, session.user.id, stamp, stamp, cohortOf(env), env.SEMESTER ?? null).run();
            } catch {
              await env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)").bind(objectId, r2Base, contentType, title, language, session.user.id, stamp, stamp, cohortOf(env)).run();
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
      // The row returned is this cohort's (drafts included): staff of
      // another batch, scoped here only by a student membership, must not
      // enumerate it. canAuthor is the same question create/import ask.
      if (!actor.isStaff || !actor.canAuthor(cohortOf(env), env.SEMESTER ?? null)) return forbidden();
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
        if (byPublished && namedPairCovers(namedPair, byPublished.cohort_id, byPublished.semester_id ?? null)) return json({ found: true, object: byPublished }, 200, origin, log);
      } catch {}

      // Pull all candidate objects whose content_type maps to this category.
      // Cheap query — content_objects is small.
      const typeForCat = CATEGORY_TYPE_TO_TYPE[category];
      if (!typeForCat) return json({ found: false }, 200, origin, log);
      const rows = await env.DB.prepare(
        "SELECT co.*, u.username as creator_username FROM content_objects co JOIN users u ON u.id = co.created_by WHERE co.cohort_id = ? AND co.content_type IN (" + typeForCat.map(() => "?").join(",") + ")"
      ).bind(cohortOf(env), ...typeForCat).all<any>();
      for (const obj of rows.results || []) {
        // Reconstruct the hybrid target path that hybridPublish() would
        // have written for this object — same logic as in hybridPublish().
        const tail = (obj.r2_key_base || "").split("/").pop();
        if (!tail) continue;
        const expected = obj.content_type === "library" ? `${tail}.md` : `${tail}.json`;
        if (fileSegment === expected && namedPairCovers(namedPair, obj.cohort_id, obj.semester_id ?? null)) {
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
      // Adopting copies this cohort's published pack into a draft owned by
      // the caller: that is authoring in this cohort, so it needs a grant
      // here — a grant in another batch plus a student membership here
      // (the unscoped scope) is not one.
      if (!actor.isStaff || !actor.canAuthor(cohortOf(env), env.SEMESTER ?? null)) return forbidden();
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      const key = typeof body.key === "string" ? body.key.trim() : "";
      if (!key || !key.startsWith("content-files/")) return json({ error: "key must start with content-files/" }, 400, origin, log);
      // Explicit adopt fields refuse present-but-invalid: a non-string
      // contentType used to infer, a non-string/over-long title derived
      // or clipped, and any language string stored verbatim.
      if (body.contentType !== undefined && body.contentType !== null && body.contentType !== "" && typeof body.contentType !== "string") return json({ error: "contentType must be a string" }, 400, origin, log);
      if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.trim().length > 200)) return json({ error: "title must be a string of at most 200 characters" }, 400, origin, log);
      if (body.language !== undefined && body.language !== null && body.language !== "" && parseContentLanguage(body.language) === null) return json({ error: 'language must be "en" or "ar"' }, 400, origin, log);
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
        // Cohort-scoped like the published-key check below: the same
        // relative key exists in every batch, and an unscoped match handed
        // back another batch's object id instead of adopting this one's.
        const byOrigin = await env.DB.prepare("SELECT * FROM content_objects WHERE origin_r2_key = ? AND cohort_id = ?").bind(key, cohortOf(env)).first<any>();
        if (byOrigin && !namedPairCovers(namedPair, byOrigin.cohort_id, byOrigin.semester_id ?? null)) {
          return json({ error: "R2 key not found" }, 404, origin, log);
        }
        if (byOrigin) {
          return json({ id: byOrigin.id, r2KeyBase: byOrigin.r2_key_base, status: byOrigin.status, adopted: false, alreadyExisted: true }, 200, origin, log);
        }
      } catch {}
      // Idempotency check 2 — an object that published to this exact key.
      try {
        const byPublished = await env.DB.prepare("SELECT * FROM content_objects WHERE published_r2_key = ? AND cohort_id = ?").bind(key, cohortOf(env)).first<any>();
        if (byPublished && !namedPairCovers(namedPair, byPublished.cohort_id, byPublished.semester_id ?? null)) {
          return json({ error: "R2 key not found" }, 404, origin, log);
        }
        if (byPublished) {
          return json({ id: byPublished.id, r2KeyBase: byPublished.r2_key_base, status: byPublished.status, adopted: false, alreadyExisted: true }, 200, origin, log);
        }
      } catch {}
      const candidateTypes = CATEGORY_TYPE_TO_TYPE[category] || [];
      // The basename match names the object id outright (`<id>.json` /
      // `<id>.md`), so this is a point lookup per candidate type. It
      // used to SELECT * every object of the type in the cohort and
      // scan in JS — thousands of billed rows per adopt on a real
      // instance, to find the one row whose id was in the key.
      for (const ct of candidateTypes) {
        const ext = ct === "library" ? ".md" : ".json";
        if (fileSegment.includes("/") || !fileSegment.endsWith(ext)) continue;
        const oid = fileSegment.slice(0, -ext.length);
        if (!oid) continue;
        const obj = await env.DB.prepare(
          "SELECT id, r2_key_base, status, content_type, cohort_id, semester_id FROM content_objects WHERE id = ? AND content_type = ? AND cohort_id = ?",
        ).bind(oid, ct, cohortOf(env)).first<any>();
        if (obj && !namedPairCovers(namedPair, obj.cohort_id, obj.semester_id ?? null)) {
          return json({ error: "R2 key not found" }, 404, origin, log);
        }
        if (obj && obj.r2_key_base.startsWith(`content/${ct}/`) && fileSegment === expectedKeyFor(obj.content_type, obj.id)) {
          return json({ id: obj.id, r2KeyBase: obj.r2_key_base, status: obj.status, adopted: false, alreadyExisted: true }, 200, origin, log);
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
      const language = body.language === undefined || body.language === null || body.language === "" ? "en" : parseContentLanguage(body.language)!;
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
      // Guarded insert, like the folder-adopt paths: the checks above
      // are reads, so two concurrent adopts of one key (double click,
      // UI + MCP) both judged it unadopted and both inserted a draft.
      // SQLite decides; the loser cleans up the draft/assets it staged
      // under its own base and answers with the winner's row.
      const inserted = await env.DB.prepare(
        "INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, origin_r2_key, cohort_id, semester_id) " +
        "SELECT ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM content_objects WHERE cohort_id = ? AND (origin_r2_key = ? OR published_r2_key = ?))",
      ).bind(objectId, r2Base, contentType, title.slice(0, 200), language, session.user.id, now(), now(), key, cohortOf(env), env.SEMESTER ?? null, cohortOf(env), key, key).run();
      if (!inserted.meta.changes) {
        await deleteManagedBase(env, r2Base).catch(() => 0);
        const winner = await env.DB.prepare(
          "SELECT id, r2_key_base, status, cohort_id, semester_id FROM content_objects WHERE cohort_id = ? AND (origin_r2_key = ? OR published_r2_key = ?)",
        ).bind(cohortOf(env), key, key).first<any>();
        if (winner && namedPairCovers(namedPair, winner.cohort_id, winner.semester_id ?? null)) {
          return json({ id: winner.id, r2KeyBase: winner.r2_key_base, status: winner.status, adopted: false, alreadyExisted: true }, 200, origin, log);
        }
        return json({ error: "Adopt raced another adopt; retry" }, 409, origin, log);
      }
      await auditLog(env, session.user.id, "adopt_content", objectId, { key, contentType, title, assets: adoptedAssetKeys.length, assetsTruncated: adoptAssetsTruncated }, log);
      return json({ id: objectId, r2KeyBase: r2Base, status: "draft", adopted: true, alreadyExisted: false, assets: adoptedAssetKeys.length, assetsTruncated: adoptAssetsTruncated }, 201, origin, log);
    }

    const cim = path.match(/^\/v1\/admin\/content\/([^/]+)(\/(.+))?$/);
    if (cim) {
      const objectId = cim[1]; const action = cim[3] || null;
      if (["pending","upload-file","upload-duplicates","r2-keys","r2-key","r2-content","r2-rename","r2-rename-prefix","r2-delete-prefix","r2-folder","regenerate-manifest","validate","by-r2-key","adopt","publish-staged","discard-staged","backfill","import"].includes(objectId)) return json({ error: "Not found" }, 404, origin, log);
      const obj = await env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(objectId).first<any>();
      if (!obj) return json({ error: "Content not found" }, 404, origin, log);
      // Ownership gates the READ side too. A content admin may work on his own
      // objects and any admin may open anything, but a pack he did not create
      // is not his to read — an exam pack's draft carries the answer key, and
      // the publish path refuses exams precisely so that key never leaves the
      // staff who own them. Mutating branches below keep their own checks.
      // A NULL/blank cohort_id is the default cohort on every surface
      // (MCP loadOwnedObject spells it so): it is never claimed by
      // whichever workspace happens to be named, which made a legacy
      // row readable/writable from any batch URL.
      const objCohort: string = typeof obj.cohort_id === "string" && obj.cohort_id.trim() ? obj.cohort_id.trim() : DEFAULT_COHORT;
      // The batch is part of the access rule: a scoped admin does not reach
      // another batch's object by id, owner or not (its bytes live under
      // that batch's prefix). A global actor is exempt by definition.
      if (!actor.covers(objCohort, obj.semester_id ?? null)) return forbidden();
      // A named workspace confines even a super admin's by-id access
      // to that batch — and a named semester to that slice, batch-
      // wide rows included in the batch workspace alone; pathless is
      // the instance/global door.
      if (!namedPairCovers(namedPair, objCohort, obj.semester_id ?? null)) {
        return json({ error: "Content not found" }, 404, origin, log);
      }
      const canPublishObject = actor.canPublish(objCohort, obj.semester_id ?? null);
      const canReadObject = canPublishObject || obj.created_by === session.user.id;
      // The row is the authority for its bytes: rebind the bucket to
      // the row's own (batch, semester) prefix for every action in
      // this block. Pathless/`?cohort=all` bound the caller's home
      // prefix, so draft/asset writes landed in the wrong tenant,
      // unpublish deleted a same-named key there and left the pack
      // live, and delete orphaned the real bytes; a semester mismatch
      // was the same bug one level down. Authorisation above already
      // judged the row; this only aims the bytes (request-scope.ts).
      env = rebindScope(env, objCohort, obj.semester_id ?? null) as Env;
      const denyUnreadable = () => json({ error: "Forbidden" }, 403, origin, log);

      if (request.method === "PUT" && action === "asset") {
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        if (!canPublishObject && obj.created_by !== session.user.id) return forbidden();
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
          // The pixel ceiling every other upload door enforces: a small
          // file declaring gigapixels was stored here unchecked and every
          // reader's browser paid for the decode.
          const jsonHead = typeof payload === "string"
            ? new TextEncoder().encode(payload.slice(0, 1024 * 1024))
            : (payload as Uint8Array);
          const tooLargeJsonImage = imageCeilingRefusal(jsonHead);
          if (tooLargeJsonImage) return json({ error: tooLargeJsonImage }, 400, origin, log);
        } else {
          // Raw binary is the video path, so it streams — but bounded, and
          // with its head in hand for the same pixel ceiling. The old
          // shape handed request.body to R2 unbounded and unprobed.
          let bounded;
          try {
            bounded = await prepareBoundedAssetBody(request);
          } catch (error) {
            if (error instanceof AssetBodyTooLargeError) return json({ error: error.message }, 413, origin, log);
            throw error;
          }
          const tooLargeRawImage = imageCeilingRefusal(bounded.head);
          if (tooLargeRawImage) return json({ error: tooLargeRawImage }, 400, origin, log);
          payload = bounded.body;
        }

        try {
          await env.CONTENT.put(r2Key, payload, { httpMetadata: { contentType } });
        } catch (error) {
          // The counted stream errors mid-put when the body outruns its
          // declared length past the cap; that is the client's 413, not
          // a server fault.
          if (error instanceof AssetBodyTooLargeError
            || (error instanceof Error && error.name === "AssetBodyTooLargeError")) {
            return json({ error: error.message }, 413, origin, log);
          }
          throw error;
        }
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
        // What the object may be served as is decided here, on the serve path,
        // because the stored type is the uploader's and this object can be
        // reached by more than one route.
        const assetServe = contentServeDecision(asset.httpMetadata?.contentType, rel, guessImageContentType(rel));
        return new Response(buf, {
          status: 200,
          headers: {
            ...cors(origin),
            ...SECURITY_HEADERS,
            // After SECURITY_HEADERS: its CSP used to overwrite the SVG
            // serve policy decided above, silently.
            "content-type": assetServe.contentType,
            "cache-control": "no-cache",
            ...(assetServe.contentDisposition ? { "content-disposition": assetServe.contentDisposition } : {}),
            ...(assetServe.contentSecurityPolicy ? { "content-security-policy": assetServe.contentSecurityPolicy } : {}),
          } as any,
        });
      }

      if (request.method === "PATCH" && action === "schedule") {
        if (!canPublishObject) return forbidden();
        // A scheduled publish is a publish: an exam pack must not be
        // armed for the cron sweep, which would otherwise refuse it
        // hourly (publishContentObject) instead of the admin hearing
        // it now. Clearing a stamp stays allowed.
        const body = await readJson(request);
        if (obj.content_type === "exam" && body.publishAt !== undefined && body.publishAt !== null) {
          return json({ error: "Exam packs are never published directly — students get them through the Exams panel with the answer key stripped. Convert the exam to a quiz/bank first (Admin → Exams → Convert)." }, 400, origin, log);
        }
        // A stamp is an epoch-ms integer or an explicit null clear.
        // Number(body.publishAt) unchecked turned garbage into NaN,
        // which D1 stores as NULL: a mistyped stamp silently cleared
        // the schedule and answered ok.
        const stamp = (value: unknown): number | null | undefined =>
          value === null ? null
          : typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value
          : undefined;
        const publishAt = body.publishAt === undefined ? undefined : stamp(body.publishAt);
        const unpublishAt = body.unpublishAt === undefined ? undefined : stamp(body.unpublishAt);
        if (body.publishAt !== undefined && publishAt === undefined) return json({ error: "publishAt must be an epoch-ms integer or null" }, 400, origin, log);
        if (body.unpublishAt !== undefined && unpublishAt === undefined) return json({ error: "unpublishAt must be an epoch-ms integer or null" }, 400, origin, log);
        // The effective window, stored side included: an unpublish at
        // or before the publish is a typo that produces a pack nobody
        // ever sees, whichever side this request named.
        const effectivePublish = publishAt !== undefined ? publishAt : (obj.scheduled_publish_at ?? null);
        const effectiveUnpublish = unpublishAt !== undefined ? unpublishAt : (obj.scheduled_unpublish_at ?? null);
        if (effectivePublish !== null && effectiveUnpublish !== null && effectiveUnpublish <= effectivePublish) {
          return json({ error: "unpublishAt must be after publishAt" }, 400, origin, log);
        }
        const updates: string[] = []; const sp: any[] = [];
        if (publishAt !== undefined) { updates.push("scheduled_publish_at = ?"); sp.push(publishAt); }
        if (unpublishAt !== undefined) { updates.push("scheduled_unpublish_at = ?"); sp.push(unpublishAt); }
        if (!updates.length) return json({ error: "Provide publishAt and/or unpublishAt" }, 400, origin, log);
        updates.push("updated_at = ?"); sp.push(now(), objectId);
        // The window this edit was validated against rides in the
        // statement: two admins moving opposite ends each validated
        // against the old window and together stored an inverted one
        // answering ok — a pack whose window closes before it opens.
        // IS keeps a cleared (NULL) end comparable. Only the window
        // is guarded, not the whole row, so a racing rename still
        // lands beside the schedule edit.
        sp.push(obj.scheduled_publish_at ?? null, obj.scheduled_unpublish_at ?? null);
        const updated = await env.DB.prepare(
          "UPDATE content_objects SET " + updates.join(", ") +
          " WHERE id = ? AND scheduled_publish_at IS ? AND scheduled_unpublish_at IS ?",
        ).bind(...sp).run();
        if (Number((updated as any)?.meta?.changes ?? 0) === 0) {
          // Zero rows: the schedule moved under the edit, or the
          // object is gone. Re-read to tell the two apart — gone
          // keeps the 404 the initial read would have answered;
          // changed refuses with nothing written and no audit, so
          // the admin reloads and re-applies.
          const still = await env.DB.prepare("SELECT id FROM content_objects WHERE id = ?").bind(objectId).first<any>();
          if (!still) return json({ error: "Content not found" }, 404, origin, log);
          return json(
            { error: "This schedule changed since you read it. Reload it and re-apply your edit.", code: "schedule_changed" },
            409, origin, log,
          );
        }
        await auditLog(env, session.user.id, "schedule_content", objectId, { title: obj.title, publishAt: body.publishAt ?? null, unpublishAt: body.unpublishAt ?? null }, log);
        return json({ ok: true }, 200, origin, log);
      }
      if (request.method === "GET" && !action) {
        if (!canReadObject) return denyUnreadable();
        // Artifact editors only need row metadata; avoid reading and
        // serializing a potentially multi-megabyte EPUB/PDF body to the UI.
        const artifactKey = obj.published_r2_key || obj.target_path || "";
        // skipBinaryArtifactBody=yes used to pay the multi-megabyte
        // body read it asked to skip; the flag is 1, 0 or absent.
        const skipParam = url.searchParams.get("skipBinaryArtifactBody");
        if (skipParam !== null && skipParam !== "1" && skipParam !== "0") {
          return json({ error: "skipBinaryArtifactBody must be 1 or 0" }, 400, origin, log);
        }
        if (
          skipParam === "1" &&
          obj.content_type === "library" &&
          /\.(?:pdf|epub)$/i.test(artifactKey)
        ) {
          return json({ ...obj, body: null }, 200, origin, log);
        }
        // ?slot=draft|pending|published reads one slot explicitly (the bundle
        // export wants the editable draft even for published packs). Default
        // keeps the status-driven slot.
        // slot=drafy used to serve the status-driven slot — the
        // published body where the draft was asked for, answering ok.
        const slot = parseOptionalEnum(url.searchParams.get("slot") ?? undefined, ["draft", "pending", "published"] as const);
        if (slot === null) return json({ error: "slot must be draft, pending or published" }, 400, origin, log);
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
        if (!canPublishObject) return forbidden();
        const [pending, published] = await Promise.all([r2Get(env, r2Pending(obj.r2_key_base)), r2Get(env, r2Published(obj.r2_key_base))]);
        return json({ pending: pending ?? null, published: published ?? null }, 200, origin, log);
      }
      if (request.method === "PUT" && action === "draft") {
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        if (!canPublishObject && obj.created_by !== session.user.id) return forbidden();
        // Draft saves carry the whole pack inline — same 30MB budget as
        // create/validate, with a message that says what actually happened
        // (the old 1MB cap reported "Invalid body" for a perfectly valid one).
        // The bound is enforced while streaming, not after buffering: the
        // old read pulled the whole upload into memory first and measured
        // it second, so the 30MB limit never bounded anything.
        let body: string;
        try {
          body = await requestBodyText(request, 30_000_000);
        } catch {
          return json({ error: "Draft body exceeds the 30MB limit" }, 413, origin, log);
        }
        if (!body) return json({ error: "Draft body is empty" }, 400, origin, log);
        // Optimistic concurrency: a save based on a stale load (another tab,
        // another admin, or an agent that read the pack a while ago) would
        // silently revert newer work — autosave makes this a certainty, not a
        // race. When the editor sends the updated_at it loaded, the write only
        // lands if nothing changed since. Absent token = legacy behavior.
        const expected = url.searchParams.get("expectedUpdatedAt");
        const stamp = now();
        // expectedUpdatedAt= (empty) used to read as "no token" and
        // blind-overwrite newer work; a present token is a canonical
        // integer stamp or the save refuses before any write.
        const want = parseIntParam(expected, 0, Number.MAX_SAFE_INTEGER);
        if (want === null) return json({ error: "expectedUpdatedAt must be an integer stamp" }, 400, origin, log);
        if (want !== undefined) {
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
        if (!canPublishObject && obj.created_by !== session.user.id) return forbidden();
        let expected: unknown;
        try { const b: any = await readJson(request.clone()); expected = b?.expectedUpdatedAt; } catch (error) { rethrowBodyRefusal(error); expected = undefined; }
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
        if (!canPublishObject && obj.created_by !== session.user.id) return forbidden();
        if (obj.status === "published") return json({ error: "Published objects cannot be submitted — unpublish to draft first" }, 400, origin, log);
        const draft = await r2Get(env, r2Draft(obj.r2_key_base));
        if (!draft) return json({ error: "Draft is empty" }, 400, origin, log);
        await r2Put(env, r2Pending(obj.r2_key_base), draft);
        const submitStamp = now();
        // Guarded on not-published: the check above read a stale row, and
        // a publish landing during the draft read must not be flipped
        // back to 'pending' while its student file stays live. The
        // snapshot just written is inert while the row is not pending —
        // approve requires pending (round 109) and a later submit
        // rewrites the snapshot.
        const submitted = await env.DB.prepare("UPDATE content_objects SET status = 'pending', submitted_at = ?, reviewed_by = NULL, reviewed_at = NULL, rejection_reason = NULL, updated_at = ? WHERE id = ? AND status != 'published'").bind(submitStamp, submitStamp, objectId).run();
        if ((submitted.meta?.changes ?? 0) === 0) return json({ error: "This pack was published while it was being submitted — unpublish to draft first" }, 409, origin, log);
        await auditLog(env, session.user.id, "submit_content", objectId, { title: obj.title }, log);
        return json({ ok: true, status: "pending", updatedAt: submitStamp }, 200, origin, log);
      }
      if (request.method === "POST" && action === "reject") {
        if (!canPublishObject) return forbidden();
        // Only a pending pack can be rejected (the MCP twin's contract).
        // Rejecting a published pack flipped the row while the student
        // file and manifest stayed live; a draft/rejected pack has no
        // submission to refuse. Unpublish is the published door.
        if (obj.status !== "pending") return json({ error: `Object status is '${obj.status}', expected 'pending' — only a pending pack can be rejected` }, 409, origin, log);
        const body = await readJson(request);
        // The author reads this reason to fix the pack: a clipped or
        // dropped one rejects without saying why, answering ok.
        if (body?.reason !== undefined && body?.reason !== null && (typeof body.reason !== "string" || body.reason.trim().length > 1000)) {
          return json({ error: "reason must be a string of at most 1000 characters" }, 400, origin, log);
        }
        const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
        // Guarded on pending: a decision that landed first (approve,
        // another reject) wins; this one loses honestly instead of
        // overwriting it — an approve's student file must not end up
        // live under a 'rejected' row.
        const decided = await env.DB.prepare("UPDATE content_objects SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, rejection_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'").bind(session.user.id, now(), reason || null, now(), objectId).run();
        if ((decided.meta?.changes ?? 0) === 0) return json({ error: "This pack was already decided — reload the review queue" }, 409, origin, log);
        await auditLog(env, session.user.id, "reject", objectId, { title: obj.title, reason }, log);
        return json({ ok: true, status: "rejected" }, 200, origin, log);
      }
      if (request.method === "POST" && action === "publish") {
        if (!canPublishObject) return forbidden();
        // Exam packs carry the answer key and are served to students ONLY
        // through the sanitized /v1/exams endpoints. Publishing one to
        // content-files/ would leak `correct` + explanations to anyone.
        if (obj.content_type === "exam") return json({ error: "Exam packs are never published directly — students get them through the Exams panel with the answer key stripped. Convert the exam to a quiz/bank first (Admin → Exams → Convert)." }, 400, origin, log);
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const draft = await r2Get(env, r2Draft(obj.r2_key_base));
        if (!draft) return json({ error: "Draft is empty" }, 400, origin, log);
        let targetPath: string | null = null; let doHybrid = true; let allowMove = false; let force = false; let silent = false;
        // Only real booleans move these switches: hybrid: "false" used to
        // write the student-facing copy anyway, silent: "true" still
        // queued the notification, allowMove/force: "true" silently did
        // neither. Absent (or an empty body) keeps each default.
        let publishBody: any = {};
        try { publishBody = await readJson(request.clone()); } catch (error) { rethrowBodyRefusal(error); }
        {
          const b: any = publishBody ?? {};
          // A non-string targetPath used to read as unnamed and publish
          // to the stored path answering ok.
          if (b.targetPath !== undefined && b.targetPath !== null && typeof b.targetPath !== "string") return json({ error: "Invalid targetPath" }, 400, origin, log);
          if (typeof b.targetPath === "string") targetPath = b.targetPath.trim().replace(/^\/+|\/+$/g, "");
          if (targetPath && (targetPath.length > 200 || targetPath.includes("..") || targetPath.includes("\\"))) return json({ error: "Invalid targetPath" }, 400, origin, log);
          const hybrid = parseBooleanFlag(b.hybrid, true);
          const move = parseBooleanFlag(b.allowMove, false);
          const forced = parseBooleanFlag(b.force, false);
          const quiet = parseBooleanFlag(b.silent, false);
          if (hybrid === null || move === null || forced === null || quiet === null) {
            return json({ error: "hybrid, allowMove, force and silent must be booleans" }, 400, origin, log);
          }
          doHybrid = hybrid; allowMove = move; force = forced; silent = quiet;
        }
        if (targetPath && (obj as any).target_path !== targetPath) { try { await env.DB.prepare("UPDATE content_objects SET target_path = ? WHERE id = ?").bind(targetPath, objectId).run(); (obj as any).target_path = targetPath; } catch {} }
        // Claim the row before writing student bytes (see
        // claimPublish): this flip used to be unguarded and last, so
        // an unpublish landing during the draft read was overwritten
        // and the retracted pack went back up.
        const claimStamp = await claimPublish(env, obj, session.user.id);
        if (claimStamp === null) return json({ error: "This pack changed while it was publishing — check its current status before retrying" }, 409, origin, log);
        let pub = { hybridKeys: [] as string[], moved: false, previousKey: obj.published_r2_key ?? null, publishedKey: obj.published_r2_key ?? "" };
        if (doHybrid) {
          try {
            pub = await hybridPublish(env, obj, draft, targetPath, { allowMove, force, silent });
          } catch (e: any) {
            await revertPublishClaim(env, obj, claimStamp);
            const msg = String(e?.message ?? "Publish failed");
            if (msg.startsWith("Refusing to ")) return json({ error: msg }, 409, origin, log);
            throw e;
          }
        }
        const hybridKeys = pub.hybridKeys;
        if (!doHybrid) {
          // Publishing without a student-facing copy — drop any stale key
          // from a previous hybrid publish.
          try { await env.DB.prepare("UPDATE content_objects SET published_r2_key = NULL WHERE id = ?").bind(objectId).run(); } catch {}
        }
        const publishStamp = await finishPublishClaim(env, objectId, claimStamp, hybridKeys, doHybrid ? pub.publishedKey : "");
        if (publishStamp === null) return json({ error: "This pack changed while it was publishing — check its current status before retrying" }, 409, origin, log);
        if (doHybrid) {
          // Mirror the draft into the published slot only now that the
          // student file landed — see publishContentObject.
          await r2Put(env, r2Published(obj.r2_key_base), draft);
        }
        const assetReport = lastAssetCopyReports.get(objectId);
        const assetsTruncated = assetReport?.truncated === true;
        const assetsFailed = assetReport?.failed.length ?? 0;
        const assetsSkipped = assetReport?.skipped.length ?? 0;
        if (obj.status !== "published" && !silent) await queueContentPublished(env, { objectId, title: String(obj.title || "New content"), packId: packIdFromContentPath(pub.publishedKey.replace(/^content-files\//, "")), cohortId: objCohort, semesterId: obj.semester_id ?? null });
        await auditLog(env, session.user.id, "publish_direct", objectId, { title: obj.title, hybridKeys, moved: pub.moved, previousKey: pub.previousKey, assetsTruncated, assetsFailed, assetsSkipped, silent }, log);
        return json({ ok: true, status: "published", hybridKeys, moved: pub.moved, previousKey: pub.previousKey, publishedKey: pub.publishedKey, assetsTruncated, assetsFailed, assetsSkipped, updatedAt: publishStamp }, 200, origin, log);
      }
      if (request.method === "POST" && action === "approve") {
        if (!canPublishObject) return forbidden();
        // Same pending contract MCP approve_content has always had. A
        // stale pending snapshot survives rejection/unpublish, and
        // approving it put refused bytes back in front of students.
        if (obj.status !== "pending") return json({ error: `Object status is '${obj.status}', expected 'pending' — only a pending pack can be approved` }, 409, origin, log);
        // Same answer-key guard as direct publish — see the publish branch.
        if (obj.content_type === "exam") return json({ error: "Exam packs are served through the Exams panel, not the public content routes. Convert the exam to a quiz/bank first." }, 400, origin, log);
        if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
        const pending = await r2Get(env, r2Pending(obj.r2_key_base));
        if (!pending) return json({ error: "No pending snapshot found" }, 400, origin, log);
        let targetPath: string | null = null; let allowMove = false; let force = false; let silent = false;
        // Same real-boolean rule as publish above: silent: "true" used
        // to queue the notification anyway.
        let approveBody: any = {};
        try { approveBody = await readJson(request.clone()); } catch (error) { rethrowBodyRefusal(error); }
        {
          const b: any = approveBody ?? {};
          // A non-string targetPath used to read as unnamed and publish
          // to the stored path answering ok.
          if (b.targetPath !== undefined && b.targetPath !== null && typeof b.targetPath !== "string") return json({ error: "Invalid targetPath" }, 400, origin, log);
          if (typeof b.targetPath === "string") targetPath = b.targetPath.trim().replace(/^\/+|\/+$/g, "");
          if (targetPath && (targetPath.length > 200 || targetPath.includes("..") || targetPath.includes("\\"))) return json({ error: "Invalid targetPath" }, 400, origin, log);
          const move = parseBooleanFlag(b.allowMove, false);
          const forced = parseBooleanFlag(b.force, false);
          const quiet = parseBooleanFlag(b.silent, false);
          if (move === null || forced === null || quiet === null) {
            return json({ error: "allowMove, force and silent must be booleans" }, 400, origin, log);
          }
          allowMove = move; force = forced; silent = quiet;
        }
        if (targetPath && (obj as any).target_path !== targetPath) { try { await env.DB.prepare("UPDATE content_objects SET target_path = ? WHERE id = ?").bind(targetPath, objectId).run(); (obj as any).target_path = targetPath; } catch {} }
        // Claim the row before writing student bytes (see
        // claimPublish): the pending guard used to run after
        // hybridPublish, so a reject landing during the snapshot
        // read won the row while the refused bytes were already live.
        const claimStamp = await claimPublish(env, obj, session.user.id);
        if (claimStamp === null) return json({ error: "This pack was already decided while it was publishing — check its current status before retrying" }, 409, origin, log);
        let hybridKeys: string[] = []; let moved = false; let previousKey: string | null = obj.published_r2_key ?? null; let publishedKey = obj.published_r2_key ?? "";
        try {
          const pub = await hybridPublish(env, obj, pending, targetPath, { allowMove, force, silent });
          hybridKeys = pub.hybridKeys; moved = pub.moved; previousKey = pub.previousKey; publishedKey = pub.publishedKey;
        } catch (e: any) {
          await revertPublishClaim(env, obj, claimStamp);
          const msg = String(e?.message ?? "Approve failed");
          if (msg.startsWith("Refusing to ")) return json({ error: msg }, 409, origin, log);
          throw e;
        }
        if ((await finishPublishClaim(env, objectId, claimStamp, hybridKeys, publishedKey)) === null) return json({ error: "This pack was already decided while it was publishing — check its current status before retrying" }, 409, origin, log);
        // Mirror into the published slot only now that the student file
        // landed — see publishContentObject.
        await r2Put(env, r2Published(obj.r2_key_base), pending);
        const assetReport = lastAssetCopyReports.get(objectId);
        const assetsTruncated = assetReport?.truncated === true;
        const assetsFailed = assetReport?.failed.length ?? 0;
        const assetsSkipped = assetReport?.skipped.length ?? 0;
        if (obj.status !== "published" && !silent) await queueContentPublished(env, { objectId, title: String(obj.title || "New content"), packId: packIdFromContentPath(publishedKey.replace(/^content-files\//, "")), cohortId: objCohort, semesterId: obj.semester_id ?? null });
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
        try { const parsed: any = await readJsonLarge(request.clone()); if (typeof parsed.body === "string") body = parsed.body; } catch (error) { rethrowBodyRefusal(error); }
        if (body == null) body = await r2Get(env, r2Draft(obj.r2_key_base));
        if (body == null) return json({ errors: ["Draft is empty"] }, 200, origin, log);
        let parsed: any;
        try { parsed = JSON.parse(body); } catch (e: any) { return json({ errors: ["Invalid JSON: " + e.message] }, 200, origin, log); }
        return json({ errors: validateContent(obj.content_type, parsed) }, 200, origin, log);
      }
      if (request.method === "POST" && action === "unpublish") {
        if (!canPublishObject) return forbidden();
        // Only a published pack can be unpublished (the MCP tool's own
        // contract). Unpublishing a pending pack cancelled its review
        // and answered ok; a draft/rejected pack had its named student
        // file deleted under a success message.
        if (obj.status !== "published") return json({ error: `Object status is '${obj.status}', expected 'published' — only a published pack can be unpublished` }, 409, origin, log);
        const staleKey = obj.published_r2_key;
        // Claim the row first, guarded on published: a decision landing
        // since the read wins, and this door deletes nothing when it
        // loses. published_body_sha1 may not exist on a not-yet-migrated
        // DB — fall back to the pre-migration column set rather than
        // failing the unpublish itself.
        let claimed;
        try {
          claimed = await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, published_body_sha1 = NULL, updated_at = ? WHERE id = ? AND status = 'published'").bind(now(), objectId).run();
        } catch {
          claimed = await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = ? WHERE id = ? AND status = 'published'").bind(now(), objectId).run();
        }
        if ((claimed.meta?.changes ?? 0) === 0) return json({ error: "This pack is no longer published — reload before retrying" }, 409, origin, log);
        // Drop the student-facing hybrid copy too — flipping status alone
        // left content-files/<cat>/<path> live and students kept serving it.
        if (staleKey && env.CONTENT) {
          try { await env.CONTENT.delete(staleKey); } catch (e) { console.error("unpublish r2 cleanup failed:", e); }
        }
        if (staleKey && staleKey.startsWith("content-files/")) {
          // Evict the edge copy before the manifest update bumps the stamp,
          // or the withdrawn body keeps answering from cache (see
          // purgeAssetEdges in content.ts).
          await purgeAssetEdges(env, [staleKey]);
          const rel = staleKey.slice("content-files/".length);
          const cat = rel.split("/")[0];
          if (cat && Object.hasOwn(CATEGORY_TYPE_MAP, cat)) {
            try { await updateManifestIncremental(env, cat, [rel]); } catch (e) { try { await regenerateManifestForCategory(env, cat); } catch {} }
          }
        }
        await auditLog(env, session.user.id, "unpublish", objectId, { title: obj.title }, log);
        return json({ ok: true, status: "draft" }, 200, origin, log);
      }
      if (request.method === "DELETE" && !action) {
        if (!canPublishObject && (obj.created_by !== session.user.id || obj.status === "published")) return forbidden();
        // Claim the row this authorization read before any byte goes
        // (deleteContentObject): deleting the managed base and the
        // student file first, then the row unguarded, let an author
        // racing a publish delete the published pack and a publisher
        // racing a republish orphan the new student file. A non-
        // publisher's limits ride in the claim; the cohort guard is
        // the row's own (a legacy NULL cohort is the default cohort,
        // spelled as such in the claim).
        const deleted = await deleteContentObject(env, objectId, session.user.id, {
          snapshot: obj,
          cohortId: objCohort,
          ...(canPublishObject ? {} : { ownerId: session.user.id, unpublishedOnly: true }),
        });
        if (!deleted.ok && deleted.gone) return json({ error: "Content not found" }, 404, origin, log);
        if (!deleted.ok) {
          return json(
            { error: "This pack changed since you read it. Reload it and re-apply your delete.", code: "content_changed" },
            409, origin, log,
          );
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
      const val = validate(body, [{ field: "url", type: "string", required: true, min: 1, max: 2048 }, { field: "events", type: "string", required: true, min: 2, max: 1024 }, { field: "secret", type: "string", required: true, min: 16, max: 512 }]);
      if (!val.valid) return json({ error: val.errors.join("; ") }, 400, origin, log);
      const webhookCheck = validWebhookUrl(body.url);
      if (!webhookCheck.ok) return json({ error: webhookCheck.reason }, 400, origin, log);
      // Empty/unknown/duplicate events saved a hook that could never fire
      // as registered; `enabled: false` was ignored and the hook went
      // live; a blank secret became the HMAC key. Refuse all three
      // before the insert, and store the canonical event list.
      const eventsList = parseWebhookEvents(body.events);
      if (!eventsList) return json({ error: `events must be a JSON array naming each of ${WEBHOOK_EVENT_NAMES.join(", ")} at most once` }, 400, origin, log);
      const enabled = parseBooleanFlag(body.enabled, true);
      if (enabled === null) return json({ error: "enabled must be a boolean" }, 400, origin, log);
      // The secret is the delivery authentication: a hook without one
      // could only ever fire unsigned, and the dispatcher (deferred,
      // fail-closed) skips unsigned hooks — so refuse to register one
      // instead of saving a hook that silently never delivers. The
      // length floor keeps a captured signature from brute-forcing a
      // short key offline.
      if (typeof body.secret !== "string" || body.secret.trim().length < 16) return json({ error: "secret must be at least 16 characters" }, 400, origin, log);
      // Registry bound: dispatch reads/fires the enabled set, so an
      // unbounded registry is an amplification knob. The conditional
      // insert re-decides it in the statement; this read only picks
      // the error.
      const hookCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first<{ n: number }>().catch(() => null);
      if (hookCount && Number(hookCount.n) >= MAX_ADMIN_WEBHOOKS) {
        return json({ error: `webhook limit reached (${MAX_ADMIN_WEBHOOKS}) — delete one before adding another` }, 409, origin, log);
      }
      const eventsJson = JSON.stringify(eventsList);
      // Encrypted at rest like plugin webhook secrets (context-separated,
      // under PLUGIN_FIELD_ENCRYPTION_KEY when set, JWT_SECRET before
      // that); the dispatcher still accepts a legacy plaintext row so
      // hooks saved before this keep firing, and re-encrypts it on
      // first dispatch.
      const storedSecret = `enc2:${await encryptPluginField(String(body.secret), env, "admin-webhook")}`;
      const webhookMinted = await insertUnlessDeleting((guard) => env.DB.prepare(
        `INSERT INTO webhooks (id, url, events, secret, enabled, created_by, created_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM webhooks) < ${MAX_ADMIN_WEBHOOKS}${guard ? deletionGuardSql("?") : ""}`,
      ).bind(...(guard
        ? [id(), body.url, eventsJson, storedSecret, enabled ? 1 : 0, session.user.id, now(), session.user.id]
        : [id(), body.url, eventsJson, storedSecret, enabled ? 1 : 0, session.user.id, now()])).run());
      if (!webhookMinted) return forbidden();
      await auditLog(env, session.user.id, "create_webhook", null, { url: body.url, events: eventsJson, enabled }, log);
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
      if (!validDisplayName(name)) return json({ error: "Token name required (max 80 chars)" }, 400, origin, log);
      const expiry = parseTokenExpiresInDays(body.expiresInDays);
      if (!expiry.ok) return json({ error: expiry.error }, 400, origin, log);
      const expiresInDays = expiry.days;
      // Asking above your tier downgrades, never escalates: a scoped staff
      // member asking for admin gets the content_admin token their grants
      // confine, exactly as the legacy content tier always did.
      // An unlisted scope refuses instead of defaulting to content_admin:
      // a typo ("studnet") minted an authoring token where a study token
      // was asked for. Absent keeps the panel default; asking above your
      // tier still downgrades, never escalates.
      if (body.scope !== undefined && body.scope !== null &&
          body.scope !== "admin" && body.scope !== "content_admin" && body.scope !== "student") {
        return json({ error: "scope must be admin, content_admin or student", code: "invalid_scope" }, 400, origin, log);
      }
      const requestedScope = body.scope === "admin" && actor.isInstance ? "admin" : body.scope === "student" ? "student" : "content_admin";
      if (requestedScope === "content_admin" && !actor.isStaff) return forbidden();
      // Optional binding (2026-12-29): confine the token to one
      // cohort, optionally one semester, and/or capability groups.
      // Binding only subtracts — the target must already be inside
      // the minter's own scope, and a student token cannot bind.
      const bindCohort = body.cohortId === undefined || body.cohortId === null ? null : body.cohortId;
      const bindSemester = body.semesterId === undefined || body.semesterId === null ? null : body.semesterId;
      if (bindCohort !== null && (typeof bindCohort !== "string" || !bindCohort || bindCohort.trim() !== bindCohort)) {
        return json({ error: "cohortId must be a non-empty string or null", code: "invalid_binding" }, 400, origin, log);
      }
      if (bindSemester !== null && (typeof bindSemester !== "string" || !bindSemester || bindSemester.trim() !== bindSemester)) {
        return json({ error: "semesterId must be a non-empty string or null", code: "invalid_binding" }, 400, origin, log);
      }
      if (bindSemester && !bindCohort) return json({ error: "semesterId binding needs cohortId", code: "invalid_binding" }, 400, origin, log);
      const permissions = parseTokenPermissions(body.permissions);
      if (!permissions.ok) return json({ error: permissions.error, code: "invalid_binding" }, 400, origin, log);
      if (requestedScope === "student" && (bindCohort || permissions.value)) {
        return json({ error: "Student tokens are own-data only and cannot be cohort/permission bound", code: "invalid_binding" }, 400, origin, log);
      }
      if (bindCohort) {
        if (outsideNamed(bindCohort) || outsideNamedSemester(bindSemester)) return namedRefusal("That token binding");
        if (!actor.isInstance && !(bindSemester ? actor.covers(bindCohort, bindSemester) : actor.covers(bindCohort))) return forbidden();
        const cohort = await env.DB.prepare("SELECT id, status FROM cohorts WHERE id = ?").bind(bindCohort).first<{ id: string; status: string }>().catch(() => null);
        if (!cohort && bindCohort !== cohortSettings().defaultCohort) return json({ error: "No such cohort", code: "invalid_binding" }, 400, origin, log);
        if (cohort && cohort.status !== "active") return json({ error: "That cohort is archived", code: "invalid_binding" }, 400, origin, log);
        if (bindSemester) {
          const semester = await env.DB.prepare("SELECT id, status FROM semesters WHERE id = ? AND cohort_id = ?").bind(bindSemester, bindCohort).first<{ id: string; status: string }>().catch(() => null);
          if (!semester) return json({ error: "No such semester in that cohort", code: "invalid_binding" }, 400, origin, log);
          if (semester.status !== "active") return json({ error: "That semester is archived", code: "invalid_binding" }, 400, origin, log);
        }
      }
      const mintRole = actor.isInstance ? "admin" : actor.isStaff ? "content_admin" : session.user.role;
      let minted;
      try {
        minted = await mintApiToken(env, session.user.id, mintRole, name, expiresInDays, requestedScope,
          { cohortId: bindCohort, semesterId: bindSemester, permissions: permissions.value });
      } catch (e) {
        if (/migration 0077/.test(String(e))) return json({ error: "Token binding needs migration 0077 on this instance", code: "binding_unavailable" }, 409, origin, log);
        throw e;
      }
      const { token, view } = minted;
      await auditLog(env, session.user.id, "create_api_token", view.id, { name: view.name, scope: view.scope, expiresAt: view.expiresAt, cohortId: view.cohortId, semesterId: view.semesterId, permissions: view.permissions }, log);
      return json({ token, ...view }, 201, origin, log);
    }
  }
  /* ── MCP human approvals: destructive/publish agent actions park
   * here until a human decides with a WEB SESSION. An MCP token can
   * never reach this surface (no session), so it cannot approve
   * itself. Instance admins see all (named workspace confines);
   * batch staff see only their manage batches; cohort-less instance
   * requests are instance-only. ── */
  if (path === "/v1/admin/mcp-approvals" && request.method === "GET") {
    if (!actor.isStaff) return forbidden();
    const status = url.searchParams.get("status") ?? undefined;
    if (status !== undefined && !["pending", "approved", "rejected", "consumed", "expired"].includes(status)) {
      return json({ error: "status must be pending, approved, rejected, consumed or expired" }, 400, origin, log);
    }
    // Pair-scoped like the decide door below: a semester admin lists
    // only their semester's requests, and a named semester workspace
    // confines even a whole-batch/instance admin to that slice
    // (batch-wide rows stay in the batch workspace).
    const pairs = confinePairsToNamed(actor.isInstance ? null : actor.managePairs, namedPair);
    const approvals = await listApprovals(env.DB, { status, pairs, limit: 100 });
    return json({ approvals }, 200, origin, log);
  }
  const apdm = path.match(/^\/v1\/admin\/mcp-approvals\/([^/]+)\/decide$/);
  if (apdm && request.method === "POST") {
    if (!actor.isStaff) return forbidden();
    const body = await readJson(request).catch(bodyFallback(null));
    if (typeof body?.approve !== "boolean") return json({ error: "approve must be a boolean" }, 400, origin, log);
    await ensureApprovalSchema(env.DB);
    const row = await env.DB.prepare("SELECT id, tool, summary, cohort_id, semester_id, status FROM mcp_approvals WHERE id = ?")
      .bind(apdm[1]).first<any>().catch(() => null);
    const inScope = row && (actor.isInstance
      ? !outsideNamed(row.cohort_id) && !outsideNamedSemester(row.semester_id ?? null)
      : !!row.cohort_id && actor.canManageBatch(row.cohort_id, row.semester_id ?? null) &&
        !outsideNamed(row.cohort_id) && !outsideNamedSemester(row.semester_id ?? null));
    // Out-of-scope answers like missing: no existence oracle.
    if (!row || !inScope) return json({ error: "Approval not found" }, 404, origin, log);
    const landed = await decideApproval(env.DB, { id: row.id, approve: body.approve, decidedBy: session.user.id });
    if (!landed) return json({ error: "Approval already decided or expired", code: "approval_decided" }, 409, origin, log);
    await auditLog(env, session.user.id, body.approve ? "mcp_approval_approved" : "mcp_approval_rejected", row.id,
      { tool: row.tool, cohortId: row.cohort_id ?? null, semesterId: row.semester_id ?? null }, log);
    return json({ ok: true, id: row.id, status: body.approve ? "approved" : "rejected" }, 200, origin, log);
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
    // Three counts, one statement of scalar subqueries, read beside
    // the settings instead of before them.
    const [counts, access] = await Promise.all([
      env.DB.prepare(ADMIN_ACCESS_PREVIEW_SQL).bind(now())
        .first<{ active_invites: number; pending_requests: number; registered_users: number }>(),
      loadAccessSettings(env),
    ]);
    return json({
      settings: access,
      ...accessPreview({
        settings: access,
        activeInvites: Number(counts?.active_invites ?? 0),
        pendingRequests: Number(counts?.pending_requests ?? 0),
        registeredUsers: Number(counts?.registered_users ?? 0),
      }),
    }, 200, origin, log);
  }

  // An invite names where enrolment lands, so minting validates the target
  // against the registry: a code for a batch (or semester) that does not
  // exist would enrol its holder into a scope nothing else can see. The
  // default cohort always exists conceptually (pre-0044 rows land there).
  const inviteTargetError = async (cohortId: string, semesterId: string | null): Promise<string | null> => {
    if (cohortId === SHARED_COHORT) return "shared is the reserved instance cohort";
    const cohort = await env.DB.prepare("SELECT id, status FROM cohorts WHERE id = ?").bind(cohortId).first<{ id: string; status: string }>().catch(() => null);
    if (!cohort && cohortId !== cohortSettings().defaultCohort) return "No such cohort";
    if (cohort && cohort.status !== "active") return "That cohort is archived";
    if (semesterId) {
      const semester = await env.DB.prepare("SELECT id, status FROM semesters WHERE id = ? AND cohort_id = ?").bind(semesterId, cohortId).first<{ id: string; status: string }>().catch(() => null);
      if (!semester) return "No such semester in that cohort";
      if (semester.status !== "active") return "That semester is archived";
    }
    return null;
  };

  if (path === "/v1/admin/invites" && request.method === "GET") {
    if (!actor.isInstance && !actor.managePairs.length) return forbidden();
    const cohort = actor.pairFilterFor("cohort_id", "semester_id", url.searchParams.get("cohort") ?? namedWorkspace, "manage", namedPair);
    if (!cohort.ok) return forbidden();
    const rows = await env.DB.prepare("SELECT id, code_hint, cohort_id, semester_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at FROM invites WHERE 1 = 1" + cohort.clause + " ORDER BY created_at DESC LIMIT 200").bind(...cohort.params).all<Record<string, unknown>>();
    return json({ invites: rows.results ?? [] }, 200, origin, log);
  }

  if (path === "/v1/admin/invites" && request.method === "POST") {
    if (!actor.isInstance && !actor.managePairs.length) return forbidden();
    const body = await readJson(request).catch(bodyFallback(null));
    // Absent cohort/semester default to the selected workspace, not
    // the literal 'default' batch.
    const mintBody = body && typeof body === "object" ? { ...body } : body;
    if (mintBody && typeof mintBody === "object") {
      if ((mintBody as any).cohortId === undefined) (mintBody as any).cohortId = cohortOf(env);
      if ((mintBody as any).semesterId === undefined && env.SEMESTER) (mintBody as any).semesterId = env.SEMESTER;
    }
    const parsed = parseMintInvite(mintBody, now());
    if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
    if (outsideNamed(parsed.value.cohortId)) return namedRefusal("That invite cohort");
    // Absent semester defaulted to the named slice above; an explicit
    // sibling or batch-wide null would enrol outside it.
    if (outsideNamedSemester(parsed.value.semesterId)) return namedRefusal("That invite semester");
    if (!actor.canManageBatch(parsed.value.cohortId, parsed.value.semesterId)) return forbidden();
    const targetError = await inviteTargetError(parsed.value.cohortId, parsed.value.semesterId);
    if (targetError) return json({ error: targetError, code: "invite_target_unknown" }, 400, origin, log);
    const code = generateInviteCode();
    const inviteId = id();
    const inviteHash = await inviteCodeHash(code);
    const minted = await insertUnlessDeleting((guard) => env.DB.prepare(
      `INSERT INTO invites (id, code_hash, code_hint, cohort_id, semester_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`,
    ).bind(...(guard
      ? [inviteId, inviteHash, code.slice(-4), parsed.value.cohortId, parsed.value.semesterId, parsed.value.note, parsed.value.maxUses, parsed.value.expiresAt, session.user.id, now(), session.user.id]
      : [inviteId, inviteHash, code.slice(-4), parsed.value.cohortId, parsed.value.semesterId, parsed.value.note, parsed.value.maxUses, parsed.value.expiresAt, session.user.id, now()])).run());
    if (!minted) return forbidden();
    await auditLog(env, session.user.id, "create_invite", inviteId, { cohortId: parsed.value.cohortId, semesterId: parsed.value.semesterId, maxUses: parsed.value.maxUses, expiresAt: parsed.value.expiresAt }, log);
    // The plaintext is returned exactly once. Nothing can read it back later,
    // which is the point: the database cannot hand out a working key.
    return json({ ok: true, id: inviteId, code, cohortId: parsed.value.cohortId, semesterId: parsed.value.semesterId, maxUses: parsed.value.maxUses, expiresAt: parsed.value.expiresAt }, 201, origin, log);
  }

  if (path === "/v1/admin/invites/revoke" && request.method === "POST") {
    if (!actor.isInstance && !actor.managePairs.length) return forbidden();
    const body = await readJson(request).catch(bodyFallback(null));
    const inviteId = typeof body?.id === "string" ? body.id : "";
    if (!inviteId) return json({ error: "id is required" }, 400, origin, log);
    const inviteRow = await env.DB.prepare("SELECT cohort_id, semester_id FROM invites WHERE id = ?").bind(inviteId).first<{ cohort_id: string; semester_id: string | null }>().catch(() => null);
    if (inviteRow && (outsideNamed(inviteRow.cohort_id) || outsideNamedSemester(inviteRow.semester_id ?? null))) return json({ error: "No such invite, or it is already revoked" }, 404, origin, log);
    if (inviteRow && !actor.canManageBatch(inviteRow.cohort_id, inviteRow.semester_id ?? null)) return forbidden();
    const result = await env.DB.prepare("UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now(), inviteId).run();
    if ((result.meta?.changes ?? 0) === 0) return json({ error: "No such invite, or it is already revoked" }, 404, origin, log);
    await auditLog(env, session.user.id, "revoke_invite", inviteId, null, log);
    return json({ ok: true }, 200, origin, log);
  }

  if (path === "/v1/admin/access/requests" && request.method === "GET") {
    if (!actor.isInstance && !actor.batches.some((c) => actor.canManageBatch(c))) return forbidden();
    // Absent is the pending queue; status=approved used to list that
    // same queue answering ok, as if nothing had been decided yet.
    const accessStatus = parseOptionalEnum(url.searchParams.get("status") ?? undefined, ["pending", "all"] as const);
    if (accessStatus === null) return json({ error: "status must be pending or all" }, 400, origin, log);
    const onlyPending = accessStatus !== "all";
    const manageBatches = actor.batches.filter((c) => actor.canManageBatch(c));
    // A named workspace (or an explicit ?cohort=<batch> selection)
    // confines the queue to that batch — null cohort_id is the
    // default cohort, as the MCP list spells it — instead of the
    // instance queue aggregating under a batch URL.
    const cohortSelection = (url.searchParams.get("cohort") ?? "").trim().toLowerCase();
    const selectedCohort = namedWorkspace ?? (cohortSelection && cohortSelection !== "all" ? cohortSelection : null);
    if (selectedCohort && !actor.isInstance && !manageBatches.includes(selectedCohort)) return forbidden();
    const scopeClause = selectedCohort
      ? " AND COALESCE(NULLIF(trim(cohort_id), ''), 'default') = ?"
      : actor.isInstance ? "" : ` AND COALESCE(cohort_id, '${cohortSettings().defaultCohort.replace(/'/g, "''")}') IN (${manageBatches.map(() => "?").join(", ") || "NULL"})`;
    const scopeParams = selectedCohort ? [selectedCohort] : actor.isInstance ? [] : manageBatches;
    const rows = onlyPending
      ? await env.DB.prepare(`SELECT * FROM access_requests WHERE status = 'pending'${scopeClause} ORDER BY created_at DESC LIMIT 200`).bind(...scopeParams).all<Record<string, unknown>>()
      : await env.DB.prepare(`SELECT * FROM access_requests WHERE 1 = 1${scopeClause} ORDER BY created_at DESC LIMIT 200`).bind(...scopeParams).all<Record<string, unknown>>();
    return json({ requests: rows.results ?? [] }, 200, origin, log);
  }

  if (path === "/v1/admin/access/requests/decide" && request.method === "POST") {
    if (!actor.isInstance && !actor.batches.some((c) => actor.canManageBatch(c))) return forbidden();
    const body = await readJson(request).catch(bodyFallback(null));
    const requestId = typeof body?.id === "string" ? body.id : "";
    const decision = body?.decision === "approve" ? "approve" : body?.decision === "deny" ? "deny" : "";
    if (!requestId || !decision) return json({ error: "id and decision (approve or deny) are required" }, 400, origin, log);
    const row = await env.DB.prepare("SELECT * FROM access_requests WHERE id = ? AND status = 'pending'").bind(requestId).first<{ id: string; email: string; cohort_id?: string | null }>();
    if (!row) return json({ error: "No pending request with that id" }, 404, origin, log);
    if (!actor.isInstance && !actor.canManageBatch(row.cohort_id || cohortSettings().defaultCohort)) return forbidden();
    // Named workspace: the request (null cohort = default) and any
    // body cohort must be that batch.
    if (namedWorkspace && outsideNamed(row.cohort_id || "default")) return namedRefusal("That request");
    if (typeof body?.cohortId === "string" && body.cohortId.trim() && outsideNamed(body.cohortId.trim())) return namedRefusal("That cohort");
    if (decision === "deny") {
      // The pending guard is the claim: a racing decision that landed
      // first makes this update change nothing, and reporting success
      // (plus an audit row) for a denial that never happened would leave
      // the queue believing two opposite answers.
      const denied = await env.DB.prepare("UPDATE access_requests SET status = 'denied', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").bind(now(), session.user.id, requestId).run();
      if ((denied.meta?.changes ?? 0) === 0) return json({ error: "That request was already decided", code: "access_request_decided" }, 409, origin, log);
      await auditLog(env, session.user.id, "deny_access_request", requestId, null, log);
      return json({ ok: true, decision: "deny" }, 200, origin, log);
    }
    // Approving mints a single-use invite and returns the code once, so the
    // admin can paste it into the reply they are already writing. The batch
    // (and semester) come from the decide body when the admin picked them,
    // else the cohort the request asked for, else the SELECTED workspace
    // (the MCP twin's rule) — the config default enrolled people in a
    // batch nobody in this request had named.
    // Nothing is emailed from here: a private instance may have no mail
    // relay at all, and a silent send would be a worse surprise.
    const approveCohort = typeof body?.cohortId === "string" && body.cohortId.trim()
      ? body.cohortId.trim()
      : typeof row.cohort_id === "string" && row.cohort_id
        ? row.cohort_id
        : cohortOf(env);
    // No body semester lands in the named semester (the invite the
    // approval mints belongs to the workspace that approved it); a
    // sibling body semester refuses instead of escaping the slice.
    const approveSemester = typeof body?.semesterId === "string" && body.semesterId.trim() ? body.semesterId.trim() : namedSemester;
    if (outsideNamedSemester(approveSemester)) return namedRefusal("That semester");
    if (!actor.canManageBatch(approveCohort)) return forbidden();
    const approveTargetError = await inviteTargetError(approveCohort, approveSemester);
    if (approveTargetError) return json({ error: approveTargetError, code: "invite_target_unknown" }, 400, origin, log);
    const code = generateInviteCode();
    const inviteId = id();
    const approveHash = await inviteCodeHash(code);
    const approveNote = `access request from ${row.email}`.slice(0, 200);
    const minted = await insertUnlessDeleting((guard) => env.DB.prepare(
      `INSERT INTO invites (id, code_hash, code_hint, cohort_id, semester_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at) SELECT ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`,
    ).bind(...(guard
      ? [inviteId, approveHash, code.slice(-4), approveCohort, approveSemester, approveNote, session.user.id, now(), session.user.id]
      : [inviteId, approveHash, code.slice(-4), approveCohort, approveSemester, approveNote, session.user.id, now()])).run());
    if (!minted) return forbidden();
    // Claim the request with the invite attached. A racing decision that
    // landed first makes this update change nothing: the minted invite is
    // then deleted before its code was ever returned to anyone, so a
    // denied (or already-approved) applicant never holds a working code
    // and no orphan invite outlives the queue row that should name it.
    const claimed = await env.DB.prepare("UPDATE access_requests SET status = 'approved', decided_at = ?, decided_by = ?, invite_id = ? WHERE id = ? AND status = 'pending'").bind(now(), session.user.id, inviteId, requestId).run();
    if ((claimed.meta?.changes ?? 0) === 0) {
      await env.DB.prepare("DELETE FROM invites WHERE id = ? AND uses = 0").bind(inviteId).run().catch(() => null);
      return json({ error: "That request was already decided", code: "access_request_decided" }, 409, origin, log);
    }
    await auditLog(env, session.user.id, "approve_access_request", requestId, { inviteId, cohortId: approveCohort, semesterId: approveSemester }, log);
    return json({ ok: true, decision: "approve", inviteId, code, cohortId: approveCohort, semesterId: approveSemester }, 200, origin, log);
  }

  /* ── Access: semester requests ──
   * A student asks for a not-yet-open semester of their own cohort
   * (POST /v1/me/semester-request); this is the queue staff work in the
   * Access panel. Approving opens the semester's content only — the
   * history row the seam reads — and never moves the student's home
   * cohort/semester (semester-requests.ts). Holding people is the
   * gate, exactly like moving a student's semester: a batch_admin sees
   * and decides only their batches, an instance admin all of them, a
   * content_admin none. The bare `/v1/admin/semester-requests` spelling
   * is the same queue (the panel's admin-api calls it that); both are
   * one handler so the scope rule cannot drift between spellings. */
  if ((path === "/v1/admin/access/semester-requests" || path === "/v1/admin/semester-requests") && request.method === "GET") {
    const batches = semesterRequestBatches(actor);
    const pairs = confinePairsToNamed(semesterRequestPairs(actor), namedPair);
    if (pairs !== null && pairs.length === 0) return forbidden();
    const cohortParam = url.searchParams.get("cohort");
    // Absent (or "all") is every batch in scope; cohort= used to widen
    // to that same list instead of naming the batch asked for.
    if (cohortParam !== null && !cohortParam.trim()) return json({ error: "cohort must name a cohort or be omitted" }, 400, origin, log);
    const cohortId = cohortParam && cohortParam !== "all" ? normalizeCohortId(cohortParam) : namedWorkspace;
    if (cohortParam && cohortParam !== "all" && (!cohortId || (pairs !== null && !pairs.some((pair) => pair.cohortId === cohortId)))) {
      return forbidden();
    }
    // A present-but-unknown status used to list the pending queue, so an
    // admin asking for decided requests worked the wrong list answering ok.
    const statusFilter = parseOptionalEnum(url.searchParams.get("status") ?? undefined, ["pending", "all"] as const);
    if (statusFilter === null) return json({ error: 'status must be "pending" or "all"' }, 400, origin, log);
    const { requests, pendingCount } = await listSemesterRequests(env.DB, {
      batches,
      pairs,
      status: statusFilter ?? "pending",
      cohortId,
    });
    return json({
      requests,
      pendingCount,
      scope: { global: pairs === null, batches: batches ?? actor.batches, pairs: pairs ?? actor.managePairs, instance: actor.isInstance },
    }, 200, origin, log);
  }

  const semesterDecideAlias = path.match(/^\/v1\/admin\/semester-requests\/([^/]+)\/(approve|reject)$/);
  if ((path === "/v1/admin/access/semester-requests/decide" || semesterDecideAlias) && request.method === "POST") {
    const pairs = semesterRequestPairs(actor);
    if (pairs !== null && pairs.length === 0) return forbidden();
    const body = await readJson(request).catch(bodyFallback(null));
    // Two spellings, one decision: the Access queue's
    // `{ id, decision }` body, and the panel's per-request
    // `/semester-requests/<id>/approve|reject`.
    const requestId = semesterDecideAlias ? safeDecodePathSegment(semesterDecideAlias[1]) : typeof body?.id === "string" ? body.id : "";
    const decision = semesterDecideAlias ? (semesterDecideAlias[2] as "approve" | "reject")
      : body?.decision === "approve" ? "approve"
      : body?.decision === "reject" || body?.decision === "deny" ? "reject"
      : "";
    if (!requestId || !decision) return json({ error: "id and decision (approve or reject) are required" }, 400, origin, log);
    const result = await decideSemesterRequest(env.DB, {
      requestId,
      decision,
      actorId: session.user.id,
      nowMs: now(),
      canManage: (cohortId, semesterId) => namedPairCovers(namedPair, cohortId, semesterId) && actor.canManageBatch(cohortId, semesterId),
    });
    switch (result.kind) {
      case "not_found":
        return json({ error: "No semester request with that id", code: "semester_request_unknown" }, 404, origin, log);
      case "forbidden":
        return forbidden();
      case "already_decided":
        return json({ error: "That request was already decided", code: "semester_request_decided", status: result.status }, 409, origin, log);
      case "not_a_member":
        return json({ error: "That student is no longer in that batch", code: "not_a_member", request: result.request }, 409, origin, log);
      case "decided": {
        const { request: decided } = result;
        await auditLog(env, session.user.id,
          decision === "approve" ? "approve_semester_request" : "reject_semester_request",
          decided.id,
          { userId: decided.userId, cohortId: decided.cohortId, semesterId: decided.semesterId },
          log);
        return json({ ok: true, decision, request: decided }, 200, origin, log);
      }
    }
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
    // Conditional put with re-read (mutateWorkerConfig): an unconditional
    // whole-document put let a racing billing/config write restore the
    // epoch this revoke just invalidated, or be restored over itself.
    const mutated = await mutateWorkerConfig(env, (cfg) => {
      const workerSection = cfg.worker && typeof cfg.worker === "object" && !Array.isArray(cfg.worker)
        ? { ...(cfg.worker as Record<string, unknown>) }
        : {};
      const nextEpoch = Math.floor(Number(workerSection.guestEpoch ?? 0) || 0) + 1;
      workerSection.guestEpoch = nextEpoch;
      cfg.worker = workerSection;
      return nextEpoch;
    });
    if (!mutated.ok) {
      return mutated.reason === "corrupt"
        ? json({ error: "Corrupt config" }, 500, origin, log)
        : json({ error: "The config changed while saving; retry", code: "config_changed" }, 409, origin, log);
    }
    const nextEpoch = mutated.value;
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
  // Neither route accepts a price, an allowance or a limit from the
  // browser: a request names a plan id, and the terms come from the config
  // this instance already owns. See docs/paid-access.md for why the split
  // is drawn here.
  //
  // Who may act: the instance admin everywhere; a batch_admin only inside
  // a batch they manage — the same confinement as the people routes, so
  // the admin who opens a student from Users can flip that student's paid
  // items for their batch and nothing wider. A scoped grant is therefore
  // always sold for a managed batch to a student in it; a global grant,
  // another batch's grant and another batch's student stay refused, and
  // the access view never shows a grant scoped to an unmanaged batch.
  // Rewriting what the instance sells stays an instance act.
  const paidManagedCohorts = [...new Set(actor.managePairs.map((pair) => pair.cohortId))];
  const canPaidAccess = actor.isInstance || actor.managePairs.length > 0;
  // A grant row a scoped actor may see: their batches' grants, plus a
  // global user grant (it opens content for their student in their batch
  // too, so hiding it would make the toggles lie). Seeing is not
  // revoking — the DELETE route's scope test is the narrower half.
  const paidRowVisible = (row: { subject_type: string; subject_id: string; cohort_id?: string | null; semester_id?: string | null }): boolean =>
    // A named workspace shows only that batch's grants; a global
    // (null-cohort) grant is the instance door's record, like the
    // staff-grants global row.
    namedWorkspace
      ? namedPairCovers(namedPair, row.subject_type === "cohort" ? row.subject_id : row.cohort_id, row.semester_id ?? null)
      : actor.isInstance ||
    (row.subject_type === "cohort"
      ? actor.canManageBatch(row.subject_id, row.semester_id ?? null)
      : !row.cohort_id || actor.canManageBatch(row.cohort_id, row.semester_id ?? null));
  // The batches a student belongs to, for the paid gates: live
  // memberships, with the legacy home column answering only where no
  // membership row exists for a managed batch (a left row is a removal
  // the mirror must not resurrect — targetIsCohortMember states it).
  const paidTargetCohorts = async (targetId: string, known?: Array<{ cohortId: string }>): Promise<string[]> => {
    const memberships = known ?? await readUserMemberships(env.DB, targetId).catch(() => []);
    const cohorts = memberships.map((m) => m.cohortId);
    for (const cohortId of paidManagedCohorts) {
      if (!cohorts.includes(cohortId) && await targetIsCohortMember(env.DB, targetId, cohortId).catch(() => false)) {
        cohorts.push(cohortId);
      }
    }
    return cohorts;
  };
  if (path === "/v1/admin/billing/plans") {
    // Plans are instance terms: a batch_admin reads them (their grant
    // form names a plan id) but only the instance admin reprices.
    if (!canPaidAccess) return json({ error: "Forbidden" }, 403, origin, log);
    // Unknown billing must not read as an empty catalogue: the panel
    // would offer to save that emptiness over the real plans. The PUT
    // below stays open — it writes the document the admin sends, which
    // is also a recovery path for a corrupt config.
    if (request.method === "GET" && !isBillingConfigKnown()) {
      return json({ error: "Billing configuration is unavailable; retry shortly", code: "billing_config_unavailable" }, 503, origin, log);
    }
    if (request.method === "GET") return json({ billing: billingSettings() }, 200, origin, log);
    if (request.method === "PUT") {
      if (!actor.isInstance) return forbidden();
      if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
      const body = await readJson(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Body must be an object" }, 400, origin, log);
      // A dropped plan is a silent price change, and a clamped or typo'd
      // field is a silent terms change, so refuse rather than save what
      // the parser would quietly rewrite.
      const billingVerdict = validateBillingSettings(body);
      if (!billingVerdict.ok) {
        return json({ error: billingVerdict.errors[0], errors: billingVerdict.errors, code: "invalid_billing_config" }, 400, origin, log);
      }
      const billing = parseBillingSettings(body);
      // Conditional put with re-read (mutateWorkerConfig): an unconditional
      // whole-document put let this save un-revoke guests by restoring the
      // guestEpoch a racing kill switch had just bumped.
      const mutated = await mutateWorkerConfig(env, (cfg) => {
        const workerSection = cfg.worker && typeof cfg.worker === "object" && !Array.isArray(cfg.worker) ? { ...(cfg.worker as Record<string, unknown>) } : {};
        workerSection.billing = { plans: billing.plans, paidPacks: billing.paidPacks, cohortPaidPacks: billing.cohortPaidPacks, packPrices: billing.packPrices, packProtection: billing.packProtection, protection: billing.protection };
        cfg.worker = workerSection;
      });
      if (!mutated.ok) {
        return mutated.reason === "corrupt"
          ? json({ error: "Corrupt config" }, 500, origin, log)
          : json({ error: "The config changed while saving; retry", code: "config_changed" }, 409, origin, log);
      }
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

  // One pack's paid state, edited from Content inside the batch workspace
  // (Eyad, 2026-12-29: no Paid tab; the pack itself carries lock, price
  // and copy protection). Cohort-scoped by construction: the toggle writes
  // cohortPaidPacks[cohortId], never the legacy instance-wide list, so a
  // namesake pack in another batch is untouched. A batch admin may act
  // only on a batch they manage whole (a semester slice cannot reprice
  // the batch's pack); the instance admin may act on any cohort, and a
  // named workspace confines even them to that batch.
  if (path === "/v1/admin/billing/pack" && request.method === "POST") {
    if (!canPaidAccess) return json({ error: "Forbidden" }, 403, origin, log);
    if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Body must be an object" }, 400, origin, log);
    const allowed = ["cohortId", "packId", "paid", "priceLabel", "protection"];
    const unknown = Object.keys(body).find((key) => !allowed.includes(key));
    if (unknown) return json({ error: `unknown field "${unknown}"` }, 400, origin, log);
    const cohortId = typeof body.cohortId === "string" ? body.cohortId.trim().toLowerCase() : "";
    const packId = normalizePackId(body.packId);
    if (!cohortId || /[\s|/\\]/.test(cohortId) || cohortId.length > 80) return json({ error: "cohortId is required" }, 400, origin, log);
    if (!packId || packId !== body.packId) return json({ error: "packId must be an exact category/pack id (exactly two segments, a known lowercase category, no whitespace or case variant)" }, 400, origin, log);
    if (typeof body.paid !== "boolean") return json({ error: "paid must be true or false" }, 400, origin, log);
    if (body.priceLabel !== undefined && (typeof body.priceLabel !== "string" || body.priceLabel.trim().length > MAX_PRICE_LABEL)) {
      return json({ error: `priceLabel must be a string of at most ${MAX_PRICE_LABEL} characters` }, 400, origin, log);
    }
    if (body.protection !== undefined) {
      if (!body.protection || typeof body.protection !== "object" || Array.isArray(body.protection)) {
        return json({ error: "protection must be an object" }, 400, origin, log);
      }
      for (const [key, value] of Object.entries(body.protection as Record<string, unknown>)) {
        if (!["blockCopy", "blockPrint", "blockSelect", "blockContextMenu"].includes(key) || typeof value !== "boolean") {
          return json({ error: `protection.${key} must be true or false` }, 400, origin, log);
        }
      }
    }
    if (outsideNamed(cohortId)) return namedRefusal("That cohort");
    if (!actor.isInstance && !actor.canManageBatch(cohortId)) return forbidden();
    const key = packScopeKey(cohortId, packId);
    let nextBilling: ReturnType<typeof parseBillingSettings> | null = null;
    const mutated = await mutateWorkerConfig(env, (cfg) => {
      const workerSection = cfg.worker && typeof cfg.worker === "object" && !Array.isArray(cfg.worker) ? { ...(cfg.worker as Record<string, unknown>) } : {};
      const billing = parseBillingSettings(workerSection.billing);
      const cohortPacks = new Set(billing.cohortPaidPacks[cohortId] ?? []);
      if (body.paid) cohortPacks.add(packId); else cohortPacks.delete(packId);
      if (cohortPacks.size) billing.cohortPaidPacks[cohortId] = [...cohortPacks];
      else delete billing.cohortPaidPacks[cohortId];
      if (body.priceLabel !== undefined) {
        const label = (body.priceLabel as string).trim();
        if (label) billing.packPrices[key] = label; else delete billing.packPrices[key];
      }
      if (body.protection !== undefined) billing.packProtection[key] = parseProtection(body.protection);
      workerSection.billing = { plans: billing.plans, paidPacks: billing.paidPacks, cohortPaidPacks: billing.cohortPaidPacks, packPrices: billing.packPrices, packProtection: billing.packProtection, protection: billing.protection };
      cfg.worker = workerSection;
      nextBilling = billing;
    });
    if (!mutated.ok) {
      return mutated.reason === "corrupt"
        ? json({ error: "Corrupt config" }, 500, origin, log)
        : json({ error: "The config changed while saving; retry", code: "config_changed" }, 409, origin, log);
    }
    await invalidateWorkerConfigCache(env);
    resetCacheFlags();
    invalidateWorkerPlan();
    await auditLog(env, session.user.id, "update_paid_pack", packId, { cohortId, paid: body.paid }, log);
    return json({ ok: true, billing: nextBilling }, 200, origin, log);
  }

  if (path === "/v1/admin/billing/access") {
    if (!canPaidAccess) return json({ error: "Forbidden" }, 403, origin, log);
    // An admin knows a username, not a row id, so both are accepted: the id the
    // panel got from a previous lookup, or the username typed into the box.
    // A present-but-blank identity/scope used to fall through: userId=
    // silently resolved by username, cohortId= viewed the student's
    // home cohort and semesterId= every semester, all answering ok.
    const blankAccess = ["userId", "username", "cohortId", "semesterId"].find((name) => {
      const raw = url.searchParams.get(name);
      return raw !== null && !raw.trim();
    });
    if (blankAccess) return json({ error: `${blankAccess} must name a value or be omitted` }, 400, origin, log);
    const userId = (url.searchParams.get("userId") ?? "").trim();
    const username = (url.searchParams.get("username") ?? "").trim();
    if (!userId && !username) return json({ error: "userId or username is required" }, 400, origin, log);
    const user = userId
      ? await env.DB.prepare("SELECT id, username, cohort_id FROM users WHERE id = ?").bind(userId).first<{ id: string; username: string; cohort_id: string | null }>()
      : await env.DB.prepare("SELECT id, username, cohort_id FROM users WHERE lower(username) = lower(?)").bind(username).first<{ id: string; username: string; cohort_id: string | null }>();
    if (!user) return json({ error: "Not found" }, 404, origin, log);
    const billing = billingSettings();
    const memberships = await readUserMemberships(env.DB, user.id).catch(() => []);
    const targetCohorts = await paidTargetCohorts(user.id, memberships);
    // A scoped actor opens only their own batches' students, and views
    // them as one of those batches: naming another batch (or a semester
    // in one) is refused rather than answered with that batch's grants.
    if (!actor.isInstance && !targetCohorts.some((c) => paidManagedCohorts.includes(c))) return forbidden();
    // A semester admin opens only students currently in their semester.
    if (!actor.isInstance && !actor.managePairs.some((pair) => pair.semesterId === null)) {
      const inSlice = await Promise.all(actor.managePairs.map((pair) =>
        targetInSemester(env.DB, user.id, pair.cohortId, pair.semesterId!).catch(() => false)));
      if (!inSlice.some(Boolean)) return forbidden();
    }
    const askedCohort = (url.searchParams.get("cohortId") ?? "").trim().toLowerCase();
    if (askedCohort && outsideNamed(askedCohort)) return namedRefusal("That cohort");
    if (namedWorkspace && !targetCohorts.includes(namedWorkspace)
      && !(await targetIsCohortMember(env.DB, user.id, namedWorkspace).catch(() => false))) return forbidden();
    if (namedSemester && !(await targetInSemester(env.DB, user.id, namedWorkspace!, namedSemester).catch(() => false))) return forbidden();
    const askedSemester = (url.searchParams.get("semesterId") ?? "").trim();
    if (askedSemester && outsideNamedSemester(askedSemester)) return namedRefusal("That semester");
    if (!actor.isInstance && askedCohort && (!paidManagedCohorts.includes(askedCohort) || !targetCohorts.includes(askedCohort))) return forbidden();
    const viewCohort = namedWorkspace ?? (askedCohort || (actor.isInstance
      ? user.cohort_id || null
      : (user.cohort_id && paidManagedCohorts.includes(user.cohort_id)
        ? user.cohort_id
        : targetCohorts.find((c) => paidManagedCohorts.includes(c)) ?? null)));
    const viewSemester = (url.searchParams.get("semesterId") ?? "").trim()
      || namedSemester
      || (actor.isInstance || !viewCohort || actor.canManageBatch(viewCohort)
        ? null
        : actor.managePairs.find((pair) => pair.cohortId === viewCohort)?.semesterId ?? null);
    if (!actor.isInstance && (!viewCohort || !actor.canManageBatch(viewCohort, viewSemester))) return forbidden();
    if (!actor.isInstance && viewSemester) {
      const semester = await env.DB.prepare("SELECT cohort_id FROM semesters WHERE id = ?")
        .bind(viewSemester).first<{ cohort_id: string }>().catch(() => null);
      if (!semester || !paidManagedCohorts.includes(semester.cohort_id)) return forbidden();
    }
    const resolvedRows = await readEntitlementsForUser(env.DB, user.id, viewCohort, viewSemester);
    const access = resolveAccess(resolvedRows, billing, Date.now());
    // `allScopes=1` is the user-detail toggles' read: every live grant
    // that could open something for this student, each carrying its
    // scope, so the panel can label cohort/semester/global instead of
    // guessing from the resolved answer. The resolved plan/packs above
    // still answer for the viewed scope alone.
    let rows = resolvedRows;
    if (url.searchParams.get("allScopes") === "1") {
      const cohortSubjects = [...new Set([...targetCohorts, ...(user.cohort_id ? [user.cohort_id] : [])])];
      const marks = cohortSubjects.map(() => "?").join(", ");
      const subject = cohortSubjects.length
        ? `(subject_type = 'user' AND subject_id = ?) OR (subject_type = 'cohort' AND subject_id IN (${marks}))`
        : "subject_type = 'user' AND subject_id = ?";
      const all = await env.DB.prepare(
        `SELECT * FROM entitlements WHERE revoked_at IS NULL AND (${subject}) ORDER BY granted_at DESC LIMIT 200`,
      ).bind(user.id, ...cohortSubjects).all<any>().catch(() => ({ results: [] as any[] }));
      rows = (all.results ?? []) as typeof resolvedRows;
    }
    return json(
      {
        userId: user.id,
        username: user.username,
        cohortId: viewCohort,
        semesterId: viewSemester,
        plan: access.plan ? { id: access.plan.id, name: access.plan.name, priceLabel: access.plan.priceLabel, expiresAt: access.planExpiresAt } : null,
        packs: [...access.packs],
        entitlements: rows.filter(paidRowVisible),
        // A scoped actor's view of the student stops at their batches:
        // another membership is another batch's business.
        memberships: namedWorkspace ? memberships.filter((m) => m.cohortId === namedWorkspace)
          : actor.isInstance ? memberships : memberships.filter((m) => paidManagedCohorts.includes(m.cohortId)),
        // What this actor may flip, so the panel offers exactly the
        // scopes the Worker will accept (global only for instance).
        actor: { instanceAdmin: actor.isInstance, managedCohorts: paidManagedCohorts, managedPairs: actor.managePairs },
      },
      200,
      origin,
      log,
    );
  }

  if (path === "/v1/admin/entitlements") {
    if (!canPaidAccess) return json({ error: "Forbidden" }, 403, origin, log);
    if (request.method === "GET") {
      // An unknown subjectType used to look the id up as a user, so a
      // cohort grant check answered "no entitlements" for the wrong subject.
      const subjectType = parseOptionalEnum(url.searchParams.get("subjectType") ?? undefined, ["user", "cohort"] as const);
      if (subjectType === null) return json({ error: 'subjectType must be "user" or "cohort"' }, 400, origin, log);
      const subjectIdRaw = (url.searchParams.get("subjectId") ?? "").trim();
      if (!subjectIdRaw) return json({ error: "subjectId is required" }, 400, origin, log);
      // Cohort subjects are stored under the canonical lowercase slug.
      const subjectId = (subjectType ?? "user") === "cohort" ? subjectIdRaw.toLowerCase() : subjectIdRaw;
      const rows = await listEntitlements(env.DB, subjectType ?? "user", subjectId);
      // A legacy semester grant may carry cohort_id NULL; its
      // semester names the cohort it opens in.
      const semesterCohorts = new Map<string, string>();
      const orphanSemesters = [...new Set(rows.filter((r: any) => !r.cohort_id && r.semester_id).map((r: any) => r.semester_id as string))];
      if (orphanSemesters.length) {
        const found = await env.DB.prepare(
          `SELECT id, cohort_id FROM semesters WHERE id IN (${orphanSemesters.map(() => "?").join(", ")})`,
        ).bind(...orphanSemesters).all<{ id: string; cohort_id: string }>().catch(() => ({ results: [] as Array<{ id: string; cohort_id: string }> }));
        for (const s of found.results ?? []) semesterCohorts.set(s.id, s.cohort_id);
      }
      const rowCohortOf = (r: any): string | null =>
        r.cohort_id ?? ((subjectType ?? "user") === "cohort" ? subjectId : null)
        ?? (r.semester_id ? semesterCohorts.get(r.semester_id) ?? null : null);
      if (namedWorkspace) {
        // Only the named batch's grants; global rows stay on the
        // instance door. A cohort subject outside the workspace is
        // refused outright, a user subject must belong to it.
        if ((subjectType ?? "user") === "cohort" && subjectId !== namedWorkspace) return namedRefusal("That cohort");
        if ((subjectType ?? "user") === "user"
          && !(await targetIsCohortMember(env.DB, subjectId, namedWorkspace).catch(() => false))) return forbidden();
        if (namedSemester && (subjectType ?? "user") === "user"
          && !(await targetInSemester(env.DB, subjectId, namedWorkspace, namedSemester).catch(() => false))) return forbidden();
        return json({ entitlements: rows.filter((r: any) => namedPairCovers(namedPair, rowCohortOf(r), r.semester_id ?? null)) }, 200, origin, log);
      }
      if (actor.isInstance) return json({ entitlements: rows }, 200, origin, log);
      if ((subjectType ?? "user") === "cohort") {
        if (!actor.canManageBatch(subjectId) && !actor.managePairs.some((pair) => pair.cohortId === subjectId)) return forbidden();
        return json({ entitlements: rows.filter((r: any) => actor.canManageBatch(subjectId, r.semester_id ?? null)) }, 200, origin, log);
      }
      const memberOf = await Promise.all(actor.managePairs.map(async (pair) =>
        pair.semesterId
          ? targetInSemester(env.DB, subjectId, pair.cohortId, pair.semesterId).catch(() => false)
          : targetIsCohortMember(env.DB, subjectId, pair.cohortId).catch(() => false)));
      if (!memberOf.some(Boolean)) return forbidden();
      // Only this slice's grants: a global (NULL-cohort, no semester)
      // grant is the instance admin's record, not a scoped admin's to
      // inspect. A legacy semester grant's cohort comes from its
      // semester, so it is this slice's grant and shows.
      return json({ entitlements: rows.filter((r: any) => { const c = rowCohortOf(r); return !!c && actor.canManageBatch(c, r.semester_id ?? null); }) }, 200, origin, log);
    }
    if (request.method === "POST") {
      // A grant judged against an unknown catalogue would refuse every
      // plan as unknown and record pack grants blind; fail closed.
      if (!isBillingConfigKnown()) {
        return json({ error: "Billing configuration is unavailable; retry shortly", code: "billing_config_unavailable" }, 503, origin, log);
      }
      const parsed = parseGrant(await readJson(request), billingSettings(), Date.now());
      if (!parsed.ok) return json({ error: parsed.error }, 400, origin, log);
      // A scoped grant naming a batch/semester that does not exist would
      // silently never resolve — the student paid and nothing opens.
      // Validate against the registry when it is there to validate
      // against; a semester also names its cohort, so a semester-only
      // grant inherits it.
      if (parsed.value.semesterId) {
        const semester = await env.DB.prepare("SELECT id, cohort_id FROM semesters WHERE id = ?")
          .bind(parsed.value.semesterId).first<{ id: string; cohort_id: string }>().catch(() => null);
        if (!semester) return json({ error: "semesterId does not name a known semester" }, 400, origin, log);
        if (parsed.value.subjectType === "cohort" && semester.cohort_id !== parsed.value.subjectId) {
          return json({ error: "semesterId belongs to a different cohort than the subject" }, 400, origin, log);
        }
        if (parsed.value.cohortId && parsed.value.cohortId !== semester.cohort_id) {
          return json({ error: "cohortId and semesterId disagree" }, 400, origin, log);
        }
        if (!parsed.value.cohortId && parsed.value.subjectType === "user") parsed.value.cohortId = semester.cohort_id;
      } else if (parsed.value.cohortId) {
        const cohort = await env.DB.prepare("SELECT id FROM cohorts WHERE id = ?")
          .bind(parsed.value.cohortId).first().catch(() => undefined);
        if (cohort === null) return json({ error: "cohortId does not name a known cohort" }, 400, origin, log);
      }
      if (namedWorkspace) {
        // The grant's effective cohort (cohort subject, named cohort,
        // or its semester's cohort) must be the named batch; an
        // unscoped/global grant minted here would escape it.
        const effectiveCohort = parsed.value.subjectType === "cohort" ? parsed.value.subjectId : parsed.value.cohortId;
        if (outsideNamed(effectiveCohort)) return namedRefusal("That grant");
        // Absent/null semester is a batch-wide grant: minted inside a
        // named semester it would escape the slice, so it refuses —
        // name the semester, or grant from the batch workspace.
        if (outsideNamedSemester(parsed.value.semesterId)) return namedRefusal("That grant semester");
        if (parsed.value.subjectType === "user"
          && !(await targetIsCohortMember(env.DB, parsed.value.subjectId, namedWorkspace).catch(() => false))) return forbidden();
        if (namedSemester && parsed.value.subjectType === "user"
          && !(await targetInSemester(env.DB, parsed.value.subjectId, namedWorkspace, namedSemester).catch(() => false))) return forbidden();
      }
      if (!actor.isInstance) {
        // A batch_admin grants paid access inside their batch only: the
        // grant must name that batch (directly, through its semester,
        // or as the cohort subject) and a user subject must belong to
        // it. An unscoped grant would open paid content everywhere.
        const effectiveCohort = parsed.value.subjectType === "cohort" ? parsed.value.subjectId : parsed.value.cohortId;
        // The grant's own semester is the slice: a semester admin grants
        // only semester-scoped access, never a batch-wide plan.
        if (!effectiveCohort || !actor.canManageBatch(effectiveCohort, parsed.value.semesterId ?? null)) return forbidden();
        if (parsed.value.subjectType === "user"
          && !(await targetIsCohortMember(env.DB, parsed.value.subjectId, effectiveCohort).catch(() => false))) return forbidden();
        if (parsed.value.subjectType === "user" && parsed.value.semesterId && !actor.canManageBatch(effectiveCohort)
          && !(await targetInSemester(env.DB, parsed.value.subjectId, effectiveCohort, parsed.value.semesterId).catch(() => false))) return forbidden();
      }
      const grantId = id();
      const result = await grantEntitlement(env.DB, parsed.value, { id: grantId, actorId: session.user.id, nowMs: now() });
      // A hand grant is a money path: the admin took payment outside the app,
      // so the record has to say who gave it, what it was for and when it ends.
      await auditLog(env, session.user.id, result.extended ? "extend_entitlement" : "grant_entitlement", parsed.value.subjectId, {
        entitlementId: result.id,
        subjectType: parsed.value.subjectType,
        kind: parsed.value.kind,
        item: parsed.value.itemKey,
        cohortId: parsed.value.cohortId,
        semesterId: parsed.value.semesterId,
        expiresAt: parsed.value.expiresAt,
        note: parsed.value.note,
      }, log);
      return json({ ok: true, id: result.id, extended: result.extended }, 200, origin, log);
    }
    return json({ error: "Method not allowed" }, 405, origin, log);
  }

  if (path.startsWith("/v1/admin/entitlements/") && request.method === "DELETE") {
    if (!canPaidAccess) return json({ error: "Forbidden" }, 403, origin, log);
    const entitlementId = path.slice("/v1/admin/entitlements/".length).trim();
    if (!entitlementId) return json({ error: "id is required" }, 400, origin, log);
    // Read the row before killing it: a scoped actor may revoke only a
    // grant sold for their batch (never a global or another batch's),
    // and the audit record names what was revoked, not just its id.
    const row = await env.DB.prepare("SELECT * FROM entitlements WHERE id = ? AND revoked_at IS NULL")
      .bind(entitlementId).first<any>().catch(() => null);
    if (!row) return json({ error: "Not found" }, 404, origin, log);
    // Legacy semester spelling: cohort_id NULL, semester names it —
    // without the derivation the batch admin who owns that slice
    // could see the grant (billing/access) but never revoke it.
    let rowCohort = row.cohort_id ?? (row.subject_type === "cohort" ? row.subject_id : null);
    if (!rowCohort && row.semester_id) {
      const semester = await env.DB.prepare("SELECT cohort_id FROM semesters WHERE id = ?")
        .bind(row.semester_id).first<{ cohort_id: string }>().catch(() => null);
      rowCohort = semester?.cohort_id ?? null;
    }
    if (outsideNamed(rowCohort) || outsideNamedSemester(row.semester_id ?? null)) return json({ error: "Not found" }, 404, origin, log);
    if (!actor.isInstance && (!rowCohort || !actor.canManageBatch(rowCohort, row.semester_id ?? null))) return forbidden();
    const revoked = await revokeEntitlement(env.DB, entitlementId, session.user.id, now());
    if (!revoked) return json({ error: "Not found" }, 404, origin, log);
    await auditLog(env, session.user.id, "revoke_entitlement", entitlementId, {
      entitlementId,
      subjectType: row.subject_type,
      subjectId: row.subject_id,
      kind: row.kind,
      item: row.item_key,
      cohortId: rowCohort,
      semesterId: row.semester_id ?? null,
    }, log);
    return json({ ok: true }, 200, origin, log);
  }

  if (path === "/v1/admin/config") {
    // The config is instance-wide (one document, every cohort), so only an
    // instance admin reads or writes it. A student, a content_admin, and a
    // cohort-bound batch_admin all refuse here — a batch's reach never
    // widens to the document that names every batch.
    if (!isAdmin(session)) return json({ error: "Forbidden" }, 403, origin, log);
    if (!env.CONTENT) return json({ error: "Content storage not configured" }, 503, origin, log);
    if (request.method === "GET") {
      const obj = await env.CONTENT.get(WORKER_CONFIG_KEY);
      // No document yet: the panel edits the defaults, and the etag names
      // the absence so a guarded PUT can refuse if a document appeared.
      if (!obj) {
        return new Response(
          JSON.stringify({ site: { name: "Osler", shortName: "Osler", tagline: "Your medical companion", githubRepo: "", organisation: "", supportEmail: "" }, engines: {}, themes: { default: "light", custom: [] }, defaults: { view: "dashboard", language: { ui: "en", content: "all" }, quiz: { count: 10, secPerQuestion: 90, tutor: false, shuffle: true }, ai: { model: "gemini-3.5-flash-lite", enabled: true, temperature: 0.4 }, sync: { method: "webrtc", room: "" } }, wizard: { completed: false } }),
          { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", etag: '"osler-config-absent"', ...cors(origin), ...SECURITY_HEADERS, "x-request-id": log.requestId } as any },
        );
      }
      const text = await obj.text();
      try { JSON.parse(text); } catch { return json({ error: "Corrupt config" }, 500, origin, log); }
      return new Response(text, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          etag: obj.etag,
          ...cors(origin),
          ...SECURITY_HEADERS,
          "x-request-id": log.requestId,
        } as any,
      });
    }
    if (request.method === "PATCH") {
      // The web panel's write: a section patch deep-merged onto the CURRENT
      // document through the conditional-put mutate path. Every panel
      // writer used to read the whole document, change one section, and
      // PUT the whole document back unconditionally — a billing, guest or
      // MCP write landing in between was silently overwritten. A patch
      // cannot carry a stale copy of a section it does not name, and the
      // conditional put re-applies it on the fresh document if one moved.
      const body = await readJson(request);
      const patch = isConfigRecord(body) ? body.patch : undefined;
      const patchVerdict = validateConfigPatch(patch);
      if (!patchVerdict.ok) {
        return json({ error: patchVerdict.errors[0], errors: patchVerdict.errors, code: patchVerdict.code }, 400, origin, log);
      }
      let invalid: { errors: string[]; code: string } | null = null;
      let mutated;
      try {
        mutated = await mutateWorkerConfig(env, (cfg) => {
          const merged = applyConfigPatch(cfg, patch as Record<string, unknown>);
          // Validate the document that would be stored, not just the
          // patch: a toggle's type and a section's cross-field rules are
          // properties of the merged whole. Refusing here, inside the
          // mutate, means a racing document that makes the merge invalid
          // also refuses instead of storing.
          const verdict = validateConfigDocument(merged);
          if (!verdict.ok) {
            invalid = { errors: verdict.errors, code: verdict.code };
            throw new Error("invalid_config_patch");
          }
          const changedKeys = changedConfigKeys(cfg, merged);
          for (const key of Object.keys(cfg)) delete cfg[key];
          Object.assign(cfg, merged);
          return changedKeys;
        });
      } catch (err) {
        if (!invalid) throw err;
        const refusal = invalid as { errors: string[]; code: string };
        return json({ error: refusal.errors[0], errors: refusal.errors, code: refusal.code }, 400, origin, log);
      }
      if (!mutated.ok) {
        return mutated.reason === "corrupt"
          ? json({ error: "Corrupt config" }, 500, origin, log)
          : json({ error: "The config changed while saving; retry", code: "config_changed" }, 409, origin, log);
      }
      // R2 is written first; drop the KV snapshot, the edge copy and the
      // in-isolate caches so the change takes effect with no redeploy.
      await invalidateWorkerConfigCache(env);
      resetCacheFlags();
      invalidateWorkerPlan();
      await auditLog(env, session.user.id, "update_config", null, { via: "patch", changedKeys: mutated.value }, log);
      return json({ ok: true, changedKeys: mutated.value }, 200, origin, log);
    }
    if (request.method === "PUT") {
      // Whole-document replace, for the native manager and external
      // tooling. The config drives theme CSS injection, engine enablement
      // and default URLs on every client, so the shared validator
      // (config-validation.ts) refuses a document the lenient readers
      // would reinterpret — the same envelope PATCH and MCP enforce.
      const body = await readJson(request);
      const verdict = validateConfigDocument(body);
      if (!verdict.ok) {
        return json({ error: verdict.errors[0], errors: verdict.errors, code: verdict.code }, 400, origin, log);
      }
      const document = body as Record<string, unknown>;
      // Optional optimistic guard: a caller that read the document (GET
      // answers its etag) can refuse to overwrite a newer one instead of
      // silently restoring every section it read earlier. Checked before
      // any write — including the curriculum forwarding below — and again
      // by the conditional put itself.
      const ifMatch = request.headers.get("if-match")?.trim() || null;
      const existing = await env.CONTENT.get(WORKER_CONFIG_KEY);
      const existingEtag = existing ? existing.etag : '"osler-config-absent"';
      if (ifMatch && ifMatch !== existingEtag) {
        return json({ error: "The config changed since it was read; re-read and retry", code: "config_changed" }, 409, origin, log);
      }
      let previous: Record<string, unknown> = {};
      if (existing) {
        try {
          const parsed = JSON.parse(await existing.text()) as unknown;
          if (isConfigRecord(parsed)) previous = parsed;
        } catch { /* a corrupt stored document is replaced whole by PUT */ }
      }
      // The curriculum lives in its own R2 doc now — a `curriculum` section on
      // the envelope is forwarded through the dedicated writer and stripped
      // from the stored config so the doc stays the single source of truth.
      const { curriculum, ...stored } = document;
      if (curriculum !== undefined) {
        try {
          await writeCurriculumDoc(env, curriculum, session.user.id);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : "Invalid curriculum" }, 400, origin, log);
        }
        await auditLog(env, session.user.id, "update_curriculum", null, { via: "config_put" }, log);
      }
      const written = await env.CONTENT.put(WORKER_CONFIG_KEY, JSON.stringify(stored, null, 2), {
        httpMetadata: { contentType: "application/json" },
        ...(ifMatch
          ? { onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: "*" } }
          : {}),
      });
      if (written === null) {
        return json({ error: "The config changed since it was read; re-read and retry", code: "config_changed" }, 409, origin, log);
      }
      // R2 is written first; drop the KV snapshot, the edge copy and the
      // in-isolate caches so the change takes effect with no redeploy.
      await invalidateWorkerConfigCache(env);
      resetCacheFlags();
      invalidateWorkerPlan();
      await auditLog(env, session.user.id, "update_config", null, {
        via: "put",
        changedKeys: changedConfigKeys(previous, stored),
        updatedKeys: Object.keys(stored),
      }, log);
      return json({ ok: true, changedKeys: changedConfigKeys(previous, stored) }, 200, origin, log);
    }
    return json({ error: "Method not allowed" }, 405, origin, log);
  }


  /* ── Curriculum — the dedicated R2 doc ── */
  // Admin/content-admin tooling: the studio editor and MCP-style flows write
  // through PUT; GET returns the full stamped doc. Same exposure class as
  // the config routes (the plan is public teaching material).
  if (path === "/v1/admin/curriculum") {
    if (!actor.isStaff || !actor.covers(cohortOf(env))) return forbidden();
    if (request.method === "PUT" && !actor.canPublish(cohortOf(env))) return forbidden();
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

/** One admin user row, with the scope rows joined in so `adminPublicUser` can
 *  report the effective role. Falls back to the bare row when migration 0042 has
 *  not run yet: an admin edit must not fail because the scope table is missing,
 *  and a row without scopes has no tier to report. */
async function adminUserRow(env: Env, id: string): Promise<any> {
  try {
    return await env.DB.prepare("SELECT u.*, (SELECT group_concat(scope) FROM user_scopes WHERE user_id = u.id) AS _scopes FROM users u WHERE u.id = ?").bind(id).first<any>();
  } catch (error) {
    // Same rule as the session read: only a missing scope table is expected.
    if (!isMissingScopeTable(error)) throw error;
    return await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<any>();
  }
}
