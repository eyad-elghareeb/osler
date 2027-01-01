/**
 * Ops MCP tools — announcements, push, question flags, D1 question
 * banks, social cards, cohort creation, and the approval queue read
 * (Eyad, 2026-12-29: MCP mirrors the admin panel, isolated).
 *
 * Isolation rule for every tool here, same as the rest of the suite:
 * permission = admin permission ∩ token scope ∩ token binding
 * (cohort/semester/groups) ∩ named workspace. Out-of-scope rows answer
 * exactly like missing rows. Destructive/publish/send actions park for
 * human approval outside the agent (approvals.ts) — the token can
 * never approve itself.
 */

import { clearAnnouncementsRouteMemo, parseAnnouncementInput } from "../announcements";
import { parseCreateCohort, readCohortRegistry } from "../cohort-admin";
import { handleQuestionBankRoutes } from "../question-banks";
import {
  countQuestionFlags, listQuestionFlags, parseQuestionFlagSettingsPatch,
  readQuestionFlag, readQuestionFlagSettings, updateQuestionFlagSettings,
  updateQuestionFlagStatus, type QuestionFlagStatus,
} from "../question-flags";
import { actorScopeBoundTo, confinePairsToNamed, loadActorScope, pairClause, type ActorScope, type ScopePair } from "../staff-scope";
import { intersectPairsWithBinding } from "./token-binding";
import { listApprovals } from "./approvals";
import {
  approvalExcerpt, approvalFingerprint, namedWorkspacePair, namedWorkspaceSemester, requireHumanApproval,
  requireInstanceDoor, ToolError, type McpCtx, type ToolDef,
} from "./tools";

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const bool = (description: string) => ({ type: "boolean", description });
const APPROVAL = { approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents") };

function refuseUnknown(args: any, allowed: readonly string[]): void {
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new ToolError(`unknown argument "${key}" — this tool takes ${allowed.join(", ")}`);
  }
}
function exactId(args: any, field: string): string {
  const value = args?.[field];
  if (typeof value !== "string" || !value || value.trim() !== value) throw new ToolError(`${field} must be a non-empty string`);
  return value;
}
function optId(args: any, field: string): string | undefined {
  return args?.[field] === undefined ? undefined : exactId(args, field);
}

/** Actor scope intersected with the token binding and named workspace. */
async function actor(ctx: McpCtx): Promise<ActorScope> {
  const loaded = await loadActorScope(ctx.env.DB, ctx.userId, ctx.role ?? (ctx.scope === "admin" ? "admin" : "content_admin"));
  // The reload is the owner's unbound scope; intersect it with the
  // token binding before any tier question reads it.
  const scope = actorScopeBoundTo(loaded, ctx.binding);
  if (!scope.isStaff) throw new ToolError("This action requires a staff grant (instance admin or batch staff).");
  return scope;
}
/** Pairs this call may act in; null = global (unbound instance admin,
 *  pathless). Binding and named workspace both narrow. */
function effectivePairs(ctx: McpCtx, scope: ActorScope, tier: "author" | "publish" | "manage"): ScopePair[] | null {
  const named = namedWorkspacePair(ctx);
  const binding = ctx.binding;
  if (scope.isInstance && !named && !binding?.cohortId) return null;
  // Start from the actor's pairs (null = global instance admin), then
  // intersect with the token binding, then confine to the named
  // workspace. The named-semester step must NARROW a whole-batch pair
  // to that semester (confinePairsToNamed), not merely keep it: a
  // kept null-semester pair covers batch-wide and sibling-semester
  // rows, so a semester workspace leaked both. The binding step
  // likewise never resurrects a slice the named workspace excluded.
  let pairs: ScopePair[] | null = scope.isInstance
    ? null
    : (tier === "publish" ? scope.publishPairs : tier === "manage" ? scope.managePairs : scope.authorPairs);
  if (binding?.cohortId) {
    pairs = pairs === null
      ? [{ cohortId: binding.cohortId, semesterId: binding.semesterId }]
      : intersectPairsWithBinding(pairs, binding);
  }
  return confinePairsToNamed(pairs, named);
}
function pairCovers(pairs: ScopePair[] | null, cohortId: string, semesterId: string | null): boolean {
  if (pairs === null) return true;
  return pairs.some((p) => p.cohortId === cohortId && (p.semesterId === null || p.semesterId === semesterId));
}
/** Resolve the target (cohort, semester) for a write: explicit args,
 *  else named workspace, else token binding. Refuses outside pairs. */
function targetSlice(ctx: McpCtx, args: any, pairs: ScopePair[] | null): { cohortId: string; semesterId: string | null } {
  const named = namedWorkspacePair(ctx);
  const cohortId = optId(args, "cohortId") ?? named?.cohortId ?? ctx.binding?.cohortId ?? (ctx.env as any).COHORT ?? null;
  if (!cohortId) throw new ToolError("cohortId is required — name the batch, or call inside its workspace (/c/<batch>/v1/mcp).");
  const semesterId = args?.semesterId === null ? null
    : optId(args, "semesterId") ?? named?.semesterId ?? ctx.binding?.semesterId ?? null;
  if (named && cohortId !== named.cohortId) throw new ToolError(`That cohort is outside the named workspace (${named.cohortId}).`);
  if (ctx.binding?.cohortId && cohortId !== ctx.binding.cohortId) {
    throw new ToolError(`This token is bound to batch ${ctx.binding.cohortId} and cannot act in ${cohortId}.`);
  }
  if (ctx.binding?.semesterId && semesterId !== ctx.binding.semesterId) {
    throw new ToolError(`This token is bound to semester ${ctx.binding.semesterId} and cannot act ${semesterId ? `in ${semesterId}` : "batch-wide"}.`);
  }
  if (!pairCovers(pairs, cohortId, semesterId)) throw new ToolError("Forbidden — that batch/semester is outside your staff scope.");
  return { cohortId, semesterId };
}

const announcementView = (r: any) => ({
  id: r.id, cohortId: r.cohort_id, semesterId: r.semester_id ?? null,
  title: r.title, bodyMd: r.body_md, level: r.level, status: r.status,
  pinned: !!r.pinned, publishAt: r.publish_at ?? null, expiresAt: r.expires_at ?? null,
  createdBy: r.created_by ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
});

async function loadAnnouncement(ctx: McpCtx, pairs: ScopePair[] | null, id: string) {
  const row = await ctx.env.DB.prepare("SELECT * FROM announcements WHERE id = ?").bind(id).first<any>().catch(() => null);
  // Out-of-scope answers like missing: no existence oracle.
  if (!row || !pairCovers(pairs, row.cohort_id, row.semester_id ?? null)) throw new ToolError("Announcement not found");
  return row;
}

/** The announcement row an approval describes: title/body/status
 *  edited after the human approved must not ride the spend. */
const announcementFingerprint = (row: any) => approvalFingerprint("announcement", {
  id: row.id, cohortId: row.cohort_id, semesterId: row.semester_id ?? null,
  title: row.title, bodyMd: row.body_md, level: row.level, status: row.status,
  pinned: row.pinned, publishAt: row.publish_at ?? null, expiresAt: row.expires_at ?? null,
  updatedAt: row.updated_at,
});

export const OPS_TOOLS: ToolDef[] = [
  // ─── Announcements ──────────────────────────────────────────────────
  {
    name: "list_announcements",
    scopes: ["admin", "content_admin"],
    description: "List announcements in your batches (draft/published/archived), newest first. A scoped admin sees only their batches/semesters; naming another cohort refuses. (Admin/content_admin).",
    inputSchema: { type: "object", properties: {
      cohortId: str("Narrow to one batch"), status: { type: "string", enum: ["draft", "published", "archived"] },
      limit: int("Max rows (1-200, default 50)"),
    } },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "status", "limit"]);
      const scope = await actor(ctx);
      const pairs = effectivePairs(ctx, scope, "author");
      const clauses: string[] = []; const params: unknown[] = [];
      if (pairs !== null) {
        if (!pairs.length) return { announcements: [] };
        // The shared pair clause, aligned with loadAnnouncement's
        // pairCovers: a semester pair lists only its semester's rows.
        // The hand-rolled clause also matched batch-wide (NULL
        // semester) rows for a semester pair, so the list showed
        // announcements the by-id tools then answered not-found for.
        const predicate = pairClause(pairs, "cohort_id", "semester_id");
        clauses.push(predicate.clause.replace(/^ AND /, ""));
        params.push(...predicate.params);
      }
      const cohortId = optId(args, "cohortId");
      if (cohortId) {
        if (pairs !== null && !pairs.some((p) => p.cohortId === cohortId)) throw new ToolError("Forbidden — that batch is outside your staff scope.");
        clauses.push("cohort_id = ?"); params.push(cohortId);
      }
      if (args?.status !== undefined) {
        if (!["draft", "published", "archived"].includes(args.status)) throw new ToolError("status must be draft, published or archived");
        clauses.push("status = ?"); params.push(args.status);
      }
      const limit = args?.limit === undefined ? 50 : args.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ToolError("limit must be an integer 1-200");
      const rows = await ctx.env.DB.prepare(
        `SELECT * FROM announcements ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY pinned DESC, created_at DESC LIMIT ?`,
      ).bind(...params, limit).all<any>();
      return { announcements: (rows.results ?? []).map(announcementView) };
    },
  },
  {
    name: "create_announcement",
    scopes: ["admin", "content_admin"],
    description: "Create an announcement in a batch (optionally one semester). Draft by default; publish:true sends it to students and requires human approval outside the agent. (Admin/content_admin with publish tier for publish).",
    inputSchema: { type: "object", properties: {
      cohortId: str("Batch id (default: named workspace / token binding)"),
      semesterId: str("Semester id, or null for batch-wide"),
      title: str("Title (1-200 chars)"), bodyMd: str("Markdown body"),
      level: { type: "string", enum: ["info", "important", "exam"] },
      pinned: bool("Pin above others"), publish: bool("Publish to students now (human approval required)"),
      publishAt: int("Scheduled publish time (epoch ms)"), expiresAt: int("Expiry time (epoch ms)"),
      ...APPROVAL,
    }, required: ["title", "bodyMd"] },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "semesterId", "title", "bodyMd", "level", "pinned", "publish", "publishAt", "expiresAt", "approvalId"]);
      const scope = await actor(ctx);
      const publish = args?.publish === true;
      const pairs = effectivePairs(ctx, scope, publish ? "publish" : "author");
      const { cohortId, semesterId } = targetSlice(ctx, args, pairs);
      const parsed = parseAnnouncementInput({ ...args, publish });
      if (!parsed.ok) throw new ToolError(`Invalid announcement: ${parsed.code}`);
      if (publish || args?.approvalId) {
        await requireHumanApproval(ctx, "create_announcement", args,
          `Publish announcement "${parsed.item.title}" to ${cohortId}${semesterId ? ` / ${semesterId}` : " (whole batch)"} (level ${parsed.item.level}${parsed.item.pinned ? ", pinned" : ""}). Body: ${approvalExcerpt(parsed.item.bodyMd, 400)}`,
          { cohortId, semesterId });
      }
      const id = crypto.randomUUID(); const at = Date.now();
      await ctx.env.DB.prepare(
        `INSERT INTO announcements (id, cohort_id, semester_id, title, body_md, level, status, pinned, publish_at, expires_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, cohortId, semesterId, parsed.item.title, parsed.item.bodyMd, parsed.item.level,
        publish ? "published" : "draft", parsed.item.pinned ? 1 : 0,
        parsed.item.publishAt, parsed.item.expiresAt, ctx.userId, at, at).run();
      clearAnnouncementsRouteMemo(cohortId);
      await ctx.audit("mcp_create_announcement", id, { cohortId, semesterId, published: publish, via: "mcp" });
      return { ok: true, id, cohortId, semesterId, status: publish ? "published" : "draft" };
    },
  },
  {
    name: "update_announcement",
    scopes: ["admin", "content_admin"],
    description: "Edit an announcement, or move it draft→published, published→archived, or back to draft. Publishing AND editing an already-published announcement (a live edit students read) require human approval. Out-of-scope ids answer not found. (Admin/content_admin).",
    inputSchema: { type: "object", properties: {
      id: str("Announcement id"), title: str("New title"), bodyMd: str("New markdown body"),
      level: { type: "string", enum: ["info", "important", "exam"] }, pinned: bool("Pin above others"),
      status: { type: "string", enum: ["draft", "published", "archived"] },
      publishAt: int("Scheduled publish time (epoch ms), or null to clear"),
      expiresAt: int("Expiry time (epoch ms), or null to clear"),
      ...APPROVAL,
    }, required: ["id"] },
    async run(ctx, args) {
      refuseUnknown(args, ["id", "title", "bodyMd", "level", "pinned", "status", "publishAt", "expiresAt", "approvalId"]);
      const scope = await actor(ctx);
      const pairs = effectivePairs(ctx, scope, "publish");
      const row = await loadAnnouncement(ctx, pairs, exactId(args, "id"));
      const nextStatus = args?.status ?? row.status;
      if (!["draft", "published", "archived"].includes(nextStatus)) throw new ToolError("status must be draft, published or archived");
      const merged = {
        title: args?.title ?? row.title, bodyMd: args?.bodyMd ?? row.body_md,
        level: args?.level ?? row.level, pinned: args?.pinned ?? !!row.pinned,
        publishAt: args?.publishAt === undefined ? row.publish_at : args.publishAt,
        expiresAt: args?.expiresAt === undefined ? row.expires_at : args.expiresAt,
        publish: nextStatus === "published",
      };
      const parsed = parseAnnouncementInput(merged);
      if (!parsed.ok) throw new ToolError(`Invalid announcement: ${parsed.code}`);
      // Editing a published announcement rewrites what students are
      // reading right now — the live-edit twin of publishing it, and
      // it used to land ungated because the status did not change.
      if (nextStatus === "published" || row.status === "published" || args?.approvalId) {
        const diffs = [
          parsed.item.title !== row.title ? `title "${row.title}" → "${parsed.item.title}"` : null,
          parsed.item.bodyMd !== row.body_md ? `body → ${approvalExcerpt(parsed.item.bodyMd, 400)}` : null,
          nextStatus !== row.status ? `status ${row.status} → ${nextStatus}` : null,
          parsed.item.level !== row.level ? `level ${row.level} → ${parsed.item.level}` : null,
          !!parsed.item.pinned !== !!row.pinned ? `pinned ${!!row.pinned} → ${!!parsed.item.pinned}` : null,
        ].filter(Boolean).join("; ");
        await requireHumanApproval(ctx, "update_announcement", args,
          `${row.status === "published" && nextStatus === "published" ? "Edit published" : "Publish"} announcement "${parsed.item.title}" in ${row.cohort_id}${row.semester_id ? ` / ${row.semester_id}` : " (whole batch)"}${diffs ? ` — ${diffs}` : ""}.`,
          { cohortId: row.cohort_id, semesterId: row.semester_id ?? null },
          { binding: announcementFingerprint(row) });
      }
      await ctx.env.DB.prepare(
        `UPDATE announcements SET title = ?, body_md = ?, level = ?, status = ?, pinned = ?,
           publish_at = ?, expires_at = ?, updated_at = ? WHERE id = ?`,
      ).bind(parsed.item.title, parsed.item.bodyMd, parsed.item.level, nextStatus,
        parsed.item.pinned ? 1 : 0, parsed.item.publishAt, parsed.item.expiresAt, Date.now(), row.id).run();
      clearAnnouncementsRouteMemo(row.cohort_id);
      await ctx.audit("mcp_update_announcement", row.id, { status: nextStatus, via: "mcp" });
      return { ok: true, id: row.id, status: nextStatus };
    },
  },
  {
    name: "delete_announcement",
    scopes: ["admin", "content_admin"],
    description: "Permanently delete an announcement. Human approval outside the agent required. Out-of-scope ids answer not found.",
    inputSchema: { type: "object", properties: { id: str("Announcement id"), ...APPROVAL }, required: ["id"] },
    async run(ctx, args) {
      refuseUnknown(args, ["id", "approvalId"]);
      const scope = await actor(ctx);
      const row = await loadAnnouncement(ctx, effectivePairs(ctx, scope, "publish"), exactId(args, "id"));
      await requireHumanApproval(ctx, "delete_announcement", args,
        `Delete announcement "${row.title}" (${row.status}) from ${row.cohort_id}${row.semester_id ? ` / ${row.semester_id}` : ""}. Body: ${approvalExcerpt(row.body_md, 240)}`,
        { cohortId: row.cohort_id, semesterId: row.semester_id ?? null },
        { binding: announcementFingerprint(row) });
      await ctx.env.DB.prepare("DELETE FROM announcements WHERE id = ?").bind(row.id).run();
      clearAnnouncementsRouteMemo(row.cohort_id);
      await ctx.audit("mcp_delete_announcement", row.id, { via: "mcp" });
      return { ok: true, deletedId: row.id };
    },
  },

  // ─── Push ───────────────────────────────────────────────────────────
  {
    name: "get_push_status",
    scopes: ["admin", "content_admin"],
    description: "Push reach in your batches: subscriptions, students with content alerts on, pending/sent events. Counts only — never endpoints or keys. (Admin/content_admin).",
    inputSchema: { type: "object", properties: { cohortId: str("Narrow to one batch") } },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId"]);
      const scope = await actor(ctx);
      const pairs = effectivePairs(ctx, scope, "author");
      const cohorts = pairs === null ? null : [...new Set(pairs.map((p) => p.cohortId))];
      const cohortId = optId(args, "cohortId");
      if (cohortId && cohorts && !cohorts.includes(cohortId)) throw new ToolError("Forbidden — that batch is outside your staff scope.");
      const wanted = cohortId ? [cohortId] : cohorts;
      const memberClause = wanted === null ? "" :
        ` AND s.user_id IN (SELECT user_id FROM user_cohorts WHERE cohort_id IN (${wanted.map(() => "?").join(", ") || "NULL"}) AND left_at IS NULL)`;
      const subs = await ctx.env.DB.prepare(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT s.user_id) AS users FROM push_subscriptions s WHERE 1 = 1${memberClause}`,
      ).bind(...(wanted ?? [])).first<any>().catch(() => null);
      const eventClause = wanted === null ? "" :
        ` AND cohort_id IN (${wanted.map(() => "?").join(", ") || "NULL"})`;
      const events = await ctx.env.DB.prepare(
        `SELECT SUM(CASE WHEN sent_at IS NULL THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN sent_at IS NOT NULL THEN 1 ELSE 0 END) AS sent
           FROM push_events WHERE 1 = 1${eventClause}`,
      ).bind(...(wanted ?? [])).first<any>().catch(() => null);
      return {
        cohorts: wanted ?? "all",
        subscriptions: Number(subs?.n ?? 0), subscribedUsers: Number(subs?.users ?? 0),
        pendingEvents: Number(events?.pending ?? 0), sentEvents: Number(events?.sent ?? 0),
        cronEnabled: String((ctx.env as any).PUSH_CRON_ENABLED ?? "") === "true",
      };
    },
  },
  {
    name: "send_push",
    scopes: ["admin", "content_admin"],
    description: "Queue a push notification to a batch (optionally one semester). Human approval outside the agent required — this reaches students' devices. Delivery rides the hourly fan-out and each student's own preferences. (Publish tier).",
    inputSchema: { type: "object", properties: {
      cohortId: str("Batch id (default: named workspace / token binding)"),
      semesterId: str("Semester id, or null for whole batch"),
      title: str("Notification title (1-120 chars)"), body: str("Notification body (1-500 chars)"),
      navigate: str("In-app path to open, e.g. /announcements (default /)"),
      ...APPROVAL,
    }, required: ["title", "body"] },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "semesterId", "title", "body", "navigate", "approvalId"]);
      const scope = await actor(ctx);
      const { cohortId, semesterId } = targetSlice(ctx, args, effectivePairs(ctx, scope, "publish"));
      const title = typeof args?.title === "string" ? args.title.trim() : "";
      const body = typeof args?.body === "string" ? args.body.trim() : "";
      if (!title || title.length > 120) throw new ToolError("title must be 1-120 characters");
      if (!body || body.length > 500) throw new ToolError("body must be 1-500 characters");
      const navigate = args?.navigate === undefined ? "/" : args.navigate;
      if (typeof navigate !== "string" || !navigate.startsWith("/") || navigate.startsWith("//") || navigate.length > 200) {
        throw new ToolError("navigate must be an in-app path starting with /");
      }
      await requireHumanApproval(ctx, "send_push", args,
        `Send push "${title}" to ${cohortId}${semesterId ? ` / ${semesterId}` : " (whole batch)"} (opens ${navigate}). Body: ${approvalExcerpt(body, 400)}`,
        { cohortId, semesterId });
      const eventKey = `mcp:${crypto.randomUUID()}`;
      try {
        await ctx.env.DB.prepare(
          `INSERT INTO push_events (event_key, kind, title, body, navigate, cohort_id, semester_id, created_at, sent_at)
           VALUES (?, 'announcement', ?, ?, ?, ?, ?, ?, NULL)`,
        ).bind(eventKey, title, body, navigate, cohortId, semesterId, Date.now()).run();
      } catch (e) {
        if (!/no such column: semester_id/i.test(String(e))) throw e;
        if (semesterId) throw new ToolError("This instance cannot narrow push to a semester yet (migration 0076 pending).");
        await ctx.env.DB.prepare(
          `INSERT INTO push_events (event_key, kind, title, body, navigate, cohort_id, created_at, sent_at)
           VALUES (?, 'announcement', ?, ?, ?, ?, ?, NULL)`,
        ).bind(eventKey, title, body, navigate, cohortId, Date.now()).run();
      }
      await ctx.audit("mcp_send_push", eventKey, { cohortId, semesterId, title, via: "mcp" });
      return { ok: true, eventKey, cohortId, semesterId, queued: true };
    },
  },

  // ─── Question flags ─────────────────────────────────────────────────
  {
    name: "list_question_flags",
    scopes: ["admin", "content_admin"],
    description: "Automatic problematic-question flags in your batches, worst first, with per-status counts. (Admin/content_admin).",
    inputSchema: { type: "object", properties: {
      status: { type: "string", enum: ["open", "false_positive", "confirmed", "fixed"] },
      limit: int("Max rows (1-500, default 100)"),
    } },
    async run(ctx, args) {
      refuseUnknown(args, ["status", "limit"]);
      const scope = await actor(ctx);
      const pairs = effectivePairs(ctx, scope, "author");
      if (args?.status !== undefined && !["open", "false_positive", "confirmed", "fixed"].includes(args.status)) {
        throw new ToolError("status must be open, false_positive, confirmed or fixed");
      }
      const limit = args?.limit === undefined ? 100 : args.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new ToolError("limit must be an integer 1-500");
      const [flags, counts] = await Promise.all([
        listQuestionFlags(ctx.env.DB, { pairs, statuses: args?.status ? [args.status] : ["open"], limit }),
        countQuestionFlags(ctx.env.DB, pairs),
      ]);
      return { flags, counts };
    },
  },
  {
    name: "get_question_flag",
    scopes: ["admin", "content_admin"],
    description: "One question flag by its identity (source, cohortId, semesterId, packUid, itemId). Out-of-scope answers not found.",
    inputSchema: { type: "object", properties: {
      source: { type: "string", enum: ["tutor", "exam"] }, cohortId: str("Batch id"),
      semesterId: str("Semester id (empty string for batch-wide)"), packUid: str("Pack uid"), itemId: str("Question item id"),
    }, required: ["source", "cohortId", "packUid", "itemId"] },
    async run(ctx, args) {
      refuseUnknown(args, ["source", "cohortId", "semesterId", "packUid", "itemId"]);
      const scope = await actor(ctx);
      const pairs = effectivePairs(ctx, scope, "author");
      const identity = {
        source: args.source, cohortId: exactId(args, "cohortId"),
        semesterId: typeof args?.semesterId === "string" ? args.semesterId : "",
        packUid: exactId(args, "packUid"), itemId: exactId(args, "itemId"),
      };
      if (!pairCovers(pairs, identity.cohortId, identity.semesterId || null)) throw new ToolError("Question flag not found");
      const flag = await readQuestionFlag(ctx.env.DB, identity);
      if (!flag) throw new ToolError("Question flag not found");
      return { flag };
    },
  },
  {
    name: "update_question_flag_status",
    scopes: ["admin", "content_admin"],
    description: "Mark a flag false_positive (stays hidden), confirmed, fixed, or reopen it, with an optional note. Out-of-scope answers not found.",
    inputSchema: { type: "object", properties: {
      source: { type: "string", enum: ["tutor", "exam"] }, cohortId: str("Batch id"),
      semesterId: str("Semester id (empty string for batch-wide)"), packUid: str("Pack uid"), itemId: str("Question item id"),
      status: { type: "string", enum: ["open", "false_positive", "confirmed", "fixed"] },
      note: str("Optional note (null clears)"),
    }, required: ["source", "cohortId", "packUid", "itemId", "status"] },
    async run(ctx, args) {
      refuseUnknown(args, ["source", "cohortId", "semesterId", "packUid", "itemId", "status", "note"]);
      const scope = await actor(ctx);
      const pairs = effectivePairs(ctx, scope, "author");
      const identity = {
        source: args.source, cohortId: exactId(args, "cohortId"),
        semesterId: typeof args?.semesterId === "string" ? args.semesterId : "",
        packUid: exactId(args, "packUid"), itemId: exactId(args, "itemId"),
      };
      if (!["open", "false_positive", "confirmed", "fixed"].includes(args?.status)) {
        throw new ToolError("status must be open, false_positive, confirmed or fixed");
      }
      if (args?.note !== undefined && args.note !== null && typeof args.note !== "string") throw new ToolError("note must be a string or null");
      if (!pairCovers(pairs, identity.cohortId, identity.semesterId || null)) throw new ToolError("Question flag not found");
      const before = await readQuestionFlag(ctx.env.DB, identity);
      if (!before) throw new ToolError("Question flag not found");
      const flag = await updateQuestionFlagStatus(ctx.env.DB, identity,
        { status: args.status as QuestionFlagStatus, note: args?.note }, ctx.userId, Date.now());
      await ctx.audit("mcp_update_question_flag", identity.itemId, { ...identity, status: args.status, via: "mcp" });
      return { ok: true, flag };
    },
  },
  {
    name: "get_question_flag_settings",
    scopes: ["admin", "content_admin"],
    description: "Automatic flagging settings: enabled, correct-rate threshold (fraction), minimum attempts.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, args) {
      refuseUnknown(args, []);
      await actor(ctx);
      return { settings: await readQuestionFlagSettings(ctx.env.DB) };
    },
  },
  {
    name: "update_question_flag_settings",
    scopes: ["admin"],
    description: "Change flagging settings instance-wide (enabled / threshold fraction in (0,1) / minAttempts). Instance config, so human approval is required: call once to park, then re-call with approvalId. Instance door only: pathless super admin, never inside a batch workspace or a bound token. (Admin only).",
    inputSchema: { type: "object", properties: {
      enabled: bool("Turn automatic flagging on/off"),
      threshold: { type: "number", description: "Correct-rate ceiling as a fraction in (0,1), e.g. 0.1" },
      minAttempts: int("Minimum attempts before flagging (1-100000)"),
      ...APPROVAL,
    } },
    async run(ctx, args) {
      refuseUnknown(args, ["enabled", "threshold", "minAttempts", "approvalId"]);
      requireInstanceDoor(ctx, "update_question_flag_settings");
      if (ctx.binding?.cohortId) throw new ToolError("A batch-bound token cannot change instance settings.");
      const parsed = parseQuestionFlagSettingsPatch(args ?? {});
      if (!parsed.ok) throw new ToolError(`Invalid settings field: ${parsed.field}`);
      if (!Object.keys(parsed.value).length) throw new ToolError("Nothing to change — pass enabled, threshold or minAttempts.");
      const before = await readQuestionFlagSettings(ctx.env.DB).catch(() => null);
      await requireHumanApproval(ctx, "update_question_flag_settings", args,
        `Change instance question-flag settings: ${Object.entries(parsed.value).map(([k, v]) => `${k} ${String((before as any)?.[k] ?? "?")} → ${String(v)}`).join("; ")}${parsed.value.enabled === false ? " — automatic flagging OFF: broken questions stop being hidden" : ""}.`,
        { cohortId: null, semesterId: null },
        { binding: approvalFingerprint("flag-settings-before", before ?? null) });
      const settings = await updateQuestionFlagSettings(ctx.env.DB, parsed.value, ctx.userId, Date.now());
      await ctx.audit("mcp_update_question_flag_settings", null, { ...parsed.value, via: "mcp" });
      return { ok: true, settings };
    },
  },

  // ─── D1 question banks (delegates to the panel handler) ─────────────
  ...bankTools(),

  // ─── Social cards ───────────────────────────────────────────────────
  {
    name: "list_social_card_templates",
    scopes: ["admin", "content_admin"],
    description: "Social card templates (square/slide/story/link) with their pixel sizes, matching the panel Card Studio.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, args) {
      refuseUnknown(args, []);
      await actor(ctx);
      return { templates: SOCIAL_TEMPLATES };
    },
  },
  {
    name: "create_social_card",
    scopes: ["admin", "content_admin"],
    description: "Create a social card (SVG) for your batch from a template + headline/body/chips, stored in the batch tree. Returns its id and key; list_social_cards reads them back.",
    inputSchema: { type: "object", properties: {
      cohortId: str("Batch id (default: named workspace / token binding)"),
      template: { type: "string", enum: ["square", "slide", "story", "link"] },
      headline: str("Headline (1-120 chars)"), body: str("Body text (max 400 chars)"),
      chips: { type: "array", description: "Up to 6 short chips", items: { type: "string" } },
      lang: { type: "string", enum: ["ar", "en"] },
    }, required: ["template", "headline"] },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "template", "headline", "body", "chips", "lang"]);
      const scope = await actor(ctx);
      const { cohortId } = targetSlice(ctx, { cohortId: args?.cohortId, semesterId: null }, effectivePairs(ctx, scope, "author"));
      const template = SOCIAL_TEMPLATES.find((t) => t.id === args?.template);
      if (!template) throw new ToolError("template must be square, slide, story or link");
      const headline = typeof args?.headline === "string" ? args.headline.trim() : "";
      if (!headline || headline.length > 120) throw new ToolError("headline must be 1-120 characters");
      const body = args?.body === undefined ? "" : args.body;
      if (typeof body !== "string" || body.length > 400) throw new ToolError("body must be a string up to 400 characters");
      const chips = args?.chips === undefined ? [] : args.chips;
      if (!Array.isArray(chips) || chips.length > 6 || chips.some((c) => typeof c !== "string" || c.length > 40)) {
        throw new ToolError("chips must be up to 6 strings of 40 characters");
      }
      const lang = args?.lang ?? "ar";
      if (lang !== "ar" && lang !== "en") throw new ToolError("lang must be ar or en");
      const id = crypto.randomUUID();
      const card = { id, cohortId, template: template.id, headline, body, chips, lang, createdBy: ctx.userId, createdAt: Date.now() };
      const key = socialCardKey(cohortId, id);
      await ctx.r2Put(key, socialCardSvg(card, template), "image/svg+xml");
      await ctx.r2Put(`${key}.json`, JSON.stringify(card), "application/json");
      await ctx.audit("mcp_create_social_card", id, { cohortId, template: template.id, via: "mcp" });
      return { ok: true, card, key };
    },
  },
  {
    name: "list_social_cards",
    scopes: ["admin", "content_admin"],
    description: "Social cards created for your batches (newest first). Another batch's cards are invisible.",
    inputSchema: { type: "object", properties: { cohortId: str("Narrow to one batch"), limit: int("Max rows (1-100, default 50)") } },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "limit"]);
      const scope = await actor(ctx);
      const pairs = effectivePairs(ctx, scope, "author");
      const cohorts = pairs === null ? null : [...new Set(pairs.map((p) => p.cohortId))];
      const cohortId = optId(args, "cohortId");
      if (cohortId && cohorts && !cohorts.includes(cohortId)) throw new ToolError("Forbidden — that batch is outside your staff scope.");
      const limit = args?.limit === undefined ? 50 : args.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ToolError("limit must be an integer 1-100");
      const wanted = cohortId ? [cohortId] : cohorts;
      if (!ctx.env.CONTENT) throw new ToolError("Content storage not configured on this instance");
      const cards: any[] = [];
      const prefixes = wanted === null ? ["social-cards/"] : wanted.map((c) => `social-cards/${c}/`);
      for (const prefix of prefixes) {
        const listed = await (ctx.env.CONTENT as any).list({ prefix, limit: 200 }).catch(() => null);
        for (const obj of listed?.objects ?? []) {
          if (!obj.key.endsWith(".json")) continue;
          const raw = await ctx.r2Get(obj.key).catch(() => null);
          if (!raw) continue;
          try { cards.push(JSON.parse(raw)); } catch { /* skip corrupt */ }
        }
      }
      cards.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
      return { cards: cards.slice(0, limit) };
    },
  },
  {
    name: "delete_social_card",
    scopes: ["admin", "content_admin"],
    description: "Delete a social card from your batch. Human approval outside the agent required. Another batch's card answers not found.",
    inputSchema: { type: "object", properties: {
      cohortId: str("Batch id the card belongs to"), id: str("Social card id"), ...APPROVAL,
    }, required: ["cohortId", "id"] },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "id", "approvalId"]);
      const scope = await actor(ctx);
      const { cohortId } = targetSlice(ctx, { cohortId: args?.cohortId, semesterId: null }, effectivePairs(ctx, scope, "author"));
      const id = exactId(args, "id");
      if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ToolError("Social card not found");
      const key = socialCardKey(cohortId, id);
      const meta = await ctx.r2Get(`${key}.json`).catch(() => null);
      if (!meta) throw new ToolError("Social card not found");
      let headline = "";
      try { headline = String(JSON.parse(meta)?.headline ?? ""); } catch { /* id-only summary */ }
      await requireHumanApproval(ctx, "delete_social_card", args,
        `Delete social card ${id}${headline ? ` "${approvalExcerpt(headline, 120)}"` : ""} from ${cohortId}.`,
        { cohortId, semesterId: null },
        { binding: approvalFingerprint("social-card", { key, meta }) });
      await ctx.r2Delete(key); await ctx.r2Delete(`${key}.json`);
      await ctx.audit("mcp_delete_social_card", id, { cohortId, via: "mcp" });
      return { ok: true, deletedId: id };
    },
  },

  // ─── Cohort creation + approvals ────────────────────────────────────
  {
    name: "create_cohort",
    scopes: ["admin"],
    description: "Create a new batch/cohort. Instance act: pathless super admin only, never inside a named workspace or from a batch-bound token. (Admin only).",
    inputSchema: { type: "object", properties: {
      id: str("Cohort id, e.g. batch-2028"), label: str("Display label"),
      kind: { type: "string", enum: ["batch", "shared", "program"] },
      listed: bool("Listed in pickers"), guestOpen: bool("Guests may enter"),
      startsOn: str("Start date YYYY-MM-DD"), endsOn: str("End date YYYY-MM-DD"),
      sortOrder: int("Sort order"),
    }, required: ["id", "label"] },
    async run(ctx, args) {
      refuseUnknown(args, ["id", "label", "kind", "listed", "guestOpen", "startsOn", "endsOn", "sortOrder"]);
      requireInstanceDoor(ctx, "create_cohort");
      if (ctx.binding?.cohortId) throw new ToolError("A batch-bound token cannot create cohorts.");
      const scope = await actor(ctx);
      if (!scope.isInstance) throw new ToolError("Creating a cohort requires an instance admin.");
      const parsed = parseCreateCohort(args);
      if (!parsed.ok) throw new ToolError(parsed.error);
      const value = parsed.value; const at = Date.now();
      const inserted = await ctx.env.DB.prepare(
        `INSERT INTO cohorts (id, label, kind, listed, guest_open, starts_on, ends_on, sort_order, created_at, updated_at, created_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM cohorts WHERE id = ?)`,
      ).bind(value.id, value.label, value.kind, value.listed ? 1 : 0, value.guestOpen ? 1 : 0,
        value.startsOn, value.endsOn, value.sortOrder, at, at, ctx.userId, value.id).run();
      if ((inserted.meta?.changes ?? 0) === 0) throw new ToolError("A cohort with that id already exists");
      await ctx.audit("mcp_create_cohort", value.id, { label: value.label, kind: value.kind, via: "mcp" });
      const registry = await readCohortRegistry(ctx.env.DB);
      return { ok: true, cohort: registry.find((c) => c.id === value.id) ?? null };
    },
  },
  {
    name: "list_mcp_approvals",
    scopes: ["admin", "content_admin"],
    description: "Pending/recent human-approval requests for destructive/publish MCP actions in your batches. Read-only here: approving happens in the admin panel (Settings → AI Agents), never through MCP.",
    inputSchema: { type: "object", properties: {
      status: { type: "string", enum: ["pending", "approved", "rejected", "consumed", "expired"] },
      limit: int("Max rows (1-200, default 50)"),
    } },
    async run(ctx, args) {
      refuseUnknown(args, ["status", "limit"]);
      const scope = await actor(ctx);
      // Confine to the named workspace too: a whole-batch pair inside
      // a named semester lists that semester's approvals only, the
      // slice the panel decide door would answer for there.
      const pairs = confinePairsToNamed(effectivePairs(ctx, scope, "manage"), namedWorkspacePair(ctx));
      if (args?.status !== undefined && !["pending", "approved", "rejected", "consumed", "expired"].includes(args.status)) {
        throw new ToolError("status must be pending, approved, rejected, consumed or expired");
      }
      const limit = args?.limit === undefined ? 50 : args.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ToolError("limit must be an integer 1-200");
      return { approvals: await listApprovals(ctx.env.DB, { status: args?.status, pairs, limit }) };
    },
  },
];

// ─── Social cards ─────────────────────────────────────────────────────
const SOCIAL_TEMPLATES = [
  { id: "square", width: 1080, height: 1080 },
  { id: "slide", width: 1920, height: 1080 },
  { id: "story", width: 1080, height: 1920 },
  { id: "link", width: 1200, height: 630 },
] as const;
const socialCardKey = (cohortId: string, id: string) => `social-cards/${cohortId}/${id}.svg`;
const escXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function socialCardSvg(card: any, template: { width: number; height: number }): string {
  const rtl = card.lang === "ar";
  const x = rtl ? template.width - 80 : 80;
  const anchor = rtl ? "end" : "start";
  const chips = (card.chips as string[]).map((chip, i) =>
    `<text x="${x}" y="${template.height - 160 - i * 56}" font-size="36" fill="#cbd5e1" text-anchor="${anchor}">${escXml(chip)}</text>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${template.width}" height="${template.height}" viewBox="0 0 ${template.width} ${template.height}">` +
    `<rect width="100%" height="100%" fill="#0b1f3a"/>` +
    `<text x="${x}" y="180" font-size="72" font-weight="bold" fill="#ffffff" text-anchor="${anchor}">${escXml(card.headline)}</text>` +
    (card.body ? `<text x="${x}" y="280" font-size="40" fill="#e2e8f0" text-anchor="${anchor}">${escXml(card.body)}</text>` : "") +
    chips + `</svg>`;
}

// ─── D1 banks: delegate to the panel handler so validation, scope and
// audit can never drift between panel and MCP. ───────────────────────
function bankTools(): ToolDef[] {
  const call = async (ctx: McpCtx, method: string, path: string, body: unknown, query = "") => {
    const scope = await actor(ctx);
    const pairs = effectivePairs(ctx, scope, "publish");
    const url = new URL(`https://mcp.invalid${path}${query}`);
    const request = new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const response = await handleQuestionBankRoutes({
      request, env: ctx.env, url, origin: "", log: ctx.log,
      isAdmin: scope.isInstance, actorBatches: pairs === null ? null : [...new Set(pairs.map((p) => p.cohortId))],
      actorPairs: pairs, userId: ctx.userId,
      json: (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } }),
      readJson: async () => (body === undefined ? null : body),
      r2Get: async (_env: any, key: string) => ctx.r2Get(key),
      auditLog: async (_env: any, userId: string, action: string, targetId: string | null, detail: any) =>
        ctx.audit(action, targetId, { ...(detail ?? {}), via: "mcp" }),
      now: () => Date.now(), newId: () => crypto.randomUUID(),
      cohort: namedWorkspacePair(ctx)?.cohortId ?? ctx.binding?.cohortId ?? (ctx.env as any).COHORT ?? "default",
      cohortDefault: (ctx.env as any).COHORT_DEFAULT ?? "default",
      semester: namedWorkspaceSemester(ctx) ?? ctx.binding?.semesterId ?? null,
      isStaff: true,
    } as any);
    if (!response) throw new ToolError("Question banks are not available on this instance");
    const payload = await response.json().catch(() => ({})) as any;
    if (response.status >= 400) throw new ToolError(payload?.error ?? `Question bank request failed (${response.status})`);
    return payload;
  };
  const bankId = (args: any) => exactId(args, "bankId");
  /** The bank row, proven in scope, for gate decisions: editing an
   *  OPEN bank (or a question in one) is a live student-facing edit,
   *  and the approval slice is the bank's own cohort/semester. */
  const loadBank = async (ctx: McpCtx, id: string) => {
    const { banks } = await call(ctx, "GET", "/v1/admin/question-banks", undefined) as any;
    const bank = (banks ?? []).find((b: any) => b.id === id);
    if (!bank) throw new ToolError("Bank not found");
    return bank;
  };
  const bankFingerprint = (bank: any) => approvalFingerprint("question-bank", {
    id: bank.id, name: bank.name, status: bank.status,
    cohortId: bank.cohort_id ?? bank.cohortId ?? null,
    semesterId: bank.semester_id ?? bank.semesterId ?? null,
    paidPackId: bank.paid_pack_id ?? bank.paidPackId ?? null,
    mediaPrefix: bank.media_prefix ?? bank.mediaPrefix ?? null,
    tableName: bank.table_name ?? bank.tableName ?? null,
    updatedAt: bank.updated_at ?? bank.updatedAt ?? null,
  });
  /** The question row an update/delete approval describes, read from
   *  the bank's own table (pattern-checked identifier, bound id):
   *  the summary named only the question id, so the human approved
   *  deleting/editing a stem they never saw, and a stem swapped
   *  after approval rode the spend. Null when unreadable — the
   *  fingerprint still binds that fact. */
  const loadBankQuestion = async (ctx: McpCtx, bank: any, questionId: string) => {
    const table = String(bank.tableName ?? bank.table_name ?? "");
    if (!/^bank_[a-z0-9_]{1,40}$/.test(table)) return null;
    const bindingName = String(bank.dbBinding ?? bank.db_binding ?? "DB");
    const bankDb = (ctx.env as any)[bindingName];
    if (!bankDb || typeof bankDb.prepare !== "function") return null;
    return (bankDb as D1Database).prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(questionId).first<any>().catch(() => null);
  };
  const questionFingerprint = (bank: any, question: any) => approvalFingerprint("bank-question", {
    bank: bankFingerprint(bank),
    question: question ? {
      id: question.id, stem: question.stem, options: question.options,
      correct: question.correct, explanation: question.explanation ?? null,
      status: question.status, updatedAt: question.updated_at ?? null,
    } : null,
  });
  const bankSlice = (bank: any) => ({
    cohortId: String(bank.cohort_id ?? bank.cohortId ?? ""),
    semesterId: bank.semester_id ?? bank.semesterId ?? null,
  });
  return [
    {
      name: "list_question_banks", scopes: ["admin", "content_admin"],
      description: "D1 question banks in your batches, with status/cohort/semester/paid pack. Another batch's banks are invisible.",
      inputSchema: { type: "object", properties: { cohortId: str("Narrow to one batch") } },
      async run(ctx, args) {
        refuseUnknown(args, ["cohortId"]);
        const q = args?.cohortId ? `?cohort=${encodeURIComponent(exactId(args, "cohortId"))}` : "";
        return call(ctx, "GET", "/v1/admin/question-banks", undefined, q);
      },
    },
    {
      name: "get_question_bank", scopes: ["admin", "content_admin"],
      description: "One D1 question bank by id (from list_question_banks). Out-of-scope answers not found.",
      inputSchema: { type: "object", properties: { bankId: str("Bank id") }, required: ["bankId"] },
      async run(ctx, args) {
        refuseUnknown(args, ["bankId"]);
        const id = bankId(args);
        const { banks } = await call(ctx, "GET", "/v1/admin/question-banks", undefined) as any;
        const bank = (banks ?? []).find((b: any) => b.id === id);
        if (!bank) throw new ToolError("Bank not found");
        return { bank };
      },
    },
    {
      name: "create_question_bank", scopes: ["admin", "content_admin"],
      description: "Create a D1 question bank (draft) in your batch. Slug/table/binding validated exactly as the panel.",
      inputSchema: { type: "object", properties: {
        cohortId: str("Batch id (default: named workspace / token binding)"),
        slug: str("Stable slug, e.g. cardio-2027"), name: str("Display name"),
        tableName: str("Table name starting bank_"), dbBinding: str("D1 binding name (default DB)"),
        mediaPrefix: str("Media prefix"), paidPackId: str("Pack id whose entitlement unlocks this bank"),
        semesterId: str("Semester id, or null for whole batch"),
      }, required: ["slug", "name", "tableName"] },
      async run(ctx, args) {
        refuseUnknown(args, ["cohortId", "slug", "name", "tableName", "dbBinding", "mediaPrefix", "paidPackId", "semesterId"]);
        const { cohortId: _c, ...body } = args ?? {};
        const q = args?.cohortId ? `?cohort=${encodeURIComponent(exactId(args, "cohortId"))}` : "";
        return call(ctx, "POST", "/v1/admin/question-banks", body, q);
      },
    },
    {
      name: "update_question_bank", scopes: ["admin", "content_admin"],
      description: "Edit a bank (name/status/paidPackId/semesterId/mediaPrefix). Opening a bank to students, editing an already-open bank, and changing its paid pack or semester require human approval outside the agent.",
      inputSchema: { type: "object", properties: {
        bankId: str("Bank id"), name: str("Display name"),
        status: { type: "string", enum: ["draft", "open", "closed"] },
        paidPackId: str("Pack id whose entitlement unlocks this bank (null clears)"),
        semesterId: str("Semester id (null = whole batch)"), mediaPrefix: str("Media prefix"),
        ...APPROVAL,
      }, required: ["bankId"] },
      async run(ctx, args) {
        refuseUnknown(args, ["bankId", "name", "status", "paidPackId", "semesterId", "mediaPrefix", "approvalId"]);
        const id = bankId(args);
        const bank = await loadBank(ctx, id);
        // Opening parks — and so does every live edit of an open bank
        // and any paid-pack/semester retarget (clearing paidPackId on
        // an open bank un-paywalls it on the token's say-so alone).
        const liveEdit = bank.status === "open"
          || args?.paidPackId !== undefined || args?.semesterId !== undefined;
        if (args?.status === "open" || liveEdit || args?.approvalId) {
          const changes = ["name", "status", "paidPackId", "semesterId", "mediaPrefix"]
            .filter((k) => args?.[k] !== undefined)
            .map((k) => `${k}: ${approvalExcerpt(bank[k] ?? bank[`${k.replace(/[A-Z]/g, (c: string) => `_${c.toLowerCase()}`)}`] ?? "(unset)", 60)} → ${approvalExcerpt(args[k] ?? "(cleared)", 60)}`)
            .join("; ");
          await requireHumanApproval(ctx, "update_question_bank", args,
            `${args?.status === "open" && bank.status !== "open" ? "Open" : "Edit"} question bank "${bank.name}" (${bankSlice(bank).cohortId}, status: ${bank.status})${changes ? ` — ${changes}` : ""}.`,
            bankSlice(bank), { binding: bankFingerprint(bank) });
        }
        const { bankId: _b, approvalId: _a, ...body } = args ?? {};
        return call(ctx, "PATCH", `/v1/admin/question-banks/${encodeURIComponent(id)}`, body);
      },
    },
    {
      name: "list_bank_questions", scopes: ["admin", "content_admin"],
      description: "Questions in one bank (paged, optional search/status). Out-of-scope bank answers not found.",
      inputSchema: { type: "object", properties: {
        bankId: str("Bank id"), page: int("Page (default 1)"), limit: int("Page size 1-100 (default 25)"),
        q: str("Search stem text"), status: { type: "string", enum: ["draft", "published"] },
      }, required: ["bankId"] },
      async run(ctx, args) {
        refuseUnknown(args, ["bankId", "page", "limit", "q", "status"]);
        const params = new URLSearchParams();
        for (const k of ["page", "limit", "q", "status"]) if (args?.[k] !== undefined) params.set(k, String(args[k]));
        const q = params.toString() ? `?${params}` : "";
        return call(ctx, "GET", `/v1/admin/question-banks/${encodeURIComponent(bankId(args))}/questions`, undefined, q);
      },
    },
    {
      name: "add_bank_question", scopes: ["admin", "content_admin"],
      description: "Add one question to a bank (draft unless status published — publishing a question requires human approval). Same validation as the panel editor.",
      inputSchema: { type: "object", properties: {
        bankId: str("Bank id"), stem: str("Question stem"),
        options: { type: "array", description: "Answer options", items: { type: "string" } },
        correct: { type: "array", description: "Correct option indices", items: { type: "integer" } },
        explanation: str("Explanation"), topic: str("Topic"), status: { type: "string", enum: ["draft", "published"] },
        ...APPROVAL,
      }, required: ["bankId", "stem"] },
      async run(ctx, args) {
        refuseUnknown(args, ["bankId", "stem", "options", "correct", "explanation", "topic", "status", "approvalId"]);
        if (args?.status === "published" || args?.approvalId) {
          const bank = await loadBank(ctx, bankId(args));
          await requireHumanApproval(ctx, "add_bank_question", args,
            `Publish a new question into bank "${bank.name}" (${bankSlice(bank).cohortId}): "${approvalExcerpt(args.stem, 240)}" options ${approvalExcerpt(args.options ?? [], 200)}, correct ${approvalExcerpt(args.correct ?? [], 60)}${args.explanation ? `, explanation "${approvalExcerpt(args.explanation, 160)}"` : ""}.`,
            bankSlice(bank), { binding: bankFingerprint(bank) });
        }
        const { bankId: id, approvalId: _a, ...body } = args ?? {};
        return call(ctx, "POST", `/v1/admin/question-banks/${encodeURIComponent(id)}/questions`, body);
      },
    },
    {
      name: "update_bank_question", scopes: ["admin", "content_admin"],
      description: "Edit one bank question. Publishing it (status published) and editing a question in an already-open bank require human approval outside the agent.",
      inputSchema: { type: "object", properties: {
        bankId: str("Bank id"), questionId: str("Question id"), stem: str("Question stem"),
        options: { type: "array", description: "Answer options", items: { type: "string" } },
        correct: { type: "array", description: "Correct option indices", items: { type: "integer" } },
        explanation: str("Explanation"), topic: str("Topic"), status: { type: "string", enum: ["draft", "published"] },
        ...APPROVAL,
      }, required: ["bankId", "questionId"] },
      async run(ctx, args) {
        refuseUnknown(args, ["bankId", "questionId", "stem", "options", "correct", "explanation", "topic", "status", "approvalId"]);
        const bank = await loadBank(ctx, bankId(args));
        const question = await loadBankQuestion(ctx, bank, exactId(args, "questionId"));
        // A published question in an open bank is live: editing its
        // stem/options/correct answer without a status field used to
        // land ungated because only the publish spelling parked.
        if (args?.status === "published" || bank.status === "open" || args?.approvalId) {
          const changes = ["stem", "options", "correct", "explanation", "topic", "status"]
            .filter((k) => args?.[k] !== undefined)
            .map((k) => `${k} → ${approvalExcerpt(args[k], 160)}`).join("; ");
          await requireHumanApproval(ctx, "update_bank_question", args,
            `${args?.status === "published" ? "Publish" : "Edit"} question ${String(args.questionId)} in bank "${bank.name}" (${bankSlice(bank).cohortId}, bank status: ${bank.status})${question?.stem ? ` — current stem: "${approvalExcerpt(question.stem, 240)}" (status ${question.status})` : " (current question unreadable)"}${changes ? ` — ${changes}` : ""}.`,
            bankSlice(bank), { binding: questionFingerprint(bank, question) });
        }
        const { bankId: id, questionId, approvalId: _a, ...body } = args ?? {};
        return call(ctx, "PATCH", `/v1/admin/question-banks/${encodeURIComponent(id)}/questions/${encodeURIComponent(exactId(args, "questionId"))}`, body);
      },
    },
    {
      name: "delete_bank_question", scopes: ["admin", "content_admin"],
      description: "Delete one bank question. Human approval outside the agent required.",
      inputSchema: { type: "object", properties: {
        bankId: str("Bank id"), questionId: str("Question id"), ...APPROVAL,
      }, required: ["bankId", "questionId"] },
      async run(ctx, args) {
        refuseUnknown(args, ["bankId", "questionId", "approvalId"]);
        const bank = await loadBank(ctx, bankId(args));
        const question = await loadBankQuestion(ctx, bank, exactId(args, "questionId"));
        await requireHumanApproval(ctx, "delete_bank_question", args,
          `Delete question ${String(args.questionId)} from bank "${bank.name}" (${bankSlice(bank).cohortId}, bank status: ${bank.status})${question?.stem ? ` — stem: "${approvalExcerpt(question.stem, 240)}" (status ${question.status})` : " (current question unreadable)"}.`,
          bankSlice(bank), { binding: questionFingerprint(bank, question) });
        return call(ctx, "DELETE", `/v1/admin/question-banks/${encodeURIComponent(bankId(args))}/questions/${encodeURIComponent(exactId(args, "questionId"))}`, undefined);
      },
    },
  ];
}
