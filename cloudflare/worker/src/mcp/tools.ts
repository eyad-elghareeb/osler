/**
 * Osler MCP tool registry — complete content-authoring and admin management surface.
 *
 * Supports two privilege tiers:
 *   1. 'content_admin': Create drafts, inspect all managed content, edit owned content, and submit it for review.
 *   2. 'admin': Full editing abilities — direct publishing, approvals/rejections, unpublishing,
 *      deletion, hotfixes, asset management, smart manifest sync, article metadata, and config updates.
 */

import type { McpEnv, TokenScope } from "./auth";
import { decodePdfInput, extractPdfPages } from "./pdf-text";
import { parseMcqText, parseWrittenText } from "./pdf-structure";
import { adoptOneBackfillFile, ADOPT_IMAGE_LIMIT } from "../backfill-adopt";
import { r2KeyTooLong, bytesToDataUri, MAX_DRAFT_BODY_BYTES, ROUNDTRIP_MAX_ASSETS, ROUNDTRIP_ASSET_FILE_BYTES, assertImportAssetShape, CATEGORY_TYPE_MAP } from "../r2-keys";
import { diffPublishedBodies, recordContentEditEvent } from "../content-edit-events";
import { packIdFromContentPath } from "../entitlements";
import { escapeLike, ledgerFrom, listingPageCap, copyPageSize, opReserve, isBackfillCategory, BACKFILL_CATEGORIES, parseBackfillScope, parseCopyPrefix, type OpLedger } from "../backfill-scope";
import { sha1Hex, syncDraftFromLive } from "../publish-guard";
import { readCurriculumDoc, writeCurriculumDoc, countTreeNodes, validateCurriculumTree, type MinimalEnv } from "../curriculum";
import { changedConfigKeys, formatSensitiveConfigChange, isConfigRecord, sensitiveConfigChanges, validateConfigDocument } from "../config-validation";
import { parseBooleanFlag, parseContentLanguage, parseExpectedUpdatedAt, parseOptionalEnum } from "../core";
import { ToolError } from "./errors";
import {
  approvalExcerpt, approvalFingerprint, cohortOf, namedWorkspacePair, namedWorkspaceSemester,
  refuseOutsideNamedSemester, requireConfirmation, requireHumanApproval,
  workspaceIsExplicit, workspaceIsNamed, type ApprovalSlice,
} from "./approval-gate";
import { EXAM_TOOLS } from "./exam-tools";
import { FOLDER_ICON_TOOLS } from "./folder-icon-tools";
import { STUDENT_TOOLS } from "./student-tools";
import { ADMIN_TOOLS } from "./admin-tools";
import { OPS_TOOLS } from "./ops-tools";
import { bindingAllowsTool, bindingWorkspaceRefusal, UNBOUND, type TokenBinding } from "./token-binding";
import { collectListedObjects, deleteUpload, listUploads, readUpload, stageUpload, type UploadStore } from "./uploads";
import { imageDimensions, imageTooLargeMessage, imageDisplayAdvisory } from "../image-probe";
import { DEFAULT_COHORT } from "../tenant";
import { readInstanceOverviewCounts, readMcpContentPage, readMcpTicketPage } from "../admin-reads";
import { confinePairsToNamed, contentCohortColumn, namedPairCovers, pairClause, ticketScopePredicate, type ScopePair } from "../staff-scope";


/**
 * The cohort an authoring call acts for, and the check that its token belongs
 * there.
 *
 * The row a tool writes and the bytes it stores have to name the same cohort,
 * and only one authority can decide which: the request (env.COHORT, bound by
 * the scope seam from the token owner's memberships/grants before the MCP
 * server sees it — seam-identities.ts). The account's own cohort is then a
 * permission, not an override - a token minted for one batch cannot author
 * into another by naming it in the path. A full admin is deliberately exempt:
 * the studio is instance-wide, and an admin working across batches is the job.
 */
/**
 * The legacy global author tier, distinctly: a null-cohort
 * content_admin grant authors in every batch and publishes in none.
 * No (batch, semester) pair can spell that, so the pair lists alone
 * cannot carry it — auth now sends authorPairs: null plus this flag.
 * The pre-flag shape (authorPairs: [] with actorBatches: null, the
 * only shape verifyApiToken produced for this tier) is recognised
 * too, so a context built by an older host cannot silently demote
 * the tier to "author nowhere" again. A cohort-bound author always
 * carries actorBatches as a list, so []+null cannot be one.
 */
export function isLegacyGlobalAuthor(ctx: McpCtx): boolean {
  if (ctx.scope !== "content_admin") return false;
  if (ctx.isGlobalAuthor) return true;
  return Array.isArray(ctx.authorPairs) && ctx.authorPairs.length === 0 && ctx.actorBatches === null;
}

/** Refuse a workspace write nobody selected a workspace for. The seam
 *  sets WORKSPACE_EXPLICIT=false only when it fell back to a
 *  home/shared cohort for global/legacy staff; absent (hand-built
 *  hosts, cron) keeps the historical behaviour. */
export function requireExplicitWorkspace(ctx: McpCtx, actionName: string): void {
  if (!workspaceIsExplicit(ctx)) {
    throw new ToolError(
      `${actionName} needs a named batch workspace: call /c/<batch>/v1/mcp (list_cohorts shows your batches). This request named none, so no workspace was selected.`,
    );
  }
}

/** A usable http(s) origin, or undefined. The opaque-origin spelling
 *  "null" (what workerd's global `origin` answers), an empty string
 *  (a refused CORS origin) and anything unparseable must read as
 *  absent, never as a URL base: `null/v1/admin/exams` is not a URL. */
export function validOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

function authoringCohort(ctx: McpCtx, actionName: string, opts: { read?: boolean } = {}): string {
  const request = cohortOf(ctx.env as { COHORT?: string });
  // No God-token fallback: a global/legacy token that named no batch
  // workspace (pathless, no grant batch to select) must not write into
  // whichever home/shared cohort resolution fell back to. Naming the
  // workspace — /c/<batch>/v1/mcp — is the selection, and the seam
  // validates it against the owner's grants before this runs.
  if (!opts.read) requireExplicitWorkspace(ctx, actionName);
  if (ctx.scope === "admin") return request;
  // The legacy global tier authors in whichever workspace was named
  // (the explicit-workspace check above is what keeps that a
  // selection, not a fallback); publish stays closed via publishPairs.
  if (isLegacyGlobalAuthor(ctx)) return request;
  if (ctx.actorBatches) {
    if (!ctx.actorBatches.includes(request)) {
      throw new ToolError(
        `${actionName} is scoped to cohort(s) ${ctx.actorBatches.join(", ") || "none"}; this request resolved to cohort "${request}". Name your own cohort in the path (/c/<cohort>/v1/mcp).`,
      );
    }
    return request;
  }
  const account = (typeof ctx.cohortId === "string" ? ctx.cohortId.trim() : "") || DEFAULT_COHORT;
  if (account !== request) {
    throw new ToolError(
      `${actionName} is scoped to cohort "${account}"; this request resolved to cohort "${request}". Name your own cohort in the path (/c/<cohort>/v1/mcp), or use an admin token for cross-cohort work.`,
    );
  }
  return request;
}

/** Publish-tier in the request cohort: instance admin, or batch_admin of
 *  this batch. Config/audit/analytics stay instance-only. */
export function canPublishHere(ctx: McpCtx): boolean {
  if (ctx.scope === "admin") return true;
  const request = cohortOf(ctx.env as { COHORT?: string });
  if (ctx.publishPairs !== undefined && ctx.publishPairs !== null) {
    const semester = ctx.semesterId ?? null;
    return ctx.publishPairs.some((pair) => pair.cohortId === request && (pair.semesterId === null || pair.semesterId === semester));
  }
  return !!ctx.publishBatches?.includes(request);
}

/** Publish-tier over one content row's own slice. */
function canPublishRow(ctx: McpCtx, rowCohort: string, rowSemester: string | null): boolean {
  if (ctx.publishPairs !== undefined && ctx.publishPairs !== null) {
    return ctx.publishPairs.some((pair) => pair.cohortId === rowCohort && (pair.semesterId === null || pair.semesterId === rowSemester));
  }
  return !!ctx.publishBatches?.includes(rowCohort);
}

/** Author-tier over one content row's own slice. A semester pair covers
 *  only that semester — never the sibling, never a batch-wide row. */
function canAuthorRow(ctx: McpCtx, rowCohort: string, rowSemester: string | null): boolean {
  if (isLegacyGlobalAuthor(ctx)) return true;
  if (ctx.authorPairs !== undefined && ctx.authorPairs !== null) {
    return ctx.authorPairs.some((pair) => pair.cohortId === rowCohort && (pair.semesterId === null || pair.semesterId === rowSemester));
  }
  if (ctx.actorBatches) return ctx.actorBatches.includes(rowCohort);
  return rowCohort === cohortOf(ctx.env as { COHORT?: string });
}

/**
 * The content shelf a list/search/queue answers for, as one predicate:
 * the caller's own packs inside their author slice, plus every pack in
 * their publish slice (the review shelf a batch_admin works in the
 * panel). An instance admin's shelf is everything. This is the list
 * form of loadOwnedObject's by-id rule, so a row a list cannot show is
 * a row a by-id tool cannot reach either.
 */
function contentShelfClause(
  ctx: McpCtx,
  cohortColumn: string,
  semesterColumn: string,
  createdByColumn: string,
): { clause: string; params: unknown[] } {
  // A NULL cohort_id is the default cohort (contentCohortColumn),
  // never the named workspace: a legacy row lists on the default
  // shelf and nowhere else, exactly as the by-id rule reads it.
  cohortColumn = contentCohortColumn(cohortColumn);
  if (ctx.scope === "admin") {
    // A named workspace confines even a super admin's shelf to that
    // batch — and a named semester to that slice, batch-wide rows
    // staying in the batch workspace; pathless is the instance door.
    const named = namedWorkspacePair(ctx);
    return named ? pairClause([named], cohortColumn, semesterColumn) : { clause: "", params: [] };
  }
  const ownConfine = isLegacyGlobalAuthor(ctx)
    ? { clause: "", params: [] as string[] }
    : ctx.authorPairs !== undefined && ctx.authorPairs !== null
    ? pairClause(ctx.authorPairs, cohortColumn, semesterColumn)
    : ctx.actorBatches
      ? { clause: ` AND ${cohortColumn} IN (${ctx.actorBatches.map(() => "?").join(", ") || "NULL"})`, params: [...ctx.actorBatches] }
      : { clause: "", params: [] as string[] };
  const own = { sql: `(${createdByColumn} = ?${ownConfine.clause})`, params: [ctx.userId, ...ownConfine.params] };
  const publish = ctx.publishPairs !== undefined && ctx.publishPairs !== null
    ? (ctx.publishPairs.length ? pairClause(ctx.publishPairs, cohortColumn, semesterColumn) : null)
    : ctx.publishBatches?.length
      ? { clause: ` AND ${cohortColumn} IN (${ctx.publishBatches.map(() => "?").join(", ")})`, params: [...ctx.publishBatches] }
      : null;
  const named = namedWorkspacePair(ctx);
  const namedClause = named ? pairClause([named], cohortColumn, semesterColumn) : { clause: "", params: [] as string[] };
  if (!publish) return { clause: ` AND ${own.sql}${namedClause.clause}`, params: [...own.params, ...namedClause.params] };
  const shelf = publish.clause.replace(/^ AND /, "");
  return { clause: ` AND (${own.sql} OR ${shelf})${namedClause.clause}`, params: [...own.params, ...publish.params, ...namedClause.params] };
}

/** The slice get_instance_overview counts: everything for an instance
 *  admin, the publish slice for a batch_admin, the caller's own packs
 *  for a plain author — never another batch's totals. */
function overviewScopeClause(ctx: McpCtx): { clause: string; params: unknown[] } {
  if (ctx.scope === "admin") {
    const named = namedWorkspacePair(ctx);
    return named ? pairClause([named], contentCohortColumn("cohort_id"), "semester_id") : { clause: "", params: [] };
  }
  if (ctx.publishPairs !== undefined && ctx.publishPairs !== null && ctx.publishPairs.length) {
    return pairClause(confinePairsToNamed(ctx.publishPairs, namedWorkspacePair(ctx)), contentCohortColumn("cohort_id"), "semester_id");
  }
  if (ctx.publishBatches?.length) {
    return { clause: ` AND ${contentCohortColumn("cohort_id")} IN (${ctx.publishBatches.map(() => "?").join(", ")})`, params: [...ctx.publishBatches] };
  }
  const shelf = contentShelfClause(ctx, "cohort_id", "semester_id", "created_by");
  return shelf;
}
/** The semester a new object lands in: the one named, else the active one
 *  the seam bound. A named semester must belong to the cohort — a pack
 *  stamped with another batch's semester is invisible to its own students
 *  and visible to nobody it should be. */
export async function resolveSemester(ctx: McpCtx, cohort: string, requested: unknown): Promise<string | null> {
  // A named semester that is not a string used to read as unnamed and
  // land the pack in the active semester answering ok.
  if (requested !== undefined && requested !== null && requested !== "" && typeof requested !== "string") {
    throw new ToolError("semesterId must be a string");
  }
  const wanted = typeof requested === "string" && requested.trim() ? requested.trim().toLowerCase() : ctx.semesterId ?? null;
  // Inside a named semester a body semester may only restate it: a
  // sibling (or an explicit batch-wide null) would stamp the pack
  // outside the slice the URL named. Absent defaults to the named
  // semester via ctx.semesterId, so it lands inside.
  if (requested !== undefined && requested !== "") {
    refuseOutsideNamedSemester(ctx, typeof requested === "string" && requested.trim() ? requested.trim().toLowerCase() : null, "That semester");
  }
  // A semester-bound author creates only inside their slice: naming a
  // sibling semester (or none, for a batch-wide pack) is refused here,
  // before any row is stamped with it.
  if (!isLegacyGlobalAuthor(ctx) && ctx.authorPairs !== undefined && ctx.authorPairs !== null
    && !ctx.authorPairs.some((pair) => pair.cohortId === cohort && (pair.semesterId === null || pair.semesterId === wanted))) {
    throw new ToolError(`Semester "${wanted ?? "batch-wide"}" in cohort "${cohort}" is outside your staff scope.`);
  }
  if (!wanted) return null;
  const row = await ctx.env.DB.prepare("SELECT id FROM semesters WHERE id = ? AND cohort_id = ? AND status = 'active'")
    .bind(wanted, cohort).first<any>().catch(() => null);
  if (!row) throw new ToolError(`No active semester "${wanted}" in cohort "${cohort}". Use list_cohorts to see its semesters.`);
  return wanted;
}

export function requirePublish(ctx: McpCtx, actionName: string = "This action") {
  authoringCohort(ctx, actionName);
  if (!canPublishHere(ctx)) {
    throw new ToolError(`${actionName} requires publish rights in this cohort (instance admin or its batch_admin).`);
  }
}

/** Whole-batch publish tier for raw/R2 surfaces: curriculum, live
 *  hotfixes, folder copy/backfill/adopt, manifest rebuilds and
 *  article metadata act on the batch's whole tree, which no semester
 *  slice owns. A semester-bound batch_admin passes requirePublish
 *  inside their semester and must still refuse here — the tree
 *  carries sibling-semester and batch-wide files alike. */
export function requireWholeBatchPublish(ctx: McpCtx, actionName: string = "This action", opts: { read?: boolean } = {}) {
  const request = authoringCohort(ctx, actionName, opts);
  if (ctx.scope === "admin") return;
  const whole = ctx.publishPairs !== undefined && ctx.publishPairs !== null
    ? ctx.publishPairs.some((pair) => pair.cohortId === request && pair.semesterId === null)
    : !!ctx.publishBatches?.includes(request);
  if (!whole) {
    throw new ToolError(`${actionName} requires whole-batch publish rights in this cohort (instance admin or its batch_admin); a semester-bound grant does not reach the batch-wide tree.`);
  }
}

/** The batches whose support queue this token may work: every batch for
 *  an admin token, the publish batches for a batch_admin's token, and
 *  a refusal for everyone else (a plain content_admin has no people
 *  tier). Returns the ticket cohort predicate for list/by-id queries. */
function requireTicketScope(ctx: McpCtx, actionName: string): { clause: string; params: string[] } {
  if (ctx.scope === "admin") {
    return ticketScopePredicate(confinePairsToNamed(null, namedWorkspacePair(ctx)));
  }
  if (ctx.publishPairs !== undefined && ctx.publishPairs !== null) {
    if (!ctx.publishPairs.length) {
      throw new ToolError(`${actionName} requires an instance admin or a batch_admin grant (current scope: '${ctx.scope}').`);
    }
    return ticketScopePredicate(confinePairsToNamed(ctx.publishPairs, namedWorkspacePair(ctx)));
  }
  if (!ctx.publishBatches?.length) {
    throw new ToolError(`${actionName} requires an instance admin or a batch_admin grant (current scope: '${ctx.scope}').`);
  }
  return ticketScopePredicate(ctx.publishBatches.map((cohortId) => ({ cohortId, semesterId: null })));
}

async function requireTicketInScope(ctx: McpCtx, actionName: string, ticketId: string): Promise<void> {
  const scope = requireTicketScope(ctx, actionName);
  if (!scope.clause) return;
  const row = await ctx.env.DB.prepare(`SELECT 1 AS ok FROM support_tickets t WHERE t.id = ?${scope.clause}`)
    .bind(ticketId, ...scope.params).first<any>().catch(() => null);
  if (!row) throw new ToolError("Ticket not found in your batches");
}

export interface McpLog {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
}

/** Everything a tool handler may touch — injected by the host worker. */
/** How a tools/call result is shaped on the wire.
 *
 *  `both` is what every client gets today: the payload as text content AND as
 *  structuredContent, which is ~2.1x the raw JSON. `text` drops the duplicate
 *  structuredContent (any client can still parse the text). `structured` drops
 *  the duplicated body and leaves a small digest in the text block, for clients
 *  that read structuredContent. Opt-in only: unset means `both`. */
export type McpResponseMode = "both" | "text" | "structured";

export interface McpCtx {
  env: McpEnv;
  /** Request-level response shape (see McpResponseMode). Set by the transport
   *  from the client's header, overridden per call by `_meta`. */
  responseMode?: McpResponseMode;
  userId: string;
  username: string;
  tokenId: string;
  scope: TokenScope;
  /** The account's role and cohort, resolved with the token. The content
   *  surface needs them: a staff token reads every pack, a student token reads
   *  the packs they hold a grant for, and both are decided by the same rule the
   *  HTTP content route uses (pack-access.ts). Optional so a host that builds a
   *  context without them degrades to "student with no cohort" rather than
   *  crashing — which is the deny direction. */
  role?: string | null;
  cohortId?: string | null;
  /** Batches the holder may act in; null/absent = global. */
  actorBatches?: string[] | null;
  publishBatches?: string[] | null;
  /** (batch, semester) publish/author slices; null/absent = global/legacy. */
  publishPairs?: ScopePair[] | null;
  authorPairs?: ScopePair[] | null;
  isInstance?: boolean;
  /** Legacy global content_admin (see staff-scope): author tier in
   *  every named workspace, publish tier in none. */
  isGlobalAuthor?: boolean;
  /** Active semester bound by the seam, when the request named one. */
  /** The resolved scope's semester, for scoped paid grants. */
  semesterId?: string | null;
  /** Token cohort/semester/permissions binding (0077); absent = unbound. */
  binding?: TokenBinding;
  /** Set ONLY by a session-authenticated human-confirm route (the
   *  admin assistant's signed-proposal confirm): the human already
   *  approved this exact call outside the agent, so the approval
   *  gate is satisfied. Never set from token/MCP transport. */
  humanApprovalPregranted?: boolean;
  log: McpLog;
  audit(action: string, targetId: string | null, detail: Record<string, unknown> | null): Promise<void>;
  getReviewQueue?(status?: string): Promise<any[]>;
  getInstanceStats?(): Promise<Record<string, number>>;
  getAuditTrail?(opts: { page?: number; limit?: number; action?: string }): Promise<{ items: any[]; total: number }>;
  getAnalyticsOverview?(days: number): Promise<Record<string, unknown>>;
  getJsErrors?(opts: { since: number; limit: number }): Promise<any[]>;
  readContentVersion?(): Promise<string | null>;
  r2Get(key: string): Promise<string | null>;
  r2Put(key: string, text: string | Uint8Array, contentType?: string): Promise<void>;
  r2Delete(key: string): Promise<void>;
  /** Raw bytes (images/audio) — r2Get decodes to text and would corrupt them. */
  r2GetBinary(key: string): Promise<Uint8Array | null>;
  r2List(prefix: string, limit?: number, cursor?: string): Promise<{ keys: string[]; truncated: boolean; cursor?: string }>;
  /** Shared per-request spend ledger (free-safe by default) — bulk tools
   *  stop while headroom is left instead of dying on the subrequest cap. */
  ledger: OpLedger;
  draftKey(base: string): string;
  pendingKey(base: string): string;
  publishedKey(base: string): string;
  validateContent(contentType: string, parsed: unknown): string[];
  publishObject?(objectId: string, targetPath?: string | null, opts?: { allowMove?: boolean; force?: boolean; silent?: boolean; requireStatus?: string }): Promise<{ ok: boolean; hybridKeys: string[]; moved: boolean; previousKey: string | null; publishedKey: string; assetsCopied?: number; assetsFailed?: number; assetsTruncated?: boolean; assetsSkipped?: number; assetsFailedKeys?: string[] }>;
  unpublishObject?(objectId: string): Promise<{ ok: boolean }>;
  deleteObject?(objectId: string, claim?: ContentDeleteClaim): Promise<{ ok: boolean; gone?: boolean }>;
  updateManifestIncremental?(category: string, touchedPaths?: string[]): Promise<any>;
  regenerateManifestScope?(category: string, scopeFolder: string, preloaded?: Map<string, string>): Promise<{ manifest: any; partial: boolean; staleFolders: string[]; listingTruncated?: boolean }>;
  getConfig?(): Promise<any>;
  putConfig?(config: any): Promise<void>;
  /** Conditional-put section edit of the config document (the host's
   *  mutateWorkerConfig): the mutation re-applies on the fresh document
   *  if a write landed in between, so a one-key edit cannot restore a
   *  stale copy of every other section. */
  mutateConfig?(mutate: (cfg: Record<string, any>) => void): Promise<void>;
  uuid(): string;
  /** The MCP request's own origin — exam asset tickets and release emails
   *  embed it so student-facing URLs resolve. Absent = tools fabricate URLs
   *  from their own request base. */
  origin?: string;
  /** The MCP request itself, when the transport has one: per-request memos
   *  (the paid-pack entitlement read) key on it, so a tool verdict and the
   *  bucket guard of the same call share one D1 read. Absent in hosts that
   *  build a context without a request — those read fresh, as before. */
  request?: Request;
  /** Host waitUntil — keeps post-response exam work (release emails) alive. */
  waitUntil?(promise: Promise<unknown>): void;
  /** Student-only sync store (host binds the worker's own sync helpers) —
   *  present ONLY for student-scope tokens. Read returns the requested kind
   *  documents plus the quota across those kinds; write applies through the
   *  app's own push path (applySyncPush) and throws a SyncPushError-shaped
   *  failure ({ status, payload }) when the push is refused. */
  syncRead?(kinds: readonly string[]): Promise<{
    docs: Record<string, { records: Record<string, any>; updatedAt: number }>;
    quota: { usedBytes: number; limitBytes: number };
  }>;
  syncWrite?(
    body: Record<string, Record<string, any>>,
    opts: { sinceByKind?: Record<string, number> },
  ): Promise<{
    response: Record<string, { updatedAt: number }> & { errors?: Record<string, string> };
    quota: { usedBytes: number; limitBytes: number };
  }>;
}

// ToolError lives in a leaf module so tool modules can import it without a
// cycle back through this registry; re-exported here because every existing
// caller imports it from "./tools".
export { ToolError } from "./errors";
// The approval gate + workspace helpers live in a leaf module (see
// approval-gate.ts); re-exported because every existing caller
// imports them from "./tools".
export {
  approvalExcerpt, approvalFingerprint, namedWorkspacePair, namedWorkspaceSemester,
  refuseOutsideNamedSemester, requireConfirmation, requireHumanApproval,
  workspaceIsExplicit, workspaceIsNamed, type ApprovalSlice,
} from "./approval-gate";

const CONTENT_TYPES = ["quiz", "bank", "written", "mixed", "flashcard", "osce", "library", "video", "exam"] as const;

// Draft/pack bodies are capped at 2 MB inline (create_content_draft,
// update_draft_body, create_content_pack). update_published_content and
// update_config previously had no size limit at all — an admin token (or a
// buggy agent driving one) could push an arbitrarily large payload into R2
// bounded only by the outer 30 MB RPC request cap. These get their own,
// slightly larger ceilings since hotfixed student files and full site
// configs are reasonably expected to be bigger than a single content draft.
const MAX_PUBLISHED_BODY_BYTES = 5_000_000;
const MAX_CONFIG_BYTES = 1_000_000;

const str = (description: string) => ({ type: "string", description });

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: false };
  run(ctx: McpCtx, args: any): Promise<unknown>;
  /** Token scopes this tool is visible/callable from. Omit for the default:
   *  authoring-tier machinery, callable from admin and content_admin only —
   *  a student token never sees it in tools/list and gets a clear parse
   *  error on a direct call. Student-suite tools list all three scopes: the
   *  suite is a superset every tier can use, always owner-bound. */
  scopes?: readonly TokenScope[];
}

/** The first argument the tool's own schema does not name, as a
 *  refusal message, or null when every argument is one the tool
 *  takes. Rounds 95/96 refused a typo'd argument inside the admin
 *  and student handlers, but the authoring, exam and folder-icon
 *  suites ignored one and answered ok doing something else — and a
 *  handler-level refusal is discovered while its batch entry runs,
 *  after earlier entries have executed. The schema is the one list
 *  every suite already maintains, so the dispatcher (and the admin
 *  assistant, which shares this catalogue) refuses from it before
 *  anything runs. */
export function unknownToolArgument(tool: ToolDef, args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const allowed = Object.keys(tool.inputSchema.properties);
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      return `unknown argument "${key}" — this tool takes ${allowed.length ? allowed.join(", ") : "no arguments"}`;
    }
  }
  return null;
}

/** Scope gate for tools/list and tools/call. */
export function toolForScope(tool: ToolDef, scope: TokenScope, binding: TokenBinding = UNBOUND): boolean {
  if (!(tool.scopes ? tool.scopes.includes(scope) : scope !== "student")) return false;
  return bindingAllowsTool(binding, tool.name);
}

/** Bound-token workspace gate, checked by every dispatcher before a
 *  tool runs: a token bound to batch A (semester S) refuses in batch
 *  B's named workspace and in a sibling semester, whatever the seam
 *  resolved. Pathless reads stay confined by the pair predicates the
 *  binding already intersected at verify time. */
export function bindingRefusal(ctx: McpCtx, toolName: string): string | null {
  const binding = ctx.binding ?? UNBOUND;
  if (!bindingAllowsTool(binding, toolName)) {
    return `Tool '${toolName}' is outside this token's permission groups (${(binding.permissions ?? []).join(", ")}). Mint a token with that group in Settings → AI Agents.`;
  }
  return bindingWorkspaceRefusal(binding, {
    cohortId: workspaceIsNamed(ctx) ? cohortOf(ctx.env) : null,
    semesterId: namedWorkspaceSemester(ctx),
    named: workspaceIsNamed(ctx),
  });
}

/** Tools that only read. A pathless global/legacy token may run these:
 *  the shelf/pair predicates confine what they answer. Everything not
 *  listed here or in OWN_DATA_WRITE_TOOLS is a workspace write and
 *  requires an explicitly selected batch (see
 *  workspaceWriteRefusal) — including any tool added later and
 *  forgotten here, which is the safe direction. The partition is
 *  pinned against ALL_TOOLS in mcp-workspace-isolation.test.ts. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "list_content_objects", "get_content_object", "bulk_get_content_objects",
  "list_uploads", "download_folder", "export_content_packs",
  "validate_content", "bulk_validate",
  "parse_pdf", "parse_qbank_pdf", "parse_written_pdf",
  "read_content_file", "list_content_files", "get_object_diff",
  "get_content_manifest", "verify_prefix", "get_article_details",
  "search_content", "read_config", "curriculum_read",
  "get_instance_overview", "list_review_queue", "get_audit_trail",
  "get_analytics_overview", "get_js_errors",
  "list_tickets", "get_ticket", "get_content_version",
  "list_exams", "get_exam", "get_exam_attempt", "list_grading_queue",
  "export_grading_queue", "export_exam_csv",
  "list_folder_icons",
  "sync_state", "sync_read", "tracker_summary", "notes_search",
  "content_search", "search_published_questions", "question_read",
  "attempt_summary",
  "list_users", "get_user", "list_invites", "list_access_requests",
  "list_publish_batches", "list_cohorts", "list_staff_grants",
  "list_paid_packs", "list_paid_access",
  "list_announcements", "get_push_status", "list_question_flags",
  "get_question_flag", "get_question_flag_settings",
  "list_question_banks", "get_question_bank", "list_bank_questions",
  "list_social_card_templates", "list_social_cards", "list_mcp_approvals",
]);

/** Tools that park for human approval outside the agent before a
 *  destructive/publish/send act (requireHumanApproval and its
 *  requireConfirmation wrappers). Some gate unconditionally, some
 *  only on the publishing spelling of the call (publishImmediately,
 *  overwrite, exam_action delete/release, announcement/bank
 *  publish) — either way the tool carries `approvalId` in its schema
 *  and a gate call site naming it. Pinned against ALL_TOOLS, the
 *  schemas and the gate call sites in
 *  security-20270101-mcp.test.ts: a new destructive/publish tool
 *  must join this set (and gate), and a gate added without joining
 *  fails the complement check. */
export const HUMAN_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  "delete_upload", "delete_asset",
  "create_content_pack", "bulk_create_content_packs",
  "publish_content", "approve_content", "bulk_approve_content",
  "unpublish_content", "delete_content_object", "bulk_delete_content_objects",
  "update_published_content", "patch_published_content", "set_review_weight",
  "backfill_folder", "adopt_folder", "copy_prefix",
  "curriculum_write", "update_config", "undo_publish_batch",
  "create_exam", "exam_action", "import_grades",
  "create_announcement", "update_announcement", "delete_announcement",
  "send_push", "delete_social_card",
  "update_question_bank", "add_bank_question", "update_bank_question",
  "delete_bank_question",
  // Round 2: the twins that reached students/grades without parking —
  // grading one attempt (import_grades parked, grade_attempt did not),
  // editing a live exam's release/answer policy, regenerating a
  // manifest over loose files (adopt/backfill parked, regen did not),
  // the folder-icon config write + manifest rebuild, the published
  // article sidecar + manifest rebuild, and instance flag settings.
  "grade_attempt", "update_exam",
  "smart_update_manifest", "regenerate_manifest_folder",
  "set_folder_icon", "update_article_metadata",
  "update_question_flag_settings",
]);

/** Instance-door system tools (requireInstanceDoor): pathless super
 *  admin only, so the named-workspace write gate must not also demand
 *  a workspace — that pair would make them unreachable everywhere. */
export const INSTANCE_DOOR_TOOLS: ReadonlySet<string> = new Set([
  "read_config", "update_config", "get_audit_trail",
  "get_analytics_overview", "get_js_errors",
  "list_publish_batches", "undo_publish_batch", "create_cohort",
  "update_question_flag_settings", "list_mcp_approvals",
]);

/** Writes to the token owner's OWN data (student suite): no batch
 *  workspace is involved, so no workspace selection is required. */
export const OWN_DATA_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "sync_write", "tracker_organize",
]);

/** Why this tool may not run on this request, or null when it may.
 *  One gate for every dispatcher (MCP rpc, admin assistant): a
 *  mutating authoring/admin/exam/folder tool on a request where the
 *  seam could only fall back to home/shared refuses instead of
 *  landing there — delete, bulk, update, submit, sync-from-published,
 *  upload, config, stage, folder icon, people and exam writes alike,
 *  not only the ones that happened to call authoringCohort. */
export function workspaceWriteRefusal(ctx: McpCtx, toolName: string): string | null {
  if (READ_ONLY_TOOLS.has(toolName) || OWN_DATA_WRITE_TOOLS.has(toolName) || INSTANCE_DOOR_TOOLS.has(toolName)) return null;
  if (workspaceIsExplicit(ctx)) return null;
  return `${toolName} needs a named batch workspace: call /c/<batch>/v1/mcp (list_cohorts shows your batches). This request named none, so no workspace was selected.`;
}

// ─── Shared internals ────────────────────────────────────────────────────────

const now = () => Date.now();

function requireEnv(ctx: McpCtx) {
  if (!ctx.env.CONTENT) throw new ToolError("Content storage not configured on this instance");
  return ctx.env.CONTENT;
}
function requireAdmin(ctx: McpCtx, actionName: string = "This action") {
  if (ctx.scope !== "admin") {
    throw new ToolError(`${actionName} requires an API token with 'admin' privilege (current scope: '${ctx.scope}'). Mint an admin token from Settings → AI Agents.`);
  }
}

/** General AI/System tools live outside every batch workspace, super
 *  admin only (Eyad, 2026-12-28): config (AI settings ride it), audit,
 *  analytics and publish-batch undo refuse a cohort admin token and
 *  refuse even a super admin inside a named batch workspace — the
 *  explicit pathless instance door (/v1/mcp) is the only way in. */
export function requireInstanceDoor(ctx: McpCtx, actionName: string): void {
  requireAdmin(ctx, actionName);
  if (workspaceIsNamed(ctx)) {
    throw new ToolError(
      `${actionName} is an instance-wide system tool and lives outside a batch workspace. Call it on the pathless instance door (/v1/mcp), not /c/<batch>/v1/mcp.`,
    );
  }
}

async function loadOwnedObject(ctx: McpCtx, id: unknown, allowPublished = false, mode: "read" | "write" = "write") {
  // The by-id form of the workspace rule: agent permission = admin
  // permission ∩ token scope ∩ allowed (batch, semester) slice ∩ item
  // ownership. allowPublished opens a row to a non-owner only where the
  // caller's slice already reaches it — a published pack inside the
  // author slice (remix read), or any pack inside the publish slice
  // (the batch_admin review/publish shelf). A plain author write helper
  // that passes it still cannot act on another author's pack, which is
  // what bulk_set_titles once did.
  //
  // Every refusal past the id's shape answers "Content object not
  // found", exactly like a missing row: an out-of-slice id must not be
  // an existence oracle naming the batch or semester it lives in.
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new ToolError("Valid object id required");
  // A by-id WRITE needs a selected workspace whoever asks, checked
  // BEFORE the row is read: the admin early return used to bypass
  // WORKSPACE_EXPLICIT (a pathless global token deleted/updated in
  // the home/shared fallback), and checking after the fetch would
  // make the refusal an existence oracle. Reads stay pathless (the
  // shelf/list rules confine them).
  if (mode === "write") requireExplicitWorkspace(ctx, "This content object");
  const obj = await ctx.env.DB.prepare("SELECT * FROM content_objects WHERE id = ?").bind(id).first<any>();
  if (!obj) throw new ToolError("Content object not found");
  if (ctx.scope === "admin") {
    // A named workspace confines a super admin's by-id access to
    // that batch — a named semester to that slice — indistinguishably
    // from missing; pathless is the instance/global door.
    const rowCohort = typeof obj.cohort_id === "string" && obj.cohort_id.trim() ? obj.cohort_id.trim() : DEFAULT_COHORT;
    const rowSemester = typeof obj.semester_id === "string" && obj.semester_id.trim() ? obj.semester_id.trim() : null;
    if (!namedPairCovers(namedWorkspacePair(ctx), rowCohort, rowSemester)) throw new ToolError("Content object not found");
    return obj;
  }
  const isOwner = obj.created_by === ctx.userId;
  // One exception, and only on the read side: an AUTHOR keeps reading
  // what they authored after their account moves cohort/semester. The
  // rows do not move with them, and hiding a person's own work from
  // them is a regression, not a boundary. Read-only on purpose — the
  // bytes live under the old cohort's prefix, which a request acting
  // for the new one cannot write.
  if (mode === "read" && isOwner) {
    // The owner exception does not escape a named workspace: inside
    // `/c/<batch>/s/<semester>/…` even one's own sibling/batch-wide
    // pack is outside the slice the URL named.
    const ownCohort = typeof obj.cohort_id === "string" && obj.cohort_id.trim() ? obj.cohort_id.trim() : DEFAULT_COHORT;
    const ownSemester = typeof obj.semester_id === "string" && obj.semester_id.trim() ? obj.semester_id.trim() : null;
    if (!namedPairCovers(namedWorkspacePair(ctx), ownCohort, ownSemester)) throw new ToolError("Content object not found");
    return obj;
  }
  // A row predating the cohort column reads as the default cohort, the
  // column's own default; a NULL semester is batch-wide, which only a
  // whole-batch pair covers.
  const rowCohort = typeof obj.cohort_id === "string" && obj.cohort_id.trim() ? obj.cohort_id.trim() : DEFAULT_COHORT;
  const rowSemester = typeof obj.semester_id === "string" && obj.semester_id.trim() ? obj.semester_id.trim() : null;
  // The request cohort is where the bytes live: a token holding grants
  // in two batches still acts in one workspace per request, so a row
  // from the other batch is not reachable until the path names it.
  // authoringCohort also refuses a request cohort the token holds no
  // grant in at all (its message names only the caller's own scope).
  const requestCohort = authoringCohort(ctx, "This content object", { read: mode === "read" });
  const inRequestCohort = rowCohort === requestCohort;
  const publishTier = canPublishRow(ctx, rowCohort, rowSemester);
  const authorTier = canAuthorRow(ctx, rowCohort, rowSemester);
  const allowed = inRequestCohort && (isOwner
    ? authorTier || publishTier
    : publishTier || (mode === "read" && allowPublished && obj.status === "published" && authorTier));
  if (!allowed) throw new ToolError("Content object not found");
  return obj;
}

/** The row a delete authorized against, plus a non-admin's limits —
 *  the host's deleteContentObject claim, spelled here so the tool
 *  registry needs no import from content.ts. */
export interface ContentDeleteClaim {
  snapshot?: any;
  ownerId?: string;
  unpublishedOnly?: boolean;
  cohortId?: string;
}

function deleteClaimFor(ctx: McpCtx, obj: any): ContentDeleteClaim {
  if (ctx.scope === "admin") return { snapshot: obj };
  const rowCohort = typeof obj.cohort_id === "string" && obj.cohort_id.trim() ? obj.cohort_id.trim() : DEFAULT_COHORT;
  // Publish-tier in the row's own batch (its batch_admin) deletes
  // published content there, as the panel allows; the claim still
  // names the cohort so a row that moved batches cannot be deleted
  // under the stale authorization.
  if (canPublishRow(ctx, rowCohort, obj.semester_id ?? null)) return { snapshot: obj, cohortId: rowCohort };
  return { snapshot: obj, ownerId: ctx.userId, unpublishedOnly: true, cohortId: rowCohort };
}

/** Claim the row before deleting bytes, on the host path and the
 *  fallback alike: the delete used to remove the student file first
 *  and the row unguarded, so a publish landing since loadOwnedObject
 *  was deleted by the very author it had just locked out. */
async function claimDelete(ctx: McpCtx, obj: any): Promise<{ ok: boolean; gone?: boolean }> {
  const claim = deleteClaimFor(ctx, obj);
  if (ctx.deleteObject) return ctx.deleteObject(obj.id, claim);
  const claimed = await ctx.env.DB.prepare(
    `DELETE FROM content_objects
      WHERE id = ? AND status IS ? AND created_by IS ? AND cohort_id IS ?
        AND r2_key_base IS ? AND published_r2_key IS ?`,
  ).bind(
    obj.id,
    obj.status ?? null,
    obj.created_by ?? null,
    obj.cohort_id ?? null,
    obj.r2_key_base ?? null,
    obj.published_r2_key ?? null,
  ).run();
  if (Number((claimed as any)?.meta?.changes ?? 0) === 0) {
    const current = await ctx.env.DB.prepare("SELECT id FROM content_objects WHERE id = ?")
      .bind(obj.id).first().catch(() => null);
    return current ? { ok: false } : { ok: false, gone: true };
  }
  if (obj.published_r2_key) await ctx.r2Delete(obj.published_r2_key).catch(() => {});
  return { ok: true };
}

const deleteRefusal = (gone?: boolean) =>
  gone ? "Content object not found" : "This pack changed since you read it — re-read it before deleting";

/** Whether this caller may see a pack's unpublished slots (draft/pending).
 *  Published status makes the PUBLISHED body readable by any authoring
 *  token (remix); it does not publish the author's next edit. Every read
 *  that reaches past the published slot — diff, export, validation — asks
 *  this first, so the slot a non-owner gets is the one students already
 *  see. */
function canSeeUnpublishedSlots(ctx: McpCtx, obj: any): boolean {
  if (ctx.scope === "admin" || obj.created_by === ctx.userId) return true;
  // The batch's publish tier reviews its authors' drafts — that is the
  // review queue's whole job, and the panel already shows them.
  const rowCohort = typeof obj.cohort_id === "string" && obj.cohort_id.trim() ? obj.cohort_id.trim() : DEFAULT_COHORT;
  return canPublishRow(ctx, rowCohort, obj.semester_id ?? null);
}

async function loadAccessibleObject(ctx: McpCtx, id: unknown) {
  // Reads obey the same ownership rule as writes, with the one exception that
  // makes remix work: a PUBLISHED object is readable by any authoring token.
  // Drafts and pending packs stay with their creator (or a full admin), which
  // is what keeps an exam pack's answer key — exams are never published — out
  // of another content admin's reach.
  return loadOwnedObject(ctx, id, true, "read");
}

function checkType(contentType: unknown): string {
  if (typeof contentType !== "string" || !(CONTENT_TYPES as readonly string[]).includes(contentType as any)) {
    throw new ToolError(`Invalid contentType — one of ${CONTENT_TYPES.join(", ")}`);
  }
  return contentType;
}

function decodeDataUri(raw: string): { bytes: Uint8Array; mediaType: string } {
  if (raw.startsWith("data:")) {
    const comma = raw.indexOf(",");
    const meta = raw.slice(5, comma === -1 ? undefined : comma);
    return { bytes: decodeBase64(raw.slice(comma + 1)), mediaType: meta.split(";")[0] || "application/octet-stream" };
  }
  return { bytes: decodeBase64(raw), mediaType: "application/octet-stream" };
}

function decodeBase64(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  let binary: string;
  try {
    binary = atob(clean);
  } catch {
    throw new ToolError("Invalid base64 payload");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function extContentType(key: string, fallback: string): string {
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    json: "application/json",
    md: "text/markdown; charset=utf-8",
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    bmp: "image/bmp",
    pdf: "application/pdf",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    mp4: "video/mp4",
  };
  return map[ext] ?? fallback;
}

function safeRelPath(input: unknown, imagesPrefix = true): string {
  let rel = typeof input === "string" ? input.trim().replace(/^\/+|\/+$/g, "") : "";
  if (!rel || rel.includes("..") || rel.includes("\\")) throw new ToolError("Invalid asset path");
  if (!rel.includes("/") && imagesPrefix) rel = `images/${rel}`;
  return rel;
}

function sanitizeTargetPath(input: unknown): string | null {
  // A non-string path used to read as unnamed: the pack filed at the
  // root (or kept its stored path on publish) answering ok.
  if (input !== undefined && input !== null && input !== "" && typeof input !== "string") {
    throw new ToolError("Invalid targetPath");
  }
  if (typeof input !== "string" || !input.trim()) return null;
  const p = input.trim().replace(/^\/+|\/+$/g, "");
  if (!p || p.includes("..") || p.includes("\\")) throw new ToolError("Invalid targetPath");
  if (p.length > 200) throw new ToolError("targetPath too long");
  return p;
}

async function requireBatchConfirmation(
  ctx: McpCtx, toolName: string, ids: string[], args: any, lines: string[], target?: ApprovalSlice,
  opts?: { binding?: string },
): Promise<void> {
  void ids;
  return requireHumanApproval(ctx, toolName, args, `${lines.length} item(s):\n${lines.join("\n")}`, target, opts);
}

/**
 * The state a content-object approval describes: the row plus every
 * body slot's hash. The summary names title/status/key, but the act
 * publishes/deletes BYTES — and the candidate body moves during
 * review (applyDraftBody), so a body edited after the human approved
 * the title rode the spend unseen. Binding the slot hashes makes
 * that edit refuse and re-park. `excerpt` is the candidate/draft
 * opening for the summary, so the human sees what they approve.
 * Pregranted (assistant) calls skip the reads: no approval parks.
 */
async function objectApprovalState(
  ctx: McpCtx, obj: any,
): Promise<{ binding: string; excerpt: string }> {
  if (ctx.humanApprovalPregranted) return { binding: "", excerpt: "" };
  const [draft, pending, published] = await Promise.all([
    ctx.r2Get(ctx.draftKey(obj.r2_key_base)).catch(() => null),
    ctx.r2Get(ctx.pendingKey(obj.r2_key_base)).catch(() => null),
    ctx.r2Get(ctx.publishedKey(obj.r2_key_base)).catch(() => null),
  ]);
  const hash = async (body: string | null) => (body == null ? null : await sha1Hex(body));
  const binding = approvalFingerprint("content-object", {
    id: obj.id, title: obj.title ?? null, contentType: obj.content_type ?? null,
    status: obj.status ?? null, targetPath: obj.target_path ?? null,
    publishedKey: obj.published_r2_key ?? null, updatedAt: obj.updated_at ?? null,
    cohortId: obj.cohort_id ?? null, semesterId: obj.semester_id ?? null,
    draft: await hash(draft), pending: await hash(pending), published: await hash(published),
  });
  const candidate = pending ?? draft;
  return { binding, excerpt: candidate ? approvalExcerpt(candidate, 240) : "" };
}

/** The approval slice of a content-object row (NULL cohort = default). */
function objectSlice(obj: any): ApprovalSlice {
  return {
    cohortId: typeof obj?.cohort_id === "string" && obj.cohort_id.trim() ? obj.cohort_id.trim() : DEFAULT_COHORT,
    semesterId: typeof obj?.semester_id === "string" && obj.semester_id.trim() ? obj.semester_id.trim() : null,
  };
}

/** One slice for a set of rows, or cohort-less when they span slices
 *  (only an instance decider may judge a cross-batch set). */
function sharedObjectSlice(objs: any[]): ApprovalSlice {
  const slices = objs.map(objectSlice);
  const first = slices[0];
  return first && slices.every((s) => s.cohortId === first.cohortId && s.semesterId === first.semesterId)
    ? first
    : { cohortId: null, semesterId: null };
}

/**
 * A publishImmediately pack spec's staged bytes, for summary +
 * binding: the args hash names a bodyUploadId, not its bytes, and
 * the summary said only "from staged upload" — the human approved a
 * pack they had not seen a line of. Inline bodies are already in
 * the args hash; staged bodies/assets resolve here so the excerpt
 * shows and a swapped staged file refuses the spend.
 */
async function packApprovalState(
  ctx: McpCtx, spec: any,
): Promise<{ binding: string; excerpt: string; bodyChars: number | null }> {
  if (ctx.humanApprovalPregranted) return { binding: "", excerpt: "", bodyChars: null };
  let body: string | null = null;
  let bodyError = "";
  try {
    body = await resolveBodyText(ctx, spec?.body, spec?.bodyUploadId);
  } catch (e) {
    bodyError = e instanceof Error ? e.message : String(e);
  }
  const assets: unknown[] = [];
  for (const asset of Array.isArray(spec?.assets) ? spec.assets : []) {
    const uploadId = typeof asset?.uploadId === "string" ? asset.uploadId.trim() : "";
    let staged: string | null = null;
    if (uploadId) {
      const read = await readUpload(ctxUploadStore(ctx), ctx.userId, uploadId).catch(() => null);
      staged = read ? await sha1Hex(bytesToDataUri(read.bytes, read.contentType)) : "missing";
    }
    assets.push({ path: String(asset?.path ?? "?"), staged });
  }
  return {
    binding: approvalFingerprint("pack-spec", {
      body: body == null ? null : await sha1Hex(body), bodyError, assets,
    }),
    excerpt: body ? approvalExcerpt(body, 240) : bodyError ? `(body unreadable: ${bodyError})` : "",
    bodyChars: body?.length ?? null,
  };
}

/** The loose data files a manifest rebuild / adoption will publish
 *  under the given prefixes, for the approval summary + hash binding:
 *  the folder name alone left the human blind to what becomes
 *  student-visible, and a file added after approval rode the spend.
 *  One bounded page per prefix; truncation is named in both. */
async function looseFileSet(
  ctx: McpCtx, prefixes: string[],
): Promise<{ summary: string; binding: string }> {
  // Pregranted (admin-assistant) calls never park, so the listing
  // would be pure cost — and incomplete test/host contexts may not
  // wire r2List at all.
  if (ctx.humanApprovalPregranted) return { summary: "", binding: "" };
  if (typeof ctx.r2List !== "function") {
    throw new ToolError("Content listing is not wired on this host — no manifest was updated");
  }
  const files: string[] = [];
  let truncated = false;
  for (const prefix of prefixes) {
    const listed = await ctx.r2List(prefix, 1000);
    ctx.ledger.used += 1;
    truncated = truncated || !!listed.truncated;
    for (const key of listed.keys) {
      const rel = key.slice(prefix.length);
      if (!rel || rel.endsWith("/") || rel.endsWith("/.keep") || rel === "manifest.json") continue;
      if (rel.includes("/images/") || rel.includes("/media/") || rel.startsWith("images/") || rel.startsWith("media/")) continue;
      if (rel.endsWith(".meta.json")) continue;
      if (/\.(json|md|html|htm|pdf|epub)$/i.test(rel)) files.push(key);
    }
  }
  files.sort();
  const shown = files.slice(0, 20);
  return {
    summary: files.length
      ? `${files.length} loose data file(s)${truncated ? " (listing truncated at 1000 keys/prefix — more may exist)" : ""}: ${shown.join(", ")}${files.length > shown.length ? `, … +${files.length - shown.length} more` : ""}`
      : "no loose data files under the scope",
    binding: `loose-files:${JSON.stringify({ files, truncated })}`,
  };
}

/** Approval slice for whole-batch tree acts (manifest rebuilds,
 *  hotfixes, curriculum): the batch, never the named semester the
 *  caller happens to stand in — a semester slice made the act
 *  decidable by that semester's admin and unspendable from the
 *  batch workspace. */
function wholeBatchSlice(ctx: McpCtx, toolName: string): ApprovalSlice {
  return { cohortId: authoringCohort(ctx, toolName), semesterId: null };
}

const draftTitle = (body: string): string | null => {
  try {
    const j = JSON.parse(body);
    return typeof j.title === "string" ? j.title.trim().slice(0, 200) : null;
  } catch {
    return null;
  }
};

// (SHA-1 change-detection fingerprints live in ../publish-guard, shared with
// the HTTP publish path.)

// ─── Shared mutation cores ───────────────────────────────────────────────────
// Single-item tools and their bulk siblings both run through these, so the
// ownership checks, size caps, and audit entries can't drift apart. Bulk
// wrappers catch per-item ToolErrors and report them inline — one bad item
// never aborts the rest of the batch.
// (SHA-1 change-detection fingerprints live in ../publish-guard, shared with
// the HTTP publish path.)

function checkDraftBody(body: unknown): string {
  if (typeof body !== "string" || !body || body.length > MAX_DRAFT_BODY_BYTES) {
    throw new ToolError("body must be a non-empty string up to 2 MB");
  }
  return body;
}

// ─── Staged uploads — direct .json file uploads, not just inline ──────────
// A pack body can arrive inline (small packs) or as a staged file (a big
// pack, or anything the operator uploaded straight from disk without
// pasting it into a tool call). Staged ids are owner-bound by construction:
// the bytes live under the uploader's own folder, so one operator can never
// reference another's staged file.

/** The MCP context's storage seen through the staging interface. */
function ctxUploadStore(ctx: McpCtx): UploadStore {
  const bucket = ctx.env.CONTENT;
  return {
    put: (key, bytes, contentType) => ctx.r2Put(key, bytes, contentType),
    getBytes: (key) => ctx.r2GetBinary(key),
    remove: (key) => ctx.r2Delete(key),
    list: async (prefix) => {
      // The R2 listing carries sizes and timestamps the key-only host
      // binding drops — read them straight from the bucket when it exists.
      // Paginated: the per-owner cap (1000 files) exceeds one listing
      // page, so a single page would undercount the cap check and hide
      // uploads from list_uploads.
      if (bucket) {
        return collectListedObjects(async (cursor) => {
          const listed: any = await bucket.list({ prefix, limit: 1000, cursor });
          ctx.ledger.used += 1;
          return {
            objects: (listed?.objects ?? []).map((o: any) => ({ key: String(o.key), size: Number(o.size) || 0, uploaded: Number(o.uploaded) || 0 })),
            truncated: !!listed?.truncated,
            cursor: listed?.cursor,
          };
        });
      }
      return collectListedObjects(async (cursor) => {
        const listed = await ctx.r2List(prefix, 1000, cursor);
        return { objects: (listed.keys ?? []).map((key) => ({ key })), truncated: listed.truncated, cursor: listed.cursor };
      });
    },
  };
}

/** Resolve a body from inline text or from a staged upload id. */
async function resolveBodyText(ctx: McpCtx, inline: unknown, uploadId: unknown): Promise<string> {
  const hasInline = typeof inline === "string" && inline.length > 0;
  const id = typeof uploadId === "string" ? uploadId.trim() : "";
  if (hasInline && id) throw new ToolError("Pass either body (inline text) or bodyUploadId (a staged file) — not both");
  if (!hasInline && !id) throw new ToolError("body or bodyUploadId required");
  if (!id) return checkDraftBody(inline);
  const staged = await readUpload(ctxUploadStore(ctx), ctx.userId, id);
  if (!staged) throw new ToolError(`No staged upload '${id}' for this token — upload the file first (POST /v1/mcp/upload, or call stage_upload)`);
  if (staged.bytes.length > MAX_DRAFT_BODY_BYTES) throw new ToolError(`The staged file is ${staged.bytes.length} bytes — the body cap is ${MAX_DRAFT_BODY_BYTES} bytes`);
  const text = new TextDecoder().decode(staged.bytes);
  if (!text) throw new ToolError(`The staged file '${staged.filename}' is empty`);
  return text;
}

/** Resolve one asset entry: inline data URI, inline text, or a staged file. */
/** Refuse an image whose header declares more pixels than any reader can
 *  decode — the same ceiling the admin editor's upload route applies, at the
 *  point where MCP bytes become a pack asset. Header-only and format-blind:
 *  a non-image payload returns null and passes untouched. */
function assertAssetCeiling(bytes: Uint8Array): void {
  const tooLargeImage = imageTooLargeMessage(imageDimensions(bytes));
  if (tooLargeImage) throw new ToolError(tooLargeImage);
}

/** What to say about an image stored as-is: its real dimensions, and a nudge
 *  when it is far above any display size. Never a refusal — the ceiling is the
 *  only thing that refuses — but a 12 MP phone photo used to become a slow
 *  page in silence, and the author cannot fix what nobody told them about. */
function imageFacts(bytes: Uint8Array): {
  image?: { width: number; height: number; megapixels: number };
  advisory?: string;
} {
  const dim = imageDimensions(bytes);
  if (!dim) return {};
  const advisory = imageDisplayAdvisory(dim);
  return {
    image: { width: dim.width, height: dim.height, megapixels: Number(((dim.width * dim.height) / 1e6).toFixed(1)) },
    ...(advisory ? { advisory } : {}),
  };
}

async function resolveAssetPayload(ctx: McpCtx, asset: any): Promise<{ payload: Uint8Array | string; contentType: string }> {
  const rel = safeRelPath(asset?.path);
  const uploadId = typeof asset?.uploadId === "string" ? asset.uploadId.trim() : "";
  if (uploadId) {
    const staged = await readUpload(ctxUploadStore(ctx), ctx.userId, uploadId);
    if (!staged) throw new ToolError(`No staged upload '${uploadId}' for this token — upload the file first (POST /v1/mcp/upload, or call stage_upload)`);
    // Staging refuses these at the door too; the second look covers bytes
    // staged before that check existed.
    assertAssetCeiling(staged.bytes);
    return {
      payload: staged.bytes,
      contentType: staged.contentType !== "application/octet-stream" ? staged.contentType : extContentType(rel, "application/octet-stream"),
    };
  }
  if (typeof asset?.dataUri === "string" && asset.dataUri) {
    const decoded = decodeDataUri(asset.dataUri);
    assertAssetCeiling(decoded.bytes);
    return {
      payload: decoded.bytes,
      contentType: decoded.mediaType !== "application/octet-stream" ? decoded.mediaType : extContentType(rel, "application/octet-stream"),
    };
  }
  if (typeof asset?.text === "string") {
    return { payload: asset.text, contentType: extContentType(rel, "text/plain") };
  }
  throw new ToolError("asset needs dataUri, text, or uploadId");
}

/**
 * Write a draft body, keeping the review candidate in step.
 *
 * A submission's pending copy is a SNAPSHOT taken by submit_for_review. If an
 * author edits their draft while that submission is under review and only the
 * draft moves, the reviewer approves a candidate that is not what the author
 * believes they submitted — the one outcome this must never produce. So an
 * edit to a pending pack writes the draft AND the candidate, in that order, and
 * a failure to write the candidate is reported as the divergence it is rather
 * than passing as a normal save.
 */
async function writeDraftAndCandidate(ctx: McpCtx, obj: any, text: string): Promise<void> {
  const draftKey = ctx.draftKey(obj.r2_key_base);
  if (obj.status !== "pending") {
    await ctx.r2Put(draftKey, text);
    return;
  }
  const candidateKey = ctx.pendingKey(obj.r2_key_base);
  // Order matters. The candidate goes first, so a failure there leaves the
  // author's draft exactly as it was and nothing to explain. Writing the draft
  // first would leave the reviewer on an older candidate while the author's
  // copy had moved — the state this whole guard exists to prevent.
  const previous = await ctx.r2Get(candidateKey);
  try {
    await ctx.r2Put(candidateKey, text);
  } catch {
    throw new ToolError(
      "Nothing was changed: the copy under review could not be updated, so this edit was not saved. Retry, or ask an admin to reject the pack back to draft if it keeps failing.",
    );
  }
  try {
    await ctx.r2Put(draftKey, text);
  } catch {
    // Put the candidate back so the reviewer is not looking at a body the
    // author never saved — and say so only when that actually worked.
    let restored = true;
    if (previous !== null) await ctx.r2Put(candidateKey, previous).catch(() => { restored = false; });
    else await ctx.r2Delete(candidateKey).catch(() => { restored = false; });
    throw new ToolError(
      restored
        ? "Nothing was changed: the draft could not be saved, and the copy under review was restored to what it was. Retry the edit."
        : "The draft could not be saved AND the copy under review could not be restored, so a reviewer may be looking at a body that was never saved. Re-call submit_for_review, or ask an admin to reject the pack back to draft before the review is decided.",
    );
  }
}

async function applyDraftBody(ctx: McpCtx, id: unknown, body: unknown, expectedUpdatedAt?: unknown) {
  const obj = await loadOwnedObject(ctx, id);
  // An author may edit their own submission while it is pending (a typo, a
  // wrong option). The candidate moves with it — see writeDraftAndCandidate.
  const duringReview = obj.status === "pending";
  const text = checkDraftBody(body);
  const stamp = now();
  const newTitle = draftTitle(text);
  // Optimistic concurrency (same guard as PUT /v1/admin/content/:id/draft):
  // a save based on a stale read would silently revert newer work. The
  // caller passes the updated_at it loaded; the row only updates when it
  // still matches. Omitted token = legacy blind overwrite.
  const want = parseExpectedUpdatedAt(expectedUpdatedAt);
  if (want === null) throw new ToolError("expectedUpdatedAt must be an integer stamp (the updated_at you loaded the object with)");
  if (want !== undefined) {
    const swapped: any = await ctx.env.DB.prepare("UPDATE content_objects SET title = COALESCE(?, title), updated_at = ? WHERE id = ? AND updated_at = ?")
      .bind(newTitle, stamp, obj.id, want).run();
    if (((swapped as any)?.meta?.changes ?? 0) === 0) {
      const fresh = await ctx.env.DB.prepare("SELECT updated_at FROM content_objects WHERE id = ?").bind(obj.id).first<any>();
      throw new ToolError(`This pack changed since you read it (your token ${want}, current ${fresh?.updated_at ?? "unknown"}). Re-read it with get_content_object and re-apply your edit on the fresh copy instead of overwriting it.`);
    }
    await writeDraftAndCandidate(ctx, obj, text);
    await ctx.audit("mcp_update_draft", obj.id, { title: newTitle, duringReview, via: "mcp" });
    return { ok: true as const, id: obj.id, title: newTitle ?? obj.title, updatedAt: stamp, duringReview };
  }
  await writeDraftAndCandidate(ctx, obj, text);
  await ctx.env.DB.prepare("UPDATE content_objects SET title = COALESCE(?, title), updated_at = ? WHERE id = ?")
    .bind(newTitle, stamp, obj.id)
    .run();
  await ctx.audit("mcp_update_draft", obj.id, { title: newTitle, duringReview, via: "mcp" });
  return { ok: true as const, id: obj.id, title: newTitle ?? obj.title, updatedAt: stamp, duringReview };
}

async function submitPackForReview(ctx: McpCtx, id: unknown) {
  const obj = await loadOwnedObject(ctx, id);
  if (obj.status === "published") {
    throw new ToolError("Published objects cannot be submitted — unpublish to draft first");
  }
  const draft = await ctx.r2Get(ctx.draftKey(obj.r2_key_base));
  if (!draft) throw new ToolError("Draft is empty");
  await ctx.r2Put(ctx.pendingKey(obj.r2_key_base), draft);
  // Guarded on not-published, like the HTTP twin: a publish landing
  // during the draft read must not be flipped back to 'pending' while
  // its student file stays live.
  const submitted = await ctx.env.DB.prepare("UPDATE content_objects SET status = 'pending', submitted_at = ?, reviewed_by = NULL, reviewed_at = NULL, rejection_reason = NULL, updated_at = ? WHERE id = ? AND status != 'published'")
    .bind(now(), now(), obj.id)
    .run();
  if (((submitted as any)?.meta?.changes ?? 0) === 0) {
    throw new ToolError("Published objects cannot be submitted — this pack was published while it was being submitted; unpublish to draft first");
  }
  await ctx.audit("mcp_submit_content", obj.id, { title: obj.title, via: "mcp" });
  return { ok: true as const, id: obj.id, status: "pending", note: "Awaiting approval." };
}

/**
 * Asset-copy outcome for a publish-shaped tool response.
 *
 * A publish writes the body first and copies the pack's images after it, so the
 * body goes live whether or not the copy finished. Returning only `ok: true`
 * made a half-copied pack look clean: the images 404'd for students later, and
 * the agent that published had no way to see it. These fields are the report.
 */
function assetOutcome(res: {
  assetsCopied?: number;
  assetsFailed?: number;
  assetsTruncated?: boolean;
  assetsSkipped?: number;
  assetsFailedKeys?: string[];
}): Record<string, unknown> {
  const copied = res.assetsCopied ?? 0;
  const failed = res.assetsFailed ?? 0;
  const truncated = res.assetsTruncated === true;
  const skipped = res.assetsSkipped ?? 0;
  if (!copied && !failed && !truncated && !skipped) return {};
  const keys = (res.assetsFailedKeys ?? []).slice(0, 10);
  return {
    assetsCopied: copied,
    assetsFailed: failed,
    assetsTruncated: truncated,
    ...(skipped ? { assetsSkipped: skipped } : {}),
    ...(keys.length ? { assetsFailedKeys: keys } : {}),
    ...(truncated || failed
      ? {
          assetsNote: truncated
            ? `Only ${copied} asset file(s) copied: the invocation budget ran out before the rest. Publish again to copy the remaining files (${skipped} already in place are left alone).`
            : `${failed} asset file(s) did not reach the published folder${keys.length ? `: ${keys.slice(0, 5).join(", ")}` : ""}. The body is live; the missing files 404 until they are copied.`,
        }
      : {}),
  };
}

async function approvePack(ctx: McpCtx, id: unknown, targetPathInput: unknown, allowMoveInput?: unknown, forceInput?: unknown) {
  // allowMove/force spelled "true" used to publish unmoved/unforced
  // while answering ok; refuse before any read or write.
  const allowMove = parseBooleanFlag(allowMoveInput, false);
  const force = parseBooleanFlag(forceInput, false);
  if (allowMove === null || force === null) throw new ToolError("allowMove and force must be booleans");
  const obj = await loadOwnedObject(ctx, id, true);
  if (obj.status !== "pending") throw new ToolError(`Object status is '${obj.status}', expected 'pending'`);
  if (!ctx.publishObject) throw new ToolError("Host publishObject not wired");
  const targetPath = sanitizeTargetPath(targetPathInput) ?? obj.target_path ?? null;
  const res = await ctx.publishObject(obj.id, targetPath, { allowMove, force, requireStatus: "pending" });
  const assets = assetOutcome(res);
  await ctx.audit("mcp_approve_content", obj.id, { title: obj.title, hybridKeys: res.hybridKeys, moved: res.moved, previousKey: res.previousKey, ...assets, via: "mcp" });
  return { ok: true as const, id: obj.id, status: "published", hybridKeys: res.hybridKeys, moved: res.moved, previousKey: res.previousKey, publishedKey: res.publishedKey, ...assets };
}

async function rejectPack(ctx: McpCtx, id: unknown, reasonInput: unknown) {
  const obj = await loadOwnedObject(ctx, id, true);
  // Pending only, like approvePack: rejecting a published pack flipped
  // the row while the student file stayed live.
  if (obj.status !== "pending") throw new ToolError(`Object status is '${obj.status}', expected 'pending'`);
  if (reasonInput !== undefined && reasonInput !== null && (typeof reasonInput !== "string" || reasonInput.trim().length > 1000)) {
    throw new ToolError("reason must be a string of at most 1000 characters");
  }
  const reason = typeof reasonInput === "string" ? reasonInput.trim() : "";
  const decided: any = await ctx.env.DB.prepare("UPDATE content_objects SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, rejection_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
    .bind(ctx.userId, now(), reason || null, now(), obj.id)
    .run();
  if (((decided as any)?.meta?.changes ?? 1) === 0) throw new ToolError("This pack was already decided — reload the review queue");
  await ctx.audit("mcp_reject_content", obj.id, { title: obj.title, reason, via: "mcp" });
  return { ok: true as const, id: obj.id, status: "rejected", reason };
}

async function setPackTitle(ctx: McpCtx, id: unknown, titleInput: unknown) {
  const obj = await loadOwnedObject(ctx, id);
  const title = typeof titleInput === "string" ? titleInput.trim() : "";
  if (!title || title.length > 200) throw new ToolError("title must be a non-empty string (max 200 chars)");
  await ctx.env.DB.prepare("UPDATE content_objects SET title = ?, updated_at = ? WHERE id = ?")
    .bind(title, now(), obj.id)
    .run();
  await ctx.audit("mcp_set_title", obj.id, { from: obj.title, to: title, via: "mcp" });
  return { ok: true as const, id: obj.id, title };
}

async function setPackTargetPath(ctx: McpCtx, id: unknown, targetPathInput: unknown) {
  const obj = await loadOwnedObject(ctx, id);
  if (obj.status === "published") {
    throw new ToolError("Published objects cannot be re-pathed — unpublish to draft first, then move");
  }
  const targetPath = sanitizeTargetPath(targetPathInput);
  if (!targetPath) throw new ToolError("targetPath must be a non-empty subfolder path (max 200 chars)");
  await ctx.env.DB.prepare("UPDATE content_objects SET target_path = ?, updated_at = ? WHERE id = ?")
    .bind(targetPath, now(), obj.id)
    .run();
  await ctx.audit("mcp_set_target_path", obj.id, { from: obj.target_path ?? null, to: targetPath, via: "mcp" });
  return { ok: true as const, id: obj.id, targetPath };
}

interface PackSpec {
  contentType?: unknown;
  title?: unknown;
  language?: unknown;
  body?: unknown;
  bodyUploadId?: unknown;
  assets?: unknown;
  targetPath?: unknown;
  validateFirst?: unknown;
  submit?: unknown;
  publishImmediately?: unknown;
  allowMove?: unknown;
  semesterId?: unknown;
}

/** The per-pack create flags, strictly. They used to be read by
 *  truthiness, so publishImmediately: "false" published the pack to
 *  students and submit: "false" submitted it — while the assistant
 *  preview, which reads them as `=== true`, showed a plain draft.
 *  Absent defaults off; a present non-boolean refuses the pack. */
export function parsePackSpecFlags(spec: PackSpec): {
  validateFirst: boolean;
  submit: boolean;
  publishImmediately: boolean;
  allowMove: boolean;
} | null {
  const validateFirst = parseBooleanFlag(spec?.validateFirst, false);
  const submit = parseBooleanFlag(spec?.submit, false);
  const publishImmediately = parseBooleanFlag(spec?.publishImmediately, false);
  const allowMove = parseBooleanFlag(spec?.allowMove, false);
  if (validateFirst === null || submit === null || publishImmediately === null || allowMove === null) return null;
  return { validateFirst, submit, publishImmediately, allowMove };
}

async function createPack(ctx: McpCtx, spec: PackSpec) {
  const flags = parsePackSpecFlags(spec);
  if (!flags) throw new ToolError("validateFirst, submit, publishImmediately and allowMove must be booleans");
  const language = parseContentLanguage(spec?.language);
  if (language === null) throw new ToolError('language must be "en" or "ar"');
  const bucket = requireEnv(ctx);
  const contentType = checkType(spec?.contentType);
  // Exam packs carry the answer key and publish only through the Exams
  // panel stripped; refuse before any draft/row is written rather than
  // creating the pack and failing at the publish step.
  if (contentType === "exam" && flags.publishImmediately) {
    throw new ToolError("Exam packs are never published directly — create the exam pack as a draft, then schedule it through the Exams panel with the answer key stripped.");
  }
  const title = typeof spec?.title === "string" ? spec.title.trim() : "";
  if (!title || title.length > 200) throw new ToolError("title required (max 200 chars)");
  const body = await resolveBodyText(ctx, spec?.body, spec?.bodyUploadId);
  const assets: any[] = Array.isArray(spec?.assets) ? spec.assets : [];
  if (assets.length > 50) throw new ToolError("At most 50 assets per batch pack");

  if (flags.validateFirst && contentType !== "library") {
    let errors: string[] = [];
    try {
      errors = ctx.validateContent(contentType, JSON.parse(body));
    } catch (e: any) {
      errors = [`Invalid JSON: ${e.message}`];
    }
    if (errors.length) return { ok: false as const, stage: "validation", errors };
  }

  const objectId = ctx.uuid();
  const r2Base = `content/${contentType}/${objectId}`;
  const targetPath = sanitizeTargetPath(spec?.targetPath);
  // The row and the bytes name the same cohort: this insert used to leave
  // cohort_id to the column default, so every object created through MCP landed
  // in the registry as 'default' while its body went to the request host's
  // prefix. The studio route always stamped cohortOf(env); this path now does
  // the same.
  const cohort = authoringCohort(ctx, "Creating content");
  const semesterId = await resolveSemester(ctx, cohort, spec?.semesterId);
  await ctx.r2Put(ctx.draftKey(r2Base), body);
  try {
    await ctx.env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, target_path, created_by, created_at, updated_at, cohort_id, semester_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)")
      .bind(objectId, r2Base, contentType, title, language, targetPath, ctx.userId, now(), now(), cohort, semesterId)
      .run();
  } catch {
    await ctx.env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)")
      .bind(objectId, r2Base, contentType, title, language, ctx.userId, now(), now(), cohort)
      .run();
  }

  const uploaded: string[] = [];
  const failed: { path: string; error: string }[] = [];
  for (const asset of assets) {
    try {
      const rel = safeRelPath(asset?.path);
      const key = `${r2Base}/${rel}`;
      const resolved = await resolveAssetPayload(ctx, asset);
      await bucket.put(key, resolved.payload as any, { httpMetadata: { contentType: resolved.contentType } });
      uploaded.push(key);
    } catch (e: any) {
      failed.push({ path: String(asset?.path ?? "?"), error: e instanceof ToolError ? e.message : String(e?.message ?? e) });
    }
  }

  let finalStatus = "draft";
  let hybridKeys: string[] = [];
  let moved = false;
  let previousKey: string | null = null;
  let publishedKey = "";
  let pubAssets: Record<string, unknown> = {};
  if (flags.publishImmediately) {
    requirePublish(ctx, "publishImmediately");
    if (ctx.publishObject) {
      const pub = await ctx.publishObject(objectId, targetPath, { allowMove: flags.allowMove });
      finalStatus = "published";
      hybridKeys = pub.hybridKeys;
      moved = pub.moved;
      previousKey = pub.previousKey;
      publishedKey = pub.publishedKey;
      pubAssets = assetOutcome(pub);
    }
  } else if (flags.submit && failed.length === 0) {
    await ctx.r2Put(ctx.pendingKey(r2Base), body);
    await ctx.env.DB.prepare("UPDATE content_objects SET status = 'pending', submitted_at = ?, updated_at = ? WHERE id = ?").bind(now(), now(), objectId).run();
    finalStatus = "pending";
  }

  await ctx.audit(finalStatus === "published" ? "mcp_publish_direct" : finalStatus === "pending" ? "mcp_submit_content" : "mcp_create_content", objectId, { title, contentType, targetPath, assets: uploaded.length, failed: failed.length, via: "mcp" });
  return {
    ok: failed.length === 0,
    id: objectId,
    r2KeyBase: r2Base,
    assetsUploaded: uploaded.length,
    failedAssets: failed,
    status: finalStatus,
    targetPath: targetPath ?? undefined,
    hybridKeys: hybridKeys.length ? hybridKeys : undefined,
    moved: finalStatus === "published" ? moved : undefined,
    previousKey: finalStatus === "published" ? previousKey : undefined,
    publishedKey: finalStatus === "published" ? publishedKey || undefined : undefined,
    ...pubAssets,
  };
}

/** One bundle entry for import_content_packs: resolve an existing pack by id
 *  (preferred) or publishedKey, or stage a create. Validation runs before any
 *  write; dryRun resolves + validates without writing anything. */
async function importOnePack(ctx: McpCtx, spec: Record<string, unknown>, validateFirst: boolean, dryRun: boolean) {
  // A bundle language the create path would refuse must refuse in the
  // dry-run preview too, not preview Ready and fail at apply time.
  if (parseContentLanguage(spec?.language) === null) throw new ToolError('language must be "en" or "ar"');
  // Same bundle rule as the HTTP import: a non-string id created a
  // duplicate instead of updating, a non-string targetPath filed at
  // the root, an over-long title clipped — answering ok.
  for (const field of ["id", "publishedKey", "targetPath"] as const) {
    if (spec?.[field] !== undefined && spec?.[field] !== null && spec?.[field] !== "" && typeof spec?.[field] !== "string") {
      throw new ToolError(`${field} must be a string`);
    }
  }
  if (spec?.title !== undefined && spec?.title !== null && (typeof spec.title !== "string" || spec.title.trim().length > 200)) {
    throw new ToolError("title must be a string of at most 200 characters");
  }
  const body = await resolveBodyText(ctx, spec?.body, spec?.bodyUploadId);
  let obj: any = null;
  let action: "updated" | "created" = "updated";
  const id = typeof spec?.id === "string" && /^[0-9a-f-]{36}$/i.test(spec.id) ? spec.id : null;
  if (typeof spec?.id === "string" && spec.id.trim() && !id) {
    throw new ToolError(`Invalid object id "${spec.id}" — pass a full pack id, a publishedKey, or neither (to create)`);
  }
  const publishedKey = typeof spec?.publishedKey === "string" ? spec.publishedKey.trim() : "";
  if (id) {
    // Owner-or-admin, same rule as update_draft_body — a re-upload must not
    // become a way to edit someone else's pack.
    obj = await loadOwnedObject(ctx, id);
  } else if (publishedKey) {
    if (!publishedKey.startsWith("content-files/")) throw new ToolError("publishedKey must start with 'content-files/'");
    // The key is unique per cohort, not per instance (migration 0033): an
    // unscoped lookup picks an arbitrary batch's row when two cohorts
    // publish the same path, and the owner check below then decides on the
    // wrong pack. Resolve inside the request cohort — the same cohort the
    // draft write lands in — for every scope, admin included.
    const requestCohort = authoringCohort(ctx, "Importing content");
    const row = await ctx.env.DB.prepare("SELECT * FROM content_objects WHERE published_r2_key = ? AND cohort_id = ?").bind(publishedKey, requestCohort).first<any>();
    if (!row) throw new ToolError(`No pack publishes to "${publishedKey}" — pass its object id, or omit the key to create a new pack`);
    const isOwner = row.created_by === ctx.userId;
    if (!isOwner && ctx.scope !== "admin") throw new ToolError("Not authorized to access this content object");
    obj = row;
  }
  const contentType = obj ? obj.content_type : checkType(spec?.contentType);
  let parsed: unknown = null;
  let validationErrors: string[] = [];
  if (validateFirst && contentType !== "library") {
    try {
      parsed = JSON.parse(body);
    } catch (e: any) {
      throw new ToolError(`Invalid JSON: ${e.message}`);
    }
    validationErrors = ctx.validateContent(contentType, parsed);
    if (validationErrors.length) throw new ToolError(`Validation failed: ${validationErrors.slice(0, 5).join("; ")}${validationErrors.length > 5 ? ` (+${validationErrors.length - 5} more)` : ""}`);
  }
  // Asset shapes are checked in dry-run too — otherwise a malformed asset
  // entry previews Ready and only fails at apply time. Like the write path,
  // shape problems collect per file instead of failing the whole entry.
  let previewFailedAssets: { path: string; error: string }[] = [];
  if (Array.isArray(spec?.assets)) {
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
  if (dryRun) {
    return { ok: true as const, id: obj?.id ?? null, action: obj ? "updated" : "created", title: obj?.title ?? (typeof spec?.title === "string" ? spec.title.trim() : "Untitled"), valid: validationErrors.length === 0, errors: validationErrors, ...(previewFailedAssets.length ? { failedAssets: previewFailedAssets } : {}) };
  }
  if (obj) {
    // A bundle carrying a different target would silently set up the next
    // publish to relocate the pack (the move trap). Re-path explicitly
    // instead — import never moves packs on its own.
    const wantTarget = typeof spec?.targetPath === "string" ? spec.targetPath.trim().replace(/^\/+|\/+$/g, "").replace(/\.[a-z0-9]+$/i, "") : "";
    const haveTarget = typeof obj.target_path === "string" ? obj.target_path.trim().replace(/^\/+|\/+$/g, "").replace(/\.[a-z0-9]+$/i, "") : "";
    if (wantTarget && wantTarget !== haveTarget) {
      throw new ToolError(`Bundle target "${wantTarget}" differs from this pack's "${haveTarget || "(none)"}" — re-path the pack explicitly instead of smuggling a move through re-upload`);
    }
    const res = await applyDraftBody(ctx, obj.id, body, spec?.expectedUpdatedAt);
    const assets = await writeImportAssets(ctx, obj.r2_key_base, spec?.assets);
    return {
      ok: true as const, id: obj.id, action, title: res.title, updatedAt: (res as any).updatedAt ?? obj.updated_at,
      ...(assets.uploaded || assets.failed.length ? { assetsUploaded: assets.uploaded, failedAssets: assets.failed } : {}),
    };
  }
  action = "created";
  const title = typeof spec?.title === "string" && spec.title.trim() ? spec.title.trim() : "";
  if (!title) throw new ToolError("title required for newly created packs");
  const created = await createPack(ctx, {
    contentType, title,
    language: spec?.language, body,
    targetPath: spec?.targetPath,
  });
  if (!created.ok) throw new ToolError(`Create failed at stage ${(created as any).stage ?? "unknown"}`);
  // Assets go through the same per-file reporting as updates (createPack
  // would fail the whole entry on one bad image, although the body landed).
  const createdAssets = await writeImportAssets(ctx, created.r2KeyBase, spec?.assets);
  return {
    ok: true as const, id: created.id, action, title, updatedAt: null as number | null,
    ...(createdAssets.uploaded || createdAssets.failed.length ? { assetsUploaded: createdAssets.uploaded, failedAssets: createdAssets.failed } : {}),
  };
}

/** Run one batch item, converting a ToolError into an inline failure row. */
async function batchItem<T>(id: unknown, fn: () => Promise<T>): Promise<T | { ok: false; id: unknown; error: string }> {
  try {
    return await fn();
  } catch (e: any) {
    return { ok: false as const, id: typeof id === "string" ? id : undefined, error: e instanceof ToolError ? e.message : String(e?.message ?? e) };
  }
}

/** Body token cap for get_content_object / bulk_get_content_objects. Mirrors
 *  get_object_diff's slot cap: an agent triaging many packs rarely needs every
 *  byte, and uncapped bodies flood the context for a single pack. `maxChars: 0`
 *  restores the full body. */
const DEFAULT_BODY_PREVIEW_CHARS = 20_000;

/** A jsonPointer selector off the wire: absent is "" (read the body),
 *  a real pointer is honoured as written, and every other present
 *  spelling refuses. Reading a non-string or blank pointer as absent
 *  returned the whole body answering ok — the exact flood the pointer
 *  exists to avoid — and trimming a padded pointer silently re-aimed
 *  it. parsePointer judges the shape; this only judges presence. */
function parseJsonPointerArg(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value !== "string" || !value.startsWith("/")) {
    throw new ToolError('jsonPointer must be a non-empty string like "/questions/3" — omit it to read the body');
  }
  return value;
}

/** A maxChars cap off the wire: absent is undefined (the default
 *  preview), 0 is the full body, a positive integer is the cap, and
 *  every other present spelling refuses. A negative used to read as
 *  "full body" here while get_object_diff clamped the same spelling
 *  to one char, and "0"/1.5/null each landed somewhere the caller
 *  never asked for, answering ok. */
function parseMaxCharsArg(value: unknown, max?: number): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    (max !== undefined && value > max)
  ) {
    throw new ToolError(
      max !== undefined
        ? `maxChars must be an integer between 0 and ${max} (0 = full)`
        : "maxChars must be a non-negative integer (0 = full)",
    );
  }
  return value;
}

/** A window argument (limit/page/days/offset/…) off the wire: absent is
 *  the documented default, an in-range integer is itself, and every
 *  other present spelling refuses. These used to clamp or fall back —
 *  limit:999 read 100 rows, limit:"10"/1.5/null read the default,
 *  page:0 read page 1, maxPages:-5 read the full parse — answering ok
 *  for a window the caller never asked for. The HTTP windows learned
 *  to refuse in rounds 75-77; this is the MCP twin, shared by the
 *  authoring, student and admin suites so they cannot drift apart. */
export function parseWindowArg(name: string, value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ToolError(`${name} must be an integer from ${min} to ${max} — omit it for the default (${fallback})`);
  }
  return value;
}

/** A PDF payload off the wire: a non-empty string, exactly as
 *  supplied. String(args.pdfDataUri) read ["JVBERi0="] as that PDF
 *  and null as an empty payload the decoder then blamed on base64. */
function parsePdfDataUriArg(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new ToolError("pdfDataUri must be a non-empty string");
  }
  return value;
}

/** The pointer and the cap are two different selectors for one read:
 *  together, one of them would be silently ignored. */
function parseBodySelectors(args: any): { pointer: string; maxChars: number | undefined } {
  const pointer = parseJsonPointerArg(args?.jsonPointer);
  const maxChars = parseMaxCharsArg(args?.maxChars);
  if (pointer && maxChars !== undefined) {
    throw new ToolError("maxChars cannot be combined with jsonPointer — the pointer already names the slice; omit one");
  }
  return { pointer, maxChars };
}

function capBodyChars(body: string, maxChars: number | undefined): { body: string; truncated: boolean } {
  const cap = maxChars === undefined ? DEFAULT_BODY_PREVIEW_CHARS : maxChars;
  if (!cap || body.length <= cap) return { body, truncated: false };
  return { body: body.slice(0, cap), truncated: true };
}

async function readPackAtSlot(ctx: McpCtx, storageRoot: "draft" | "pending" | "published", shardedBase: string, maxChars?: number) {
  const bodyKey =
    storageRoot === "draft" ? ctx.draftKey(shardedBase) : storageRoot === "pending" ? ctx.pendingKey(shardedBase) : ctx.publishedKey(shardedBase);
  const raw = await ctx.r2Get(bodyKey);
  if (raw === null) return { bodyKey, body: null };
  const capped = capBodyChars(raw, maxChars);
  return { bodyKey, body: capped.body, truncated: capped.truncated };
}

async function readAccessiblePack(ctx: McpCtx, id: unknown, maxChars?: number) {
  const obj = await loadAccessibleObject(ctx, id);
  const slot = obj.status === "published" ? "published" : obj.status === "pending" ? "pending" : "draft";
  const { body, truncated } = await readPackAtSlot(ctx, slot, obj.r2_key_base, maxChars);
  return { ...obj, body, ...(truncated ? { truncated: true, bodyChars: body!.length } : {}) };
}

/** One JSON-pointer slice of a pack body, read from whichever slot the object
 *  currently sits in.
 *
 *  The point is what does NOT come back: a 1 MB draft costs a few hundred
 *  tokens when the caller only wants one question, instead of the whole body.
 *  maxChars truncation cannot do this — it cuts mid-token, so the caller gets
 *  a body that is neither complete nor parseable. A pointer slice is always
 *  valid JSON. `updatedAt` rides along so a follow-up patch_draft_body can
 *  pass it straight back as expectedUpdatedAt without a second read. */
async function readAccessiblePackPointer(ctx: McpCtx, id: unknown, pointer: string) {
  const obj = await loadAccessibleObject(ctx, id);
  const slot = obj.status === "published" ? "published" : obj.status === "pending" ? "pending" : "draft";
  const bodyKey = slot === "draft" ? ctx.draftKey(obj.r2_key_base) : slot === "pending" ? ctx.pendingKey(obj.r2_key_base) : ctx.publishedKey(obj.r2_key_base);
  const raw = await ctx.r2Get(bodyKey);
  if (raw === null) throw new ToolError(`This pack has no ${slot} body`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ToolError("jsonPointer applies only to JSON bodies — this body is not valid JSON; omit the pointer and use maxChars for a text peek");
  }
  const value = pointerGet(parsed, pointer);
  return {
    id: obj.id,
    title: obj.title,
    status: obj.status,
    slot,
    jsonPointer: pointer,
    updatedAt: obj.updated_at,
    bodyChars: raw.length,
    value,
    valueChars: JSON.stringify(value ?? null).length,
  };
}

/** JSON-pointer (RFC 6901) helpers for surgical reads and patches of student
 *  files. Restricted form: absolute pointers ("/a/b/3"), "~1"→"/" escapes,
 *  numeric segments address arrays only. */

const MAX_POINTER_DEPTH = 64;

/** The indentation a JSON body is serialized with, so a one-field patch can
 *  reproduce the file byte-for-byte instead of reflowing the whole document
 *  into diff noise. null = a style this patcher cannot regenerate exactly. */
function jsonIndentOf(parsed: unknown, text: string): 0 | 2 | 4 | null {
  if (JSON.stringify(parsed) === text) return 0;
  if (JSON.stringify(parsed, null, 2) === text) return 2;
  if (JSON.stringify(parsed, null, 4) === text) return 4;
  return null;
}

/** Split an op list into its two modes. A call is either JSON-pointer land or
 *  text find/replace: mixing them re-serializes mid-sequence, which mangles
 *  the other mode's match anchors. Shared by patch_draft_body and
 *  patch_published_content so the two cannot drift on op semantics. */
function splitOps(ops: unknown[]): { pointerOps: any[]; replaceOps: any[] } {
  const pointerOps = ops.filter((o: any) => (o && o.op === "set") || (o && o.op === "remove")) as any[];
  const replaceOps = ops.filter((o: any) => o && o.op === "replace") as any[];
  if (ops.length !== pointerOps.length + replaceOps.length) throw new ToolError('Every op needs op: "set" | "remove" | "replace"');
  if (pointerOps.length && replaceOps.length) throw new ToolError("A patch is either JSON-pointer ops or replace ops — send the other kind in a second call");
  return { pointerOps, replaceOps };
}

/** Apply an already-split op list to a body string and report what landed. */
function applyBodyOps(
  current: string,
  pointerOps: any[],
  replaceOps: any[],
  notJsonMessage: string,
): { finalBody: string; details: string[] } {
  let finalBody = current;
  const details: string[] = [];
  if (pointerOps.length) {
    let parsed: any;
    try {
      parsed = JSON.parse(current);
    } catch {
      throw new ToolError(notJsonMessage);
    }
    const indent = jsonIndentOf(parsed, current);
    if (indent === null) {
      throw new ToolError("This body's JSON serialization is not compact or plain 2/4-space pretty, so pointer ops cannot edit it exactly — use replace ops instead");
    }
    for (const op of pointerOps) {
      if (op.op === "set") {
        if (!("value" in op)) throw new ToolError('set op needs a "value"');
        pointerSet(parsed, op.pointer, op.value);
      } else pointerRemove(parsed, op.pointer);
    }
    finalBody = indent === 0 ? JSON.stringify(parsed) : JSON.stringify(parsed, null, indent);
    details.push(...pointerOps.map((op) => `${op.op} ${op.pointer}`));
  } else {
    for (const op of replaceOps) {
      if (typeof op.find !== "string" || typeof op.replace !== "string") throw new ToolError('replace op needs "find" and "replace" strings');
      // all: "true" used to replace only the first occurrence, ok.
      const all = parseBooleanFlag(op.all, false);
      if (all === null) throw new ToolError('replace op "all" must be a boolean');
      const result = textReplace(finalBody, op.find, op.replace, all);
      finalBody = result.text;
      details.push(`replace ×${result.occurrences} “${truncateTo120(op.find)}”`);
    }
  }
  return { finalBody, details };
}

/** Segments that can reach a prototype instead of the document. A pointer is
 *  caller-controlled and the body it walks is a plain JSON.parse result, so
 *  `/__proto__/x` or `/constructor/prototype/x` would otherwise write onto
 *  Object.prototype for the whole isolate — and even a bare set of
 *  `/__proto__` silently swaps the parsed object's prototype instead of
 *  storing a field, so the edit would vanish from the serialization. The
 *  names are refused outright, own field or not: content that truly carries
 *  one is edited with replace ops or a whole-body write. Every other
 *  inherited name (`toString`, `hasOwnProperty`, …) stays usable as the
 *  file's own field — the walk below resolves own properties only. */
const FORBIDDEN_POINTER_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function parsePointer(pointer: unknown): string[] {
  if (typeof pointer !== "string" || !pointer.startsWith("/") || pointer.length > 4096) {
    throw new ToolError("pointer must be a '/'-separated path like /questions/3/explanation");
  }
  const segments = pointer
    .split("/")
    .slice(1)
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (segments.length > MAX_POINTER_DEPTH) throw new ToolError("pointer is too deep");
  if (segments.some((s) => s === "")) throw new ToolError("pointer contains an empty segment");
  const forbidden = segments.find((s) => FORBIDDEN_POINTER_SEGMENTS.has(s));
  if (forbidden !== undefined) throw new ToolError(`pointer segment "${forbidden}" is not allowed`);
  return segments;
}

/** Strict array index (read/delete): must exist. "-"-appends are set-only. */
function indexSegment(segment: string, length: number): number {
  if (!/^\d{1,8}$/.test(segment)) throw new ToolError(`array segment "${segment}" is not an index`);
  const idx = Number(segment);
  if (idx >= length) throw new ToolError(`array index ${segment} is out of range (length ${length})`);
  return idx;
}

function walkToParent(root: unknown, segments: string[]): unknown {
  let current: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i];
    if (Array.isArray(current)) current = current[indexSegment(segment, current.length)];
    else if (current !== null && typeof current === "object" && Object.hasOwn(current, segment)) {
      current = (current as Record<string, unknown>)[segment];
    } else {
      throw new ToolError(`pointer does not resolve — no "${segment}" in the file`);
    }
  }
  return current;
}

function pointerGet(root: unknown, pointer: string): unknown {
  const segments = parsePointer(pointer);
  const parent = walkToParent(root, segments);
  const last = segments[segments.length - 1];
  if (Array.isArray(parent)) return parent[indexSegment(last, parent.length)];
  if (parent !== null && typeof parent === "object" && Object.hasOwn(parent, last)) {
    return (parent as Record<string, unknown>)[last];
  }
  throw new ToolError(`pointer does not resolve — no "${last}" in the file`);
}

function lastIndexSegment(segment: string, length: number, isDelete: boolean): number {
  if (!/^\d{1,8}$/.test(segment)) throw new ToolError(`array segment "${segment}" is not an index`);
  const idx = Number(segment);
  if (isDelete ? idx >= length : idx > length) throw new ToolError(`array index ${segment} is out of range (length ${length})`);
  return idx;
}

function childWrite(container: unknown, target: string, value: unknown, isDelete: boolean): void {
  if (Array.isArray(container)) {
    const length = container.length;
    if (target === "-" && !isDelete) {
      container.push(value);
      return;
    }
    const idx = lastIndexSegment(target, length, isDelete);
    if (isDelete) container.splice(idx, 1);
    else container[idx] = value;
    return;
  }
  if (container !== null && typeof container === "object") {
    const record = container as Record<string, unknown>;
    // parsePointer already refuses these; the write refuses again so no
    // future caller can reach a prototype through this door either.
    if (FORBIDDEN_POINTER_SEGMENTS.has(target)) throw new ToolError(`pointer segment "${target}" is not allowed`);
    if (isDelete && !Object.hasOwn(record, target)) throw new ToolError(`no "${target}" to remove`);
    if (isDelete) delete record[target];
    else record[target] = value;
    return;
  }
  throw new ToolError("pointer parent is not an object or array");
}

function pointerSet(root: unknown, pointer: string, value: unknown): void {
  const segments = parsePointer(pointer);
  if (!segments.length) throw new ToolError("pointer must name a child, not the document root");
  childWrite(walkToParent(root, segments), segments[segments.length - 1], value, false);
}

function pointerRemove(root: unknown, pointer: string): void {
  const segments = parsePointer(pointer);
  if (!segments.length) throw new ToolError("pointer must name a child, not the document root");
  childWrite(walkToParent(root, segments), segments[segments.length - 1], undefined, true);
}

/** Find/replace for text hotfixes: refuses silent ambiguity — a find that
 *  matches twice must either be made unique or say "all": true. */
function textReplace(content: string, find: string, replace: string, all: boolean): { text: string; occurrences: number } {
  if (!find) throw new ToolError("find must be a non-empty string");
  const occurrences = content.split(find).length - 1;
  if (occurrences === 0) throw new ToolError("find text not present in this file — re-read it with read_content_file");
  if (occurrences > 1 && !all) throw new ToolError(`find matches ${occurrences} times — make find unique or pass all: true`);
  return { text: content.split(find).join(replace), occurrences };
}

/** ── Published-hotfix plumbing, shared by the whole-body and surgical paths ── */

function checkPublishedKey(raw: unknown): string {
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key.startsWith("content-files/") || key.includes("..") || key.includes("\\")) {
    throw new ToolError("Key must start with 'content-files/'");
  }
  return key;
}

/** Optimistic-concurrency guard for live hotfixes. Both hotfix paths are a
 *  blind overwrite of a student-facing file, so the sha the agent read is
 *  REQUIRED — omitting it would let a stale write silently revert another
 *  process's edit. Refusing on mismatch forces a fresh read instead. When the
 *  caller already holds the file's current body (the surgical path reads it to
 *  apply ops), pass it in and the guard compares locally instead of paying a
 *  second R2 read. */
async function assertPublishFresh(ctx: McpCtx, key: string, expectedSha: unknown, currentBody?: string | null): Promise<void> {
  if (typeof expectedSha !== "string" || !expectedSha) {
    throw new ToolError("expectedCurrentBody (the bodySha1 from read_content_file) is required — read the file first and pass it back, so a concurrent hotfix can never be silently reverted");
  }
  let currentSha: string | null;
  if (typeof currentBody === "string") {
    currentSha = await sha1Hex(currentBody);
  } else {
    const current = await ctx.r2Get(key);
    currentSha = current == null ? null : await sha1Hex(current);
  }
  if (currentSha !== expectedSha) {
    throw new ToolError(
      `The published file changed since you last read it (expected SHA-1 ${expectedSha.slice(0, 12)}…, found ${currentSha == null ? "<deleted>" : currentSha.slice(0, 12)}…). Re-read the file with read_content_file and re-apply your edit on the fresh copy.`,
    );
  }
}

/** Heal the file/object split on a live-file write: when exactly one managed
 *  pack publishes to this key, its PUBLISHED slot gets the same body so the
 *  editors show what students see. The draft slot is deliberately untouched.
 *  Unmanaged or duplicated keys are reported, never failed. */
async function healPublishedOwner(ctx: McpCtx, key: string, body: string): Promise<{ ownerId: string | null; objectSynced: boolean; warning?: string }> {
  const base = { ownerId: null as string | null, objectSynced: false };
  try {
    const owners = await ctx.env.DB.prepare("SELECT id, r2_key_base, cohort_id, semester_id FROM content_objects WHERE published_r2_key = ?").bind(key).all<any>();
    // Scoped heal: only an owner inside this request's workspace and
    // the caller's publish slice may be synced. The same key in
    // another batch (or a sibling semester) is not this hotfix's to
    // rewrite, and its id is not this caller's to learn.
    const requestCohort = cohortOf(ctx.env as { COHORT?: string });
    const rows = (owners.results || []).filter((row: any) => {
      const rowCohort = typeof row.cohort_id === "string" && row.cohort_id.trim() ? row.cohort_id.trim() : DEFAULT_COHORT;
      if (rowCohort !== requestCohort) return false;
      if (ctx.scope === "admin") return true;
      const rowSemester = typeof row.semester_id === "string" && row.semester_id.trim() ? row.semester_id.trim() : null;
      return canPublishRow(ctx, rowCohort, rowSemester);
    });
    if (rows.length === 1 && rows[0]?.r2_key_base) {
      const ownerId = rows[0].id;
      await ctx.r2Put(ctx.publishedKey(rows[0].r2_key_base), body);
      try {
        await ctx.env.DB.prepare("UPDATE content_objects SET updated_at = ? WHERE id = ?").bind(now(), ownerId).run();
      } catch {}
      return { ownerId, objectSynced: true };
    }
    if (rows.length === 0) {
      return { ...base, warning: "No managed pack publishes to this key — editors will not show this change. Adopt the file or edit the owning draft instead for tracked content." };
    }
    return { ...base, warning: `Multiple packs claim this key (${rows.map((r: any) => r.id).join(", ")}) — leaving all published slots untouched; resolve the duplicate first.` };
  } catch (e: any) {
    return { ...base, warning: `Owner lookup failed (${String(e?.message ?? e)}) — published slots untouched.` };
  }
}

/** Smart incremental manifest update for the category a hotfix touched. */
async function manifestTouch(ctx: McpCtx, key: string): Promise<void> {
  const rel = key.slice("content-files/".length);
  const category = rel.split("/")[0];
  const folderPath = rel.includes("/") ? rel.slice(category.length + 1, rel.lastIndexOf("/")) : "";
  if (!ctx.updateManifestIncremental || !category) return;
  try {
    await ctx.updateManifestIncremental(category, folderPath ? [folderPath] : undefined);
  } catch (e: any) {
    ctx.log.warn("incremental manifest update error", { error: e.message });
  }
}

/**
 * Record the same student-facing "questions changed" event a normal publish
 * writes. MCP hotfixes used to bypass this entirely, so a student who had
 * already answered an edited question was never told. Best-effort: a diff or
 * manifest lookup failure must never fail the hotfix itself.
 *
 * `silent` mirrors the admin publish dialog's notify/ silent choice: the
 * write and version bump still happen, only the change alert is skipped.
 */
async function hotfixEditEvent(
  ctx: McpCtx,
  key: string,
  before: string,
  after: string,
  silent: boolean,
): Promise<{ recorded: number; warning?: string }> {
  if (silent || before === after) return { recorded: 0 };
  const rel = key.slice("content-files/".length);
  const category = rel.split("/")[0];
  if (!category) return { recorded: 0 };
  try {
    const edits = diffPublishedBodies(before, after);
    if (!edits?.length) return { recorded: 0 };
    const version = await ctx.readContentVersion?.();
    // The client compares version stamps; without one the event can never
    // match a student's answeredVersion, so skip rather than write a dead row.
    if (!version) return { recorded: 0, warning: "No content version stamp — change alert skipped." };
    const folderPath = rel.includes("/") ? rel.slice(category.length + 1, rel.lastIndexOf("/")) : "";
    let leaf: { uid?: string; title?: string } | undefined;
    const raw = await ctx.r2Get(`content-manifests/${category}/manifest.json`);
    if (raw) {
      const manifest = JSON.parse(raw) as { items?: any[] };
      const findLeaf = (nodes: any[]): { uid?: string; title?: string } | undefined => {
        for (const node of nodes ?? []) {
          if (node.path === folderPath && node.uid) return node;
          const found = Array.isArray(node.items) ? findLeaf(node.items) : undefined;
          if (found) return found;
        }
        return undefined;
      };
      leaf = findLeaf(manifest.items ?? []);
    }
    const packUid = leaf?.uid
      ?? [CATEGORY_TYPE_MAP[category], ...folderPath.split("/").filter(Boolean)].filter(Boolean).join("-");
    await recordContentEditEvent(ctx.env, {
      packUid,
      packTitle: leaf?.title ?? folderPath.split("/").filter(Boolean).pop() ?? category,
      packId: packIdFromContentPath(folderPath ? `${category}/${folderPath}` : category),
      category,
      contentVersion: version,
      edits,
      changedTotal: edits.length,
    });
    return { recorded: edits.length };
  } catch (e: any) {
    return { recorded: 0, warning: `Change alert skipped (${e?.message ?? String(e)}).` };
  }
}

function truncateTo120(text: string): string {
  return text.length <= 120 ? text : `${text.slice(0, 117)}…`;
}

/** Asset caps for the offline round-trip: a bundle with hundreds of images
 *  would blow the invocation subrequest budget (and the RPC response cap),
 *  so files over the per-file ceiling and anything past the call ceiling
 *  are reported as skipped, never silently dropped. */
const EXPORT_IMAGE_TOTAL_BYTES = 8_000_000;
/** Folder-download bounds: at most this many files / bytes in one call. */
const FOLDER_EXPORT_MAX_FILES = 200;
const FOLDER_EXPORT_TOTAL_BYTES = 15_000_000;

export interface RoundtripAsset {
  path: string;
  dataUri?: string;
  text?: string;
}

/** Bundle a pack's draft images/ (plus media/ for video) as data URIs. */
async function exportPackAssets(ctx: McpCtx, obj: any): Promise<{ assets: RoundtripAsset[]; skipped: number }> {
  const assets: RoundtripAsset[] = [];
  let skipped = 0;
  let bytes = 0;
  const reserve = opReserve(ctx.ledger.cap);
  const folders = obj.content_type === "video" ? ["images", "media"] : ["images"];
  for (const folder of folders) {
    let listed;
    try {
      listed = await ctx.r2List(`${obj.r2_key_base}/${folder}/`, ROUNDTRIP_MAX_ASSETS + 1);
    } catch {
      continue;
    }
    const keys = listed.keys || [];
    for (let i = 0; i < keys.length; i++) {
      if (assets.length >= ROUNDTRIP_MAX_ASSETS) {
        skipped += keys.length - i;
        break;
      }
      if (ctx.ledger.used + 2 >= ctx.ledger.cap - reserve) {
        skipped += keys.length - i;
        break;
      }
      const key = keys[i];
      const rel = key.slice(String(obj.r2_key_base).length + 1);
      if (!rel || rel.endsWith("/") || /^(draft|pending|published)\.json$/.test(rel)) continue;
      try {
        const data = await ctx.r2GetBinary(key);
        ctx.ledger.used += 1;
        if (!data || !data.length || data.length > ROUNDTRIP_ASSET_FILE_BYTES || bytes + data.length > EXPORT_IMAGE_TOTAL_BYTES) {
          skipped += 1;
          continue;
        }
        bytes += data.length;
        assets.push({ path: rel, dataUri: bytesToDataUri(data, extContentType(rel, "application/octet-stream")) });
      } catch {
        skipped += 1;
      }
    }
    if (listed.truncated) skipped += 1;
  }
  return { assets, skipped };
}

/** Write bundle assets into a pack's draft base. Per-asset failures are
 *  collected, never thrown — the body write already landed, so one bad
 *  image must not fail the whole entry. */
async function writeImportAssets(ctx: McpCtx, r2Base: string, assets: unknown): Promise<{ uploaded: number; failed: { path: string; error: string }[] }> {
  const list: any[] = Array.isArray(assets) ? assets.slice(0, ROUNDTRIP_MAX_ASSETS) : [];
  const failed: { path: string; error: string }[] = [];
  let uploaded = 0;
  const reserve = opReserve(ctx.ledger.cap);
  for (const a of list) {
    if (ctx.ledger.used + 2 >= ctx.ledger.cap - reserve) {
      failed.push({ path: String(a?.path ?? "?"), error: "Stopped at the invocation budget — re-upload the remaining assets separately" });
      continue;
    }
    try {
      const rel = assertImportAssetShape(a);
      const resolved = await resolveAssetPayload(ctx, a);
      let payload: Uint8Array | string = resolved.payload;
      const contentType = resolved.contentType;
      if (typeof payload !== "string") {
        if (!payload.length) throw new ToolError("Empty asset payload");
        if (payload.length > ROUNDTRIP_ASSET_FILE_BYTES) throw new ToolError("Asset larger than 5 MB");
      }
      await ctx.r2Put(`${r2Base}/${rel}`, payload, contentType);
      ctx.ledger.used += 1;
      uploaded += 1;
    } catch (e: any) {
      failed.push({ path: String(a?.path ?? "?"), error: e instanceof ToolError ? e.message : e instanceof Error ? e.message : String(e?.message ?? e) });
    }
  }
  if (Array.isArray(assets) && assets.length > ROUNDTRIP_MAX_ASSETS) {
    failed.push({ path: `…${assets.length - ROUNDTRIP_MAX_ASSETS} more`, error: `At most ${ROUNDTRIP_MAX_ASSETS} assets per pack` });
  }
  return { uploaded, failed };
}

/** Cheap shape summary so agents can verify an upload landed whole
 *  ("did all 40 questions arrive?") without fetching full bodies. */
function summarizeContent(contentType: string, parsed: any): Record<string, number> | null {
  if (!parsed || typeof parsed !== "object") return null;
  const len = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  const emqSets = Array.isArray(parsed.emqs) ? parsed.emqs : [];
  const emqStems = emqSets.reduce((n: number, s: any) => n + len(s?.stems), 0);
  switch (contentType) {
    case "quiz": return { questions: len(parsed.questions), emqSets: emqSets.length, emqStems };
    case "exam": return { questions: len(parsed.questions) };
    case "bank": {
      const passages = Array.isArray(parsed.passages) ? parsed.passages : [];
      return { passages: passages.length, questions: passages.reduce((n: number, p: any) => n + len(p?.questions), 0), emqSets: emqSets.length, emqStems };
    }
    case "written": return { prompts: len(parsed.prompts) };
    case "mixed": return { questions: len(parsed.questions), emqSets: emqSets.length, emqStems, prompts: len(parsed.prompts) };
    case "flashcard": return { cards: len(parsed.cards) };
    case "osce": return { stations: len(parsed.stations) };
    case "video": return { videos: len(parsed.videos) };
    default: return null;
  }
}

async function validateStoredPack(ctx: McpCtx, id: unknown) {
  const obj = await loadAccessibleObject(ctx, id);
  if (obj.content_type === "library") {
    return { ok: true as const, id: obj.id, title: obj.title, contentType: obj.content_type, valid: true, errors: [] as string[], counts: null };
  }
  // A non-owner validating a published pack validates what students see,
  // not the author's unpublished draft (canSeeUnpublishedSlots).
  const slotKey = canSeeUnpublishedSlots(ctx, obj) ? ctx.draftKey(obj.r2_key_base) : ctx.publishedKey(obj.r2_key_base);
  const body = (await ctx.r2Get(slotKey)) ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (e: any) {
    return { ok: true as const, id: obj.id, title: obj.title, contentType: obj.content_type, valid: false, errors: [`Invalid JSON: ${e.message}`], counts: null };
  }
  const errors = ctx.validateContent(obj.content_type, parsed);
  return { ok: true as const, id: obj.id, title: obj.title, contentType: obj.content_type, valid: errors.length === 0, errors, counts: summarizeContent(obj.content_type, parsed) };
}

// ─── Tool definitions ────────────────────────────────────────────────────────

/**
 * Apply body edits to a published student file and rebuild what derives from it.
 *
 * Shared by `patch_published_content` and `set_review_weight` for one reason:
 * `manifestTouch` is what regenerates the manifest from the CHANGED BYTES. A
 * setting that lives inside a content file only reaches the student app if it
 * goes through this path — a tool that wrote a setting anywhere else would
 * leave the manifest untouched, and the feature it configures would silently
 * not appear.
 */
async function applyPublishedBodyEdits(ctx: McpCtx, args: any, auditAction: string) {
  // silent: "true" used to tell students the questions changed anyway.
  const silent = parseBooleanFlag(args?.silent, false);
  if (silent === null) throw new ToolError("silent must be a boolean");
  const key = checkPublishedKey(args?.key);
  const ops: unknown[] = Array.isArray(args?.ops) ? args.ops : [];
  if (!ops.length || ops.length > 50) throw new ToolError("ops must be an array of 1-50 edits");

  // One call is either pointer-land (a parsed document) or text-land (raw
  // find/replace). Validated before the read so a malformed call never
  // pays the R2 op.
  const { pointerOps, replaceOps } = splitOps(ops);

  const bucket = requireEnv(ctx);
  const obj = await bucket.get(key);
  if (!obj) throw new ToolError("Key not found");
  const current = await obj.text();

  // Concurrency guard before any op runs — the same contract as the
  // whole-body hotfix, enforced against the sha the agent read. The file
  // was just read above, so the guard compares locally.
  await assertPublishFresh(ctx, key, args?.expectedCurrentBody, current);

  const { finalBody, details } = applyBodyOps(current, pointerOps, replaceOps, "This file is not valid JSON, so pointer ops cannot apply to it — use replace ops instead");
  if (finalBody === current) throw new ToolError("No op changed the file — every edit was a no-op");
  if (finalBody.length > MAX_PUBLISHED_BODY_BYTES) throw new ToolError(`Patched body exceeds the ${MAX_PUBLISHED_BODY_BYTES / 1_000_000} MB cap`);

  const ct = extContentType(key, "application/json");
  await ctx.r2Put(key, finalBody, ct);
  const healed = await healPublishedOwner(ctx, key, finalBody);
  await manifestTouch(ctx, key);
  const editEvent = await hotfixEditEvent(ctx, key, current, finalBody, silent);
  await ctx.audit(auditAction, null, { key, ops: details.length, size: finalBody.length, ownerId: healed.ownerId, objectSynced: healed.objectSynced, silent, via: "mcp" });
  const warning = [healed.warning, editEvent.warning].filter(Boolean).join(" ");
  return {
    ok: true,
    key,
    applied: details,
    size: finalBody.length,
    // The new sha lets the next patch chain without re-reading the file.
    bodySha1: await sha1Hex(finalBody),
    objectSynced: healed.objectSynced,
    ownerId: healed.ownerId,
    changeAlert: editEvent.recorded,
    ...(warning ? { warning } : {}),
  };
}

export const TOOLS: ToolDef[] = [
  {
    name: "list_content_objects",
    description:
      "List managed content objects with id, type, title, status, and dates. You see the objects you created; a full admin token sees every user's, and mineOnly narrows any result to your own. Filter by status, engine type, and/or language to triage without fetching bodies.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["draft", "pending", "rejected", "published", "all"], description: "Filter by workflow status (default all)" },
        contentType: { type: "string", enum: [...CONTENT_TYPES], description: "Filter by engine type" },
        language: { type: "string", enum: ["en", "ar"], description: "Filter by content language" },
        q: str("Title substring search"),
        mineOnly: { type: "boolean", description: "If true, only return objects created by your user" },
        cohortId: str("Only this cohort (must be one of your batches)"),
        semesterId: str("Only this semester, or 'batch' for batch-wide objects"),
        page: { type: "number", description: "1-based page number" },
        limit: { type: "number", description: "Page size, 1-100 (default 50)" },
      },
    },
    async run(ctx, args) {
      // mineOnly: "false" used to narrow the list to the caller's own.
      const mineOnly = parseBooleanFlag(args?.mineOnly, false);
      if (mineOnly === null) throw new ToolError("mineOnly must be a boolean");
      // An unknown filter value refuses instead of widening the list:
      // status: "archived" used to return every status answering ok,
      // and a non-string cohortId dropped the cohort narrowing entirely.
      const statusFilter = parseOptionalEnum(args?.status, ["draft", "pending", "rejected", "published", "all"] as const);
      if (statusFilter === null) throw new ToolError("status must be draft, pending, rejected, published or all");
      const status = statusFilter && statusFilter !== "all" ? statusFilter : null;
      const contentTypeFilter = parseOptionalEnum(args?.contentType, CONTENT_TYPES);
      if (contentTypeFilter === null) throw new ToolError(`contentType must be one of ${CONTENT_TYPES.join(", ")}`);
      const languageFilter = parseOptionalEnum(args?.language, ["en", "ar"] as const);
      if (languageFilter === null) throw new ToolError('language must be "en" or "ar"');
      if (args?.q !== undefined && typeof args.q !== "string") throw new ToolError("q must be a string");
      if (args?.cohortId !== undefined && (typeof args.cohortId !== "string" || !args.cohortId.trim())) throw new ToolError("cohortId must be a non-empty string");
      if (args?.semesterId !== undefined && (typeof args.semesterId !== "string" || !args.semesterId.trim())) throw new ToolError("semesterId must be a non-empty string");
      const like = typeof args?.q === "string" && args.q.trim() ? `%${escapeLike(args.q.trim())}%` : null;
      const limit = parseWindowArg("limit", args?.limit, 1, 100, 50);
      const page = parseWindowArg("page", args?.page, 1, 100000, 1);
      const offset = (page - 1) * limit;
      const where: string[] = [];
      const params: unknown[] = [];

      // The shelf rule (contentShelfClause): own packs inside the
      // author slice, plus the publish slice a batch_admin reviews.
      // Another author's metadata outside that shelf — an exam pack's
      // title, path and published key are already a map of the answer
      // key — is not enumerable. mineOnly narrows the shelf to own
      // packs, still confined to the author slice.
      if (ctx.scope !== "admin") {
        if (mineOnly) {
          const own = contentShelfClause(
            { ...ctx, publishPairs: [], publishBatches: [] },
            "co.cohort_id", "co.semester_id", "co.created_by",
          );
          where.push(own.clause.replace(/^ AND /, ""));
          params.push(...own.params);
        } else {
          const shelf = contentShelfClause(ctx, "co.cohort_id", "co.semester_id", "co.created_by");
          where.push(shelf.clause.replace(/^ AND /, ""));
          params.push(...shelf.params);
        }
      } else if (mineOnly) {
        where.push("co.created_by = ?");
        params.push(ctx.userId);
        const named = namedWorkspacePair(ctx);
        if (named) {
          const clause = pairClause([named], contentCohortColumn("co.cohort_id"), "co.semester_id");
          where.push(clause.clause.replace(/^ AND /, ""));
          params.push(...clause.params);
        }
      } else if (workspaceIsNamed(ctx)) {
        const shelf = contentShelfClause(ctx, "co.cohort_id", "co.semester_id", "co.created_by");
        where.push(shelf.clause.replace(/^ AND /, ""));
        params.push(...shelf.params);
      }
      if (typeof args?.cohortId === "string" && args.cohortId) {
        if (workspaceIsNamed(ctx) && args.cohortId !== cohortOf(ctx.env as { COHORT?: string })) {
          throw new ToolError("That cohort is outside the named workspace.");
        }
        if (ctx.actorBatches && !ctx.actorBatches.includes(args.cohortId)) throw new ToolError("That cohort is outside your batches.");
        where.push("co.cohort_id = ?"); params.push(args.cohortId);
      }
      if (typeof args?.semesterId === "string" && args.semesterId) {
        // Inside a named semester the selector may only restate it.
        if (namedWorkspaceSemester(ctx) && args.semesterId !== namedWorkspaceSemester(ctx)) {
          throw new ToolError("That semester is outside the named workspace.");
        }
        if (args.semesterId === "batch") where.push("co.semester_id IS NULL");
        else { where.push("co.semester_id = ?"); params.push(args.semesterId); }
      }
      if (status) {
        where.push("co.status = ?");
        params.push(status);
      }
      if (contentTypeFilter) {
        where.push("co.content_type = ?");
        params.push(contentTypeFilter);
      }
      if (languageFilter) {
        where.push("co.language = ?");
        params.push(languageFilter);
      }

      if (like) {
        where.push("co.title LIKE ? ESCAPE '\\'");
        params.push(like);
      }
      const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
      // Page and total in one statement (was two parallel reads).
      const { rows, total } = await readMcpContentPage(ctx.env.DB, { whereSql, params, limit, offset });
      return { items: rows, total, page, limit };
    },
  },
  {
    name: "get_content_object",
    description: "Fetch one managed content object by id — metadata plus its body (draft, pending or published copy). Your own packs and any published pack are readable; another author's draft or pending pack is refused. For a JSON body prefer jsonPointer: one slice, always valid JSON, a fraction of the tokens. maxChars truncates instead (20000 default, 0 = full) and a truncated JSON body cannot be parsed.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Content object id"),
        maxChars: { type: "number", description: "Cap the returned body at this many chars (default 20000; 0 = full)" },
        jsonPointer: str('Read only this slice of a JSON body (RFC 6901), e.g. "/questions/3" or "/meta/updatedAt". Returns { value, valueChars, bodyChars, updatedAt } instead of the body — updatedAt is what patch_draft_body wants as expectedUpdatedAt'),
      },
      required: ["id"],
    },
    async run(ctx, args) {
      const { pointer, maxChars } = parseBodySelectors(args);
      if (pointer) return readAccessiblePackPointer(ctx, args?.id, pointer);
      return readAccessiblePack(ctx, args?.id, maxChars);
    },
  },
  {
    name: "bulk_get_content_objects",
    description: "Fetch up to 50 managed content objects by id in one call (same read access as get_content_object: your own packs and any published one). Unknown or unauthorized ids fail inline without aborting the rest. Bodies capped at 20000 chars (truncated:true); maxChars:0 for full. Pass jsonPointer to get one slice per object instead of every body — the cheap way to sweep 50 packs for one field.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", description: "Content object ids. Max 50 per call.", items: { type: "string" } },
        maxChars: { type: "number", description: "Cap each returned body (default 20000; 0 = full)" },
        jsonPointer: str('Read only this slice of each JSON body (RFC 6901), e.g. "/meta/updatedAt"'),
      },
      required: ["ids"],
    },
    async run(ctx, args) {
      const ids: unknown[] = Array.isArray(args?.ids) ? args.ids : [];
      if (!ids.length || ids.length > 50) throw new ToolError("ids must be an array of 1-50 content object ids");
      // The selectors are the call's, not each item's: refuse them whole
      // before any body is read, not once per id inside the results.
      const { pointer, maxChars } = parseBodySelectors(args);
      const results = [];
      for (const id of ids) {
        results.push(await batchItem(id, () => (pointer ? readAccessiblePackPointer(ctx, id, pointer) : readAccessiblePack(ctx, id, maxChars))));
      }
      const succeeded = results.filter((r: any) => !(r as any).error).length;
      return { total: results.length, succeeded, failed: results.length - succeeded, results };
    },
  },
  {
    name: "stage_upload",
    description: "Stage one file and get its upload id back, for use as a pack body or an asset later. Use it when the file is too big or too awkward to paste inline: upload once, then quote the id in create_content_pack / update_draft_body / import_content_packs / upload_asset. Clients with shell access can skip this and POST the file straight to /v1/mcp/upload instead.",
    inputSchema: {
      type: "object",
      properties: {
        filename: str('File name, e.g. "cardio-pack.json" — the extension decides the content type'),
        dataUri: str("data:<mime>;base64,<...> payload for binary files"),
        text: str("Plain-text alternative for textual files (JSON, markdown)"),
      },
      required: ["filename"],
    },
    async run(ctx, args) {
      requireEnv(ctx);
      // String(args.filename) read ["pack.json"] as the real name, and
      // a present-but-unusable payload beside a usable one was dropped
      // silently — dataUri:42 with text staged the text, both payloads
      // staged the dataUri. Present means usable, and the two payload
      // spellings are alternatives, not a precedence order.
      if (typeof args?.filename !== "string" || !args.filename.trim()) {
        throw new ToolError("filename must be a non-empty string");
      }
      const filename = args.filename.trim();
      if (args?.dataUri !== undefined && (typeof args.dataUri !== "string" || !args.dataUri)) {
        throw new ToolError("dataUri must be a non-empty string");
      }
      if (args?.text !== undefined && typeof args.text !== "string") {
        throw new ToolError("text must be a string");
      }
      if ((args?.dataUri !== undefined) === (args?.text !== undefined)) {
        throw new ToolError("Provide exactly one of dataUri or text");
      }
      const bytes = args.dataUri !== undefined
        ? decodeDataUri(args.dataUri).bytes
        : new TextEncoder().encode(args.text);
      try {
        const staged = await stageUpload(ctxUploadStore(ctx), ctx.userId, { filename, bytes });
        await ctx.audit("mcp_stage_upload", null, { filename: staged.filename, size: staged.size, via: "mcp" });
        return { ok: true, ...staged, ...imageFacts(bytes), note: "Quote this uploadId wherever a body or asset is accepted — the file bytes never have to travel through the conversation. It expires 7 days after upload." };
      } catch (e: any) {
        throw new ToolError(String(e?.message ?? e));
      }
    },
  },
  {
    name: "list_uploads",
    description: "List the files this token has staged (upload ids you can quote in the body-taking tools). Staged files live outside every published keyspace, are never served to students, and expire 7 days after upload.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      requireEnv(ctx);
      const uploads = await listUploads(ctxUploadStore(ctx), ctx.userId);
      return { count: uploads.length, uploads };
    },
  },
  {
    name: "delete_upload",
    description: "Delete one staged upload (and its file). IRREVERSIBLE — requires human approval (call once to park the request, a human approves in Settings → AI Agents, then re-call with approvalId). Staged files are scratch space — delete them once the pack they fed is written.",
    inputSchema: {
      type: "object",
      properties: {
        uploadId: str("Upload id returned by stage_upload or POST /v1/mcp/upload"),
        confirm: { type: "boolean", description: "Legacy agent-only flag; authorizes nothing — human approval is required" },
        continueToken: str("Legacy agent-only token; authorizes nothing — human approval is required"),
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["uploadId"],
    },
    async run(ctx, args) {
      requireEnv(ctx);
      // String(args.uploadId) read [id] as the real staged upload and
      // minted its confirm token; a padded id trim-matched the same
      // target. The id is exact or it refuses, before any token.
      if (typeof args?.uploadId !== "string" || !args.uploadId || args.uploadId.trim() !== args.uploadId) {
        throw new ToolError("uploadId must be a non-empty string");
      }
      const uploadId = args.uploadId;
      // Name the file, not just its id: an id-only summary asked the
      // human to approve deleting bytes they could not identify.
      const staged = ctx.humanApprovalPregranted ? null
        : await readUpload(ctxUploadStore(ctx), ctx.userId, uploadId).catch(() => null);
      await requireConfirmation(ctx, "delete_upload", uploadId, args,
        staged
          ? `Delete staged upload "${staged.filename}" (${staged.bytes.length} bytes, ${staged.contentType}, id ${uploadId}).`
          : `Delete staged upload ${uploadId} (no staged file found under that id — the delete will refuse).`,
        undefined,
        { binding: approvalFingerprint("staged-upload", staged
          ? { filename: staged.filename, size: staged.bytes.length, body: await sha1Hex(bytesToDataUri(staged.bytes, staged.contentType)) }
          : null) });
      const removed = await deleteUpload(ctxUploadStore(ctx), ctx.userId, uploadId);
      if (!removed) throw new ToolError(`No staged upload '${uploadId}' for this token`);
      await ctx.audit("mcp_delete_upload", null, { uploadId, via: "mcp" });
      return { ok: true, uploadId };
    },
  },
  {
    name: "create_content_draft",
    description: "Create a new draft content object. (Prefer create_content_pack for new packs with assets).",
    inputSchema: {
      type: "object",
      properties: {
        contentType: { type: "string", enum: [...CONTENT_TYPES], description: "Engine type of the pack" },
        title: str("Display title (folder-name convention)"),
        language: str('"en" or "ar"'),
        content: str("Optional initial JSON/markdown body"),
        contentUploadId: str("Staged upload id to use as the body instead of inline content (POST /v1/mcp/upload, or the stage_upload tool)"),
        targetPath: str('Optional subfolder path inside the category (e.g. "cardiology/acute-coronary")'),
        semesterId: str("Semester inside the active cohort (default: the active semester, else batch-wide)"),
      },
      required: ["contentType"],
    },
    async run(ctx, args) {
      requireEnv(ctx);
      const contentType = checkType(args?.contentType);
      const objectId = ctx.uuid();
      const r2Base = `content/${contentType}/${objectId}`;
      if (args?.title !== undefined && args?.title !== null && (typeof args.title !== "string" || args.title.trim().length > 200)) {
        throw new ToolError("title must be a string of at most 200 characters");
      }
      const title = typeof args?.title === "string" ? args.title.trim() || null : null;
      // A body that is present but is not text (an object, a number) is a
      // mistake, not an absent body — writing a title-only stub would drop
      // the caller's content without a word.
      if (args?.content != null && typeof args.content !== "string") {
        throw new ToolError("content must be a string (or use contentUploadId for a staged file)");
      }
      const hasBody = typeof args?.content === "string" && args.content.length > 0;
      const hasUpload = typeof args?.contentUploadId === "string" && args.contentUploadId.trim().length > 0;
      // An over-long inline body used to fall back to a stub title document
      // silently — the pack landed with none of the caller's content and no
      // error. A body that is present but unusable is an error now.
      const initial = hasBody || hasUpload
        ? await resolveBodyText(ctx, args?.content, args?.contentUploadId)
        : JSON.stringify({ title: title || "Untitled" }, null, 2);
      const targetPath = sanitizeTargetPath(args?.targetPath);
      const language = parseContentLanguage(args?.language);
      if (language === null) throw new ToolError('language must be "en" or "ar"');
      // One authority for the row and the bytes (see authoringCohort).
      const cohort = authoringCohort(ctx, "Creating content");
      const semesterId = await resolveSemester(ctx, cohort, args?.semesterId);
      await ctx.r2Put(ctx.draftKey(r2Base), initial);
      try {
        await ctx.env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, target_path, created_by, created_at, updated_at, cohort_id, semester_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)")
          .bind(objectId, r2Base, contentType, title, language, targetPath, ctx.userId, now(), now(), cohort, semesterId)
          .run();
      } catch {
        await ctx.env.DB.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)")
          .bind(objectId, r2Base, contentType, title, language, ctx.userId, now(), now(), cohort)
          .run();
      }
      await ctx.audit("mcp_create_content", objectId, { title, contentType, targetPath, via: "mcp" });
      return { id: objectId, r2KeyBase: r2Base, status: "draft", cohortId: cohort, semesterId, targetPath: targetPath ?? undefined };
    },
  },
  {
    name: "update_draft_body",
    description: "Replace the draft body of a content object (JSON or markdown/html). Max 2 MB. Pass the updated_at you loaded the object with as expectedUpdatedAt so a save based on a stale read is refused instead of silently reverting newer work.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Content object id"),
        body: str("Full replacement body"),
        bodyUploadId: str("Staged upload id to use as the body instead of inline text (POST /v1/mcp/upload, or the stage_upload tool)"),
        expectedUpdatedAt: { type: "number", description: "updated_at from your get_content_object read — the write lands only if the pack is unchanged since" },
      },
      required: ["id"],
    },
    async run(ctx, args) {
      const body = await resolveBodyText(ctx, args?.body, args?.bodyUploadId);
      return applyDraftBody(ctx, args?.id, body, args?.expectedUpdatedAt);
    },
  },
  {
    name: "bulk_update_draft_bodies",
    description: "Replace the draft bodies of up to 20 content objects in one call (same ownership rules and 2 MB cap per item as update_draft_body). One bad item fails inline without aborting the rest.",
    inputSchema: {
      type: "object",
      properties: {
        updates: {
          type: "array",
          description: "Items to update: { id, body | bodyUploadId }. Max 20 per call.",
          items: {
            type: "object",
            properties: {
              id: str("Content object id"),
              body: str("Full replacement body"),
              bodyUploadId: str("Staged upload id to use as the body instead of inline text"),
              expectedUpdatedAt: { type: "number", description: "updated_at from your read of this object — stale-based writes are refused per item" },
            },
            required: ["id"],
          },
        },
      },
      required: ["updates"],
    },
    async run(ctx, args) {
      const updates: unknown[] = Array.isArray(args?.updates) ? args.updates : [];
      if (!updates.length || updates.length > 20) throw new ToolError("updates must be an array of 1-20 { id, body } items");
      const results = [];
      for (const u of updates) {
        results.push(await batchItem((u as any)?.id, async () => {
          const body = await resolveBodyText(ctx, (u as any)?.body, (u as any)?.bodyUploadId);
          return applyDraftBody(ctx, (u as any)?.id, body, (u as any)?.expectedUpdatedAt);
        }));
      }
      const succeeded = results.filter((r: any) => r.ok !== false).length;
      return { total: results.length, succeeded, failed: results.length - succeeded, results };
    },
  },
  {
    name: "patch_draft_body",
    description:
      "Surgical edit of a DRAFT body: JSON-pointer set/remove (or unique find/replace) instead of re-uploading the whole body — the cheap way to fix one question in a large pack. Read the slice with get_content_object(jsonPointer) first; only the edited field changes, and the body's own indentation is preserved. expectedUpdatedAt is REQUIRED (the updated_at you read): a stale one is refused rather than applied over newer work. dryRun previews. Draft only — nothing goes live until submit_for_review / publish_content.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Content object id"),
        ops: {
          type: "array",
          description:
            'Edits in order. JSON-pointer ops on a JSON body: { "op": "set", "pointer": "/questions/2/explanation", "value": <any JSON> } (value; "-" appends to an array) or { "op": "remove", "pointer": "/questions/2/images/0" }. Text op on any body: { "op": "replace", "find": "unique text", "replace": "new text", "all": false }. A call is all-pointer or all-replace (mix rejected); ≤50 ops.',
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["set", "remove", "replace"] },
              pointer: { type: "string" },
              value: { description: "Any JSON value (set op only)" },
              find: { type: "string" },
              replace: { type: "string" },
              all: { type: "boolean", description: "Replace every occurrence (default false = find must be unique)" },
            },
            required: ["op"],
          },
        },
        expectedUpdatedAt: { type: "number", description: "Required: the updated_at from your get_content_object read. The write lands only if the pack is unchanged since" },
        dryRun: { type: "boolean", description: "Report the resulting body size and sha without writing (default false)" },
      },
      required: ["id", "ops", "expectedUpdatedAt"],
    },
    async run(ctx, args) {
      const ops: unknown[] = Array.isArray(args?.ops) ? args.ops : [];
      if (!ops.length || ops.length > 50) throw new ToolError("ops must be an array of 1-50 edits");
      if (parseExpectedUpdatedAt(args?.expectedUpdatedAt) === undefined) {
        throw new ToolError("expectedUpdatedAt is required — pass the updated_at from your read so a patch over someone else's newer edit is refused instead of applied");
      }
      // Shape-checked before the body read, so a malformed call costs nothing.
      const { pointerOps, replaceOps } = splitOps(ops);

      const obj = await loadOwnedObject(ctx, args?.id);
      const current = await ctx.r2Get(ctx.draftKey(obj.r2_key_base));
      if (current === null) throw new ToolError("This pack has no draft body yet — write the first one with update_draft_body");

      const { finalBody, details } = applyBodyOps(current, pointerOps, replaceOps, "The draft body is not valid JSON, so pointer ops cannot apply to it — use replace ops instead");
      if (finalBody === current) throw new ToolError("No op changed the draft — every edit was a no-op");
      if (finalBody.length > MAX_DRAFT_BODY_BYTES) throw new ToolError(`Patched draft exceeds the ${MAX_DRAFT_BODY_BYTES / 1_000_000} MB cap`);

      const bodySha1 = await sha1Hex(finalBody);
      const sizes = { beforeChars: current.length, afterChars: finalBody.length, deltaChars: finalBody.length - current.length };
      // dryRun: "true" is a preview request, not a write.
      const dryRun = parseBooleanFlag(args?.dryRun, false);
      if (dryRun === null) throw new ToolError("dryRun must be a boolean");
      if (dryRun) {
        return { ok: true, dryRun: true, id: obj.id, applied: details, ...sizes, bodySha1, note: "Nothing was written — re-call with dryRun off to apply." };
      }
      // The write path is applyDraftBody: the same guard, 2 MB cap, title
      // derivation and audit entry update_draft_body uses, so a patch cannot
      // take a shortcut the whole-body tool refuses.
      const written = await applyDraftBody(ctx, obj.id, finalBody, args.expectedUpdatedAt);
      return {
        ok: true,
        id: written.id,
        title: written.title,
        updatedAt: written.updatedAt,
        // True when this edit landed on a submission under review — the review
        // candidate moved with it, so the reviewer still sees this body.
        duringReview: written.duringReview,
        applied: details,
        ...sizes,
        bodySha1,
        note: "Draft only — nothing is live until you submit_for_review or publish_content.",
      };
    },
  },
  // ─── Offline round-trip: bundle export + validated re-import ──────────────
  // Export carries the editable draft body plus the updatedAt token, so a
  // re-upload through import_content_packs can refuse stale overwrites.
  // Assets stay in storage — only bodies travel; re-import never touches
  // published slots (publishing stays an explicit separate step).
  //
  // download_folder fetches a whole file tree (subject, lecture set, image
  // folder) as data URIs — the file-level twin of the pack-level bundle
  // export above. Bounded and skip-counted like everything else here.
  {
    name: "download_folder",
    description: "Download a whole content-files/ folder (content-staging/ too, admin scope only — it is the pre-publish tree) as file entries with base64 data: { key, contentType, size, dataUri }. Bounded (200 files / 15 MB per call); excess and unreadable files are reported as skipped, never silently dropped. Pair with upload_asset or import_content_packs to put edited trees back.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: str("R2 folder prefix, e.g. content-files/qbank/Family/Per Lecture"),
      },
      required: ["prefix"],
    },
    async run(ctx, args) {
      // Raw keyspace, bulk edition: the same cohort boundary the single-file
      // readers enforce. Without it a cohort-bound token naming another
      // batch in the path downloaded that batch's whole published tree —
      // paid packs included — 200 files at a time.
      authoringCohort(ctx, "download_folder", { read: true });
      const raw = typeof args?.prefix === "string" ? args.prefix.trim().replace(/^\/+|\/+$/g, "") : "";
      if (!/^(content-files|content-staging|content-manifests)(\/|$)/.test(raw)) {
        throw new ToolError("prefix must start with content-files/, content-staging/, or content-manifests/");
      }
      if (raw.includes("..") || raw.length > 500) throw new ToolError("Invalid folder prefix");
      // content-staging/ is the pre-publish tree: the HTTP routes that read
      // it (r2-keys, r2-content, the pipeline dry run) are admin-only, and
      // this tool was the one door a content_admin could walk through to
      // download another author's not-yet-published files wholesale.
      if (raw === "content-staging" || raw.startsWith("content-staging/")) {
        requireAdmin(ctx, "download_folder (content-staging)");
      }
      const files: { key: string; contentType: string; size: number; dataUri: string }[] = [];
      const skipped: { key: string; error: string }[] = [];
      let bytes = 0;
      let truncated = false;
      let cursor: string | undefined;
      let pages = 0;
      const reserve = opReserve(ctx.ledger.cap);
      outer: for (;;) {
        let listed;
        try {
          listed = await ctx.r2List(raw + "/", 200, cursor);
        } catch (e: any) {
          throw new ToolError(`Folder listing failed: ${String(e?.message ?? e)}`);
        }
        for (const key of listed.keys || []) {
          if (key.endsWith("/")) continue;
          if (files.length + skipped.length >= FOLDER_EXPORT_MAX_FILES) { truncated = true; break outer; }
          if (ctx.ledger.used + 2 >= ctx.ledger.cap - reserve) { truncated = true; break outer; }
          try {
            const data = await ctx.r2GetBinary(key);
            ctx.ledger.used += 1;
            if (!data || !data.length) throw new Error("empty file");
            if (data.length > ROUNDTRIP_ASSET_FILE_BYTES || bytes + data.length > FOLDER_EXPORT_TOTAL_BYTES) {
              throw new Error(`over the size budget (${data.length} bytes)`);
            }
            bytes += data.length;
            files.push({ key, contentType: extContentType(key, "application/octet-stream"), size: data.length, dataUri: bytesToDataUri(data, extContentType(key, "application/octet-stream")) });
          } catch (e: any) {
            skipped.push({ key, error: String(e?.message ?? e) });
          }
        }
        if (!listed.truncated) break;
        cursor = listed.cursor;
        if (++pages >= 5) { truncated = true; break; }
      }
      return { prefix: raw + "/", fileCount: files.length, totalBytes: bytes, files, truncated, ...(skipped.length ? { skipped } : {}) };
    },
  },
  {
    name: "export_content_packs",
    description: "Export up to 10 packs as an offline-editable bundle (id, type, title, language, target path, published key, updatedAt token, draft body). Pass includeImages to bundle each pack's images/ (and media/ for video) as data URIs too. Edit bodies locally, then re-upload with import_content_packs.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", description: "Content object ids. Max 10 per call.", items: { type: "string" } },
        includeImages: { type: "boolean", description: "Bundle draft image/media files as data URIs (bounded; skipped files are reported, never silently dropped)" },
      },
      required: ["ids"],
    },
    async run(ctx, args) {
      const ids: unknown[] = Array.isArray(args?.ids) ? args.ids : [];
      if (!ids.length || ids.length > 10) throw new ToolError("ids must be an array of 1-10 content object ids");
      const wantImages = parseBooleanFlag(args?.includeImages, false);
      if (wantImages === null) throw new ToolError("includeImages must be a boolean");
      const packs: unknown[] = [];
      const failed: { id: unknown; error: string }[] = [];
      let bytes = 0;
      let assetsSkipped = 0;
      for (const id of ids) {
        try {
          if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new ToolError("Valid object id required");
          const obj = await loadAccessibleObject(ctx, id);
          // Export is the offline-edit bundle of the DRAFT for its owner;
          // another author exporting a published pack gets the published
          // body — the draft behind it is not theirs to take home.
          const ownSlots = canSeeUnpublishedSlots(ctx, obj);
          const body = (await ctx.r2Get(ownSlots ? ctx.draftKey(obj.r2_key_base) : ctx.publishedKey(obj.r2_key_base))) ?? null;
          if (!body) throw new ToolError("Draft is empty — nothing to export");
          bytes += body.length;
          if (bytes > 8_000_000) throw new ToolError("Bundle budget exceeded (8 MB) — export the remaining ids in another call");
          const entry: Record<string, unknown> = {
            id: obj.id, contentType: obj.content_type, title: obj.title, language: obj.language,
            targetPath: obj.target_path ?? null, publishedKey: obj.published_r2_key ?? null,
            status: obj.status, updatedAt: obj.updated_at, body,
          };
          if (wantImages && ownSlots) {
            const { assets, skipped } = await exportPackAssets(ctx, obj);
            assetsSkipped += skipped;
            if (assets.length) entry.assets = assets;
          }
          packs.push(entry);
        } catch (e: any) {
          failed.push({ id: typeof id === "string" ? id : undefined, error: e instanceof ToolError ? e.message : String(e?.message ?? e) });
        }
      }
      return {
        format: "osler-content-bundle", version: 1, exportedAt: now(), packs,
        ...(failed.length ? { failed } : {}),
        ...(assetsSkipped ? { assetsSkipped, assetsNote: `${assetsSkipped} image/media files skipped over the size budget — re-run with fewer packs to include them` } : {}),
      };
    },
  },
  {
    name: "import_content_packs",
    description: "Re-upload an export bundle (max 10 packs): updates packs matched by id (preferred) or publishedKey, creates the rest. Validates before writing (validateFirst, default true); a stale expectedUpdatedAt refuses per item instead of reverting. Drafts only — publishing stays explicit. Pass dryRun to preview match + validation without writing.",
    inputSchema: {
      type: "object",
      properties: {
        packs: {
          type: "array",
          description: "Bundle entries: { id?, publishedKey?, targetPath?, contentType?, title?, language?, body | bodyUploadId, expectedUpdatedAt? }. Max 10 per call.",
          items: {
            type: "object",
            properties: {
              id: str("Content object id to update (preferred match)"),
              publishedKey: str("Student-facing key to match when id is absent, e.g. content-files/qbank/x/questions.json"),
              targetPath: str("Target path for newly created packs"),
              contentType: { type: "string", enum: [...CONTENT_TYPES], description: "Required for newly created packs" },
              title: str("Required for newly created packs"),
              language: str('"en" or "ar"'),
              body: str("Full replacement body (max 2 MB)"),
              bodyUploadId: str("Staged upload id to use as the body instead of inline text"),
              expectedUpdatedAt: { type: "number", description: "updatedAt from the export — stale-based writes are refused" },
              assets: {
                type: "array",
                description: "Pack images/media as { path, dataUri } | { path, text } | { path, uploadId } (staged file); written into the draft, max 50 per pack",
                items: {
                  type: "object",
                  properties: { path: str("Relative path, e.g. images/fig-1.png"), dataUri: str("data:<mime>;base64 payload"), text: str("Plain-text alternative"), uploadId: str("Staged upload id holding the file bytes") },
                  required: ["path"],
                },
              },
            },
          },
        },
        validateFirst: { type: "boolean", description: "Validate each body before writing (default true; library packs skip schema validation)" },
        dryRun: { type: "boolean", description: "Resolve + validate only, write nothing" },
      },
      required: ["packs"],
    },
    async run(ctx, args) {
      const packs: unknown[] = Array.isArray(args?.packs) ? args.packs : [];
      if (!packs.length || packs.length > 10) throw new ToolError("packs must be an array of 1-10 bundle entries");
      // A preview spelled "true" must not write, and "false" must
      // not validate: present-but-not-boolean refuses before any pack.
      const validateFirst = parseBooleanFlag(args?.validateFirst, true);
      const dryRun = parseBooleanFlag(args?.dryRun, false);
      if (validateFirst === null || dryRun === null) {
        throw new ToolError("validateFirst and dryRun must be booleans");
      }
      const results = [];
      for (const p of packs) {
        results.push(await batchItem((p as any)?.id ?? (p as any)?.publishedKey, () => importOnePack(ctx, (p ?? {}) as any, validateFirst, dryRun)));
      }
      const succeeded = results.filter((r: any) => r.ok !== false).length;
      return { total: results.length, succeeded, failed: results.length - succeeded, ...(dryRun ? { dryRun: true } : {}), results };
    },
  },
  {
    name: "upload_asset",
    description: "Upload one asset file (image, audio, diagram) into a content pack. Send binary data as a base64 data URI, or point at a staged upload.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Content object id"),
        path: str('Relative path inside the pack, e.g. "diagram.png" or "images/fig-1.png"'),
        dataUri: str("data:<mime>;base64,<...> payload for binary assets"),
        uploadId: str("Staged upload id holding the file bytes (instead of dataUri)"),
        text: str("Plain-text alternative for textual assets"),
      },
      required: ["id", "path"],
    },
    async run(ctx, args) {
      const bucket = requireEnv(ctx);
      const obj = await loadOwnedObject(ctx, args?.id);
      const rel = safeRelPath(args?.path);
      const key = `${obj.r2_key_base}/${rel}`;
      const resolved = await resolveAssetPayload(ctx, args);
      await bucket.put(key, resolved.payload as any, { httpMetadata: { contentType: resolved.contentType } });
      await ctx.env.DB.prepare("UPDATE content_objects SET updated_at = ? WHERE id = ?").bind(now(), obj.id).run();
      await ctx.audit("mcp_upload_asset", obj.id, { key, via: "mcp" });
      return { ok: true, key, relPath: rel, ...(typeof resolved.payload === "string" ? {} : imageFacts(resolved.payload)) };
    },
  },
  {
    name: "delete_asset",
    description: "Delete an asset file from a content pack's storage.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Content object id"),
        path: str('Relative asset path inside the pack (e.g. "images/fig-1.png")'),
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["id", "path"],
    },
    async run(ctx, args) {
      const obj = await loadOwnedObject(ctx, args?.id);
      const rel = safeRelPath(args?.path, false);
      const key = `${obj.r2_key_base}/${rel}`;
      const assetState = await objectApprovalState(ctx, obj);
      const assetBody = ctx.humanApprovalPregranted ? null : await ctx.r2Get(key).catch(() => null);
      await requireHumanApproval(ctx, "delete_asset", args, `Delete asset ${key} from content object "${obj.title ?? obj.id}" (${obj.content_type}, status: ${obj.status})${assetBody ? ` — ${assetBody.length} chars, starts: ${approvalExcerpt(assetBody, 160)}` : " (no stored bytes at that key)"}.`, objectSlice(obj),
        { binding: approvalFingerprint("delete-asset", { object: assetState.binding, key, body: assetBody == null ? null : await sha1Hex(assetBody) }) });
      await ctx.r2Delete(key);
      await ctx.env.DB.prepare("UPDATE content_objects SET updated_at = ? WHERE id = ?").bind(now(), obj.id).run();
      await ctx.audit("mcp_delete_asset", obj.id, { key, via: "mcp" });
      return { ok: true, deletedKey: key };
    },
  },
  {
    name: "validate_content",
    description: "Run schema validation over a JSON body. Supports all 8 engine types (quiz, bank, written, mixed, flashcard, osce, library, video).",
    inputSchema: {
      type: "object",
      properties: {
        contentType: { type: "string", enum: [...CONTENT_TYPES], description: "Required when no id is given" },
        id: str("Validate stored draft of this object"),
        body: str("Inline JSON body to validate"),
        bodyUploadId: str("Staged upload id to validate instead of inline text"),
      },
    },
    async run(ctx, args) {
      let contentType: string;
      let body: string | null;
      if (args?.id) {
        const obj = await loadAccessibleObject(ctx, args.id);
        contentType = obj.content_type;
        body = (await ctx.r2Get(canSeeUnpublishedSlots(ctx, obj) ? ctx.draftKey(obj.r2_key_base) : ctx.publishedKey(obj.r2_key_base))) ?? "";
      } else {
        contentType = checkType(args?.contentType);
        const hasBody = typeof args?.body === "string" && args.body.length > 0;
        const hasUpload = typeof args?.bodyUploadId === "string" && args.bodyUploadId.trim().length > 0;
        if (!hasBody && !hasUpload) throw new ToolError("Provide id, body, or bodyUploadId");
        body = await resolveBodyText(ctx, args?.body, args?.bodyUploadId);
      }
      if (contentType === "library") return { errors: [], valid: true };
      let parsed: unknown;
      try {
        parsed = JSON.parse(body!);
      } catch (e: any) {
        return { errors: [`Invalid JSON: ${e.message}`], valid: false };
      }
      const errors = ctx.validateContent(contentType, parsed);
      return { errors, valid: errors.length === 0 };
    },
  },
  {
    name: "bulk_validate",
    description: "Validate up to 20 stored drafts by id in one call, with per-pack content counts (questions/cards/stations/…) so agents can QA-sweep an upload batch without fetching full bodies. Unknown ids fail inline without aborting the rest.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", description: "Content object ids. Max 20 per call.", items: { type: "string" } },
      },
      required: ["ids"],
    },
    async run(ctx, args) {
      const ids: unknown[] = Array.isArray(args?.ids) ? args.ids : [];
      if (!ids.length || ids.length > 20) throw new ToolError("ids must be an array of 1-20 content object ids");
      const results = [];
      for (const id of ids) {
        results.push(await batchItem(id, () => validateStoredPack(ctx, id)));
      }
      const rows = results as any[];
      const valid = rows.filter((r) => r.ok !== false && r.valid).length;
      return { total: rows.length, valid, invalid: rows.length - valid, results };
    },
  },
  {
    name: "parse_pdf",
    description:
      "Extract text from a PDF you supply inline (base64 or data URI), page by page. Use it to read exam papers, lecture notes or question lists before authoring. For structured import of MCQs or written questions prefer parse_qbank_pdf / parse_written_pdf.",
    inputSchema: {
      type: "object",
      properties: {
        pdfDataUri: str("The PDF as a data URI (data:application/pdf;base64,…) or raw base64. Max 20 MB."),
        maxPages: { type: "number", description: "Optional page cap (default 120)" },
      },
      required: ["pdfDataUri"],
    },
    async run(_ctx, args) {
      const maxPages = parseWindowArg("maxPages", args?.maxPages, 1, 400, 120);
      const bytes = decodePdfInput(parsePdfDataUriArg(args?.pdfDataUri));
      const result = await extractPdfPages(bytes, maxPages);
      const likelyScanned = result.pages.every((p) => !p.trim());
      return {
        pageCount: result.pageCount,
        truncated: result.truncated,
        likelyScanned,
        ...(likelyScanned
          ? { note: "No text layer detected — the PDF is probably scanned images. OCR is not available; transcribe the content yourself from the source." }
          : {}),
        pages: result.pages.map((text, i) => ({ page: i + 1, text })),
      };
    },
  },
  {
    name: "parse_qbank_pdf",
    description:
      "Parse an exam-style PDF (base64/data URI) into a draft Osler QBank pack. Detects numbered questions, A–E options, answer keys (inline 'Answer: B' lines or a trailing key table) and explanations. Transcription is VERBATIM — stems, options, and keys are copied exactly as printed, never paraphrased or reordered; 'correct' comes from the source key only, never inference. Returns a draft { questions: [...] } plus warnings — resolve every flagged/missing answer against the source, apply 20-question Block chapters when the pack holds more than 20 questions (house standard §5), then validate with contentType 'quiz' and upload via create_content_pack.",
    inputSchema: {
      type: "object",
      properties: {
        pdfDataUri: str("The PDF as a data URI (data:application/pdf;base64,…) or raw base64. Max 20 MB."),
        maxPages: { type: "number", description: "Optional page cap (default 120)" },
      },
      required: ["pdfDataUri"],
    },
    async run(_ctx, args) {
      const maxPages = parseWindowArg("maxPages", args?.maxPages, 1, 400, 120);
      const bytes = decodePdfInput(parsePdfDataUriArg(args?.pdfDataUri));
      const result = await extractPdfPages(bytes, maxPages);
      const parsed = parseMcqText(result.pages);
      return {
        pageCount: result.pageCount,
        truncated: result.truncated,
        detected: parsed.stats,
        warnings: parsed.warnings,
        draft: { questions: parsed.questions },
        nextSteps:
          "Questions missing 'correct' (see warnings) must be resolved against the source before upload — never guess. Verify stems/options VERBATIM against the source (no paraphrase, no reordering), add difficulty and tags, apply 20-question Block chapters when the pack holds more than 20 questions (house standard §5; 20 or fewer stay chapter-free), then call validate_content (contentType 'quiz') and upload with create_content_pack.",
      };
    },
  },
  {
    name: "parse_written_pdf",
    description:
      "Parse a written-exam PDF (base64/data URI) into a draft Osler Written pack. Detects numbered prompts, marks annotations like '(10 marks)', model-answer sections and marking schemes. Transcription is VERBATIM — prompts and model answers are copied exactly as printed, never paraphrased. Returns a draft { prompts: [...] } plus warnings — review flagged items, apply 20-question Block chapters when the pack holds more than 20 prompts (house standard §5), then validate with contentType 'written' and upload via create_content_pack.",
    inputSchema: {
      type: "object",
      properties: {
        pdfDataUri: str("The PDF as a data URI (data:application/pdf;base64,…) or raw base64. Max 20 MB."),
        maxPages: { type: "number", description: "Optional page cap (default 120)" },
      },
      required: ["pdfDataUri"],
    },
    async run(_ctx, args) {
      const maxPages = parseWindowArg("maxPages", args?.maxPages, 1, 400, 120);
      const bytes = decodePdfInput(parsePdfDataUriArg(args?.pdfDataUri));
      const result = await extractPdfPages(bytes, maxPages);
      const parsed = parseWrittenText(result.pages);
      return {
        pageCount: result.pageCount,
        truncated: result.truncated,
        detected: parsed.stats,
        warnings: parsed.warnings,
        draft: { prompts: parsed.prompts },
        nextSteps:
          "Default rubrics (single criterion) should be replaced with graded marking schemes where possible. Verify prompts VERBATIM against the source (no paraphrase), apply 20-question Block chapters when the pack holds more than 20 prompts (house standard §5; 20 or fewer stay chapter-free), then call validate_content (contentType 'written') and upload with create_content_pack.",
      };
    },
  },
  {
    name: "submit_for_review",
    description: "Submit a draft for admin review: snapshots draft to pending candidate queue.",
    inputSchema: { type: "object", properties: { id: str("Content object id") }, required: ["id"] },
    async run(ctx, args) {
      return submitPackForReview(ctx, args?.id);
    },
  },
  {
    name: "bulk_submit_for_review",
    description: "Submit up to 20 owned drafts for admin review in one call (same ownership and published guards as submit_for_review). One bad item fails inline without aborting the rest.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", description: "Content object ids. Max 20 per call.", items: { type: "string" } },
      },
      required: ["ids"],
    },
    async run(ctx, args) {
      const ids: unknown[] = Array.isArray(args?.ids) ? args.ids : [];
      if (!ids.length || ids.length > 20) throw new ToolError("ids must be an array of 1-20 content object ids");
      const results = [];
      for (const id of ids) {
        results.push(await batchItem(id, () => submitPackForReview(ctx, id)));
      }
      const succeeded = results.filter((r: any) => r.ok !== false).length;
      return { total: results.length, succeeded, failed: results.length - succeeded, results };
    },
  },
  {
    name: "bulk_set_titles",
    description: "Rename up to 20 owned packs in one call (metadata-only title update, any status). One bad item fails inline without aborting the rest.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Items to rename: { id, title }. Max 20 per call.",
          items: {
            type: "object",
            properties: { id: str("Content object id"), title: str("New display title (max 200 chars)") },
            required: ["id", "title"],
          },
        },
      },
      required: ["items"],
    },
    async run(ctx, args) {
      const items: unknown[] = Array.isArray(args?.items) ? args.items : [];
      if (!items.length || items.length > 20) throw new ToolError("items must be an array of 1-20 { id, title } entries");
      const results = [];
      for (const item of items) {
        results.push(await batchItem((item as any)?.id, () => setPackTitle(ctx, (item as any)?.id, (item as any)?.title)));
      }
      const succeeded = results.filter((r: any) => r.ok !== false).length;
      return { total: results.length, succeeded, failed: results.length - succeeded, results };
    },
  },
  {
    name: "bulk_set_target_paths",
    description: "Re-path up to 20 owned non-published packs in one call (reorganize where drafts will publish to). Published objects are refused inline — unpublish to draft first, then move. One bad item fails inline without aborting the rest.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Items to move: { id, targetPath }. Max 20 per call.",
          items: {
            type: "object",
            properties: { id: str("Content object id"), targetPath: str('New subfolder path, e.g. "cardiology/acute-coronary"') },
            required: ["id", "targetPath"],
          },
        },
      },
      required: ["items"],
    },
    async run(ctx, args) {
      const items: unknown[] = Array.isArray(args?.items) ? args.items : [];
      if (!items.length || items.length > 20) throw new ToolError("items must be an array of 1-20 { id, targetPath } entries");
      const results = [];
      for (const item of items) {
        results.push(await batchItem((item as any)?.id, () => setPackTargetPath(ctx, (item as any)?.id, (item as any)?.targetPath)));
      }
      const succeeded = results.filter((r: any) => r.ok !== false).length;
      return { total: results.length, succeeded, failed: results.length - succeeded, results };
    },
  },
  {
    name: "read_content_file",
    description:
      "Read a published student-facing file or manifest from R2. Returns the raw body plus bodySha1 — pass that SHA-1 as expectedCurrentBody when later hotfixing the file with update_published_content / patch_published_content so a concurrent edit can't be silently overwritten. For JSON, pass jsonPointer to return only that slice (huge token savings on big question files); bodySha1 still covers the whole file so the guard still works.",
    inputSchema: {
      type: "object",
      properties: {
        key: str('R2 key, e.g. "content-files/qbank/cardiology/ecg/questions.json"'),
        jsonPointer: str('Optional JSON-pointer slice to read instead of the full body, e.g. "/questions/3" or "/chapters"'),
      },
      required: ["key"],
    },
    async run(ctx, args) {
      // Raw keyspace, no row to check: the request cohort is the only
      // boundary, so prove the token belongs to it before reading bytes
      // the paid guard would hand any staff token.
      authoringCohort(ctx, "read_content_file", { read: true });
      const bucket = requireEnv(ctx);
      const key = typeof args?.key === "string" ? args.key.trim() : "";
      const allowed = key.startsWith("content-files/") || key.startsWith("content-manifests/");
      if (!allowed || key.includes("..") || key.includes("\\") || key.startsWith("/")) {
        throw new ToolError("Only content-files/ and content-manifests/ keys can be read");
      }
      const pointer = parseJsonPointerArg(args?.jsonPointer);
      const obj = await bucket.get(key);
      if (!obj) throw new ToolError("Key not found");
      const body = await obj.text();
      const bodySha1 = await sha1Hex(body);
      if (pointer) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          throw new ToolError("jsonPointer applies only to JSON files — this file is not valid JSON; omit the pointer for the raw body");
        }
        let value: unknown;
        try {
          value = pointerGet(parsed, pointer);
        } catch (e) {
          throw e instanceof ToolError ? e : new ToolError(String((e as Error)?.message ?? e));
        }
        return { key, jsonPointer: pointer, size: body.length, bodySha1, value };
      }
      return { key, contentType: obj.httpMetadata?.contentType ?? "application/octet-stream", size: body.length, bodySha1, body };
    },
  },
  {
    name: "list_content_files",
    description: "List student-facing content keys under content-files/ (optionally filtered by category prefix), or manifests by prefixing with content-manifests/.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: str('Key prefix, e.g. "qbank/" or "library/cardiology" (content-files/), or "content-manifests/" for manifests'),
        cursor: str("Pagination cursor"),
      },
    },
    async run(ctx, args) {
      authoringCohort(ctx, "list_content_files", { read: true });
      const bucket = requireEnv(ctx);
      const raw = typeof args?.prefix === "string" ? args.prefix.replace(/^\/+/, "") : "";
      if (raw.includes("..") || raw.includes("\\")) throw new ToolError("Invalid prefix");
      const fullPrefix = raw === "content-manifests" || raw.startsWith("content-manifests/") ? raw : `content-files/${raw}`;
      const listed = await bucket.list({ prefix: fullPrefix, limit: 1000, cursor: typeof args?.cursor === "string" && args.cursor ? args.cursor : undefined });
      return {
        items: (listed.objects ?? []).map((o) => ({ key: o.key, size: o.size })),
        cursor: listed.truncated ? listed.cursor : null,
      };
    },
  },
  {
    name: "create_content_pack",
    description: "One-call batch upload: creates draft, writes body, uploads all assets (data URIs or staged uploads), optionally validates, and optionally submits/publishes. publishImmediately is a publish: it parks for human approval outside the agent (call once for the approval id, a human approves in Settings → AI Agents, then re-call with approvalId) and creates nothing until approved — the same gate publish_content carries.",
    inputSchema: {
      type: "object",
      properties: {
        contentType: { type: "string", enum: [...CONTENT_TYPES], description: "Engine type of the pack" },
        title: str("Display title"),
        language: str('"en" or "ar"'),
        body: str("Main JSON/markdown body (max 2 MB)"),
        bodyUploadId: str("Staged upload id to use as the body instead of inline text (POST /v1/mcp/upload, or the stage_upload tool)"),
        assets: {
          type: "array",
          description: 'Asset files. Each: { "path": "images/fig-1.png", "dataUri": "data:image/png;base64,..." } or { "path": ..., "uploadId": "<staged file>" }',
          items: {
            type: "object",
            properties: { path: str("Relative path"), dataUri: str("Data URI for binary"), text: str("Plain-text"), uploadId: str("Staged upload id holding the file bytes") },
            required: ["path"],
          },
        },
        targetPath: str('Optional subfolder path inside the category (e.g. "cardiology/acute-coronary")'),
        validateFirst: { type: "boolean", description: "Validate body before writing" },
        submit: { type: "boolean", description: "Submit for review after upload" },
        publishImmediately: { type: "boolean", description: "Directly publish to student files (publish tier; human approval required)" },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents (publishImmediately only)"),
      },
      required: ["contentType", "title", "body"],
    },
    async run(ctx, args) {
      // publishImmediately used to reach students on the token's
      // say-so alone, bypassing the approval publish_content parks
      // for. Gate the whole call before anything is created, so a
      // parked request leaves no half-made draft behind.
      const flags = parsePackSpecFlags(args ?? {});
      if (flags?.publishImmediately || args?.approvalId) {
        requirePublish(ctx, "publishImmediately");
        const title = typeof args?.title === "string" && args.title.trim() ? args.title.trim() : "(untitled)";
        // Name and bind the resolved destination: the pack lands in
        // the active semester by default, so an approval parked in
        // sem-1 spent after the default switched to sem-2 published
        // into a semester the human never saw.
        const cohort = authoringCohort(ctx, "publishImmediately");
        const semesterId = await resolveSemester(ctx, cohort, args?.semesterId);
        const packState = await packApprovalState(ctx, args);
        await requireHumanApproval(ctx, "create_content_pack", args,
          `Create and immediately publish content pack "${title}" (${String(args?.contentType ?? "?")}) to students in ${cohort}${semesterId ? ` / ${semesterId}` : " (whole batch)"}${typeof args?.targetPath === "string" && args.targetPath ? ` at ${args.targetPath}` : ""} — body ${packState.bodyChars != null ? `${packState.bodyChars} chars` : "unreadable"}, ${Array.isArray(args?.assets) ? args.assets.length : 0} asset(s)${args?.submit ? ", submitted for review first" : ""}. Body starts: ${packState.excerpt}`,
          { cohortId: cohort, semesterId }, { binding: packState.binding });
      }
      return createPack(ctx, args ?? {});
    },
  },
  {
    name: "bulk_create_content_packs",
    description: "Create up to 10 content packs in one call (same per-pack validation, asset caps, and submit/publish rules as create_content_pack). One bad pack fails inline without aborting the rest. If any pack sets publishImmediately the whole call parks for human approval first (re-call with approvalId) and creates nothing until approved.",
    inputSchema: {
      type: "object",
      properties: {
        packs: {
          type: "array",
          description: "Pack specs: { contentType, title, body | bodyUploadId, language?, assets?, targetPath?, validateFirst?, submit?, publishImmediately? (admin only) }. Max 10 per call.",
          items: {
            type: "object",
            properties: {
              contentType: { type: "string", enum: [...CONTENT_TYPES], description: "Engine type of the pack" },
              title: str("Display title"),
              language: str('"en" or "ar"'),
              body: str("Main JSON/markdown body (max 2 MB)"),
              bodyUploadId: str("Staged upload id to use as the body instead of inline text"),
              assets: {
                type: "array",
                description: "Asset files (max 50 per pack)",
                items: {
                  type: "object",
                  properties: { path: str("Relative path"), dataUri: str("Data URI for binary"), text: str("Plain-text"), uploadId: str("Staged upload id holding the file bytes") },
                  required: ["path"],
                },
              },
              targetPath: str("Optional subfolder path inside the category"),
              validateFirst: { type: "boolean", description: "Validate body before writing" },
              submit: { type: "boolean", description: "Submit for review after upload" },
              publishImmediately: { type: "boolean", description: "Directly publish (publish tier; human approval required for the call)" },
            },
            required: ["contentType", "title"],
          },
        },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents (when any pack publishes immediately)"),
      },
      required: ["packs"],
    },
    async run(ctx, args) {
      const packs: unknown[] = Array.isArray(args?.packs) ? args.packs : [];
      if (!packs.length || packs.length > 10) throw new ToolError("packs must be an array of 1-10 pack specs");
      // The bulk twin of create_content_pack's gate: one approval
      // covers the exact pack set (args hash), parked before any
      // pack is created so no draft lands ahead of the decision.
      const publishing = packs.filter((pack) => parsePackSpecFlags((pack ?? {}) as PackSpec)?.publishImmediately);
      if (publishing.length || args?.approvalId) {
        requirePublish(ctx, "publishImmediately");
        const packStates = await Promise.all(packs.map((pack: any) => packApprovalState(ctx, pack)));
        const titles = publishing.map((pack: any) => {
          const state = packStates[packs.indexOf(pack)];
          return `"${typeof pack?.title === "string" && pack.title.trim() ? pack.title.trim() : "(untitled)"}" (${String(pack?.contentType ?? "?")}${typeof pack?.targetPath === "string" && pack.targetPath ? ` at ${pack.targetPath}` : ""}, body ${state.bodyChars != null ? `${state.bodyChars} chars` : "unreadable"} — starts: ${state.excerpt})`;
        });
        const drafts = packs.length - publishing.length;
        const cohort = authoringCohort(ctx, "publishImmediately");
        const semesters = new Set<string | null>();
        for (const pack of packs) {
          semesters.add(await resolveSemester(ctx, cohort, (pack as PackSpec)?.semesterId));
        }
        const [onlySemester] = [...semesters];
        await requireHumanApproval(ctx, "bulk_create_content_packs", args,
          `Create ${packs.length} content pack(s) and immediately publish ${publishing.length} of them to students in ${cohort}${semesters.size === 1 ? (onlySemester ? ` / ${onlySemester}` : " (whole batch)") : ` (semesters: ${[...semesters].map((v) => v ?? "whole batch").join(", ")})`}${drafts ? ` (${drafts} stay draft/submitted)` : ""}: ${titles.join(", ")}.`,
          // One slice when every pack lands in it; spanning slices
          // park cohort-less for an instance decider.
          semesters.size === 1 ? { cohortId: cohort, semesterId: onlySemester } : { cohortId: null, semesterId: null },
          { binding: approvalFingerprint("bulk-pack-specs", packStates.map((x) => x.binding)) });
      }
      const results = [];
      for (const pack of packs) {
        results.push(await batchItem((pack as any)?.title, () => createPack(ctx, (pack ?? {}) as PackSpec)));
      }
      const succeeded = results.filter((r: any) => r.ok !== false).length;
      return { total: results.length, succeeded, failed: results.length - succeeded, results };
    },
  },

  {
    name: "duplicate_content_object",
    description: "Clone any readable pack into a new draft you own (remix workflow: adapt a published pack and submit it as new). Copies the current body plus pack assets; the clone always starts as your unsubmitted draft.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Source content object id"),
        title: str('Title for the clone (default "Copy of <source title>")'),
      },
      required: ["id"],
    },
    async run(ctx, args) {
      const bucket = requireEnv(ctx);
      const src = await readAccessiblePack(ctx, args?.id, 0) as any;
      if (!src.body) throw new ToolError("Source has no readable body to duplicate");
      if (args?.title !== undefined && args?.title !== null && (typeof args.title !== "string" || args.title.trim().length > 200)) {
        throw new ToolError("title must be a string of at most 200 characters");
      }
      const title = (typeof args?.title === "string" && args.title.trim() ? args.title.trim() : `Copy of ${src.title ?? "untitled"}`).slice(0, 200);
      const objectId = ctx.uuid();
      const r2Base = `content/${src.content_type}/${objectId}`;
      // The clone's row names the cohort its bytes land in, like every other
      // create path: this insert left cohort_id to the column default, so a
      // pack duplicated inside one batch registered as 'default' — visible
      // to the wrong cohort's lists and invisible to its own.
      const cohort = authoringCohort(ctx, "Duplicating content");
      // The clone keeps the source's semester slice: dropping it made
      // a semester pack batch-wide, visible to every semester and
      // outside its author's own shelf. A clone landing in a
      // different batch cannot carry a foreign semester, so it takes
      // the workspace's active semester through the usual check.
      const srcCohort = typeof src.cohort_id === "string" && src.cohort_id.trim() ? src.cohort_id.trim() : DEFAULT_COHORT;
      const semesterId = srcCohort === cohort
        ? (typeof src.semester_id === "string" && src.semester_id.trim() ? src.semester_id.trim() : null)
        : await resolveSemester(ctx, cohort, undefined);
      await ctx.r2Put(ctx.draftKey(r2Base), src.body);
      const insert = "INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id, semester_id) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)";
      await ctx.env.DB.prepare(insert).bind(objectId, r2Base, src.content_type, title, src.language === "ar" ? "ar" : "en", ctx.userId, now(), now(), cohort, semesterId).run();

      // Copy pack assets (images/…), skipping the workflow slot files. Ledger-
      // aware: a pack can ship hundreds of images, and get+put per asset is
      // two subrequests — unbudgeted this dies mid-copy on Workers Free and
      // leaves a half-copied object. Stopping is reported, not silent.
      const reserve = opReserve(ctx.ledger.cap);
      let assetsCopied = 0;
      let assetsTruncated = false;
      const failedAssets: { path: string; error: string }[] = [];
      // The assets under the source base are its DRAFT assets: a non-owner
      // remixing a published pack gets the published body, not images the
      // author has staged for the next edit and not yet published.
      const ownSlots = canSeeUnpublishedSlots(ctx, src);
      let cursor: string | undefined = undefined;
      for (let page = 0; ownSlots && page < listingPageCap(ctx.ledger, reserve); page++) {
        if (ctx.ledger.used >= ctx.ledger.cap - reserve) { assetsTruncated = true; break; }
        const listed: any = await bucket.list({ prefix: `${src.r2_key_base}/`, limit: 100, cursor });
        ctx.ledger.used += 1;
        for (const o of listed.objects ?? []) {
          const rel = String(o.key ?? "").slice(String(src.r2_key_base).length + 1);
          if (!rel || rel === "draft.json" || rel === "pending.json" || rel === "published.json") continue;
          if (ctx.ledger.used >= ctx.ledger.cap - reserve) { assetsTruncated = true; break; }
          try {
            const got = await bucket.get(o.key);
            if (!got) throw new ToolError("asset vanished mid-copy");
            // Streamed: a 200 MB video must never be buffered.
            await bucket.put(`${r2Base}/${rel}`, got.body as any, { httpMetadata: { contentType: (got as any).httpMetadata?.contentType } });
            ctx.ledger.used += 2;
            assetsCopied++;
          } catch (e: any) {
            ctx.ledger.used += 2;
            failedAssets.push({ path: rel, error: e instanceof ToolError ? e.message : String(e?.message ?? e) });
          }
        }
        if (assetsTruncated) break;
        if (!listed.truncated) break;
        cursor = listed.cursor;
        if (!cursor) break;
      }

      await ctx.audit("mcp_duplicate_content", objectId, { sourceId: src.id, title, assetsCopied, failed: failedAssets.length, assetsTruncated, via: "mcp" });
      return {
        ok: failedAssets.length === 0 && !assetsTruncated,
        id: objectId,
        title,
        sourceId: src.id,
        assetsCopied,
        failedAssets,
        assetsTruncated,
        status: "draft",
        ...(!ownSlots ? { note: "Draft assets were not copied: this pack belongs to another author, so the clone carries the published body alone. Re-add any images it references." } : {}),
        ...(assetsTruncated ? { note: `Stopped after ${assetsCopied} assets — the invocation budget ran out. Re-run on a paid plan or copy the remaining pack files to ${r2Base}/ before using this draft.` } : {}),
      };
    },
  },

  // ─── Full Admin Privileged Tools ──────────────────────────────────────────

  {
    name: "publish_content",
    description: "Publish a draft or pending object to student files, with smart manifest sync. Refuses to silently relocate the pack (re-call with allowMove if the destination moved) and refuses on live-file divergence — sync the draft from the live file first, or re-call with force. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Content object id"),
        targetPath: str('Optional destination path inside category (e.g. "cardiology/acute-coronary")'),
        allowMove: { type: "boolean", description: "Consent to relocate the student-facing file when the destination differs from the current key" },
        force: { type: "boolean", description: "Publish even though the live file changed since the last publish, discarding the live-only content. Prefer syncing the draft from the live file instead." },
        silent: { type: "boolean", description: "Skip edit detection: students are not told that questions in this pack changed. Use for minor fixes to save server work." },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["id"],
    },
    async run(ctx, args) {
      requirePublish(ctx, "publish_content");
      if (!ctx.publishObject) throw new ToolError("Host publishObject not wired");
      const allowMove = parseBooleanFlag(args?.allowMove, false);
      const force = parseBooleanFlag(args?.force, false);
      const silent = parseBooleanFlag(args?.silent, false);
      if (allowMove === null || force === null || silent === null) throw new ToolError("allowMove, force and silent must be booleans");
      const obj = await loadOwnedObject(ctx, args?.id, true);
      const targetPath = sanitizeTargetPath(args?.targetPath) ?? obj.target_path ?? null;
      const state = await objectApprovalState(ctx, obj);
      await requireHumanApproval(ctx, "publish_content", args,
        `Publish content object "${obj.title ?? obj.id}" (${obj.content_type}, status: ${obj.status}) to students${targetPath ? ` at ${targetPath}` : ""}${allowMove ? " — RELOCATES the student-facing file (allowMove)" : ""}${force ? " — FORCE: discards live-only changes since the last publish" : ""}${silent ? " — silent: students are not told questions changed" : ""}.${state.excerpt ? ` Body starts: ${state.excerpt}` : ""}`,
        objectSlice(obj), { binding: state.binding });
      const res = await ctx.publishObject(obj.id, targetPath, { allowMove, force, silent });
      const assets = assetOutcome(res);
      await ctx.audit("mcp_publish_content", obj.id, { title: obj.title, hybridKeys: res.hybridKeys, moved: res.moved, previousKey: res.previousKey, forced: force, silent, ...assets, via: "mcp" });
      return { ok: true, status: "published", hybridKeys: res.hybridKeys, moved: res.moved, previousKey: res.previousKey, publishedKey: res.publishedKey, ...assets };
    },
  },
  {
    name: "approve_content",
    description: "Approve a pending content object from review queue and publish to student files with smart manifest sync. Refuses to silently relocate the pack — see publish_content. Refuses on live-file divergence like publish_content — see its force flag. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { id: str("Content object id"), targetPath: str("Optional target path override"), allowMove: { type: "boolean", description: "Consent to relocate the student-facing file when the destination differs from the current key" }, force: { type: "boolean", description: "Publish even though the live file changed since the last publish. Prefer syncing first — see publish_content." }, approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents") },
      required: ["id"],
    },
    async run(ctx, args) {
      requirePublish(ctx, "approve_content");
      // Load before parking: an id-only summary asked the human to
      // approve a pack they could not name, under the caller's slice
      // instead of the pack's own.
      const obj = await loadOwnedObject(ctx, args?.id, true);
      const state = await objectApprovalState(ctx, obj);
      await requireHumanApproval(ctx, "approve_content", args,
        `Approve and publish content object "${obj.title ?? obj.id}" (${obj.content_type}, status: ${obj.status}) to students${typeof args?.targetPath === "string" && args.targetPath ? ` at ${args.targetPath}` : ""}${args?.allowMove ? " — RELOCATES the student-facing file (allowMove)" : ""}${args?.force ? " — FORCE: discards live-only changes since the last publish" : ""}.${state.excerpt ? ` Body starts: ${state.excerpt}` : ""}`,
        objectSlice(obj), { binding: state.binding });
      return approvePack(ctx, args?.id, args?.targetPath, args?.allowMove, args?.force);
    },
  },
  {
    name: "bulk_approve_content",
    description: "Approve up to 20 pending objects from the review queue in one call (same pending check and publish mechanics as approve_content). One bad item fails inline without aborting the rest. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Items to approve: { id, targetPath?, allowMove? }. Max 20 per call.",
          items: {
            type: "object",
            properties: { id: str("Content object id"), targetPath: str("Optional target path override"), allowMove: { type: "boolean", description: "Consent to relocate this pack's student-facing file" } },
            required: ["id"],
          },
        },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["items"],
    },
    async run(ctx, args) {
      requirePublish(ctx, "bulk_approve_content");
      const items: unknown[] = Array.isArray(args?.items) ? args.items : [];
      if (!items.length || items.length > 20) throw new ToolError("items must be an array of 1-20 { id, targetPath? } entries");
      const lines: string[] = [];
      const objs: any[] = [];
      const states: string[] = [];
      for (const item of items) {
        try {
          const obj = await loadOwnedObject(ctx, (item as any)?.id, true);
          objs.push(obj);
          const state = await objectApprovalState(ctx, obj);
          states.push(state.binding);
          lines.push(`• "${obj.title ?? obj.id}" (${obj.content_type}, status: ${obj.status})${typeof (item as any)?.targetPath === "string" && (item as any).targetPath ? ` at ${(item as any).targetPath}` : ""}${(item as any)?.allowMove ? " — relocates (allowMove)" : ""}${state.excerpt ? ` — body starts: ${state.excerpt}` : ""}`);
        } catch {
          states.push(`unloadable:${String((item as any)?.id)}`);
          lines.push(`• ${String((item as any)?.id)} (not loadable — will fail inline)`);
        }
      }
      await requireHumanApproval(ctx, "bulk_approve_content", args,
        `Approve and publish ${items.length} content object(s) to students:\n${lines.join("\n")}`,
        sharedObjectSlice(objs), { binding: approvalFingerprint("bulk-approve", states) });
      const results = [];
      for (const item of items) {
        results.push(await batchItem((item as any)?.id, () => approvePack(ctx, (item as any)?.id, (item as any)?.targetPath, (item as any)?.allowMove)));
      }
      const succeeded = results.filter((r: any) => r.ok !== false).length;
      return { total: results.length, succeeded, failed: results.length - succeeded, results };
    },
  },
  {
    name: "reject_content",
    description: "Reject a pending content object back to draft with a feedback reason. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { id: str("Content object id"), reason: str("Feedback / reason for rejection") },
      required: ["id", "reason"],
    },
    async run(ctx, args) {
      requirePublish(ctx, "reject_content");
      return rejectPack(ctx, args?.id, args?.reason);
    },
  },
  {
    name: "bulk_reject_content",
    description: "Reject up to 20 objects back to draft in one call, each with its own feedback reason (no blanket rejects — every author deserves actionable feedback). One bad item fails inline without aborting the rest. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "Items to reject: { id, reason }. Max 20 per call.",
          items: {
            type: "object",
            properties: { id: str("Content object id"), reason: str("Feedback / reason for rejection") },
            required: ["id", "reason"],
          },
        },
      },
      required: ["items"],
    },
    async run(ctx, args) {
      requirePublish(ctx, "bulk_reject_content");
      const items: unknown[] = Array.isArray(args?.items) ? args.items : [];
      if (!items.length || items.length > 20) throw new ToolError("items must be an array of 1-20 { id, reason } entries");
      const results = [];
      for (const item of items) {
        results.push(await batchItem((item as any)?.id, () => rejectPack(ctx, (item as any)?.id, (item as any)?.reason)));
      }
      const succeeded = results.filter((r: any) => r.ok !== false).length;
      return { total: results.length, succeeded, failed: results.length - succeeded, results };
    },
  },
  {
    name: "get_object_diff",
    description: "Show the draft, pending, and published bodies of one object side by side, so reviewers can see what changed since the live copy before approving. Slots without a stored copy return null. Bodies are capped at maxChars each (default 20000, 0 = full) with lengths/truncated flags — pass 0 only when you need the complete text. Draft and pending slots are owner-or-admin; another authoring token diffing a published pack sees the published slot alone.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Content object id"),
        maxChars: { type: "number", description: "Per-slot character cap, 1-200000 (default 20000). Pass 0 for full uncapped bodies." },
      },
      required: ["id"],
    },
    async run(ctx, args) {
      const maxChars = parseMaxCharsArg(args?.maxChars, 200_000) ?? DEFAULT_BODY_PREVIEW_CHARS;
      const obj = await loadAccessibleObject(ctx, args?.id);
      const clip = (body: string | null) => {
        if (body == null) return { text: null as string | null, length: 0, truncated: false };
        if (!maxChars || body.length <= maxChars) return { text: body, length: body.length, truncated: false };
        return { text: body.slice(0, maxChars), length: body.length, truncated: true };
      };
      // Published status opens the published slot to any authoring token;
      // the draft and pending slots stay with the owner (and admins). A
      // non-owner diff therefore shows the live body alone, with the
      // unpublished slots null exactly as if they were empty.
      const ownSlots = canSeeUnpublishedSlots(ctx, obj);
      const [draftRaw, pendingRaw, publishedRaw] = await Promise.all([
        ownSlots ? ctx.r2Get(ctx.draftKey(obj.r2_key_base)) : Promise.resolve(null),
        ownSlots ? ctx.r2Get(ctx.pendingKey(obj.r2_key_base)) : Promise.resolve(null),
        ctx.r2Get(ctx.publishedKey(obj.r2_key_base)),
      ]);
      const draft = clip(draftRaw);
      const pending = clip(pendingRaw);
      const published = clip(publishedRaw);
      return {
        id: obj.id,
        title: obj.title,
        contentType: obj.content_type,
        status: obj.status,
        draft: draft.text,
        pending: pending.text,
        published: published.text,
        lengths: { draft: draft.length, pending: pending.length, published: published.length },
        truncated: { draft: draft.truncated, pending: pending.truncated, published: published.truncated },
        maxChars: maxChars || null,
      };
    },
  },
  {
    name: "unpublish_content",
    description: "Retract a published object back to draft, remove student-facing files, and update manifests. (Admin only).",
    inputSchema: { type: "object", properties: { id: str("Content object id"), approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents") }, required: ["id"] },
    async run(ctx, args) {
      requirePublish(ctx, "unpublish_content");
      const obj = await loadOwnedObject(ctx, args?.id, true);
      // The description says "retract a published object": unpublishing
      // a pending pack cancelled its review and answered ok.
      if (obj.status !== "published") {
        throw new ToolError(`Object status is '${obj.status}', expected 'published' — only a published pack can be unpublished`);
      }
      const state = await objectApprovalState(ctx, obj);
      await requireHumanApproval(ctx, "unpublish_content", args, `Unpublish content object "${obj.title ?? obj.id}" (${obj.content_type})${obj.published_r2_key ? ` at ${obj.published_r2_key}` : ""} — students lose access to its files.`, objectSlice(obj), { binding: state.binding });
      if (ctx.unpublishObject) {
        const result = await ctx.unpublishObject(obj.id);
        if (!result.ok) throw new ToolError("This pack is no longer published — re-read it before retrying");
      } else {
        // Claim the row first, guarded on published, so a transition
        // landing since the read wins and nothing is deleted under it.
        const claimed = await ctx.env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = ? WHERE id = ? AND status = 'published'").bind(now(), obj.id).run();
        if (((claimed as any)?.meta?.changes ?? 0) === 0) {
          throw new ToolError("This pack is no longer published — re-read it before retrying");
        }
        const staleKey = obj.published_r2_key;
        if (staleKey) await ctx.r2Delete(staleKey).catch(() => {});
      }
      await ctx.audit("mcp_unpublish_content", obj.id, { title: obj.title, via: "mcp" });
      return { ok: true, status: "draft" };
    },
  },
  {
    name: "delete_content_object",
    description:
      "Permanently delete a content object, its R2 storage files, and prune student manifests. IRREVERSIBLE — requires human approval (call once for the damage report + approval id, a human approves in Settings → AI Agents, then re-call with approvalId). (Admin or draft owner).",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Content object id"),
        confirm: { type: "boolean", description: "Legacy agent-only flag; authorizes nothing — human approval is required" },
        continueToken: str("Legacy agent-only token; authorizes nothing — human approval is required"),
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["id"],
    },
    async run(ctx, args) {
      const obj = await loadOwnedObject(ctx, args?.id, true);
      if (obj.status === "published" && !canPublishHere(ctx)) {
        throw new ToolError("Deleting published content requires publish rights in this cohort (instance admin or its batch_admin)");
      }
      const state = await objectApprovalState(ctx, obj);
      await requireConfirmation(
        ctx,
        "delete_content_object",
        obj.id,
        args,
        `Permanently delete content object "${obj.title ?? obj.id}" (${obj.content_type}, status: ${obj.status}) and every stored file${obj.published_r2_key ? `, including the student-facing ${obj.published_r2_key}` : ""}. Student manifests will be pruned.${state.excerpt ? ` Body starts: ${state.excerpt}` : ""}`,
        objectSlice(obj),
        { binding: state.binding },
      );
      const deleted = await claimDelete(ctx, obj);
      if (!deleted.ok) throw new ToolError(deleteRefusal(deleted.gone));
      await ctx.audit("mcp_delete_object", obj.id, { title: obj.title, via: "mcp" });
      return { ok: true, deletedId: obj.id };
    },
  },
  {
    name: "bulk_delete_content_objects",
    description:
      "Permanently delete up to 20 content objects in one call. IRREVERSIBLE — requires human approval over the exact id set (call once for the per-target damage report + approval id, a human approves in Settings → AI Agents, then re-call with approvalId). Owner may delete own non-published objects; deleting published content requires admin scope — published items are skipped inline, never aborting the rest.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", description: "Content object ids. Max 20 per call.", items: { type: "string" } },
        confirm: { type: "boolean", description: "Legacy agent-only flag; authorizes nothing — human approval is required" },
        continueToken: str("Legacy agent-only token; authorizes nothing — human approval is required"),
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["ids"],
    },
    async run(ctx, args) {
      const ids: unknown[] = Array.isArray(args?.ids) ? args.ids : [];
      if (!ids.length || ids.length > 20) throw new ToolError("ids must be an array of 1-20 content object ids");
      const deletable: any[] = [];
      const skipped: { id: unknown; error: string }[] = [];
      for (const id of ids) {
        try {
          const obj = await loadOwnedObject(ctx, id, true);
          if (obj.status === "published" && !canPublishHere(ctx)) {
            skipped.push({ id, error: "Deleting published content requires publish rights in this cohort" });
          } else {
            deletable.push(obj);
          }
        } catch (e: any) {
          skipped.push({ id, error: e instanceof ToolError ? e.message : String(e?.message ?? e) });
        }
      }
      if (!deletable.length) return { ok: false, deleted: [] as string[], skipped, note: "Nothing deletable in this set." };
      const deletableIds = deletable.map((o) => o.id as string);
      const states = await Promise.all(deletable.map(async (o) => (await objectApprovalState(ctx, o)).binding));
      await requireBatchConfirmation(
        ctx,
        "bulk_delete_content_objects",
        deletableIds,
        args,
        [
          ...deletable.map((o) => `• "${o.title ?? o.id}" (${o.content_type}, status: ${o.status})${o.published_r2_key ? ` — removes student-facing ${o.published_r2_key}` : ""}`),
          ...skipped.map((s) => `• (skipped) ${String(s.id)}: ${s.error}`),
        ],
        sharedObjectSlice(deletable),
        { binding: approvalFingerprint("bulk-delete", { states, skipped: skipped.map((x) => String(x.id)) }) },
      );
      const deleted: string[] = [];
      for (const obj of deletable) {
        // A row that moved since the damage report is skipped inline,
        // like a published item for a non-admin — never deleted under
        // the stale authorization, never aborting the rest.
        const claimed = await claimDelete(ctx, obj);
        if (!claimed.ok) {
          skipped.push({ id: obj.id, error: deleteRefusal(claimed.gone) });
          continue;
        }
        await ctx.audit("mcp_delete_object", obj.id, { title: obj.title, via: "mcp" });
        deleted.push(obj.id);
      }
      return { ok: deleted.length > 0, deleted, skipped };
    },
  },
  {
    name: "update_published_content",
    description:
      "Whole-body hotfix of a published student file, with smart manifest sync. Bypasses the draft→review pipeline: read the file first and pass its bodySha1 as the required expectedCurrentBody. The owning pack's published slot is synced so editors show what students see. Prefer patch_published_content for one-field edits. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        key: str('Published R2 key under content-files/, e.g. "content-files/qbank/cardiology/questions.json"'),
        body: str("New text / JSON / markdown content"),
        expectedCurrentBody: str("Required safety guard: the SHA-1 of the file's current body. The write is refused if it changed since you read it — re-read and redo your edit. Send the literal string returned by read_content_file's bodySha1 field"),
        silent: { type: "boolean", description: "Skip the student 'questions changed' notification. Use for minor fixes, matching the admin publish dialog's silent option." },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["key", "body", "expectedCurrentBody"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "update_published_content");
      const key = checkPublishedKey(args?.key);
      if (typeof args.body !== "string" || !args.body || args.body.length > MAX_PUBLISHED_BODY_BYTES) {
        throw new ToolError(`body must be a non-empty string up to ${MAX_PUBLISHED_BODY_BYTES / 1_000_000} MB`);
      }

      // Optimistic-concurrency guard: the hotfix is a blind overwrite of a
      // live student file. If the agent read the file a while ago and someone
      // else edited it since, applying the stale-based diff would silently
      // revert their work. The sha is required because without it this write
      // has no way to notice such a revert — refusing forces the fresh read.
      const silent = parseBooleanFlag(args?.silent, false);
      if (silent === null) throw new ToolError("silent must be a boolean");
      const before = await ctx.r2Get(key);
      await assertPublishFresh(ctx, key, args?.expectedCurrentBody, before);
      await requireHumanApproval(ctx, "update_published_content", args,
        `Hotfix published student file ${key} — whole-body replace, ${(before ?? "").length} → ${args.body.length} chars${silent ? ", silent (students not told)" : ""}. New body starts: ${approvalExcerpt(args.body, 300)}`,
        wholeBatchSlice(ctx, "update_published_content"));

      await ctx.r2Put(key, args.body, extContentType(key, "application/json"));
      const healed = await healPublishedOwner(ctx, key, args.body);
      await manifestTouch(ctx, key);
      const editEvent = await hotfixEditEvent(ctx, key, before ?? "", args.body, silent);
      await ctx.audit("mcp_update_published_file", null, { key, size: args.body.length, ownerId: healed.ownerId, objectSynced: healed.objectSynced, silent, via: "mcp" });
      const warning = [healed.warning, editEvent.warning].filter(Boolean).join(" ");
      return { ok: true, key, size: args.body.length, objectSynced: healed.objectSynced, ownerId: healed.ownerId, changeAlert: editEvent.recorded, ...(warning ? { warning } : {}) };
    },
  },
  {
    name: "patch_published_content",
    description:
      "Surgical hotfix of a published student file: JSON-pointer set/remove, or unique find/replace, instead of re-uploading the body — ideal for large question files. Pointer ops need JSON; markdown/HTML takes find/replace. Read the file first and pass its bodySha1 as the REQUIRED expectedCurrentBody. Use update_published_content when you hold the whole replacement body. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        key: str('Published R2 key under content-files/, e.g. "content-files/qbank/cardiology/questions.json"'),
        ops: {
          type: "array",
          description:
            'Edits in order. JSON-pointer ops on JSON files: { "op": "set", "pointer": "/questions/2/explanation", "value": <any JSON> } (value + "-" index appends, "" index appends at the array end) or { "op": "remove", "pointer": "/questions/2/images/0" }. Text op on any file: { "op": "replace", "find": "unique text", "replace": "new text", "all": false }. A call is all-pointer or all-replace (mix rejected); ≤50 ops.',
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["set", "remove", "replace"] },
              pointer: { type: "string" },
              value: { description: "Any JSON value (set op only)" },
              find: { type: "string" },
              replace: { type: "string" },
              all: { type: "boolean", description: "Replace every occurrence (default false = find must be unique)" },
            },
            required: ["op"],
          },
        },
        expectedCurrentBody: str("Required safety guard: the SHA-1 of the file's current body (read_content_file's bodySha1). The write is refused if it changed since you read it"),
        silent: { type: "boolean", description: "Skip the student 'questions changed' notification. Use for minor fixes, matching the admin publish dialog's silent option." },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["key", "ops", "expectedCurrentBody"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "patch_published_content");
      const ops = Array.isArray(args?.ops) ? args.ops : [];
      const opLines = ops.map((op: any) => op?.op === "replace"
        ? `• replace ${approvalExcerpt(op?.find, 120)} → ${approvalExcerpt(op?.replace, 120)}${op?.all ? " (all occurrences)" : ""}`
        : `• ${String(op?.op ?? "?")} ${String(op?.pointer ?? "?")}${op?.op === "set" ? ` = ${approvalExcerpt(op?.value, 160)}` : ""}`);
      await requireHumanApproval(ctx, "patch_published_content", args,
        `Hotfix published student file ${String(args?.key)} (${ops.length} edit op(s)${args?.silent ? ", silent" : ""}):\n${opLines.join("\n")}`,
        wholeBatchSlice(ctx, "patch_published_content"));
      return applyPublishedBodyEdits(ctx, args, "mcp_patch_published_file");
    },
  },
  {
    name: "set_review_weight",
    description:
      "Set or clear one published content file's review weight: a single number, 0-100, that decides whether the student Review tab exists at all and how heavily this file's questions rank in it. The weight is written INTO THE FILE BODY at the top level (`reviewWeight`) and the manifest is regenerated from the changed bytes. That is the whole design, not an implementation detail: the weight travels with the content, so it can never go stale or arrive before the file it describes. NEVER store a weight anywhere else — a side field, a config map or a database column is invisible to the student app, which reads the weight off the manifest node, and the Review tab would silently never appear. Weight 0 removes the field. Read the file first and pass its bodySha1 as expectedCurrentBody. Human approval required, like the other published-file hotfixes: call once to park, then re-call with approvalId. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        key: str('Published R2 key under content-files/, e.g. "content-files/qbank/ent/final-2024/questions.json"'),
        weight: { type: "integer", description: "Integer 0-100. Above 0 puts this file in the student Review tab; 0 removes the field and takes the file out of it." },
        expectedCurrentBody: str("Required safety guard: the SHA-1 of the file's current body (read_content_file's bodySha1)"),
        silent: { type: "boolean", description: "Skip the student 'questions changed' notification. Use for a weight-only change, which edits no question." },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["key", "weight", "expectedCurrentBody"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "set_review_weight");
      // Number(args.weight) read "", false and null as 0 — removing
      // the weight — and [50]/"50" as 50; 50.5 rounded to a weight
      // nobody asked for. The weight is an integer 0-100 or it refuses.
      if (typeof args?.weight !== "number" || !Number.isInteger(args.weight) || args.weight < 0 || args.weight > 100) {
        throw new ToolError("weight must be an integer from 0 to 100");
      }
      const weight = args.weight;
      // A published-file hotfix like patch_published_content, which
      // parks: the weight decides whether the student Review tab
      // exists, so it does not change on the token's say-so. Cheap
      // shape checks first, so a malformed call refuses instead of
      // parking an approval no human should be asked to grant.
      const key = checkPublishedKey(args?.key);
      if (typeof args?.expectedCurrentBody !== "string" || !args.expectedCurrentBody) {
        throw new ToolError("expectedCurrentBody (the bodySha1 from read_content_file) is required — read the file first and pass it back, so a concurrent hotfix can never be silently reverted");
      }
      if (parseBooleanFlag(args?.silent, false) === null) throw new ToolError("silent must be a boolean");
      await requireHumanApproval(ctx, "set_review_weight", args,
        weight > 0
          ? `Set review weight ${weight} on published student file ${key} (puts it in the student Review tab).`
          : `Clear the review weight on published student file ${key} (takes it out of the student Review tab).`,
        wholeBatchSlice(ctx, "set_review_weight"));
      const ops = weight > 0
        ? [{ op: "set", pointer: "/reviewWeight", value: weight }]
        : [{ op: "remove", pointer: "/reviewWeight" }];
      try {
        const result = await applyPublishedBodyEdits(ctx, { ...args, ops }, "mcp_set_review_weight");
        return { ...result, reviewWeight: weight > 0 ? weight : null };
      } catch (e) {
        // Clearing a file that carries no weight is already the wanted state.
        // `applyBodyOps` refuses a remove of a pointer that is not there, and a
        // file with no weight is already in the wanted state.
        if (weight === 0 && e instanceof ToolError && /(No op changed the file|no "reviewWeight" to remove)/.test(e.message)) {
          return { ok: true, key: String(args?.key ?? ""), reviewWeight: null, changed: false };
        }
        throw e;
      }
    },
  },
  {
    name: "sync_draft_from_published",
    description:
      "Heal a draft that fell behind its own live student file: copies the published file's bytes into the draft slot so the next edit and publish start from what students actually see. Use it after a publish refused on live-file divergence, or whenever get_object_diff shows the draft missing live-only items. Copies live → draft only, so it can rescue content but never delete it; still, any unsaved draft edits are discarded by design. Publishing stays explicit — sync, review, then publish.",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Content object id"),
        expectedUpdatedAt: { type: "number", description: "updated_at from your get_content_object read — the sync lands only if the pack is unchanged since" },
      },
      required: ["id"],
    },
    async run(ctx, args) {
      const obj = await loadOwnedObject(ctx, args?.id);
      try {
        const res = await syncDraftFromLive(
          {
            r2Get: (key) => ctx.r2Get(key),
            r2Put: (key, text) => ctx.r2Put(key, text),
            db: ctx.env.DB,
            draftKey: (base) => ctx.draftKey(base),
          },
          obj,
          args?.expectedUpdatedAt,
        );
        await ctx.audit("mcp_sync_draft_from_live", obj.id, { title: obj.title, bytes: res.bytes, via: "mcp" });
        return { ok: true as const, id: obj.id, updatedAt: res.updatedAt, bytes: res.bytes };
      } catch (e: any) {
        const msg = String(e?.message ?? "Sync failed");
        if (msg.startsWith("SYNC_NO_KEY")) throw new ToolError("This pack was never published, so there is no live file to load — edit the draft instead");
        if (msg.startsWith("SYNC_NO_LIVE")) throw new ToolError("The live student file is missing — it may have been deleted outside the app");
        if (msg.startsWith("SYNC_STALE")) throw new ToolError(`${msg.slice("SYNC_STALE: ".length)} Re-read it with get_content_object and retry.`);
        throw e;
      }
    },
  },
  {
    name: "get_content_manifest",
    description: "Fetch the category manifest tree (e.g. qbank, flashcard, osce, library, videos).",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...BACKFILL_CATEGORIES], description: "Content category" },
      },
      required: ["category"],
    },
    async run(ctx, args) {
      authoringCohort(ctx, "get_content_manifest", { read: true });
      // The schema lists the categories; the run must too. A typo used
      // to answer exists:false, reading as a real category with no
      // manifest yet — the HTTP regenerate route refuses the same word.
      if (!isBackfillCategory(args?.category)) {
        throw new ToolError(`category must be one of ${BACKFILL_CATEGORIES.join(", ")}`);
      }
      const cat = args.category;
      const raw = await ctx.r2Get(`content-manifests/${cat}/manifest.json`);
      if (!raw) return { category: cat, exists: false, nodes: [] };
      try {
        return { category: cat, exists: true, nodes: JSON.parse(raw) };
      } catch {
        return { category: cat, exists: true, raw };
      }
    },
  },
  {
    name: "smart_update_manifest",
    description: "Trigger smart incremental diff update for a category's manifest. A manifest rebuild is a publish — loose files under the touched paths become student-visible — so human approval is required: call once to park, then re-call with approvalId. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...BACKFILL_CATEGORIES, "all"], description: "Category to update" },
        touchedPaths: { type: "array", items: { type: "string" }, description: "Optional specific folder paths that changed" },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["category"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "smart_update_manifest");
      // An unlisted category used to run the updater against a manifest
      // key nothing serves and answer ok:true, so a typo'd rebuild
      // looked done while the real category stayed stale. A non-array
      // touchedPaths (or an empty one, or coerced non-string entries)
      // widened the scoped update into a full-category rebuild — the
      // expensive path the scoping exists to avoid. Omitted paths are
      // the one spelling of "full".
      if (args?.category !== "all" && !isBackfillCategory(args?.category)) {
        throw new ToolError(`category must be one of ${BACKFILL_CATEGORIES.join(", ")}, or all`);
      }
      const cat = args.category as string;
      let paths: string[] | undefined;
      if (args?.touchedPaths !== undefined) {
        if (
          !Array.isArray(args.touchedPaths) ||
          args.touchedPaths.length === 0 ||
          args.touchedPaths.some((p: unknown) => typeof p !== "string" || !p.trim())
        ) {
          throw new ToolError("touchedPaths must be a non-empty array of folder paths — omit it for a full-category update");
        }
        paths = args.touchedPaths;
      }
      if (!ctx.updateManifestIncremental) {
        throw new ToolError("smart_update_manifest is not wired on this host — no manifest was updated");
      }
      // Regenerating a manifest over loose (rclone-uploaded) files is
      // the publish moment for everything under the touched paths —
      // adopt_folder/backfill_folder park for exactly that, and this
      // twin reached students on the token's say-so alone.
      const loose = await looseFileSet(ctx,
        (cat === "all" ? [...BACKFILL_CATEGORIES] : [cat]).flatMap((c) =>
          paths ? paths.map((path) => `content-files/${c}/${path.replace(/^\/+|\/+$/g, "")}/`) : [`content-files/${c}/`]));
      await requireHumanApproval(ctx, "smart_update_manifest", args,
        `Rebuild the ${cat} manifest${paths ? ` for folder(s) ${paths.join(", ")}` : " (full category)"} — loose files there become student-visible (${loose.summary}).`,
        wholeBatchSlice(ctx, "smart_update_manifest"), { binding: loose.binding });
      const categories = cat === "all" ? [...BACKFILL_CATEGORIES] : [cat];
      const results: Record<string, any> = {};
      for (const c of categories) {
        results[c] = await ctx.updateManifestIncremental(c, paths);
      }
      await ctx.audit("mcp_smart_manifest_update", null, { category: cat, paths, via: "mcp" });
      return { ok: true, results };
    },
  },
  {
    name: "verify_prefix",
    description: "Read-only preflight for the rclone-first workflow: list what actually landed under a content-files/ folder (data files, images, adopted count, sample keys). (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Folder prefix, e.g. content-files/qbank/cardio/" },
      },
      required: ["prefix"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "verify_prefix", { read: true });
      // One parser for both surfaces (see copy_prefix): the inline copy used
      // to skip the control-character and length guards.
      let parsed;
      try {
        parsed = parseBackfillScope(args?.prefix);
      } catch (err) {
        throw new ToolError(err instanceof Error ? err.message : "Invalid prefix");
      }
      if (!parsed) throw new ToolError("prefix required, e.g. content-files/qbank/cardio/");
      const scope = parsed.scope;
      const seg = parsed.cat;
      const keys: string[] = [];
      let cursor: string | undefined = undefined;
      let truncated = false;
      // Budgeted like the HTTP twin: an unbudgeted 20-page walk can itself
      // exhaust a free-plan invocation, and truncated must mean pages unseen.
      const reserve = opReserve(ctx.ledger.cap);
      let lastHadMore = false;
      for (let page = 0; page < listingPageCap(ctx.ledger, reserve); page++) {
        if (ctx.ledger.used >= ctx.ledger.cap - reserve) { truncated = true; break; }
        const r = await ctx.r2List(scope, 1000, cursor);
        keys.push(...r.keys);
        lastHadMore = !!r.truncated;
        if (!r.truncated) break;
        cursor = r.cursor;
      }
      truncated = truncated || lastHadMore;
      const dataFiles = keys.filter((k) => {
        const rel = k.slice(scope.length);
        if (!rel || rel.endsWith("/") || rel.endsWith("/.keep") || rel === "manifest.json") return false;
        if (rel.includes("/images/") || rel.includes("/media/")) return false;
        if (rel.endsWith(".meta.json")) return false;
        return /\.(json|md|html|htm|pdf|epub)$/i.test(rel);
      });
      const imageFiles = keys.filter((k) => /\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i.test(k));
      let adopted = 0;
      try {
        const row = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM content_objects WHERE published_r2_key LIKE ? ESCAPE '\\' AND cohort_id = ?").bind(`${escapeLike(scope)}%`, cohortOf(ctx.env)).first<any>();
        adopted = Number(row?.n ?? 0);
      } catch { adopted = 0; }
      return { ok: true, scope, category: seg, keys: keys.length, dataFiles: dataFiles.length, imageFiles: imageFiles.length, adopted, truncated, sample: dataFiles.slice(0, 20) };
    },
  },
  {
    name: "backfill_folder",
    description: "Adopt raw content-files/ packs from an rclone-uploaded folder into managed content_objects (status=published), with sibling image copy via the shared adopt core. Auto-loops up to maxRuns within one call so agents don't hand-loop. Adoption publishes, so human approval is required: call once to park, then re-call with approvalId (each call, including a continuation, parks its own). (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Folder prefix, e.g. content-files/qbank/cardio/" },
        limit: { type: "number", description: "Files per run (1-40, default 20)" },
        maxRuns: { type: "number", description: "Auto-loop runs within this call (1-200, default 25). Raise it on a Workers Free instance, where each run adopts only a few packs." },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["prefix"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "backfill_folder");
      const bucket = requireEnv(ctx);
      // Single parser for both surfaces: the inline copies skipped the
      // control-character and length guards.
      let parsedScope;
      try {
        parsedScope = parseBackfillScope(args?.prefix);
      } catch (err) {
        throw new ToolError(err instanceof Error ? err.message : "Invalid prefix");
      }
      if (!parsedScope) throw new ToolError("prefix required, e.g. content-files/qbank/cardio/");
      const scope = parsedScope.scope;
      const seg = parsedScope.cat;
      const perRun = parseWindowArg("limit", args?.limit, 1, 40, 20);
      // Generous, because a Workers Free instance adopts only a handful of packs per
      // run where a paid one adopts 40 — a 200-pack folder needs ~50 runs there.
      // Each run is one HTTP round trip and the whole point of this tool is that
      // agents do NOT hand-loop, so a low cap just pushes the loop onto the
      // caller. Matches the admin client's auto-looper backstop.
      const runs = parseWindowArg("maxRuns", args?.maxRuns, 1, 200, 25);
      const loose = await looseFileSet(ctx, [scope]);
      await requireHumanApproval(ctx, "backfill_folder", args,
        `Adopt raw packs under ${scope} as published content (up to ${perRun} files per run, ${runs} run(s) this call; ${loose.summary}).`,
        wholeBatchSlice(ctx, "backfill_folder"), { binding: loose.binding });
      const reserve = opReserve(ctx.ledger.cap);
      let backfilled = 0;
      let existing = 0;
      let scanned = 0;
      const errors: string[] = [];
      let complete = false;
      // The registry is read ONCE for the whole auto-loop, not once per
      // run: each re-read billed every adopted key in the scope again
      // (25 runs over a 1,000-pack folder re-read ~12,500 rows to learn
      // what the loop itself just wrote). Keys adopted below join the
      // set, and the guarded insert still arbitrates a concurrent run.
      // Cohort-scoped like the HTTP twin: another cohort's row for the
      // same key must not block this cohort's adopt.
      const existingRows = await ctx.env.DB.prepare("SELECT published_r2_key FROM content_objects WHERE published_r2_key LIKE ? ESCAPE '\\' AND cohort_id = ?").bind(`${escapeLike(scope)}%`, cohortOf(ctx.env)).all<any>().catch(() => ({ results: [] }));
      ctx.ledger.used += 1;
      const have = new Set((existingRows.results || []).map((r: any) => r.published_r2_key).filter(Boolean));
      for (let run = 0; run < runs; run++) {
        if (ctx.ledger.used >= ctx.ledger.cap - reserve) break;
        const keys: string[] = [];
        let cursor: string | undefined = undefined;
        for (let page = 0; page < listingPageCap(ctx.ledger, reserve); page++) {
          if (ctx.ledger.used >= ctx.ledger.cap - reserve) break;
          const r = await ctx.r2List(scope, 1000, cursor);
          keys.push(...r.keys);
          if (!r.truncated) break;
          cursor = r.cursor;
        }
        const candidates = keys.filter((k) => {
          const rel = k.slice(scope.length);
          if (!rel || rel.endsWith("/") || rel.endsWith("/.keep") || rel === "manifest.json") return false;
          if (rel.includes("/images/") || rel.includes("/media/")) return false;
          if (rel.endsWith(".meta.json")) return false;
          if (!/\.(json|md|html|htm|pdf|epub)$/i.test(rel)) return false;
          return !have.has(k);
        });
        scanned += candidates.length;
        if (!candidates.length) { complete = true; break; }
        let processedThisRun = 0;
        let deferredThisRun = 0;
        let alreadyAdopted = 0;
        for (const key of candidates.slice(0, perRun)) {
          if (ctx.ledger.used >= ctx.ledger.cap - reserve) break;
          try {
            // Shared core: identical type inference, title override and
            // sibling image copy to the HTTP backfill path. Spends into the
            // request ledger so free plans stop cleanly instead of 500ing.
            const adopted = await adoptOneBackfillFile(bucket, ctx.uuid(), key, scope, seg, ADOPT_IMAGE_LIMIT, ctx.ledger);
            if (adopted.errors.length && errors.length < 20) errors.push(...adopted.errors.slice(0, 20 - errors.length));
            if (adopted.imagesTruncated) {
              // Budget ran out mid-image-folder, so no D1 row: the whole file is
              // retried next run (puts are idempotent) rather than adopted with
              // a half-copied working copy. Must NOT read as completion.
              // An over-LIMIT shortfall is deliberately NOT deferred — retrying
              // cannot clear a fixed limit; it is adopted and named in errors.
              deferredThisRun += 1;
              continue;
            }
            const t = Date.now();
            // Guarded by the same NOT EXISTS as the HTTP adopt paths: the
            // registry read above is not atomic with this write, so two
            // concurrent runs (an agent and a UI click) would otherwise both
            // adopt one raw pack. No `published_at` column exists — it was a
            // typo that made every one of these inserts throw and land in
            // `errors[]`, so the MCP folder import adopted nothing at all.
            const res = await ctx.env.DB.prepare(
              "INSERT INTO content_objects (id, title, content_type, status, r2_key_base, published_r2_key, origin_r2_key, created_by, created_at, updated_at, cohort_id) " +
              "SELECT ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM content_objects WHERE published_r2_key = ? AND cohort_id = ?)",
            ).bind(adopted.objectId, adopted.title, adopted.contentType, adopted.r2Base, key, key, ctx.userId, t, t, key, cohortOf(ctx.env), cohortOf(ctx.env)).run();
            ctx.ledger.used += 1;
            // A concurrent run won the key: the R2 puts are idempotent, so the
            // only loss is an unreferenced managed folder, which gc-orphans
            // sweeps. It must not count as progress or the run reads complete.
            have.add(key);
            if ((res?.meta as any)?.changes === 0) { alreadyAdopted += 1; continue; }
            backfilled += 1;
            processedThisRun += 1;
          } catch (e: any) {
            if (errors.length < 20) errors.push(`${key}: ${e?.message ?? "error"}`);
          }
        }
        if (processedThisRun === 0 && deferredThisRun === 0 && alreadyAdopted === 0) { complete = true; break; }
        // Every candidate was adopted, deferred for a retry, or lost to a
        // concurrent run — nothing here is left for a later run to do, so the
        // listing is exhausted as far as this scope is concerned.
        if (candidates.length <= perRun && deferredThisRun === 0) { complete = true; break; }
      }
      await ctx.audit("mcp_backfill_folder", null, { prefix: scope, backfilled, existing, scanned, complete, via: "mcp" });
      return { ok: true, scope, backfilled, existing, scanned, errors: errors.slice(0, 20), complete, remaining: complete ? 0 : undefined, note: complete ? "Backfill complete — run regenerate_manifest_folder next." : "More files remain — re-call with the same prefix (or raise maxRuns)." };
    },
  },
  {
    name: "adopt_folder",
    description: "One-shot rclone-first import: verify-list one folder, adopt unregistered packs via the shared core (with images), then rebuild just that folder's manifest branch. Re-call until complete:true. Adoption publishes to students, so human approval is required: call once to park, then re-call with approvalId (each call, including a cursor continuation, parks its own). (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Folder prefix, e.g. content-files/qbank/cardio/" },
        limit: { type: "number", description: "Files to adopt this run (1-40, default 20)" },
        cursor: { type: "string", description: "Resume cursor from a previous incomplete call" },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["prefix"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "adopt_folder");
      const bucket = requireEnv(ctx);
      if (!ctx.regenerateManifestScope) throw new ToolError("Host scoped manifest rebuilder not wired");
      // Single parser for both surfaces: the inline copies skipped the
      // control-character and length guards.
      let parsedScope;
      try {
        parsedScope = parseBackfillScope(args?.prefix);
      } catch (err) {
        throw new ToolError(err instanceof Error ? err.message : "Invalid prefix");
      }
      if (!parsedScope) throw new ToolError("prefix required, e.g. content-files/qbank/cardio/");
      const scope = parsedScope.scope;
      const seg = parsedScope.cat;
      const maxFiles = parseWindowArg("limit", args?.limit, 1, 40, 20);
      const reserve = opReserve(ctx.ledger.cap);
      const keys: string[] = [];
      // Cursor-resumed listing: rescan-from-top only when something seen was
      // left unadopted (registry makes re-seen keys harmless); otherwise
      // resume past fully-processed keys. The listing may spend only a
      // quarter of the ledger — see listingPageCap.
      // A non-string cursor used to rescan from the top answering ok.
      if (args?.cursor !== undefined && (typeof args.cursor !== "string" || !args.cursor)) throw new ToolError("cursor must be a non-empty string — omit it to start from the top");
      const loose = await looseFileSet(ctx, [scope]);
      await requireHumanApproval(ctx, "adopt_folder", args,
        `Adopt unregistered packs under ${scope} as published content and rebuild its manifest branch (up to ${maxFiles} files this call; ${loose.summary}).`,
        wholeBatchSlice(ctx, "adopt_folder"), { binding: loose.binding });
      let cursor: string | undefined = args?.cursor;
      let truncated = false;
      let nextCursor: string | undefined = undefined;
      for (let page = 0; page < listingPageCap(ctx.ledger, reserve); page++) {
        if (ctx.ledger.used >= ctx.ledger.cap - reserve) { truncated = true; nextCursor = cursor; break; }
        const r = await ctx.r2List(scope, 1000, cursor);
        keys.push(...r.keys);
        if (!r.truncated) { nextCursor = undefined; break; }
        cursor = r.cursor;
        truncated = true;
        nextCursor = cursor;
      }
      const isData = (k: string): boolean => {
        const rel = k.slice(scope.length);
        if (!rel || rel.endsWith("/") || rel.endsWith("/.keep") || rel === "manifest.json") return false;
        if (rel.includes("/images/") || rel.includes("/media/")) return false;
        if (rel.endsWith(".meta.json")) return false;
        return /\.(json|md|html|htm|pdf|epub)$/i.test(rel);
      };
      const dataFiles = keys.filter(isData);
      const imageFiles = keys.filter((k) => /\.(png|jpe?g|gif|svg|webp|avif|bmp|mp3|m4a|mp4|webm|m4v|mov)$/i.test(k));
      const regRows = await ctx.env.DB.prepare("SELECT published_r2_key FROM content_objects WHERE published_r2_key LIKE ? ESCAPE '\\' AND cohort_id = ?").bind(`${escapeLike(scope)}%`, cohortOf(ctx.env)).all<any>().catch(() => ({ results: [] }));
      ctx.ledger.used += 1;
      const have = new Set((regRows.results || []).map((r: any) => r.published_r2_key).filter(Boolean));
      const candidates = dataFiles.filter((k) => !have.has(k));
      let backfilled = 0;
      let alreadyAdopted = 0;
      const errors: string[] = [];
      const preloaded = new Map<string, string>();
      const t = Date.now();
      for (const key of candidates.slice(0, maxFiles)) {
        if (ctx.ledger.used >= ctx.ledger.cap - reserve) { truncated = true; break; }
        try {
          const adopted = await adoptOneBackfillFile(bucket, ctx.uuid(), key, scope, seg, ADOPT_IMAGE_LIMIT, ctx.ledger);
          if (adopted.errors.length && errors.length < 20) errors.push(...adopted.errors.slice(0, 20 - errors.length));
          if (adopted.imagesTruncated) continue;
          if (adopted.body.length <= 1048576) preloaded.set(key, adopted.body);
          const res = await ctx.env.DB.prepare(
            "INSERT INTO content_objects (id, title, content_type, status, r2_key_base, published_r2_key, origin_r2_key, created_by, created_at, updated_at, cohort_id) " +
            "SELECT ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM content_objects WHERE published_r2_key = ? AND cohort_id = ?)",
          ).bind(adopted.objectId, adopted.title, adopted.contentType, adopted.r2Base, key, key, ctx.userId, t, t, key, cohortOf(ctx.env), cohortOf(ctx.env)).run();
          ctx.ledger.used += 1;
          // Lost to a concurrent run: idempotent puts mean the only residue is
          // an unreferenced managed folder for gc-orphans. Not progress.
          if ((res?.meta as any)?.changes === 0) { alreadyAdopted += 1; continue; }
          backfilled += 1;
        } catch (e: any) {
          if (errors.length < 20) errors.push(`${key}: ${e?.message ?? "error"}`);
        }
      }
      const remaining = candidates.length - backfilled - alreadyAdopted;
      // Limit-cut leftovers rescan from the top (registry skips adopted
      // keys); only a fully-processed listing advances the cursor.
      if (remaining > 0) nextCursor = undefined;
      let manifest: unknown = "skipped";
      let manifestPartial = false;
      let manifestListingTruncated = false;
      try {
        const folder = scope.slice(`content-files/${seg}/`.length).replace(/\/+$/g, "");
        const res = await ctx.regenerateManifestScope(seg, folder, preloaded);
        manifest = res?.manifest ? "ok" : "empty";
        manifestPartial = !!res?.partial;
        manifestListingTruncated = !!res?.listingTruncated;
        if (manifestPartial) manifest = "partial";
        else if (manifestListingTruncated) manifest = "truncated";
      } catch (e: any) {
        manifest = "error: " + (e?.message ?? e);
      }
      const complete = nextCursor === undefined && remaining <= 0 && !manifestPartial && !manifestListingTruncated;
      await ctx.audit("mcp_adopt_folder", null, { prefix: scope, backfilled, remaining, manifestPartial, complete, manifest, via: "mcp" });
      return { ok: true, scope, nextCursor, verified: { keys: keys.length, dataFiles: dataFiles.length, imageFiles: imageFiles.length, truncated }, backfilled, errors: errors.slice(0, 20), manifest, manifestPartial, manifestListingTruncated, complete, remaining: complete ? 0 : Math.max(remaining, truncated || manifestPartial || manifestListingTruncated ? 1 : 0) };
    },
  },
  {
    name: "copy_prefix",
    description: "Server-side folder copy (rclone copy equivalent): duplicate every key under one content-files/ folder to another path without round-tripping bytes through the client. Pure file op — run backfill_folder/adopt_folder on the destination to adopt the copies. overwrite:true replaces live destination files, so it parks for human approval (re-call with approvalId; each call, including a cursor continuation, parks its own). (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Source folder prefix, e.g. content-files/qbank/cardio/" },
        to: { type: "string", description: "Destination folder prefix, e.g. content-files/qbank/cardio-v2/" },
        limit: { type: "number", description: "Keys per call (1-40, default 15). Re-call with the returned cursor until complete:true." },
        cursor: { type: "string", description: "Resume cursor from a previous incomplete call" },
        overwrite: { type: "boolean", description: "Replace destination keys that already exist (human approval required). Without it they are skipped and counted in skippedExisting — a copy never silently overwrites a live pack." },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents (overwrite only)"),
      },
      required: ["from", "to"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "copy_prefix");
      const bucket = requireEnv(ctx);
      // One parser for both surfaces: the inline copy used to skip the
      // control-character and length guards, so a prefix refused by HTTP was
      // accepted here.
      let parsed: { from: string; to: string };
      try {
        parsed = parseCopyPrefix(args?.from, args?.to);
      } catch (err) {
        throw new ToolError(err instanceof Error ? err.message : "Invalid prefix");
      }
      const from = parsed.from;
      const to = parsed.to;
      const maxKeys = parseWindowArg("limit", args?.limit, 1, 40, 15);
      const reserve = opReserve(ctx.ledger.cap);
      let copied = 0;
      let skippedLongKeys = 0;
      // Same rule as the HTTP route: never replace an existing destination key
      // without being asked. This loop has none of the publish guards, so an
      // unguarded put destroys a live body with no record.
      const overwrite = parseBooleanFlag(args?.overwrite, false);
      if (overwrite === null) throw new ToolError("overwrite must be a boolean");
      let skippedExisting = 0;
      let overwritten = 0;
      // A non-string cursor used to rescan from the top answering ok.
      if (args?.cursor !== undefined && (typeof args.cursor !== "string" || !args.cursor)) throw new ToolError("cursor must be a non-empty string — omit it to start from the top");
      // Overwriting destination keys destroys live student files
      // with no publish guard or backup — the destructive spelling
      // of this tool parks like delete does. A plain copy into
      // fresh keys stays free.
      if (overwrite || args?.approvalId) {
        // The summary named only the folders and the approval bound
        // nothing server-side: a source file swapped (or a new
        // destination file appearing) after approval was replaced
        // unseen. List this call's window (from the cursor, one
        // bounded page each side — the copy itself takes at most
        // maxKeys from that window) and bind keys+etags.
        let copySummary = "";
        let copyBinding = "";
        if (!ctx.humanApprovalPregranted) {
          const pageOf = async (prefix: string, cursor?: string) => {
            const listed: any = await bucket.list({ prefix, limit: 1000, cursor });
            ctx.ledger.used += 1;
            return {
              objects: (listed?.objects ?? []).map((o: any) => ({ key: String(o.key), etag: o.etag ?? null, size: o.size ?? null })),
              truncated: !!listed?.truncated,
            };
          };
          const srcPage = await pageOf(from, args?.cursor);
          const dstPage = await pageOf(to);
          const dstByRel = new Map(dstPage.objects.map((o: any) => [o.key.slice(to.length), o]));
          const replaced = srcPage.objects
            .map((o: any) => o.key.slice(from.length))
            .filter((rel: string) => rel && !rel.endsWith("/") && dstByRel.has(rel))
            .map((rel: string) => `${to}${rel}`);
          copySummary = ` ${srcPage.objects.length} source file(s) in this window${srcPage.truncated ? " (listing truncated — more beyond)" : ""}; ${replaced.length} existing destination file(s) will be REPLACED${replaced.length ? `: ${replaced.slice(0, 20).join(", ")}${replaced.length > 20 ? `, … +${replaced.length - 20} more` : ""}` : ""}.`;
          copyBinding = approvalFingerprint("copy-prefix", { src: srcPage, dst: dstPage });
        }
        await requireHumanApproval(ctx, "copy_prefix", args,
          `Copy ${from} over ${to}, REPLACING destination files that already exist (up to ${maxKeys} keys this call).${copySummary}`,
          wholeBatchSlice(ctx, "copy_prefix"), { binding: copyBinding });
      }
      let cursor: string | undefined = args?.cursor;
      let complete = false;
      // Same in-flight marker as the HTTP route: while it sits in the
      // destination, a manifest rebuild for that category refuses, so a copy
      // that stopped halfway cannot reach students through another publish.
      const markerKey = `${to}.copy-incomplete`;
      await bucket.put(markerKey, JSON.stringify({ from, to, startedAt: Date.now(), by: ctx.userId }), { httpMetadata: { contentType: "application/json" } });
      ctx.ledger.used += 1;
      // Pages are ATOMIC (fully copied or not started): the page size shrinks
      // to fit the remaining budget, so the resume cursor never skips a key
      // it hasn't processed. maxKeys is approximate (up to one page over).
      for (let page = 0; page < 50; page++) {
        if (copied >= maxKeys) break;
        // 0 means the ledger cannot afford a minimal page — stop rather than
        // `max(1, …)` forcing one that overspends (see copyPageSize).
        const pageLimit = copyPageSize(ctx.ledger, reserve);
        if (pageLimit <= 0) break;
        ctx.ledger.used += 1;
        const listed: any = await bucket.list({ prefix: from, limit: pageLimit, cursor });
        const objs: any[] = listed?.objects || [];
        if (!objs.length && !listed?.truncated) { complete = true; break; }
        for (const o of objs) {
          const rel: string = String(o.key).slice(from.length);
          if (!rel || rel.endsWith("/")) continue;
          const dstKey = to + rel;
          if (r2KeyTooLong(dstKey)) { skippedLongKeys += 1; continue; }
          const existing = await bucket.head(dstKey);
          ctx.ledger.used += 1;
          if (existing) {
            if (!overwrite) { skippedExisting += 1; continue; }
            overwritten += 1;
          }
          const src = await bucket.get(o.key);
          // Streamed end to end — a 200 MB+ pack must never be buffered.
          if (!src || !src.body) continue;
          await bucket.put(dstKey, src.body, { httpMetadata: { contentType: (src as any).httpMetadata?.contentType ?? "application/octet-stream" } });
          ctx.ledger.used += 2;
          copied += 1;
        }
        if (!listed?.truncated) { complete = true; cursor = undefined; break; }
        cursor = listed.cursor;
      }
      if (complete) {
        try { await bucket.delete(markerKey); ctx.ledger.used += 1; } catch { /* the rebuild will refuse, which is the safe direction */ }
      }
      await ctx.audit("mcp_copy_prefix", null, { from, to, copied, skippedLongKeys, skippedExisting, overwritten, overwrite, complete, via: "mcp" });
      return {
        ok: true,
        from,
        to,
        copied,
        skippedLongKeys,
        skippedExisting,
        overwritten,
        overwrite,
        ...(skippedExisting > 0 ? { warning: `${skippedExisting} key(s) already existed at the destination and were left alone. Re-run with overwrite:true to replace them.` } : {}),
        complete,
        remaining: complete ? 0 : 1,
        cursor,
        note: complete ? "Copies are loose files — run backfill_folder/adopt_folder on the destination to adopt them." : "More keys remain — re-call with the same from/to plus cursor.",
      };
    },
  },
  {
    name: "regenerate_manifest_folder",
    description: "Rebuild the manifest for one rclone-uploaded folder (prefix), rescanning the whole subtree (nested subpacks included) without touching other branches. The rebuild publishes loose files in that subtree to students, so human approval is required: call once to park, then re-call with approvalId. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Folder prefix, e.g. content-files/qbank/cardio/" },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["prefix"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "regenerate_manifest_folder");
      // Single parser for both surfaces: the inline copies skipped the
      // control-character and length guards.
      let parsedScope;
      try {
        parsedScope = parseBackfillScope(args?.prefix);
      } catch (err) {
        throw new ToolError(err instanceof Error ? err.message : "Invalid prefix");
      }
      if (!parsedScope) throw new ToolError("prefix required, e.g. content-files/qbank/cardio/");
      const scope = parsedScope.scope;
      const seg = parsedScope.cat;
      if (!ctx.regenerateManifestScope) throw new ToolError("Host scoped manifest rebuilder not wired");
      const loose = await looseFileSet(ctx, [scope]);
      await requireHumanApproval(ctx, "regenerate_manifest_folder", args,
        `Rebuild the manifest for ${scope} (whole subtree) — loose files there become student-visible (${loose.summary}).`,
        wholeBatchSlice(ctx, "regenerate_manifest_folder"), { binding: loose.binding });
      const folder = scope.slice(`content-files/${seg}/`.length).replace(/\/+$/g, "");
      const res = await ctx.regenerateManifestScope(seg, folder);
      await ctx.audit("mcp_regenerate_manifest_folder", null, { prefix: scope, category: seg, via: "mcp" });
      const staleFolders: string[] = res?.staleFolders ?? [];
      return { ok: true, scope, category: seg, result: "rebuilt", partial: !!res?.partial, listingTruncated: !!res?.listingTruncated, staleFolderCount: staleFolders.length, staleFolders: staleFolders.slice(0, 100) };
    },
  },
  {
    name: "get_article_details",
    description: "Fetch a library article text body along with its sidecar metadata (<basename>.meta.json).",
    inputSchema: {
      type: "object",
      properties: {
        path: str('Relative article path from library, e.g. "pulmonology/asthma.md" or "cardiology/stemi.html"'),
      },
      required: ["path"],
    },
    async run(ctx, args) {
      authoringCohort(ctx, "get_article_details", { read: true });
      const rel = typeof args?.path === "string" ? args.path.replace(/^\/+/, "") : "";
      if (!rel || rel.includes("..") || rel.includes("\\")) throw new ToolError("Invalid article path");
      const fileKey = `content-files/library/${rel}`;
      const slash = rel.lastIndexOf("/");
      const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
      const base = slash >= 0 ? rel.slice(slash + 1) : rel;
      const dot = base.lastIndexOf(".");
      const sidecarKey = `content-files/library/${dir}${dot > 0 ? base.slice(0, dot) : base}.meta.json`;

      const [body, sidecarRaw] = await Promise.all([ctx.r2Get(fileKey), ctx.r2Get(sidecarKey)]);
      if (body == null) throw new ToolError(`Article file '${rel}' not found`);
      let sidecarMeta: any = null;
      if (sidecarRaw) {
        try {
          sidecarMeta = JSON.parse(sidecarRaw);
        } catch {}
      }
      return { path: rel, fileKey, body, sidecarKey, sidecarMeta };
    },
  },
  {
    name: "update_article_metadata",
    description: "Update the sidecar metadata (<basename>.meta.json) for a library article without touching the body. The sidecar is student-facing and the library manifest is rebuilt from it, so human approval is required: call once to park, then re-call with approvalId. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        path: str('Relative article path, e.g. "pulmonology/asthma.md"'),
        title: str("Article title"),
        specialty: str("Medical specialty (e.g. Pulmonology)"),
        system: str("Body system (e.g. Respiratory)"),
        readTimeMin: { type: "number", description: "Estimated read time in minutes" },
        tags: { type: "array", items: { type: "string" }, description: "Search tags" },
        lang: { type: "string", enum: ["en", "ar"], description: "Language code" },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["path"],
    },
    async run(ctx, args) {
      requireWholeBatchPublish(ctx, "update_article_metadata");
      const rel = typeof args?.path === "string" ? args.path.replace(/^\/+/, "") : "";
      if (!rel || rel.includes("..") || rel.includes("\\")) throw new ToolError("Invalid article path");
      const slash = rel.lastIndexOf("/");
      const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
      const base = slash >= 0 ? rel.slice(slash + 1) : rel;
      const dot = base.lastIndexOf(".");
      const sidecarKey = `content-files/library/${dir}${dot > 0 ? base.slice(0, dot) : base}.meta.json`;

      // Present-but-unusable fields refuse before any read/write: a
      // numeric title was coerced, readTimeMin clamped, a non-array
      // tags / unknown lang silently dropped, all answering ok.
      for (const field of ["title", "specialty", "system"] as const) {
        if (args[field] !== undefined && typeof args[field] !== "string") throw new ToolError(`${field} must be a string`);
      }
      if (args.readTimeMin !== undefined) parseWindowArg("readTimeMin", args.readTimeMin, 1, 600, 5);
      if (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.some((t: unknown) => typeof t !== "string"))) {
        throw new ToolError("tags must be an array of strings");
      }
      if (args.lang !== undefined && args.lang !== "en" && args.lang !== "ar") throw new ToolError('lang must be "en" or "ar"');
      const existingRaw = await ctx.r2Get(sidecarKey);
      let meta: Record<string, any> = {};
      if (existingRaw) {
        try {
          meta = JSON.parse(existingRaw);
        } catch {}
      }
      if (args.title !== undefined) meta.title = args.title.trim();
      if (args.specialty !== undefined) meta.specialty = args.specialty.trim();
      if (args.system !== undefined) meta.system = args.system.trim();
      if (args.readTimeMin !== undefined) meta.readTimeMin = args.readTimeMin;
      if (args.tags !== undefined) meta.tags = args.tags.filter(Boolean);
      if (args.lang !== undefined) meta.lang = args.lang;

      // The sidecar + manifest rebuild reach students like a hotfix;
      // park with the field-level diff the human is approving.
      const beforeMeta: Record<string, any> = (() => {
        try { return existingRaw ? JSON.parse(existingRaw) : {}; } catch { return {}; }
      })();
      const diffs = ["title", "specialty", "system", "readTimeMin", "tags", "lang"]
        .filter((f) => JSON.stringify(beforeMeta[f] ?? null) !== JSON.stringify(meta[f] ?? null))
        .map((f) => `${f}: ${approvalExcerpt(beforeMeta[f] ?? "(unset)", 80)} → ${approvalExcerpt(meta[f] ?? "(unset)", 80)}`);
      await requireHumanApproval(ctx, "update_article_metadata", args,
        `Update published article metadata for ${rel} and rebuild the library manifest${diffs.length ? ` — ${diffs.join("; ")}` : " (no field changes)"}.`,
        wholeBatchSlice(ctx, "update_article_metadata"),
        { binding: approvalFingerprint("article-meta", { sidecarKey, before: existingRaw == null ? null : await sha1Hex(existingRaw) }) });

      const payload = JSON.stringify(meta, null, 2);
      await ctx.r2Put(sidecarKey, payload, "application/json");

      // Auto-trigger incremental manifest update
      if (ctx.updateManifestIncremental) {
        try {
          await ctx.updateManifestIncremental("library", dir ? [dir.replace(/\/$/, "")] : undefined);
        } catch {}
      }
      await ctx.audit("mcp_update_article_metadata", null, { path: rel, sidecarKey, meta, via: "mcp" });
      return { ok: true, sidecarKey, meta };
    },
  },
  {
    name: "search_content",
    description: "Search managed content objects by title, keywords, or status. You search your own objects plus your publish slice (a batch_admin searches their batch/semester); a full admin token searches every user's.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Search term"),
        contentType: { type: "string", enum: [...CONTENT_TYPES] },
        status: { type: "string", enum: ["draft", "pending", "rejected", "published", "all"] },
        language: { type: "string", enum: ["en", "ar"], description: "Filter by content language" },
        limit: { type: "number", description: "Max results, 1-100 (default 50)" },
      },
      required: ["query"],
    },
    async run(ctx, args) {
      const q = typeof args?.query === "string" ? args.query.trim() : "";
      if (!q) throw new ToolError("query required");
      const contentTypeFilter = parseOptionalEnum(args?.contentType, CONTENT_TYPES);
      if (contentTypeFilter === null) throw new ToolError(`contentType must be one of ${CONTENT_TYPES.join(", ")}`);
      const statusFilter = parseOptionalEnum(args?.status, ["draft", "pending", "rejected", "published", "all"] as const);
      if (statusFilter === null) throw new ToolError("status must be draft, pending, rejected, published or all");
      const languageFilter = parseOptionalEnum(args?.language, ["en", "ar"] as const);
      if (languageFilter === null) throw new ToolError('language must be "en" or "ar"');
      const like = `%${escapeLike(q)}%`;
      const params: any[] = [like];
      let sql = "SELECT id, content_type, title, language, status, target_path, published_r2_key, created_at, updated_at FROM content_objects WHERE title LIKE ? ESCAPE '\\'";
      // Same shelf rule as list_content_objects: own packs in the
      // author slice plus the publish slice; another author's metadata
      // outside it is not a content_admin's to read.
      const shelf = contentShelfClause(ctx, "cohort_id", "semester_id", "created_by");
      sql += shelf.clause;
      params.push(...shelf.params);
      if (contentTypeFilter) {
        sql += " AND content_type = ?";
        params.push(contentTypeFilter);
      }
      if (statusFilter && statusFilter !== "all") {
        sql += " AND status = ?";
        params.push(statusFilter);
      }
      if (languageFilter) {
        sql += " AND language = ?";
        params.push(languageFilter);
      }
      const limit = parseWindowArg("limit", args?.limit, 1, 100, 50);
      sql += " ORDER BY updated_at DESC LIMIT ?";
      params.push(limit);
      const rows = await ctx.env.DB.prepare(sql).bind(...params).all();
      return { query: q, count: rows.results?.length ?? 0, items: rows.results ?? [] };
    },
  },
  {
    name: "read_config",
    description: "Read the current platform site configuration (_osler.config.json). (Admin only).",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      requireInstanceDoor(ctx, "read_config");
      if (ctx.getConfig) return ctx.getConfig();
      const raw = await ctx.r2Get("_osler.config.json");
      if (!raw) throw new ToolError("Config file not found in storage");
      return JSON.parse(raw);
    },
  },
  {
    name: "update_config",
    description: "Update platform site configuration (_osler.config.json). Human approval required: the first call parks the change (changed sections plus any AI key-routing host/model changes) for a human to approve in Settings → AI Agents, then re-call with the same config plus approvalId. The config decides which hosts stored AI keys are sent to, so no token rewrites it on its own say-so. (Admin only, instance door).",
    inputSchema: {
      type: "object",
      properties: {
        config: { type: "object", description: "Complete updated config object" },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["config"],
    },
    async run(ctx, args) {
      requireInstanceDoor(ctx, "update_config");
      // The same envelope as the admin door (config-validation.ts): this
      // tool used to check a subset and accept an ARRAY as the whole
      // config, an unknown section, and a secret stored under a public
      // section — every one of which the admin PUT refused. One validator,
      // whoever is saving.
      const serialized = JSON.stringify(args.config, null, 2) ?? "";
      if (serialized.length > MAX_CONFIG_BYTES) {
        throw new ToolError(`config too large — up to ${MAX_CONFIG_BYTES / 1_000_000} MB serialized`);
      }
      const verdict = validateConfigDocument(args.config);
      if (!verdict.ok) {
        const label = verdict.code === "invalid_ai_config" ? "Invalid ai config" : "Invalid config";
        throw new ToolError(`${label}: ${verdict.errors.join("; ")}`);
      }
      // Name what actually changed — in the approval summary a human
      // reads before this may land, and in the audit row after it does.
      // An unreadable previous document no longer just loses the audit
      // detail: the summary says so, and the human decides knowing the
      // diff could not be computed. It never skips the gate below.
      let changedKeys: string[] | undefined;
      let sensitive: ReturnType<typeof sensitiveConfigChanges> = [];
      let previousUnreadable = false;
      let previousFingerprint = "unread";
      try {
        const previous = ctx.getConfig
          ? await ctx.getConfig()
          : JSON.parse((await ctx.r2Get("_osler.config.json")) ?? "null");
        previousFingerprint = approvalFingerprint("config-before", previous ?? null);
        if (isConfigRecord(previous)) {
          changedKeys = changedConfigKeys(previous, args.config as Record<string, unknown>);
          sensitive = sensitiveConfigChanges(previous, args.config as Record<string, unknown>);
        } else if (previous !== null && previous !== undefined) {
          previousUnreadable = true;
        } else {
          // No stored document yet: every key-routing field in the
          // proposal is an addition a human should see named.
          sensitive = sensitiveConfigChanges({}, args.config as Record<string, unknown>);
        }
      } catch { previousUnreadable = true; }
      // Human approval outside the agent, like delete/publish: this
      // document names the hosts stored instance/student AI keys are
      // sent to (custom-provider baseUrls, gatewayUrls), so a stolen
      // or prompt-injected system token must not repoint them alone.
      // The in-panel assistant is unaffected — its signed-proposal
      // confirm sets humanApprovalPregranted, the human already there.
      const sections = changedKeys?.length ? changedKeys.join(", ") : "no section changes detected";
      const sensitiveLines = sensitive.map(formatSensitiveConfigChange);
      let summary = `Update instance config (${sections})`;
      if (previousUnreadable) summary += " — WARNING: current config unreadable, diff unavailable";
      if (sensitiveLines.length) {
        summary += `. Key-routing: ${sensitiveLines.join("; ")}`;
      }
      if (summary.length > 4000) {
        // Keep the key-routing lines whole where they fit and count the
        // rest: a truncated origin is a summary a human cannot judge.
        const kept: string[] = [];
        let used = `Update instance config (${sections}). Key-routing: `.length;
        for (const line of sensitiveLines) {
          if (used + line.length + 2 > 3970) break;
          kept.push(line);
          used += line.length + 2;
        }
        if (!kept.length && sensitiveLines.length) {
          kept.push(`${sensitiveLines[0].slice(0, 400)}…`);
        }
        const rest = sensitiveLines.length - kept.length;
        summary = `Update instance config (${sections})${previousUnreadable ? " — WARNING: current config unreadable, diff unavailable" : ""}. Key-routing: ${kept.join("; ")}${rest ? `; +${rest} more key-routing change(s)` : ""}`.slice(0, 4000);
      }
      await requireHumanApproval(ctx, "update_config", args, summary, { cohortId: null, semesterId: null },
        { binding: previousFingerprint });
      if (ctx.putConfig) {
        await ctx.putConfig(args.config);
      } else {
        await ctx.r2Put("_osler.config.json", serialized, "application/json");
      }
      const hostChanges = sensitive
        .filter((change) => change.host)
        .slice(0, 20)
        .map(({ label, before, after }) => ({ label, before, after }));
      await ctx.audit("mcp_update_config", null, {
        via: "mcp",
        ...(changedKeys ? { changedKeys } : {}),
        ...(hostChanges.length ? { hostChanges } : {}),
      });
      return { ok: true };
    },
  },
  {
    name: "curriculum_read",
    description: "Read the instance curriculum — the admin-defined folder → lecture tree the Study Tracker imports from, with per-lecture links to Osler content and pre-seeded to-dos. Use view:'summary' for just counts and root folders; the default returns the full document (tree, courses mirror, tracks) plus a flat lecture list. (Admin or content_admin only.)",
    scopes: ["admin", "content_admin"],
    inputSchema: {
      type: "object",
      properties: {
        view: { type: "string", enum: ["full", "summary"], description: "Default 'full'. 'summary' returns only counts, root folders and updatedAt — cheap for orientation before a full read." },
      },
    },
    async run(ctx, args) {
      if (ctx.scope === "student") throw new ToolError("curriculum_read requires an admin or content_admin API token (current scope: 'student').");
      authoringCohort(ctx, "curriculum_read", { read: true });
      const doc = await readCurriculumDoc(ctx.env as MinimalEnv);
      const tree = doc.tree;
      // Flat walk in document order — an agent links "Lecture 3: Heart
      // Failure" by name; give it the path + payload without guessing dups.
      const lectures: Array<Record<string, unknown>> = [];
      let folders = 0;
      const roots: Array<Record<string, unknown>> = [];
      const walk = (nodes: any[], path: string[], root?: Record<string, unknown>) => {
        for (const n of nodes) {
          if (!n || typeof n !== "object") continue;
          if (n.type === "folder") {
            folders++;
            const thisRoot = path.length === 0 && root ? root : undefined;
            walk(Array.isArray(n.children) ? n.children : [], [...path, String(n.name ?? n.id ?? "folder")], thisRoot ?? root);
          } else {
            const lecture = { id: n.id ?? null, name: n.name ?? null, type: "lecture", path: path.join(" › "), subject: n.subject ?? null, date: n.date ?? null, links: n.links ?? [], todos: n.todos ?? [] };
            lectures.push(lecture);
            if (root) root.lectureCount = ((root.lectureCount as number) ?? 0) + 1;
          }
        }
      };
      for (const n of tree) {
        if (n?.type !== "folder") continue;
        folders++; // root folders are iterated here, not inside walk()
        const root = { id: n.id, name: n.name, lectureCount: 0 };
        roots.push(root);
        walk(Array.isArray(n.children) ? n.children : [], [String(n.name ?? n.id)], root);
      }
      // Loose root lectures have no folder path but still belong in the walk.
      walk(tree.filter((n: any) => n?.type !== "folder"), []);
      const counts = {
        folders,
        lectures: lectures.length,
        links: lectures.reduce((s, l) => s + (Array.isArray(l.links) ? l.links.length : 0), 0),
        todos: lectures.reduce((s, l) => s + (Array.isArray(l.todos) ? l.todos.length : 0), 0),
      };
      if (args?.view === "summary") return { counts, roots, updatedAt: doc.updatedAt };
      // Return the whole doc shape so an agent can write it back verbatim and
      // the legacy courses mirror / tracks are never silently dropped.
      return {
        schemaVersion: doc.schemaVersion,
        tracks: doc.tracks,
        tree,
        courses: doc.courses,
        lectures,
        counts,
        updatedAt: doc.updatedAt,
        updatedBy: doc.updatedBy,
      };
    },
  },
  {
    name: "curriculum_write",
    description: "Replace the curriculum tree (folders → lectures) and store it, deriving the legacy flat courses mirror. Pass `tracks` from curriculum_read to keep them; omitting it clears them. Lecture fields: id, name, optional subject, date (YYYY-MM-DD), todos [{text, link?}], links [{kind qbank|flashcard|osce|video|library|external, uid, title?}] — non-external links REQUIRE the published content uid (external links require url instead). Exam packs are never public content. Read curriculum_read first. Whole-tree replacement is student-visible, so human approval is required: call once to park, then re-call with approvalId. (Instance admin or the cohort batch_admin only.)",
    scopes: ["admin", "content_admin"],
    inputSchema: {
      type: "object",
      properties: {
        tree: { type: "array", description: "Full replacement tree: nodes are {id, type:'folder', name, children} folders or {id, type:'lecture', name, subject?, date?, todos?, links?} lectures" },
        tracks: { type: "array", description: "Optional curriculum tracks to preserve. curriculum_read returns them; omitting this key clears them." },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["tree"],
    },
    async run(ctx, args) {
      // Same gate as PUT /v1/admin/curriculum: replacing the cohort's whole
      // teaching plan is publish-tier work, not authoring. A plain
      // content_admin could otherwise wipe it through MCP alone.
      requireWholeBatchPublish(ctx, "curriculum_write");
      const tree = args?.tree;
      if (!Array.isArray(tree)) throw new ToolError("tree must be an array of folder/lecture nodes");
      // Validate before parking, so a malformed tree refuses instead
      // of asking a human to approve a write that cannot land. The
      // validator normalizes defaults into the nodes; the re-call
      // validates the same way, so the approval hash still matches.
      try {
        validateCurriculumTree(tree);
      } catch (err) {
        throw new ToolError(err instanceof Error ? err.message : "Invalid curriculum tree");
      }
      const counts = countTreeNodes(tree);
      const topNames = tree.map((n: any) => String(n?.name ?? n?.id ?? "?")).join(", ");
      const beforeDoc = ctx.humanApprovalPregranted ? null
        : await readCurriculumDoc(ctx.env as MinimalEnv).catch(() => null);
      const beforeCounts = beforeDoc ? countTreeNodes(beforeDoc.tree) : null;
      await requireHumanApproval(ctx, "curriculum_write", args,
        `Replace the whole curriculum tree${beforeCounts ? ` (currently ${beforeCounts.folders} folder(s), ${beforeCounts.lectures} lecture(s))` : ""} with ${counts.folders} folder(s), ${counts.lectures} lecture(s); top level: ${topNames}${Array.isArray(args?.tracks) ? `, keeping ${args.tracks.length} track(s)` : ", clearing tracks"}. Students pick the new tree up in the tracker.`,
        wholeBatchSlice(ctx, "curriculum_write"),
        { binding: approvalFingerprint("curriculum-before", beforeDoc ? { tree: beforeDoc.tree, tracks: beforeDoc.tracks, updatedAt: beforeDoc.updatedAt } : null) });
      // Validate + write the dedicated doc (its own R2 file — the config
      // envelope is no longer touched by curriculum edits).
      try {
        // curriculum_read returns tracks too — preserve them on a read→write
        // round-trip instead of silently wiping the web admin's tracks.
        const tracks = Array.isArray(args?.tracks) ? args.tracks : [];
        await writeCurriculumDoc(ctx.env as MinimalEnv, { tree, tracks }, ctx.userId);
      } catch (err) {
        throw new ToolError(err instanceof Error ? err.message : "Invalid curriculum tree");
      }
      const { lectures, folders } = countTreeNodes(tree);
      await ctx.audit("mcp_curriculum_write", null, { via: "mcp", lectures, folders });
      return { ok: true, lectures, folders };
    },
  },

  // ─── Read-only context & observability tools (both tiers) ────────────────

  {
    name: "get_instance_overview",
    description:
      "Instance snapshot for orienting an agent session: token scope + username, content object counts by status and by engine type, pending-review count, user/session totals (admin scope), and the current student-facing content version stamp. Call this first when unsure what the instance holds. (User counts admin-only.)",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      // By-status, by-type and (admin only) user counts in one
      // statement (was two or three parallel reads).
      const scope = overviewScopeClause(ctx);
      const { counts, types, users } = await readInstanceOverviewCounts(ctx.env.DB, {
        includeUsers: ctx.scope === "admin" && !workspaceIsNamed(ctx),
        where: scope.clause,
        params: scope.params,
      });
      return {
        you: { username: ctx.username, scope: ctx.scope },
        contentObjects: counts,
        contentByType: types,
        pendingReview: counts.pending ?? 0,
        ...(users !== null ? { users } : {}),
        contentVersion: ctx.readContentVersion ? await ctx.readContentVersion() : null,
        versioning: "Manifests are stamped with a version; students receive new content within ~90s or on their next hub visit — no republish needed for them to see changes.",
      };
    },
  },
  {
    name: "list_review_queue",
    description:
      "List content awaiting review (status pending), or recently rejected items (status rejected) whose feedback needs addressing. Start here for triage; approve_content / reject_content act on these ids.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "rejected"], description: "Queue to list (default pending)" },
      },
    },
    async run(ctx, args) {
      // status: "approved" used to list the pending queue answering ok.
      const statusFilter = parseOptionalEnum(args?.status, ["pending", "rejected"] as const);
      if (statusFilter === null) throw new ToolError("status must be pending or rejected");
      const status = statusFilter ?? "pending";
      // The queue a batch_admin triages in the panel is their publish
      // slice, not only their own submissions; a plain author sees
      // their own. Same shelf predicate as the content list.
      const shelf = contentShelfClause(ctx, "cohort_id", "semester_id", "created_by");
      const scopeFilter = shelf.clause;
      const params: unknown[] = [status, ...shelf.params];
      const rows = await ctx.env.DB.prepare(
        `SELECT id, content_type, title, language, status, target_path, rejection_reason, submitted_at, updated_at FROM content_objects WHERE status = ? ${scopeFilter} ORDER BY updated_at DESC LIMIT 100`,
      )
        .bind(...params)
        .all();
      return { status, count: rows.results?.length ?? 0, items: rows.results ?? [] };
    },
  },
  {
    name: "get_audit_trail",
    description:
      "Recent audit entries (all mcp_* actions included) for tracing who changed what and when — the accountability record after any destructive or publish action. Filterable by action name.",
    inputSchema: {
      type: "object",
      properties: {
        action: str("Filter by exact action name (e.g. mcp_delete_object, mcp_publish_content)"),
        page: { type: "number", description: "1-based page (50 per page)" },
      },
    },
    async run(ctx, args) {
      requireInstanceDoor(ctx, "get_audit_trail");
      if (!ctx.getAuditTrail) throw new ToolError("Audit trail not wired on this host");
      const page = parseWindowArg("page", args?.page, 1, 100000, 1);
      // A non-string/blank action used to drop the filter and list every
      // action answering ok.
      if (args?.action !== undefined && (typeof args.action !== "string" || !args.action.trim())) throw new ToolError("action must be a non-empty string — omit it to list every action");
      const action = typeof args?.action === "string" ? args.action.trim() : undefined;
      const { items, total } = await ctx.getAuditTrail({ page, action });
      return { page, total, count: items.length, items };
    },
  },
  {
    name: "get_analytics_overview",
    description: "Traffic and health aggregates over the last N days (page views, sessions, JS errors, web vitals, API calls, route changes, plus 24h figures). Same numbers as the admin analytics dashboard. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "number", description: "Lookback window: 1, 7, or 30 days (default 7)" },
      },
    },
    async run(ctx, args) {
      requireInstanceDoor(ctx, "get_analytics_overview");
      if (!ctx.getAnalyticsOverview) throw new ToolError("Analytics store not wired on this host");
      // days:14/"7"/null used to read a 7-day window answering ok.
      if (args?.days !== undefined && args.days !== 1 && args.days !== 7 && args.days !== 30) throw new ToolError("days must be 1, 7 or 30 — omit it for the default (7)");
      const days = args?.days ?? 7;
      return { days, ...(await ctx.getAnalyticsOverview(days)) };
    },
  },
  {
    name: "get_js_errors",
    description: "Recent client-side JS errors grouped by message with counts, first/last seen timestamps, and affected path/session counts. Use it to triage frontend crashes without opening the admin dashboard. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "number", description: "Lookback window in days, 1-30 (default 7)" },
        limit: { type: "number", description: "Max error groups, 1-100 (default 20)" },
      },
    },
    async run(ctx, args) {
      requireInstanceDoor(ctx, "get_js_errors");
      if (!ctx.getJsErrors) throw new ToolError("Analytics store not wired on this host");
      const days = parseWindowArg("days", args?.days, 1, 30, 7);
      const limit = parseWindowArg("limit", args?.limit, 1, 100, 20);
      const items = await ctx.getJsErrors({ since: Date.now() - days * 86_400_000, limit });
      return { days, count: items.length, items };
    },
  },
  // ─── Support tickets (admin triage) ──────────────────────────────────────
  // list → get (context tells you exactly what the reporter saw) → fix the
  // content → update_ticket with a reply. Resolving means the fix is live.

  {
    name: "list_tickets",
    description:
      "List support tickets in a compact triage view: id, status, version (for update_ticket's optimistic guard), category, source, reporter, subject and a message preview. Full report, attached interaction context and thread ride along only on get_ticket. (Instance admin, or a batch_admin for their batches' tickets).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open", "in_progress", "resolved", "all"], description: "Filter by status (default all)" },
        category: { type: "string", enum: ["bug", "content", "feature", "other"], description: "Filter by category" },
        q: str("Subject or message substring search"),
        limit: { type: "number", description: "Rows per call, 1-50 (default 20)" },
      },
    },
    async run(ctx, args) {
      const ticketScope = requireTicketScope(ctx, "list_tickets");
      const statusFilter = parseOptionalEnum(args?.status, ["open", "in_progress", "resolved", "all"] as const);
      if (statusFilter === null) throw new ToolError("status must be open, in_progress, resolved or all");
      const status = statusFilter && statusFilter !== "all" ? statusFilter : null;
      const category = parseOptionalEnum(args?.category, ["bug", "content", "feature", "other"] as const) ?? null;
      if (category === null && args?.category !== undefined) throw new ToolError("category must be bug, content, feature or other");
      if (args?.q !== undefined && (typeof args.q !== "string" || args.q.trim().length > 100)) throw new ToolError("q must be a string of at most 100 characters");
      const q = typeof args?.q === "string" && args.q.trim() ? args.q.trim() : null;
      const limit = parseWindowArg("limit", args?.limit, 1, 50, 20);
      const where = ["t.deleted_at IS NULL"];
      const params: unknown[] = [];
      if (status) { where.push("t.status = ?"); params.push(status); }
      if (category) { where.push("t.category = ?"); params.push(category); }
      if (q) { where.push(`(t.subject LIKE ? ESCAPE '\\' OR t.message LIKE ? ESCAPE '\\')`); params.push(`%${escapeLike(q)}%`, `%${escapeLike(q)}%`); }
      if (ticketScope.clause) { where.push(ticketScope.clause.replace(/^ AND /, "")); params.push(...ticketScope.params); }
      // Page and per-status counts in one statement (was two
      // parallel reads).
      const { rows, countsByStatus } = await readMcpTicketPage(ctx.env.DB, {
        where: where.join(" AND "),
        params,
        limit,
        countsClause: ticketScope.clause,
        countsParams: ticketScope.params,
      });
      const items = (rows as any[]).map((r) => ({
        id: r.id,
        status: r.status,
        version: Number.isFinite(r.version) ? r.version : 1,
        category: r.category,
        source: r.source,
        reportedBy: r.user_id ? (r.username ?? r.user_id) : "guest",
        subject: r.subject,
        messagePreview: typeof r.message === "string" ? r.message.slice(0, 160) : null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
      return { counts: countsByStatus, count: items.length, items };
    },
  },
  {
    name: "get_ticket",
    description:
      "One support ticket in full: the report message, the attached context (e.g. the exact QBank question the reporter flagged), reporter information, admin reply, and the whole thread. Pairs with list_tickets for triage and update_ticket to reply/resolve. (Instance admin, or a batch_admin for their batches' tickets).",
    inputSchema: { type: "object", properties: { id: str("Ticket id (from list_tickets)") }, required: ["id"] },
    async run(ctx, args) {
      requireTicketScope(ctx, "get_ticket");
      const id = typeof args?.id === "string" && args.id.length > 0 && args.id.length <= 64 && !/[\x00-\x1f\x7f]/.test(args.id) ? args.id : null;
      if (!id) throw new ToolError("Valid ticket id required");
      const row = await ctx.env.DB.prepare("SELECT * FROM support_tickets WHERE id = ? AND deleted_at IS NULL").bind(id).first<any>();
      if (!row) throw new ToolError("Ticket not found");
      await requireTicketInScope(ctx, "get_ticket", id);
      const threadId = typeof row.thread_id === "string" && row.thread_id ? row.thread_id : id;
      let context: unknown = null;
      try { context = row.context ? JSON.parse(row.context) : null; } catch { context = null; }
      let messages: any[] = [];
      try {
        const mrows = await ctx.env.DB.prepare(
          "SELECT author_type, author_id, message, created_at FROM support_messages WHERE thread_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, id ASC",
        ).bind(threadId).all<any>();
        messages = ((mrows.results ?? []) as any[]).map((m) => ({
          authorType: m.author_type === "admin" ? "admin" : "user",
          message: m.message,
          createdAt: m.created_at,
        }));
      } catch {
        // support_messages may not exist yet on an unmigrated instance — the
        // ticket itself is still returned intact.
      }
      return {
        id: row.id,
        threadId,
        status: row.status,
        version: Number.isFinite(row.version) ? row.version : 1,
        category: row.category,
        source: row.source,
        reportedBy: { userId: row.user_id ?? null, username: row.username ?? null },
        subject: row.subject,
        message: row.message ?? null,
        context,
        reply: row.reply ?? null,
        messages,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        resolvedAt: row.resolved_at ?? null,
      };
    },
  },
  {
    name: "update_ticket",
    description:
      "Act on a support ticket: set status (in_progress while you work, resolved when the fix is live) and/or reply to the reporter. expectedVersion guards against clobbering another admin's edit — a mismatch is refused, not merged. Resolve only after the fix actually landed; a resolved ticket with no reply tells the reporter nothing. Mirrors the change into the SUPPORT thread and pokes the reporter's devices. (Instance admin, or a batch_admin for their batches' tickets).",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Ticket id"),
        expectedVersion: { type: "number", description: "version you last read (list_tickets / get_ticket) — refused on mismatch" },
        status: { type: "string", enum: ["open", "in_progress", "resolved"], description: "New status (optional)" },
        reply: str("Message to the reporter, ≤2000 chars — lands in the support thread (optional)"),
      },
      required: ["id", "expectedVersion"],
    },
    async run(ctx, args) {
      requireTicketScope(ctx, "update_ticket");
      const id = typeof args?.id === "string" && args.id.length > 0 && args.id.length <= 64 && !/[\x00-\x1f\x7f]/.test(args.id) ? args.id : null;
      if (!id) throw new ToolError("Valid ticket id required");
      if (!Number.isInteger(args?.expectedVersion)) throw new ToolError("expectedVersion (number) is required — read it from list_tickets or get_ticket");
      // A present-but-unknown status used to be dropped while the reply
      // landed (and the version bumped), so "closed" answered ok with
      // the ticket still open; a non-string reply was dropped the same
      // way, and an over-long one was silently cut at 2000 chars.
      const status = parseOptionalEnum(args?.status, ["open", "in_progress", "resolved"] as const) ?? null;
      if (status === null && args?.status !== undefined) throw new ToolError("status must be open, in_progress or resolved");
      if (args?.reply !== undefined && args.reply !== null && typeof args.reply !== "string") throw new ToolError("reply must be a string");
      if (typeof args?.reply === "string" && !args.reply.trim()) throw new ToolError("reply must not be empty — omit it when there is no message");
      if (typeof args?.reply === "string" && args.reply.trim().length > 2000) throw new ToolError("reply must be at most 2000 characters");
      const reply = args?.reply === null || args?.reply === undefined
        ? undefined
        : args.reply.trim();
      if (!status && reply === undefined) throw new ToolError("Nothing to update — pass status and/or reply");
      const expected = Number(args.expectedVersion);

      // reply rides along: a status-only update preserves the stored
      // reply below, and without the column that read undefined and
      // cleared it.
      const existing = await ctx.env.DB.prepare("SELECT id, thread_id, status, version, user_id, reply FROM support_tickets WHERE id = ? AND deleted_at IS NULL").bind(id).first<any>();
      if (!existing) throw new ToolError("Ticket not found");
      await requireTicketInScope(ctx, "update_ticket", id);
      if (expected !== Number(existing.version ?? 1)) {
        throw new ToolError(
          `Ticket changed since you read it (it is at v${Number(existing.version ?? 1)}, you expected v${expected}). Re-read with get_ticket and decide again.`,
        );
      }
      const nextStatus = status ?? (["open", "in_progress", "resolved"].includes(existing.status as string) ? existing.status : "open");
      const nextReply = reply === undefined ? existing.reply ?? null : reply;
      const t = now();
      // The WHERE-version clause makes the write repeat the check atomically —
      // a concurrent update between the read and here lands zero rows, not a
      // clobbered ticket.
      const update = await ctx.env.DB.prepare(
        "UPDATE support_tickets SET status = ?, reply = ?, updated_at = ?, resolved_at = ?, version = COALESCE(version, 0) + 1 WHERE id = ? AND COALESCE(version, 1) = ?",
      ).bind(nextStatus, nextReply, t, nextStatus === "resolved" ? t : null, id, expected).run();
      if ((update.meta?.changes ?? 0) === 0) {
        throw new ToolError("Ticket changed under you — re-read with get_ticket and retry");
      }
      const threadId = typeof existing.thread_id === "string" && existing.thread_id ? existing.thread_id : id;
      // Mirror to the normalized thread tables the student app reads
      // (same compatibility contract as the admin PATCH route). The message id
      // is deterministic per (ticket, version) so a retried call cannot
      // duplicate the reply; a success never hides a failed mirror from the
      // caller. The student-facing reply lives in this mirror, not the legacy
      // ticket row — a silently skipped UPDATE would strand the message.
      let threadSynced = true;
      try {
        const threadUpdate = ctx.env.DB.prepare(
          "UPDATE support_threads SET status = ?, version = COALESCE(version, 0) + 1, updated_at = ?, resolved_at = ? WHERE id = ? AND deleted_at IS NULL",
        ).bind(nextStatus, t, nextStatus === "resolved" ? t : null, threadId);
        const messageInsert = nextReply
          ? ctx.env.DB.prepare(
              "INSERT OR IGNORE INTO support_messages (id, thread_id, author_type, author_id, message, created_at) VALUES (?, ?, 'admin', NULL, ?, ?)",
            ).bind(`${id}:admin:${await sha1Hex(`${id}\u0000${nextReply}`)}`, threadId, nextReply, t)
          : null;
        await ctx.env.DB.batch(messageInsert ? [threadUpdate, messageInsert] : [threadUpdate]);
      } catch (e: any) {
        threadSynced = false;
        ctx.log.warn("support thread mirror failed", { error: String(e?.message ?? e) });
      }
      // Best-effort live poke to the reporter's other devices; without the
      // binding the app simply finds the reply on its next poll.
      if (existing.user_id && ctx.env.USER_SYNC_HUB) {
        void ctx.env.USER_SYNC_HUB.getByName(String(existing.user_id)).notifySupport("", threadId).catch(() => {});
      }
      await ctx.audit("mcp_update_ticket", id, { status: nextStatus, replied: nextReply != null, threadSynced, via: "mcp" });
      return {
        ok: true,
        id,
        threadId,
        status: nextStatus,
        version: Number(existing.version ?? 1) + 1,
        replied: nextReply != null,
        threadSynced,
        ...(threadSynced ? {} : { warning: "The ticket was updated but the support-thread mirror failed — the student's thread view may not show the reply. Re-read with get_ticket and call update_ticket again to re-send." }),
      };
    },
  },
  {
    name: "get_content_version",
    description:
      "The current content version stamp. It advances on every publish/unpublish/delete/hotfix — students' clients detect the change and cache-bust their manifests, so newly published content reaches them without a hard refresh.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      const version = ctx.readContentVersion ? await ctx.readContentVersion() : null;
      return { version, note: "No version yet means no managed manifest write has happened since versioning shipped." };
    },
  },
];

export function findTool(name: string): ToolDef | undefined {
  return ALL_TOOLS.find((t) => t.name === name);
}

/** The full catalog: content/sync/admin tools plus the exam-mode,
 *  student-scope and admin-only (people, access, batch undo) suites. */
export const ALL_TOOLS: ToolDef[] = [...TOOLS, ...EXAM_TOOLS, ...FOLDER_ICON_TOOLS, ...STUDENT_TOOLS, ...ADMIN_TOOLS, ...OPS_TOOLS];
