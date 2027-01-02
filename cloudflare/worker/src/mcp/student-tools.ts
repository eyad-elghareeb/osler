/**
 * Student-scope MCP tools — the self-service study-assistant suite.
 *
 * Three hard guarantees, enforced by construction:
 * 1. Everything touches ONLY the token owner's own data. Organize tools go
 *    through the real sync write path (ctx.syncWrite → the worker's
 *    applySyncPush), so they converge with the app's own pushes, honor the
 *    same per-record merge and quota, and poke the student's devices.
 * 2. Published-content reads are capped: content_search lists manifest
 *    indexes only (titles/counts, never bodies); search_published_questions
 *    returns one index snippet per hit, capped at 20 hits per call, and only
 *    for packs the published manifests still list; question_read returns a
 *    bounded number of stems with correct answers redacted unless explicitly
 *    revealed. No tool in this suite exposes a whole pack, an article body,
 *    or an unbounded record set.
 * 3. All of it shares the invocation subrequest ledger with the authoring
 *    tools — a study agent can't burn more per call than any other handler.
 *
 * Scope rule (the superset): the suite is visible to authoring scopes too.
 * Every data touch is owner-bound (auth.userId → their own shard), so an
 * admin or content_admin token sees the SAME own-data-only surface — its
 * own planner, its own notes — never another user's. Students keep the
 * suite as their only toolkit; authoring tools stay barred from them.
 */

import { SYNC_KINDS, parseSinceByKind } from "../sync-docs";
import { CATEGORY_TYPE_MAP } from "../r2-keys";
import { searchContent } from "../search-index";
import { blockedPacksFor, filterManifestTree, packAccessFor, type ContentReader } from "../pack-access";
import { DEFAULT_COHORT } from "../tenant";
import { billingSettings, engineCategoryEnabled } from "../worker-plan";
import { hasPaidPacks } from "../entitlements";
import { parseBooleanFlag } from "../core";
import { parseWindowArg, ToolError, type McpCtx, type ToolDef } from "./tools";

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

const SYNC_KIND_SET = new Set<string>(SYNC_KINDS);

/** Round 96: a present-but-unusable selector refuses, it never coerces,
 *  drops or widens — the student suite was the last one still reading
 *  query:["digoxin"] as a search, query:null as "list my recent notes",
 *  a typo'd argument as the unfiltered call, and delete:[["it-1"]] as
 *  the real card. Omitted stays the one spelling of "no selector";
 *  documented nulls/empties (setSubject null, notes_search "") keep
 *  their meaning. Validation runs before any sync/R2 read or ledger
 *  spend, so a refused call costs nothing. */
function refuseUnknown(args: any, allowed: readonly string[]): void {
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new ToolError(`unknown argument "${key}" — this tool takes ${allowed.length ? allowed.join(", ") : "no arguments"}`);
  }
}
/** An optional exact id: present means a non-empty, unpadded string.
 *  Trim-matching " bd-1 " executed against a board the caller did not
 *  exactly name, the spelling the admin suite already refuses. */
function optionalExactId(args: any, field: string, omitHint: string): string | undefined {
  const value = args?.[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value || value.trim() !== value) {
    throw new ToolError(`${field} must be a non-empty string — omit it ${omitHint}`);
  }
  return value;
}
/** A search query: present means a string. String(args.query) read
 *  ["digoxin"] as the search and null as the unfiltered list. */
function queryArg(args: any): string | undefined {
  const value = args?.query;
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ToolError("query must be a string");
  return value;
}

/* ── paid packs ─────────────────────────────────────────────────────────────
 *
 * The study suite reads published packs, and some of them are sold. The rule
 * that decides who may open one is the HTTP content route's rule, imported
 * rather than re-implemented (pack-access.ts), so the two can never disagree
 * about whether a pack is paid or whether this account holds it.
 */

/** The published-content reads obey the same cohort confinement as the
 *  authoring tools. The bucket and search index a request sees are scoped
 *  to the cohort the seam bound, and the seam binds a staff member's
 *  ACTIVE cohort — which can be a batch they merely belong to while their
 *  staff grant sits on another. Without this check that token read the
 *  active batch's published tree (paid packs included, via the staff
 *  reader below) through the study suite, the one door r20/r22's
 *  authoringCohort confinement did not cover. A student-scope token is
 *  already confined by its memberships at the seam; an admin token and a
 *  global (legacy/instance) staff tier read across batches by design. */
function requirePublishedCohort(ctx: McpCtx, actionName: string): void {
  if (ctx.scope !== "content_admin" || !ctx.actorBatches) return;
  const request = (ctx.env as { COHORT?: string })?.COHORT ?? DEFAULT_COHORT;
  if (!ctx.actorBatches.includes(request)) {
    throw new ToolError(
      `${actionName} is scoped to cohort(s) ${ctx.actorBatches.join(", ") || "none"}; this request resolved to cohort "${request}". Name your own cohort in the path (/c/<cohort>/v1/mcp).`,
    );
  }
}

/** This token's identity, in the shape the pack rule speaks. The TOKEN's
 *  scope decides, not the account's role: a student-scope token minted by
 *  a staff account is a student token, and letting the role upgrade it
 *  handed paid packs (and question_read reveal) to a credential that was
 *  only ever granted the student surface. */
function readerOf(ctx: McpCtx): ContentReader {
  const staff = ctx.scope === "admin" || ctx.scope === "content_admin";
  return {
    kind: staff ? "staff" : "student",
    userId: ctx.userId,
    role: ctx.role ?? null,
    cohort: ctx.cohortId ?? null,
  };
}

/** What a study agent is told when a pack is sold and this account holds no
 *  grant. It says what to do, and it does not pretend the pack is missing. */
const PACK_NOT_INCLUDED =
  "This pack is part of a paid plan and this account has no grant for it. It opens once an admin adds the pack to the plan or grants it to this account; the rest of the library is unaffected.";

/** Null when the pack may be read, the refusal sentence when it may not. No
 *  query at all on an instance that sells nothing. */
async function packRefusal(ctx: McpCtx, category: string, packPath: string): Promise<string | null> {
  // A disabled engine is gone on the HTTP content route for every
  // reader; the study suite must not become the way around it.
  if (!engineCategoryEnabled(category)) return PACK_NOT_INCLUDED;
  const billing = billingSettings();
  if (!hasPaidPacks(billing)) return null;
  const verdict = await packAccessFor({
    db: (ctx.env as any).DB,
    reader: readerOf(ctx),
    contentPath: `${category}/${packPath}`,
    billing,
    scope: ctx.cohortId ? { cohortId: ctx.cohortId, semesterId: ctx.semesterId ?? null } : null,
    request: ctx.request,
  });
  return verdict.allowed ? null : PACK_NOT_INCLUDED;
}

/** The paid packs this caller may not open at all. Empty (and free) on an
 *  instance that sells nothing. */
async function blockedFor(ctx: McpCtx): Promise<Set<string>> {
  const billing = billingSettings();
  if (!hasPaidPacks(billing)) return new Set();
  return blockedPacksFor({ db: (ctx.env as any).DB, reader: readerOf(ctx), billing, scope: ctx.cohortId ? { cohortId: ctx.cohortId, semesterId: ctx.semesterId ?? null } : null, request: ctx.request });
}

/** The manifest uid of the pack at a path, or null when the manifest cannot
 *  say. One R2 read, charged to the ledger. */
async function packUidForPath(ctx: McpCtx, category: string, packPath: string): Promise<string | null> {
  spend(ctx);
  const raw = await ctx.r2Get(`content-manifests/${category}/manifest.json`);
  if (!raw) return null;
  try {
    const manifest = JSON.parse(raw);
    const clean = packPath.replace(/^\/+|\/+$/g, "");
    const stack: any[] = Array.isArray(manifest?.items) ? [...manifest.items] : [];
    while (stack.length) {
      const node = stack.shift();
      if (!node || typeof node !== "object") continue;
      // Every real node carries items ([] on a leaf), so judge the node
      // itself before descending — an items array never meant "folder".
      const path = String(node.path ?? "").replace(/^\/+|\/+$/g, "");
      if (node.uid && path === clean) return String(node.uid);
      if (Array.isArray(node.items)) stack.push(...node.items);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Has this account actually attempted the pack?
 *
 * `reveal` is a review affordance — the tool's own description has always said
 * so — and this is what makes it one: a student token gets answers and
 * explanations only for a pack with a finished session in the token owner's own
 * sync store. Anything else is an answer-key API, which is wrong on its own
 * terms, paid pack or not. A read failure answers "no": the safe direction is
 * fewer answers, never more.
 */
/** The shape of a finished attempt — the record question_read reveal
 *  trusts, and therefore the record sync_write must not fabricate. */
function isCompletedSession(record: any): boolean {
  return !!record && typeof record === "object" && !record.deletedAt
    && typeof record.completedAt === "number" && Number.isFinite(record.completedAt) && record.completedAt > 0
    && typeof record.answeredCount === "number" && record.answeredCount > 0;
}

/** A completed CLAIM in any spelling other consumers coerce: the
 *  dashboard/profile filters read `answeredCount > 0` (a numeric
 *  string passes), question-quality reads Number(completedAt), and
 *  resume/next-action read completedAt truthiness alone. The write
 *  guard read strict types, so {completedAt: "1730…",
 *  answeredCount: "5"} — or a completedAt with answers but no
 *  answeredCount — stored a completed-shaped record the guard
 *  claimed to refuse, ready for a device re-save to normalize into
 *  the genuine shape. Reveal keeps the strict shape above; the
 *  WRITE guard refuses the claim itself. A tombstone is not a
 *  claim: deleting stays free. */
function claimsCompletedSession(record: any): boolean {
  if (!record || typeof record !== "object" || record.deletedAt) return false;
  const completedAt = Number(record.completedAt);
  return Number.isFinite(completedAt) && completedAt > 0;
}

/** The pack identities a session record names, normalized. */
function sessionPackIds(record: any): string[] {
  return [record?.packUid, record?.packId, record?.packPath, record?.path]
    .filter((value) => typeof value === "string" && value.trim())
    .map((value: string) => value.replace(/^\/+|\/+$/g, ""));
}

async function hasAttemptedPack(ctx: McpCtx, category: string, packPath: string): Promise<boolean> {
  if (!ctx.syncRead) return false;
  const clean = packPath.replace(/^\/+|\/+$/g, "");
  const uid = await packUidForPath(ctx, category, clean);
  try {
    const { docs } = await ctx.syncRead(["sessions"]);
    const records = (docs as any)?.sessions?.records ?? {};
    for (const record of Object.values(records) as any[]) {
      if (!record || typeof record !== "object") continue;
      // A bare fabricated record naming the pack used to unlock the
      // answer key: the record must carry the shape of a finished
      // attempt — completed, with answers, not tombstoned — and
      // sync_write refuses to create/complete/retarget one, so the
      // shape can only arrive from the app itself.
      if (!isCompletedSession(record)) continue;
      const candidates = sessionPackIds(record);
      for (const value of candidates) {
        if (uid && value === uid) return true;
        if (value === clean || value === `${category}/${clean}`) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Subrequest-ledger spend for one R2/D1-touching call — student tools obey
 *  the same invocation budget the authoring tools do. */
function spend(ctx: McpCtx, n = 1): void {
  if (ctx.ledger.used + n > ctx.ledger.cap) {
    throw new ToolError(`Out of budget for this invocation (cap ${ctx.ledger.cap} operations) — narrow the request and retry`);
  }
  ctx.ledger.used += n;
}

function requireSync(ctx: McpCtx) {
  if (!ctx.syncRead || !ctx.syncWrite) {
    throw new ToolError("The student sync store is not wired on this instance (missing host binding)");
  }
  return { read: ctx.syncRead, write: ctx.syncWrite };
}

/** Parse + validate a kinds subset against SYNC_KINDS; defaults to all. */
function parseKinds(raw: unknown): string[] {
  if (raw === undefined) return [...SYNC_KINDS];
  // A present-but-unusable kinds used to widen to EVERY kind of the
  // owner's personal data answering ok.
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((k) => typeof k !== "string")) {
    throw new ToolError(`kinds must be a non-empty array subset of: ${SYNC_KINDS.join(", ")} — omit it for all kinds`);
  }
  // An unknown kind used to filter away, so kinds:["notes","notez"]
  // answered ok having read only half of what was asked for.
  for (const k of raw as string[]) {
    if (!SYNC_KIND_SET.has(k)) throw new ToolError(`Unknown kind '${k}' — one of: ${SYNC_KINDS.join(", ")}`);
  }
  return [...new Set(raw as string[])];
}

/** The OCC token argument, read strictly: a present token that cannot
 *  be read refuses instead of filtering away into an unguarded write
 *  the agent believes is guarded (see parseSinceByKind). */
function parseSinceArg(raw: unknown): Record<string, number> | undefined {
  const parsed = parseSinceByKind(raw);
  if (!parsed.ok) throw new ToolError(parsed.error);
  return parsed.sinceByKind;
}

type SyncDoc = { records: Record<string, any>; updatedAt: number };

/** Live (non-tombstoned) record ids of a doc, newest-updated first. */
function liveRows(doc: SyncDoc | undefined): Array<[string, any]> {
  return Object.entries(doc?.records ?? {})
    .filter(([, r]) => r && !r.deletedAt)
    .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0));
}

const liveCount = (doc: SyncDoc | undefined) => liveRows(doc).length;

/* ── Study tracker — the app's real record model ───────────────────────────
 *
 * The planner is NOT a lane board with free-form cards. A card is:
 *   { id: "it-…", type: "item", boardId, title, status: "not_started" |
 *     "in_progress" | "done", subjectId, fieldValues, dueDate: "YYYY-MM-DD",
 *     todos: [{ id, text, done, parentId? }], links, notes, order? }
 * and a board is:
 *   { id: "bd-…", type: "board", title, subjects: [{id,label,color}],
 *     fields: [{id,label,options:[{id,label,color}]}],
 *     prefs: { groupBy: "status" | "subject" | "due" | "field:<id>", view } }
 *
 * Lanes are DERIVED from the board's grouping — a card has no lane field of
 * its own, and there is one due date per card (not a from/to range). The
 * helpers below mirror the app's own logic (src/lib/osler/tracker/logic.ts)
 * so the agent sees exactly what the student sees.
 */

const TRACKER_STATUSES = ["not_started", "in_progress", "done"] as const;
const DUE_BUCKETS = ["overdue", "today", "week", "later", "none"] as const;

/** Today's local date (UTC on the worker). The app renders local dates, so a
 *  card due "today" can read as tomorrow on a device in another zone. */
function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The app's due buckets: none → today → week (≤7d) → later (>7d) → overdue. */
function dueBucket(dueDate: unknown, today: string): string {
  if (typeof dueDate !== "string" || !dueDate) return "none";
  if (dueDate === today) return "today";
  if (dueDate > addDaysIso(today, 7)) return "later";
  if (dueDate < today) return "overdue";
  return "week";
}

/** The date a card takes when it is dropped into a due lane — the app's own
 *  representative dates. */
function bucketDate(bucket: string, today: string): string | null {
  switch (bucket) {
    case "overdue": return addDaysIso(today, -1);
    case "today": return today;
    case "week": return addDaysIso(today, 2);
    case "later": return addDaysIso(today, 30);
    default: return null;
  }
}

/** A board's grouping. */
const groupByOf = (board: any): string => (typeof board?.prefs?.groupBy === "string" ? board.prefs.groupBy : "status");

/** Which lane family the grouping produces. */
const laneFamilyOf = (groupBy: string): string =>
  groupBy === "subject" ? "subject" : groupBy === "due" ? "due" : groupBy.startsWith("field:") ? "field" : "status";

/** The lanes of a board, in the app's order, with display titles. */
function boardLanes(board: any): { lane: string; title: string }[] {
  const groupBy = groupByOf(board);
  if (groupBy === "subject") {
    const subjects = Array.isArray(board?.subjects) ? board.subjects : [];
    return [
      ...subjects.map((s: any) => ({ lane: `subject:${s.id}`, title: String(s.label ?? s.id) })),
      { lane: "subject:unassigned", title: "No subject" },
    ];
  }
  if (groupBy === "due") {
    return [
      { lane: "due:overdue", title: "Overdue" },
      { lane: "due:today", title: "Today" },
      { lane: "due:week", title: "This week" },
      { lane: "due:later", title: "Later" },
      { lane: "due:none", title: "No date" },
    ];
  }
  if (groupBy.startsWith("field:")) {
    const fieldId = groupBy.slice(6);
    const field = (Array.isArray(board?.fields) ? board.fields : []).find((f: any) => f.id === fieldId);
    const options = Array.isArray(field?.options) ? field.options : [];
    return [
      ...options.map((o: any) => ({ lane: `field:${fieldId}:${o.id}`, title: String(o.label ?? o.id) })),
      { lane: `field:${fieldId}:unassigned`, title: "Unassigned" },
    ];
  }
  return [
    { lane: "status:not_started", title: "Not started" },
    { lane: "status:in_progress", title: "In progress" },
    { lane: "status:done", title: "Done" },
  ];
}

/** The lane a card sits in — mirrors the app's laneOf(). */
function laneOf(item: any, board: any, today: string): string {
  const groupBy = groupByOf(board);
  if (groupBy === "subject") return item?.subjectId ? `subject:${item.subjectId}` : "subject:unassigned";
  if (groupBy === "due") return `due:${dueBucket(item?.dueDate, today)}`;
  if (groupBy.startsWith("field:")) {
    const fieldId = groupBy.slice(6);
    const value = item?.fieldValues?.[fieldId];
    return value ? `field:${fieldId}:${value}` : `field:${fieldId}:unassigned`;
  }
  return `status:${TRACKER_STATUSES.includes(item?.status) ? item.status : "not_started"}`;
}

/** Board vs card — the record's own `type`, falling back to the id prefix. */
function recordType(row: any): "board" | "item" | null {
  if (row?.type === "board" || row?.type === "item") return row.type;
  const id = typeof row?.id === "string" ? row.id : "";
  if (id.startsWith("bd-")) return "board";
  if (id.startsWith("it-")) return "item";
  return null;
}

/** The tracker doc indexed by the record's OWN id. The app keys tracker
 *  records by id, so a payload that arrives under a different key is still
 *  addressable by the id inside it — and that id is what the client's merge
 *  requires (storage.ts refuses a record whose key ≠ its id). */
function trackerRecords(doc: SyncDoc): Map<string, any> {
  const out = new Map<string, any>();
  for (const [key, row] of Object.entries(doc.records ?? {})) {
    if (!row || typeof row !== "object") continue;
    const id = typeof row.id === "string" && row.id ? row.id : key;
    out.set(id, row);
  }
  return out;
}

/** One card, as the summary reports it. */
function cardView(row: any, lane: string): Record<string, unknown> {
  const todos = Array.isArray(row?.todos) ? row.todos : [];
  return {
    id: row?.id,
    title: String(row?.title ?? ""),
    status: TRACKER_STATUSES.includes(row?.status) ? row.status : "not_started",
    dueDate: typeof row?.dueDate === "string" ? row.dueDate : null,
    subjectId: typeof row?.subjectId === "string" ? row.subjectId : null,
    lane,
    order: typeof row?.order === "number" ? row.order : null,
    checklist: { done: todos.filter((t: any) => t?.done).length, total: todos.length },
    subtasks: todos.filter((t: any) => t?.parentId).length,
  };
}

/** One board with its lanes, counts and cards. */
interface TrackerBoardView {
  id: string;
  title: string;
  groupBy: string;
  view: string;
  items: number;
  done: number;
  due: number;
  overdue: number;
  dueToday: number;
  lanes: { lane: string; title: string; items: number; done: number }[];
  subjects: { id: string; label: string; items: number }[];
  fields: { id: string; label: string; options: { id: string; label: string; items: number }[] }[];
  cards: Record<string, unknown>[];
  cardsTruncated: boolean;
}

function boardView(boardId: string, board: any, items: Array<[string, any]>, today: string, limit: number): TrackerBoardView {
  const lanes = boardLanes(board);
  const laneIndex = new Map(lanes.map((l, i) => [l.lane, i]));
  const own = items.filter(([, row]) => row?.boardId === boardId);
  const counts = new Map(lanes.map((l) => [l.lane, { items: 0, done: 0 }]));
  const cards: { view: Record<string, unknown>; row: any }[] = [];
  for (const [, row] of own) {
    const lane = laneOf(row, board, today);
    // A card whose subject/field was deleted lands in a lane the board no
    // longer has. The app drops it into the FIRST lane (groupItems falls back
    // to lanes[0]) — counting it under a lane key that no lane claims would
    // leave the card in "items" but in no lane at all.
    const key = counts.has(lane) ? lane : lanes[0]?.lane;
    if (!key) continue;
    const bucket = counts.get(key)!;
    bucket.items += 1;
    if (row?.status === "done") bucket.done += 1;
    cards.push({ view: cardView(row, key), row });
  }
  cards.sort((a, b) => {
    const byLane = (laneIndex.get(a.view.lane as string) ?? 99) - (laneIndex.get(b.view.lane as string) ?? 99);
    if (byLane) return byLane;
    const aOrder = typeof a.row?.order === "number" ? a.row.order : Infinity;
    const bOrder = typeof b.row?.order === "number" ? b.row.order : Infinity;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return (Number(a.row?.createdAt) || 0) - (Number(b.row?.createdAt) || 0);
  });
  const scheduled = own.filter(([, row]) => typeof row?.dueDate === "string" && row.dueDate);
  const open = scheduled.filter(([, row]) => row?.status !== "done");
  return {
    id: boardId,
    title: String(board?.title ?? boardId ?? ""),
    groupBy: groupByOf(board),
    view: typeof board?.prefs?.view === "string" ? board.prefs.view : "kanban",
    items: own.length,
    done: own.filter(([, row]) => row?.status === "done").length,
    due: scheduled.length,
    overdue: open.filter(([, row]) => row.dueDate < today).length,
    dueToday: open.filter(([, row]) => row.dueDate === today).length,
    lanes: lanes.map((l) => ({ lane: l.lane, title: l.title, items: counts.get(l.lane)?.items ?? 0, done: counts.get(l.lane)?.done ?? 0 })),
    subjects: (Array.isArray(board?.subjects) ? board.subjects : []).map((s: any) => ({
      id: s.id,
      label: s.label,
      items: own.filter(([, row]) => row?.subjectId === s.id).length,
    })),
    fields: (Array.isArray(board?.fields) ? board.fields : []).map((f: any) => ({
      id: f.id,
      label: f.label,
      options: (Array.isArray(f.options) ? f.options : []).map((o: any) => ({
        id: o.id,
        label: o.label,
        items: own.filter(([, row]) => row?.fieldValues?.[f.id] === o.id).length,
      })),
    })),
    cards: cards.slice(0, limit).map((c) => c.view),
    cardsTruncated: cards.length > limit,
  };
}

/** Tolerate a missing/!Array operation list. */
const asArray = (value: unknown): any[] => (Array.isArray(value) ? value : []);

/** Fresh card id in the app's format (`it-…`) — the client's normalizer
 *  rejects anything that does not start with it-. The `mcp` infix keeps
 *  these ids out of the APP's id space: the app mints `it-<6 digits><2
 *  digits>` from a counter of its own, so two independent counters can
 *  produce the same id in the same millisecond — and the sync doc is keyed
 *  by id, so one card would silently overwrite the other. */
let trackerIdSeq = 0;
function newTrackerId(prefix: string, now: number): string {
  trackerIdSeq = (trackerIdSeq + 1) % 100;
  return `${prefix}-mcp-${String(now).slice(-6)}${String(trackerIdSeq).padStart(2, "0")}`;
}

/** A strict YYYY-MM-DD calendar date (the client's normalizer drops anything
 *  else, so a typo must not silently clear the due date). */
function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}


/** Publish-destination path guard — manifest node paths only. An empty path
 *  is the CATEGORY ROOT, not a pack: the published layout puts every pack
 *  under content-files/<category>/<path>/, so an empty path would sweep the
 *  whole category instead of one pack. */
function safePackPath(raw: unknown): string {
  // String(raw) read packPath:["cardiology/afib"] as that pack.
  if (typeof raw !== "string") throw new ToolError("packPath must be a string — the content_search result's `path`");
  const p = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!p) throw new ToolError("packPath must name a pack (the content_search result's `path`) — an empty path is the category root, not a pack");
  if (p.includes("..") || p.includes("//")) throw new ToolError("packPath must be a manifest node `path` under the category");
  return p.endsWith("/") ? p : `${p}/`;
}

/**
 * The data files of ONE published pack, as storage keys.
 *
 * The published layout is `content-files/<category>/<path>/<file>`, so a
 * prefix listing of that folder also returns the packs of every FOLDER
 * below it — the walk would then cross pack boundaries and report a stem
 * count that is really a category total. A pack's data files are exactly
 * the folder's DIRECT children (the manifest generator lists them the same
 * way), so the listing is narrowed to those.
 */
async function resolvePackFiles(ctx: McpCtx, cat: string, packPath: string): Promise<string[]> {
  spend(ctx);
  const prefix = `content-files/${cat}/${packPath}`;
  const listed = await ctx.r2List(prefix, 200);
  return listed.keys
    .filter((k) => k.startsWith(prefix))
    // Direct children only — a key with a "/" left in it belongs to a pack
    // in a sub-folder, not to this one.
    .filter((k) => !k.slice(prefix.length).includes("/"))
    .filter((k) => k.endsWith(".json") && !k.endsWith(".meta.json"))
    .sort();
}

export const STUDENT_TOOLS: ToolDef[] = [
  {
    name: "sync_state",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Snapshot of the token owner's own synced study data: per-kind live record counts, last-updated tokens and storage quota. Read this FIRST — every other tool works on these kinds, and this tells you which exist.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, args) {
      refuseUnknown(args, []);
      const { read } = requireSync(ctx);
      spend(ctx);
      const { docs, quota } = await read([...SYNC_KINDS]);
      return {
        kinds: SYNC_KINDS.map((kind) => ({ kind, records: liveCount(docs[kind]), updatedAt: docs[kind]?.updatedAt ?? 0 })),
        quota,
        note: "Counts skip deleted rows. updatedAt is the ms token to echo on writes; 0 = never synced.",
      };
    },
  },
  {
    name: "sync_read",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Read the token owner's OWN synced records (personal data — safe to quote). Rows are per-record last-writer-wins protocol records; choose the kinds and a limit rather than looping: tracker items/boards, notes, sessions (attempt history), qbank/flashcards progress, bookmarks/video state, settings, achievements.",
    inputSchema: {
      type: "object",
      properties: {
        kinds: { type: "array", description: `Subset of kinds to read (default all): ${SYNC_KINDS.join(", ")}`, items: str("kind name") },
        limitPerKind: int("Max rows per kind, 1-500 (default 200), newest-updated first"),
      },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["kinds", "limitPerKind"]);
      const kinds = parseKinds(args.kinds);
      const limit = parseWindowArg("limitPerKind", args.limitPerKind, 1, 500, 200);
      const { read } = requireSync(ctx);
      spend(ctx);
      const { docs, quota } = await read(kinds);
      const out: Record<string, unknown> = { quotaNote: "quota.usedBytes covers the kinds read here", quota };
      for (const kind of kinds) {
        if (!docs[kind]) {
          out[kind] = { records: [], updatedAt: 0 };
          continue;
        }
        const rows = liveRows(docs[kind]).slice(0, limit);
        out[kind] = {
          records: rows.map(([id, r]) => ({ id, ...r })),
          liveCount: liveCount(docs[kind]),
          truncated: rows.length < liveCount(docs[kind]),
          updatedAt: docs[kind].updatedAt,
        };
      }
      return out;
    },
  },
  {
    name: "sync_write",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Write records into the token owner's OWN synced documents through the app's own push path — records merge per-row last-writer-wins and the owner's devices pick the change up within seconds. Completed session records cannot be created, completed or retargeted here: attempt history is the app's to write (it unlocks answer reveal). Touch only the rows you change; give each a fresh updatedAt (ms) and copy the rest verbatim from sync_read, echoing the doc's updatedAt in sinceByKind so a concurrent device write is refused (409) instead of overwritten. A record with no updatedAt is stamped with the current time for you (reported as stampedUpdatedAt) — an unstamped row would be treated as infinitely old and dropped by the app.",
    inputSchema: {
      type: "object",
      properties: {
        records: { type: "object", description: "kind → { recordId: record }, e.g. { notes: { 'nt-abc': { ...rowFromSyncRead, updatedAt: 1730000000000 } } }" },
        sinceByKind: { type: "object", description: "Optional optimistic token per kind: { tracker: <updatedAt you last read> }" },
      },
      required: ["records"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["records", "sinceByKind"]);
      const { write } = requireSync(ctx);
      const body = args.records;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new ToolError("records must be a kind → { id: record } object");
      for (const [kind, rows] of Object.entries(body as Record<string, unknown>)) {
        if (!SYNC_KIND_SET.has(kind)) throw new ToolError(`Unknown kind '${kind}' — one of: ${SYNC_KINDS.join(", ")}`);
        if (!rows || typeof rows !== "object" || Array.isArray(rows)) throw new ToolError(`records['${kind}'] must be an id → record object`);
        for (const [id, record] of Object.entries(rows as Record<string, unknown>)) {
          if (!record || typeof record !== "object" || Array.isArray(record)) throw new ToolError(`records['${kind}']['${id}'] must be an object`);
          // The client keys a tracker row by the row's OWN id and drops a
          // record whose key disagrees with it — so a mismatch here is a
          // write that would land on the server and never reach the app.
          if (kind === "tracker") {
            const own = (record as any).id;
            if (typeof own === "string" && own && own !== id) {
              throw new ToolError(`records['${kind}']['${id}'] carries id '${own}' — key the row by its own id`);
            }
          }
        }
      }
      if (!Object.values(body as Record<string, unknown>).some((rows) => Object.keys(rows as object).length)) {
        throw new ToolError("records must name at least one record — an empty write changes nothing");
      }
      // A completed session is the provenance question_read reveal
      // trusts ("attempted in the app"). Writing one through MCP —
      // creating it, completing an in-progress record, or retargeting
      // a completed record at another pack — fabricates that
      // provenance and unlocks the answer key, so it refuses.
      // Editing a genuinely completed record (same pack) and
      // tombstoning stay free; a read failure fails closed.
      const sessionRows = (body as Record<string, Record<string, any>>).sessions;
      if (sessionRows && Object.keys(sessionRows).length) {
        const { read } = requireSync(ctx);
        let existing: Record<string, any> = {};
        try {
          const { docs } = await read(["sessions"]);
          existing = (docs as any)?.sessions?.records ?? {};
        } catch {
          throw new ToolError("Could not read existing sessions to verify the write — nothing was written");
        }
        for (const [id, record] of Object.entries(sessionRows)) {
          if (!claimsCompletedSession(record)) continue;
          const before = existing[id];
          // Subset, not intersection: keeping one genuine alias while
          // ADDING another pack's alias (packUid kept, packPath
          // swapped) passed an intersection check and fabricated a
          // completed attempt at the added pack — exactly what
          // question_read reveal matches on. Narrowing stays free.
          const beforeIds = sessionPackIds(before);
          const samePack = isCompletedSession(before)
            && sessionPackIds(record).length > 0
            && sessionPackIds(record).every((v) => beforeIds.includes(v));
          if (!samePack) {
            throw new ToolError(
              `records['sessions']['${id}'] would fabricate a completed session — attempt history is written by the app, not through MCP (it is what unlocks answer reveal). Nothing was written.`,
            );
          }
        }
      }
      // A record with no updatedAt is treated by the merge as infinitely old —
      // it can be stored but never win a later merge, and the client's own
      // normalizer drops it outright. Stamp the missing ones instead of
      // letting a write vanish. A numeric STRING is normalized to a number
      // for the same reason: the client's normalizer only accepts a number.
      let stamped = 0;
      const prepared: Record<string, Record<string, any>> = {};
      for (const [kind, rows] of Object.entries(body as Record<string, Record<string, any>>)) {
        prepared[kind] = {};
        for (const [id, record] of Object.entries(rows)) {
          const raw = record?.updatedAt;
          if (raw === undefined) {
            prepared[kind][id] = { ...record, updatedAt: Date.now() };
            stamped += 1;
            continue;
          }
          // Present but unusable used to stamp Date.now() too, so a typo'd
          // token ("garbage", null, {}) won last-writer-wins over the
          // student's newer device data. Only a missing token stamps.
          const asNumber = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : Number.NaN;
          if (!Number.isFinite(asNumber) || asNumber <= 0) {
            throw new ToolError(`records['${kind}']['${id}'].updatedAt must be a positive ms number — omit it to stamp the current time`);
          }
          prepared[kind][id] = { ...record, updatedAt: asNumber };
        }
      }
      // Refuse a bad OCC token before spending ledger on the write.
      const sinceByKind = parseSinceArg(args.sinceByKind);
      spend(ctx);
      try {
        const out = await write(prepared, { sinceByKind });
        // The push answers with only the per-kind snapshot tokens (the
        // merged records stay server-side; devices converge via their
        // pull), so report those tokens as-is.
        const kinds: Record<string, { updatedAt: number | null }> = {};
        for (const [kind, value] of Object.entries(out.response ?? {})) {
          kinds[kind] = { updatedAt: Number((value as any)?.updatedAt) || null };
        }
        return { ok: true, kinds, quota: out.quota, ...(stamped ? { stampedUpdatedAt: stamped } : {}) };
      } catch (e: any) {
        if (e && typeof e.status === "number" && e.payload) {
          throw new ToolError(
            `Sync push refused (HTTP ${e.status}): ${e.message}` +
              ((e.payload as any)?.serverUpdatedAt ? ` — re-read with sync_read; server updatedAt: ${JSON.stringify((e.payload as any).serverUpdatedAt)}` : ""),
          );
        }
        throw e;
      }
    },
  },
  {
    name: "tracker_summary",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Structured view of the token owner's study planner: every board with its grouping (status | subject | due | field), the lanes that grouping produces, per-lane card counts, and the cards themselves (id, title, status, due date, lane, checklist progress). One due date per card; checklist rows live inside the card. Read this before organizing — tracker_organize addresses cards by the ids listed here.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: str("Only this board (default: every board)"),
        itemLimit: int("Max cards listed per board, 1-200 (default 50)"),
      },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["boardId", "itemLimit"]);
      const only = optionalExactId(args, "boardId", "for every board") ?? "";
      const limit = parseWindowArg("itemLimit", args?.itemLimit, 1, 200, 50);
      const { read } = requireSync(ctx);
      spend(ctx);
      const { docs } = await read(["tracker"]);
      const doc: SyncDoc = docs.tracker ?? { records: {}, updatedAt: 0 };
      const today = todayIso();
      const records = trackerRecords(doc);
      const boards = [...records.entries()].filter(([, row]) => recordType(row) === "board" && !row.deletedAt);
      const items = [...records.entries()].filter(([, row]) => recordType(row) === "item" && !row.deletedAt);
      const boardViews = boards
        .filter(([id]) => !only || id === only)
        .map(([id, board]) => boardView(id, board, items, today, limit));
      if (only && !boardViews.length) throw new ToolError(`No board '${only}' in the owner's planner`);
      const knownBoards = new Set(boards.map(([id]) => id));
      // A card whose board is missing (or whose board was deleted) belongs to
      // no board — it would be invisible in every board view.
      const unattached = items.filter(([, row]) => !row.boardId || !knownBoards.has(row.boardId));
      const allCards = boardViews.reduce((s, b) => s + b.items, 0);
      const totals = {
        boards: boardViews.length,
        cards: allCards,
        done: boardViews.reduce((s, b) => s + b.done, 0),
        due: boardViews.reduce((s, b) => s + b.due, 0),
        overdue: boardViews.reduce((s, b) => s + b.overdue, 0),
        dueToday: boardViews.reduce((s, b) => s + b.dueToday, 0),
      };
      return {
        boards: boardViews,
        totals,
        unattachedCards: unattached.length,
        today,
        note: "Lanes come from each board's grouping. Card ids are what tracker_organize addresses.",
      };
    },
  },
  {
    name: "tracker_organize",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Bulk-edit the token owner's planner with validated card edits: move a card to another lane of its board, set its status / due date / subject / field value, rename it, edit its notes, tick a checklist row, turn a checklist row into its own card, or delete it. Reads the planner, applies the edits, and writes back through the app's own sync path with the doc's current token — no manual record assembly, and a concurrent edit is refused rather than overwritten. Card ids come from tracker_summary.",
    inputSchema: {
      type: "object",
      properties: {
        move: {
          type: "array",
          description: "Move a card to another lane of its board: { id, lane, order? }. The lane is a lane key from tracker_summary (status:done, subject:<id>, due:week, field:<fieldId>:<optionId>) and must match that board's grouping.",
          items: { type: "object", additionalProperties: true },
        },
        setStatus: {
          type: "array",
          description: "Set a card's status without touching its checklist: { id, status: 'not_started' | 'in_progress' | 'done' }",
          items: { type: "object", additionalProperties: true },
        },
        setDueDate: {
          type: "array",
          description: "Set a card's single due date: { id, dueDate: 'YYYY-MM-DD' } (null clears it)",
          items: { type: "object", additionalProperties: true },
        },
        reschedule: {
          type: "array",
          description: "Legacy alias of setDueDate: { id, dueDate: 'YYYY-MM-DD' } (null clears it). A from/to pair is reported, not ignored — the planner keeps ONE due date per card",
          items: { type: "object", additionalProperties: true },
        },
        setSubject: {
          type: "array",
          description: "Set a card's subject: { id, subjectId } (null clears it; the id must exist on the board)",
          items: { type: "object", additionalProperties: true },
        },
        setFieldValue: {
          type: "array",
          description: "Set a custom field: { id, fieldId, optionId } (null clears it; both must exist on the board)",
          items: { type: "object", additionalProperties: true },
        },
        rename: { type: "array", description: "{ id, title }", items: { type: "object", additionalProperties: true } },
        setNotes: { type: "array", description: "{ id, notes }", items: { type: "object", additionalProperties: true } },
        setDone: { type: "array", description: "{ id, done: boolean } — marks the card done (or not started) and ticks its checklist, the way a drag into Done does", items: { type: "object", additionalProperties: true } },
        toggleTodo: { type: "array", description: "Checklist rows live inside a card: { id, todoId, done? }", items: { type: "object", additionalProperties: true } },
        promote: { type: "array", description: "Turn a checklist row into its own card on the same board: { id, todoId }", items: { type: "object", additionalProperties: true } },
        delete: { type: "array", description: "Card or board ids to delete (tombstones; deleting a board deletes its cards too)", items: str("record id") },
      },
    },
    async run(ctx, args) {
      // Shape first, before the read: a typo'd family (delet) used to
      // answer ok:true "Nothing changed", and a bare-string delete list
      // dropped silently while its neighbours applied.
      refuseUnknown(args, ["move", "setStatus", "setDueDate", "reschedule", "setSubject", "setFieldValue", "rename", "setNotes", "setDone", "toggleTodo", "promote", "delete"]);
      for (const family of ["move", "setStatus", "setDueDate", "reschedule", "setSubject", "setFieldValue", "rename", "setNotes", "setDone", "toggleTodo", "promote", "delete"]) {
        if (args?.[family] !== undefined && !Array.isArray(args[family])) {
          throw new ToolError(`${family} must be an array of operations — omit it for no ${family} edits`);
        }
      }
      const { read, write } = requireSync(ctx);
      spend(ctx, 2);
      const { docs } = await read(["tracker"]);
      const doc: SyncDoc = docs.tracker ?? { records: {}, updatedAt: 0 };
      const now = Date.now();
      const today = todayIso();
      const records = trackerRecords(doc);
      const working = new Map<string, any>();
      const applied: string[] = [];
      const skipped: { id: string; reason: string }[] = [];
      const skip = (id: string, reason: string) => skipped.push({ id, reason });
      /** The keys each op family takes. An unknown key inside an op
       *  (move {ordr:3}) used to drop while the rest of the op applied,
       *  so the agent believed the order had landed. */
      const OP_KEYS: Record<string, readonly string[]> = {
        move: ["id", "lane", "order"],
        setStatus: ["id", "status"],
        setDueDate: ["id", "dueDate"],
        reschedule: ["id", "dueDate", "from", "to"],
        setSubject: ["id", "subjectId"],
        setFieldValue: ["id", "fieldId", "optionId"],
        rename: ["id", "title"],
        setNotes: ["id", "notes"],
        setDone: ["id", "done"],
        toggleTodo: ["id", "todoId", "done"],
        promote: ["id", "todoId"],
      };
      const opRefusal = (family: string, op: any): string | null => {
        if (!op || typeof op !== "object" || Array.isArray(op)) return `${family} operation must be an object`;
        for (const key of Object.keys(op)) {
          if (!OP_KEYS[family].includes(key)) return `unknown key "${key}" — ${family} takes ${OP_KEYS[family].join(", ")}`;
        }
        return null;
      };
      /** Ops of one family with shape refusals already skipped. */
      const opsOf = (family: string): any[] =>
        asArray(args?.[family]).filter((op) => {
          // promote's legacy bare-string form is reported by its own loop.
          if (family === "promote" && typeof op === "string") return true;
          const refusal = opRefusal(family, op);
          if (!refusal) return true;
          skip(typeof op?.id === "string" && op.id ? op.id : "(missing)", refusal);
          return false;
        });

      /** The current row for an id — later edits see earlier ones. */
      const rowOf = (id: string): any => working.get(id) ?? records.get(id);
      /** Apply an edit to a card; the callback returns null to decline. */
      const patch = (rawId: unknown, fn: (row: any) => any): void => {
        // String(rawId) read id:["it-1"] as the real card and edited it.
        if (typeof rawId !== "string" || !rawId || rawId.trim() !== rawId) {
          skip(typeof rawId === "string" && rawId ? rawId : "(missing)", "id must be a non-empty string");
          return;
        }
        const id = rawId;
        const row = rowOf(id);
        if (!id || !row || row.deletedAt) {
          skip(id || "(missing)", "no such live card");
          return;
        }
        const next = fn(row);
        if (!next) return;
        working.set(id, next);
        if (!applied.includes(id)) applied.push(id);
      };
      /** The board a card belongs to. */
      const boardOf = (row: any): any => {
        const boardId = typeof row?.boardId === "string" ? row.boardId : "";
        if (!boardId) return null;
        const board = records.get(boardId) ?? working.get(boardId);
        return board && recordType(board) === "board" ? board : null;
      };
      /** Drop the card into a lane of its board (the app's drag semantics). */
      const applyLane = (row: any, board: any, lane: string): any => {
        const groupBy = groupByOf(board);
        if (groupBy === "status") {
          const status = lane.slice("status:".length);
          if (!(TRACKER_STATUSES as readonly string[]).includes(status)) return null;
          const next = { ...row, status, updatedAt: now };
          const todos = Array.isArray(row.todos) ? row.todos : [];
          if (todos.length) {
            next.todos = todos.map((t: any) => ({ ...t, done: status === "done" ? true : status === "not_started" ? false : t.done }));
            if (status === "in_progress" && !next.todos.some((t: any) => t.done)) next.todos[0] = { ...next.todos[0], done: true };
          }
          return next;
        }
        if (groupBy === "subject") {
          if (lane === "subject:unassigned") return { ...row, subjectId: null, updatedAt: now };
          const subjectId = lane.slice("subject:".length);
          const subjects = Array.isArray(board.subjects) ? board.subjects : [];
          if (!subjects.some((s: any) => s.id === subjectId)) return null;
          return { ...row, subjectId, updatedAt: now };
        }
        if (groupBy === "due") {
          const bucket = lane.slice("due:".length);
          if (!(DUE_BUCKETS as readonly string[]).includes(bucket)) return null;
          return { ...row, dueDate: bucketDate(bucket, today), updatedAt: now };
        }
        const rest = lane.slice("field:".length);
        const sep = rest.indexOf(":");
        const fieldId = sep === -1 ? rest : rest.slice(0, sep);
        const optionId = sep === -1 ? "" : rest.slice(sep + 1);
        const field = (Array.isArray(board.fields) ? board.fields : []).find((f: any) => f.id === fieldId);
        if (!field) return null;
        const fieldValues = { ...(row.fieldValues ?? {}) };
        if (!optionId || optionId === "unassigned") {
          delete fieldValues[fieldId];
        } else {
          const options = Array.isArray(field.options) ? field.options : [];
          if (!options.some((o: any) => o.id === optionId)) return null;
          fieldValues[fieldId] = optionId;
        }
        return { ...row, fieldValues, updatedAt: now };
      };

      for (const op of opsOf("move")) {
        const id = op?.id;
        const lane = typeof op?.lane === "string" ? op.lane.trim() : "";
        if (!lane) {
          patch(id, () => null);
          skip(typeof id === "string" && id ? id : "(missing)", "move needs a lane — a lane key from tracker_summary, e.g. status:done");
          continue;
        }
        if (op?.order !== undefined && !(typeof op.order === "number" && Number.isFinite(op.order))) {
          patch(id, () => null);
          skip(id, "move order must be a number when present");
          continue;
        }
        patch(id, (row) => {
          const board = boardOf(row);
          if (!board) {
            skip(id, "the card's board is missing");
            return null;
          }
          const groupBy = groupByOf(board);
          if (laneFamilyOf(groupBy) !== lane.split(":")[0]) {
            skip(id, `this board groups by ${groupBy} — lane '${lane}' does not apply`);
            return null;
          }
          const next = applyLane(row, board, lane);
          if (!next) {
            skip(id, `unknown lane '${lane}' for this board`);
            return null;
          }
          if (typeof op?.order === "number" && Number.isFinite(op.order)) next.order = op.order;
          return next;
        });
      }

      for (const op of opsOf("setStatus")) {
        patch(op?.id, (row) => {
          const status = typeof op?.status === "string" ? op.status : "";
          if (!(TRACKER_STATUSES as readonly string[]).includes(status)) {
            skip(String(op?.id ?? ""), `status must be one of ${TRACKER_STATUSES.join(", ")}`);
            return null;
          }
          return { ...row, status, updatedAt: now };
        });
      }

      for (const op of opsOf("setDueDate")) {
        patch(op?.id, (row) => {
          const raw = op?.dueDate;
          if (raw === null) return { ...row, dueDate: null, updatedAt: now };
          if (!isIsoDate(raw)) {
            skip(String(op?.id ?? ""), "dueDate must be a YYYY-MM-DD date (null clears it)");
            return null;
          }
          return { ...row, dueDate: raw, updatedAt: now };
        });
      }

      // `reschedule` was the old name for the same edit; a from/to pair has
      // no meaning here (one due date per card) and is reported, not ignored.
      for (const op of opsOf("reschedule")) {
        const id = op?.id;
        if (op?.dueDate !== undefined) {
          patch(id, (row) => {
            const raw = op.dueDate;
            if (raw === null) return { ...row, dueDate: null, updatedAt: now };
            if (!isIsoDate(raw)) {
              skip(id, "dueDate must be a YYYY-MM-DD date (null clears it)");
              return null;
            }
            return { ...row, dueDate: raw, updatedAt: now };
          });
          continue;
        }
        patch(id, () => null);
        skip(typeof id === "string" && id ? id : "(missing)", "the planner keeps ONE due date per card — use setDueDate { id, dueDate: 'YYYY-MM-DD' }");
      }

      for (const op of opsOf("setSubject")) {
        patch(op?.id, (row) => {
          const board = boardOf(row);
          if (!board) {
            skip(String(op?.id ?? ""), "the card's board is missing");
            return null;
          }
          const subjectId = op?.subjectId;
          // A missing subjectId used to clear the subject; null is the
          // one documented clear spelling.
          if (subjectId === null) return { ...row, subjectId: null, updatedAt: now };
          if (typeof subjectId !== "string" || !subjectId) {
            skip(String(op?.id ?? ""), "setSubject needs subjectId — an id on the board, or null to clear it");
            return null;
          }
          const subjects = Array.isArray(board.subjects) ? board.subjects : [];
          if (!subjects.some((s: any) => s.id === subjectId)) {
            skip(String(op?.id ?? ""), `no subject '${subjectId}' on this board`);
            return null;
          }
          return { ...row, subjectId, updatedAt: now };
        });
      }

      for (const op of opsOf("setFieldValue")) {
        patch(op?.id, (row) => {
          const board = boardOf(row);
          if (!board) {
            skip(String(op?.id ?? ""), "the card's board is missing");
            return null;
          }
          const fieldId = typeof op?.fieldId === "string" ? op.fieldId : "";
          const field = (Array.isArray(board.fields) ? board.fields : []).find((f: any) => f.id === fieldId);
          if (!field) {
            skip(String(op?.id ?? ""), `no field '${fieldId}' on this board`);
            return null;
          }
          const optionId = op?.optionId;
          const fieldValues = { ...(row.fieldValues ?? {}) };
          if (optionId === null) {
            delete fieldValues[fieldId];
          } else if (typeof optionId !== "string" || !optionId) {
            skip(String(op?.id ?? ""), "setFieldValue needs optionId — an option id on the field, or null to clear it");
            return null;
          } else {
            const options = Array.isArray(field.options) ? field.options : [];
            if (!options.some((o: any) => o.id === optionId)) {
              skip(String(op?.id ?? ""), `no option '${optionId}' on field '${fieldId}'`);
              return null;
            }
            fieldValues[fieldId] = optionId;
          }
          return { ...row, fieldValues, updatedAt: now };
        });
      }

      for (const op of opsOf("rename")) {
        patch(op?.id, (row) => {
          const title = typeof op?.title === "string" ? op.title.trim() : "";
          if (!title) {
            skip(String(op?.id ?? ""), "rename needs a non-empty title");
            return null;
          }
          if (title.length > 200) {
            skip(String(op?.id ?? ""), "rename title must be at most 200 characters");
            return null;
          }
          return { ...row, title, updatedAt: now };
        });
      }

      for (const op of opsOf("setNotes")) {
        patch(op?.id, (row) => {
          // A non-string notes used to read as "" and wipe the card;
          // over-long clipped. Both skip with a reason now.
          if (typeof op?.notes !== "string" || op.notes.length > 10_000) {
            skip(String(op?.id ?? ""), "setNotes needs notes as a string of at most 10000 characters");
            return null;
          }
          return { ...row, notes: op.notes, updatedAt: now };
        });
      }

      for (const op of opsOf("setDone")) {
        // done: "true" used to mark the card not_started and untick
        // every checklist row; a non-boolean skips, like every other
        // malformed tracker op.
        const done = parseBooleanFlag(op?.done, false);
        if (done === null || op?.done === undefined) {
          patch(op?.id, () => null);
          skip(String(op?.id ?? ""), "setDone needs done: true or false");
          continue;
        }
        patch(op?.id, (row) => {
          const status = done ? "done" : "not_started";
          const todos = Array.isArray(row.todos) ? row.todos : [];
          return {
            ...row,
            status,
            todos: todos.map((t: any) => ({ ...t, done })),
            updatedAt: now,
          };
        });
      }

      for (const op of opsOf("toggleTodo")) {
        // A present non-boolean done used to mean "toggle", so
        // done: "false" could tick the row it was asked to untick.
        // Absent still toggles.
        if (op?.done !== undefined && typeof op.done !== "boolean") {
          patch(op?.id, () => null);
          skip(String(op?.id ?? ""), "toggleTodo done must be true or false when present");
          continue;
        }
        patch(op?.id, (row) => {
          const todos = Array.isArray(row.todos) ? row.todos : [];
          const todoId = typeof op?.todoId === "string" ? op.todoId : "";
          if (!todos.some((t: any) => t?.id === todoId)) {
            skip(String(op?.id ?? ""), `no checklist row '${todoId}' on this card`);
            return null;
          }
          const target = todos.find((t: any) => t?.id === todoId);
          const nextDone = typeof op?.done === "boolean" ? op.done : !target?.done;
          return { ...row, todos: todos.map((t: any) => (t?.id === todoId ? { ...t, done: nextDone } : t)), updatedAt: now };
        });
      }

      for (const op of opsOf("promote")) {
        const id = typeof op === "string" ? op : op?.id;
        const todoId = typeof op === "string" ? "" : typeof op?.todoId === "string" ? op.todoId : "";
        if (!todoId) {
          patch(id, () => null);
          skip(typeof id === "string" && id ? id : "(missing)", "promote needs { id, todoId } — a checklist row becomes its own card");
          continue;
        }
        patch(id, (row) => {
          const todos = Array.isArray(row.todos) ? row.todos : [];
          const target = todos.find((t: any) => t?.id === todoId);
          if (!target) {
            skip(id, `no checklist row '${todoId}' on this card`);
            return null;
          }
          const carry = todos.filter((t: any) => t?.parentId === todoId);
          const removeIds = new Set([todoId, ...carry.map((t: any) => t.id)]);
          const spawnedId = newTrackerId("it", now);
          working.set(spawnedId, {
            id: spawnedId,
            type: "item",
            boardId: row.boardId,
            title: String(target.text ?? "").trim().slice(0, 300),
            status: "not_started",
            subjectId: row.subjectId ?? null,
            fieldValues: { ...(row.fieldValues ?? {}) },
            dueDate: row.dueDate ?? null,
            todos: carry.map((t: any) => ({ id: t.id, text: t.text, done: !!t.done, ...(t.link ? { link: t.link } : {}) })),
            links: target.link ? [target.link] : [],
            notes: "",
            createdAt: now,
            updatedAt: now,
          });
          if (!applied.includes(spawnedId)) applied.push(spawnedId);
          return { ...row, todos: todos.filter((t: any) => !removeIds.has(t.id)), updatedAt: now };
        });
      }

      for (const rawId of asArray(args?.delete)) {
        // String(rawId) read delete:[["it-1"]] as "it-1" and deleted it.
        if (typeof rawId !== "string" || !rawId || rawId.trim() !== rawId) {
          skip(typeof rawId === "string" && rawId ? rawId : "(missing)", "id must be a non-empty string");
          continue;
        }
        const id = rawId;
        const row = rowOf(id);
        if (!id || !row) {
          skip(id, "no such record");
          continue;
        }
        if (row.deletedAt) {
          skip(id, "already deleted");
          continue;
        }
        working.set(id, { ...row, deletedAt: now, updatedAt: now });
        if (!applied.includes(id)) applied.push(id);
        // Deleting a board deletes its cards — the cascade has to travel in
        // the same write, or the cards stay alive on the server. It tombstones
        // the CURRENT row (an edit made earlier in this call is kept).
        if (recordType(row) === "board") {
          for (const [childId, child] of records) {
            if (childId === id || child?.deletedAt || child?.boardId !== id) continue;
            const current = working.get(childId) ?? child;
            working.set(childId, { ...current, deletedAt: now, updatedAt: now });
            if (!applied.includes(childId)) applied.push(childId);
          }
        }
      }

      if (!applied.length) return { ok: true, applied, skipped, note: "Nothing changed." };

      const body: Record<string, any> = {};
      for (const id of applied) {
        const row = working.get(id);
        if (row) body[id] = row;
      }
      try {
        const out = await write({ tracker: body }, { sinceByKind: { tracker: doc.updatedAt } });
        return { ok: true, applied, skipped, trackerUpdatedAt: Number((out.response as any)?.tracker?.updatedAt) || null, quota: out.quota };
      } catch (e: any) {
        if (e && typeof e.status === "number" && e.payload) {
          throw new ToolError(`Sync push refused (HTTP ${e.status}): ${e.message} — someone else wrote to the planner since your read; re-read with tracker_summary and re-apply.`);
        }
        throw e;
      }
    },
  },
  {
    name: "notes_search",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Full-text search of the token owner's OWN notes (title, body, tags) — their content, safe to quote in your answers. Prefer distillation: fetch one note back via sync_read(kinds=['notes']) when they ask for it verbatim.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Text to find (case-insensitive substring in title/body/tags); empty lists the most recent notes"),
        limit: int("Max notes, 1-50 (default 20)"),
      },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["query", "limit"]);
      const limit = parseWindowArg("limit", args.limit, 1, 50, 20);
      // "" stays the documented list-recent spelling; null/array/number
      // used to widen or coerce into a search the caller never typed.
      const q = (queryArg(args) ?? "").toLowerCase();
      const { read } = requireSync(ctx);
      spend(ctx);
      const { docs } = await read(["notes"]);
      const all = liveRows(docs.notes).map(([id, r]) => ({ id, ...r }));
      const hits = q
        ? all.filter((n: any) => String(n.title ?? "").toLowerCase().includes(q) || String(n.body ?? "").toLowerCase().includes(q) || (Array.isArray(n.tags) && n.tags.some((t: any) => String(t).toLowerCase().includes(q))))
        : all;
      const rows = hits.slice(0, limit);
      return {
        query: args.query ?? "",
        total: hits.length,
        truncated: rows.length < hits.length,
        notes: rows.map((n: any) => ({ id: n.id, title: n.title, tags: n.tags ?? [], folderId: n.folderId ?? null, packUid: n.packUid ?? null, updatedAt: n.updatedAt, body: n.body ?? "" })),
      };
    },
  },
  {
    name: "content_search",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Search the instance's PUBLISHED study content index by title — question packs, decks, clinical cases, videos, library articles. Manifest-driven metadata only: ids, titles, paths and counts; never content bodies. Pair question_read (capped stems) for a specific question pack.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("Title or uid substring; omit to browse the top of every category"),
        categories: { type: "array", description: "Defaults to all published categories", items: str("qbank | flashcard | osce | library | videos") },
        limit: int("Max results total, 1-40 (default 20)"),
      },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["query", "categories", "limit"]);
      const query = queryArg(args);
      if (query !== undefined && !query.trim()) throw new ToolError("query must be a non-empty string — omit it to browse");
      requirePublishedCohort(ctx, "content_search");
      // A non-array/empty categories used to widen to every category.
      if (args.categories !== undefined && (!Array.isArray(args.categories) || args.categories.length === 0 || args.categories.some((c: unknown) => typeof c !== "string"))) {
        throw new ToolError("categories must be a non-empty array of category names — omit it for all categories");
      }
      const cats: string[] = (args.categories ?? []).filter((c: string) => Object.hasOwn(CATEGORY_TYPE_MAP, c));
      for (const c of (args.categories ?? [])) {
        if (!(Object.hasOwn(CATEGORY_TYPE_MAP, c))) throw new ToolError(`Unknown category '${c}' — one of: ${Object.keys(CATEGORY_TYPE_MAP).join(", ")}`);
      }
      const useCats = (cats.length ? cats : Object.keys(CATEGORY_TYPE_MAP)).filter((c) => engineCategoryEnabled(c));
      const limit = parseWindowArg("limit", args.limit, 1, 40, 20);
      const q = (query ?? "").toLowerCase();
      const blocked = await blockedFor(ctx);
      const results: any[] = [];
      for (const cat of useCats) {
        if (results.length >= limit) break;
        spend(ctx);
        const raw = await ctx.r2Get(`content-manifests/${cat}/manifest.json`);
        if (!raw) continue;
        let manifest: any;
        try {
          manifest = JSON.parse(raw);
        } catch {
          continue;
        }
        // A pack this account cannot open is not a search result: its title,
        // path and counts are the pack's contents in miniature.
        const { manifest: visibleManifest } = filterManifestTree(manifest, cat, blocked);
        // Walk the manifest tree breadth-first. A publishable pack is a
        // node that owns files — the manifestPacks rule — because every
        // real node carries items ([] on a leaf, sub-packs on a pack
        // root); grouping folders own no files and are never results.
        const stack = Array.isArray((visibleManifest as any)?.items) ? [...(visibleManifest as any).items] : [];
        while (stack.length && results.length < limit) {
          const node = stack.shift();
          if (!node || typeof node !== "object") continue;
          if (Array.isArray(node.items) && node.items.length) stack.push(...node.items);
          if (!Array.isArray(node.files) || !node.files.length) continue;
          const title = String(node.title ?? "");
          if (q && !title.toLowerCase().includes(q) && !String(node.uid ?? "").toLowerCase().includes(q)) continue;
          results.push({
            category: cat,
            uid: node.uid,
            title,
            engine: node.type ?? null,
            path: node.path ?? "",
            counts: { questions: node.questionCount ?? null, items: node.itemCount ?? null },
          });
        }
      }
      return { results, note: "Titles/counts only — content bodies stay in the app. Use question_read for a capped peek at one pack." };
    },
  },
  {
    name: "search_published_questions",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Full-text search over PUBLISHED study content — question stems, options, explanations and tags; flashcard fronts; OSCE station titles and tasks — through the instance's own search index, the same one the app's search box uses. One call answers \"which packs cover digoxin toxicity\" with a snippet per hit, instead of downloading manifests and guessing from titles. Each hit carries `kind` and `opens`: a question opens inside its pack, a card or a station opens its deck (those have no page of their own), so do not promise a student the card itself. Answer sides are never indexed — no flashcard back, no OSCE hidden profile or rubric. Typo-tolerant: `corrected` names the terms it matched instead of what was typed. Read the three states apart — built:false means this instance never indexed anything, stale:true means a publish landed since the last rebuild, and a normal ok with total:0 means nothing matched. Snippets and hits are capped; this is a finding tool, not an extraction path — follow a hit with question_read.",
    inputSchema: {
      type: "object",
      properties: {
        query: str("What to find, up to 200 chars (e.g. 'digoxin toxicity', 'Cushing striae')"),
        limit: int("Hits this call, 1-20 (default 10)"),
        offset: int("Hits to skip, 0-500 (default 0)"),
        categories: { type: "array", description: "Published categories to search (default all searchable ones)", items: str("qbank") },
      },
      required: ["query"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["query", "limit", "offset", "categories"]);
      const query = (queryArg(args) ?? "").trim();
      if (!query) throw new ToolError("query required");
      if (query.length > 200) throw new ToolError("query must be 200 characters or fewer");
      requirePublishedCohort(ctx, "search_published_questions");
      // Like question_read count, this limit is a security cap: over-cap
      // clamps to 20 by design, unusable spellings refuse.
      const limit = Math.min(20, parseWindowArg("limit", args.limit, 1, 100000, 10));
      const offset = parseWindowArg("offset", args.offset, 0, 500, 0);
      if (args.categories !== undefined && (!Array.isArray(args.categories) || args.categories.length === 0 || args.categories.some((c: unknown) => typeof c !== "string" || !Object.hasOwn(CATEGORY_TYPE_MAP, c)))) {
        throw new ToolError(`categories must be a non-empty array subset of: ${Object.keys(CATEGORY_TYPE_MAP).join(", ")} — omit it for all categories`);
      }
      const categories = args.categories;
      // State row + published manifests + the match itself: a handful of reads,
      // charged up front so a search can never overrun the invocation budget.
      spend(ctx, 4);
      const blocked = await blockedFor(ctx);
      const outcome = await searchContent(ctx.env as any, { query, limit, offset, categories }, { blockedPacks: blocked });
      if (!outcome.ok) {
        // A failed search is never an empty result — the same rule the HTTP
        // route and the panel follow. An agent told "no results" here would
        // report a topic as missing from the instance when the index simply
        // could not be read.
        throw new ToolError(`Search is unavailable right now (${outcome.error}). This is NOT "no results" — the index could not be read; do not report the topic as missing.`);
      }
      const page = outcome.page;
      return {
        query,
        total: page.total,
        ...(page.totalCapped ? { totalCapped: true } : {}),
        returned: page.items.length,
        offset,
        limit,
        built: page.built,
        stale: page.stale,
        indexedAt: page.indexedAt,
        ...(page.corrected.length ? { corrected: page.corrected } : {}),
        results: page.items.map((h) => ({
          kind: h.kind,
          packUid: h.packUid,
          packTitle: h.packTitle,
          category: h.category,
          itemId: h.itemId,
          itemIndex: h.itemIndex,
          title: h.title,
          snippet: h.snippet,
          // What tapping this hit actually opens. A question has a page of its
          // own; a flashcard or an OSCE station does not, so its hit lands on
          // the deck — said here rather than left for the reader to discover.
          opens: h.kind === "question" ? "the question inside its pack" : h.kind === "card" ? "the flashcard deck this card belongs to" : h.kind === "station" ? "the OSCE deck this station belongs to" : "the pack this item belongs to",
        })),
        ...(page.built
          ? page.stale
            ? { note: "A publish landed since the last index rebuild, so a very recent question may not be findable yet." }
            : {}
          : { note: "This instance has never built its search index — an admin can build it from the admin panel, or with a reindex. Total:0 here means 'not indexed', not 'not published'." }),
      };
    },
  },
  {
    name: "question_read",
    scopes: ["admin", "content_admin", "student"],
    description:
      "Read a few questions from ONE published quiz/bank pack for an interactive study session. Capped by construction: 2 stems per call (max 5), correct answers and explanations redacted unless `reveal: true`, and reveal is honoured for a student only on a pack they have actually attempted in the app (staff tokens always get it). A pack that is sold and not granted to this account is refused, not redacted. Not a bulk-extraction path: a large pack takes many calls, on purpose.",
    inputSchema: {
      type: "object",
      properties: {
        category: str("Published category of the pack (qbank | flashcard | osce | library | videos); questions usually live in qbank"),
        packPath: str("The content_search result's `path` (e.g. 'cardiology/atrial-fib/')"),
        offset: int("Stem offset to start from (default 0)"),
        count: int("Stems this call, 1-5 (default 2)"),
        reveal: { type: "boolean", description: "Include correct answers + explanations (default false)" },
      },
      required: ["category", "packPath"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["category", "packPath", "offset", "count", "reveal"]);
      // String(args.category) read category:["qbank"] as qbank.
      if (typeof args.category !== "string") throw new ToolError(`category must be a string — one of: ${Object.keys(CATEGORY_TYPE_MAP).join(", ")}`);
      const cat = args.category;
      if (!(Object.hasOwn(CATEGORY_TYPE_MAP, cat))) throw new ToolError(`Unknown category '${cat}' — one of: ${Object.keys(CATEGORY_TYPE_MAP).join(", ")}`);
      const packPath = safePackPath(args.packPath);
      // count is a security cap, not a window: over-cap clamps to 5 by
      // design (anti-bulk), but an unusable spelling still refuses.
      const budget = Math.min(5, parseWindowArg("count", args.count, 1, 100000, 2));
      const offset = parseWindowArg("offset", args.offset, 0, 10_000, 0);
      // Truthiness revealed answers for reveal: "false".
      const revealFlag = parseBooleanFlag(args.reveal, false);
      if (revealFlag === null) throw new ToolError("reveal must be a boolean");
      requirePublishedCohort(ctx, "question_read");
      const refusal = await packRefusal(ctx, cat, packPath);
      if (refusal) throw new ToolError(refusal);
      // Reveal is a review affordance, and this is what makes it one: staff
      // always see answers; a student sees them only for a pack they have
      // actually attempted in the app. Without this the tool is an answer-key
      // feed for any published pack, which is wrong whether or not it is sold.
      const staff = ctx.scope === "admin" || ctx.scope === "content_admin";
      let reveal = revealFlag;
      let revealWithheld: string | undefined;
      if (reveal && !staff && !(await hasAttemptedPack(ctx, cat, packPath))) {
        reveal = false;
        revealWithheld =
          "Answers and explanations stay hidden: this account has no finished session for this pack. Attempt a few questions in the app first, then ask again.";
      }
      // ONE pack: the manifest node names its own files, so the walk can
      // never spill into the packs of the folders below it.
      const files = await resolvePackFiles(ctx, cat, packPath);
      if (!files.length) throw new ToolError(`No pack files at content-files/${cat}/${packPath} — check content_search for the exact path.`);
      interface Stem { question: string; options: string[] | null; correct?: number; explanation?: string; id?: string }
      const stems: Stem[] = [];
      let total = 0;
      let truncated = false;
      for (const key of files) {
        spend(ctx);
        // Anti-bulk sizing: stop reading pack files as soon as the requested
        // page window is satisfied — regardless of reveal. A truncated walk is
        // reported via `truncated` + null `totalStems` instead of a bogus
        // exhaustive total.
        if (stems.length >= offset + budget) {
          truncated = true;
          break;
        }
        const raw = await ctx.r2Get(key);
        if (!raw) continue;
        let parsed: any;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        // Assemble the same flat pool the app counts: top-level questions,
        // passage sub-questions, then EMQ stems in set order.
        for (const q of Array.isArray(parsed?.questions) ? parsed.questions : []) {
          if (q && typeof q.question === "string") {
            stems.push({ id: q.id, question: q.question, options: Array.isArray(q.options) ? q.options.map(String) : null, ...(reveal ? { correct: q.correct, explanation: q.explanation } : {}) });
          }
        }
        for (const p of Array.isArray(parsed?.passages) ? parsed.passages : []) {
          for (const q of Array.isArray(p?.questions) ? p.questions : []) {
            if (q && typeof q.question === "string") {
              stems.push({ id: q.id, question: q.question, options: Array.isArray(q.options) ? q.options.map(String) : null, ...(reveal ? { correct: q.correct, explanation: q.explanation } : {}) });
            }
          }
        }
        for (const set of Array.isArray(parsed?.emqs) ? parsed.emqs : []) {
          for (const s of Array.isArray(set?.stems) ? set.stems : []) {
            if (s && typeof s.question === "string") {
              const options = Array.isArray(set.options) ? set.options.map(String) : null;
              stems.push({ id: s.id, question: s.question, options, ...(reveal ? { correct: s.correct, explanation: s.explanation } : {}) });
            }
          }
        }
      }
      total = stems.length;
      const page = stems.slice(offset, offset + budget);
      return {
        category: cat,
        packPath,
        ...(truncated ? { truncated: true } : {}),
        totalStems: truncated ? null : total,
        offset,
        returned: page.length,
        stems: page,
        ...(revealWithheld ? { revealWithheld } : {}),
        note: (truncated ? "Stem count is a lower bound — the pack walk stopped once the requested page was filled; read further offsets for more. " : "") + (revealWithheld ? "Answers withheld — see revealWithheld. " : reveal ? "Revealed — for reviewing an already-attempted item." : "Answers redacted. Set reveal:true only when reviewing something the student already attempted; quiz them on the rest."),
      };
    },
  },
  {
    name: "attempt_summary",
    scopes: ["admin", "content_admin", "student"],
    description:
      "The token owner's own performance history from their synced sessions: per-attempt accuracy, mode (tutor/timed), duration and counts, plus running aggregates — the material for weak-area coaching. Per-question answer detail rides inside the sessions doc; fetch it with sync_read(kinds=['sessions']).",
    inputSchema: {
      type: "object",
      properties: {
        limit: int("Max attempts, 1-100 (default 25), newest first"),
        packUid: str("Optional: only attempts of one pack"),
      },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["limit", "packUid"]);
      const limit = parseWindowArg("limit", args.limit, 1, 100, 25);
      const packUid = optionalExactId(args, "packUid", "for every pack") ?? null;
      const { read } = requireSync(ctx);
      spend(ctx);
      const { docs } = await read(["sessions"]);
      const rows = liveRows(docs.sessions)
        .map(([id, r]) => ({ id, ...r }))
        .filter((s: any) => !packUid || s.packUid === packUid);
      const newest = rows.slice(0, limit);
      const attempts = newest.map((s: any) => {
        const started = Number(s.startedAt) || 0;
        const completed = Number(s.completedAt) || 0;
        const answered = Number(s.answeredCount) || 0;
        const correct = Number(s.correctCount) || 0;
        return {
          id: s.id,
          packUid: s.packUid,
          packTitle: s.packTitle,
          engine: s.engine,
          mode: s.mode,
          totalQuestions: Number(s.totalQuestions) || 0,
          answered,
          correct,
          accuracy: answered ? Math.round((correct / answered) * 100) : null,
          durationMs: completed && started ? Math.max(0, completed - started - (Number(s.pausedMs) || 0)) : null,
          at: completed || started,
          inProgress: !completed,
        };
      });
      const done = attempts.filter((a) => !a.inProgress);
      const sum = (key: "correct" | "answered") => done.reduce((s, a) => s + (Number(a[key]) || 0), 0);
      return {
        attempts,
        completedShown: done.length,
        aggregates: {
          accuracy: sum("answered") ? Math.round((sum("correct") / sum("answered")) * 100) : null,
          attemptedPacks: new Set(rows.map((s: any) => s.packUid)).size,
          note: "Aggregates cover the shown attempts; totalSessions is all-time.",
        },
        totalSessions: rows.length,
        ...(packUid ? { packUid } : {}),
      };
    },
  },
];
