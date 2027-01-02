/**
 * Admin-only MCP tools — people, access, and the one recovery path for a
 * publish batch.
 *
 * These exist because the panel could do things an agent could not, and an
 * operator driving an agent had to leave the conversation to do them. That is a
 * widening of what a token can reach, so the whole suite is `admin` scope only
 * and every mutating tool writes an audit entry. Three rules shape it:
 *
 * 1. **Least privilege, expressed in the role model.** The roles are `student`,
 *    `admin` and `content_admin`. These tools may move someone between
 *    `student` and `content_admin` and nothing else: no tool here can create,
 *    promote to, or demote an `admin`. Admin accounts stay panel-only, which is
 *    the strictest reading the current model can state cleanly — an admin
 *    token holder can still do it in the panel, deliberately.
 * 2. **The caller's role is re-read, not assumed.** Token scope is resolved at
 *    verify time, but a mutating people/access tool re-reads the caller's row
 *    and refuses unless it still says `admin`. That is a guard that can fail:
 *    a token whose owner was demoted between verify and execution stops here.
 * 3. **Nothing returns a secret twice.** A minted invite code is returned once,
 *    because the database keeps only its hash; the list tools never carry it.
 */

import { generateInviteCode, inviteCodeHash, parseMintInvite } from "../access";
import { planUndo, undoCategories, type BatchItemFacts } from "../content-batch-undo";
import { effectiveRole, parseScopes, ROLES, roleWritePlan, userSnapshotGuard, type Role } from "../roles";
import { clearLegacyGlobalTier, syncMembership, syncStaffGrant } from "../scope-sync";
import { approvalFingerprint, namedWorkspacePair, namedWorkspaceSemester, parseWindowArg, refuseOutsideNamedSemester, requireConfirmation, requireHumanApproval, requireInstanceDoor, ToolError, workspaceIsNamed, type McpCtx, type ToolDef } from "./tools";
import { parseBooleanFlag, parseOptionalEnum } from "../core";
import { deletionGuardSql, insertUnlessDeleting, revokeApiTokens, revokePendingCredentials } from "./auth";
import { deletePushSubscriptions } from "../push";
import { closeRealtimeSocketsNow } from "../realtime-close";
import { actorScopeBoundTo, confinePairsToNamed, grantView, GRANT_TARGET_NOT_MEMBER, namedPairCovers, isMissingUserCohortsTable, loadActorScope, pairClause, parseGrantInput, semesterInCohort, targetHoldsStaffPower, targetInSemester, targetIsCohortMember, usersPairPredicate, type ActorScope } from "../staff-scope";
import { parseCreateSemester, readCohortRegistry } from "../cohort-admin";
import { readAdminUserSessionsAndContent, readMcpUserPage } from "../admin-reads";
import { MAX_PRICE_LABEL, grantEntitlement, listEntitlements, normalizePackId, packPriceLabel, packScopeKey, paidPackIds, parseBillingSettings, parseGrant, parseProtection, protectionForPack, revokeEntitlement } from "../entitlements";
import { billingSettings, invalidateWorkerPlan, isBillingConfigKnown } from "../worker-plan";
import { WORKER_CONFIG_KEY, invalidateWorkerConfigCache, mutateWorkerConfig, resetCacheFlags } from "../caching";

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

/** Roles an MCP tool may assign. This is a policy subset of `ROLES`, not the
 *  role set, so it stays written out: `admin` is deliberately absent (see the
 *  file header), and a new role should not become assignable by an MCP token
 *  until someone decides that it should. */
const ASSIGNABLE_ROLES = ["student", "content_admin"] as const;
type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

/**
 * Re-read the caller's role from the database and refuse unless it is still
 * `admin`. Every mutating tool in this suite calls it first: the token scope is
 * a snapshot taken at verify time, and this is the check that a demotion lands
 * before the next write rather than after it.
 */
async function requireBatchAdmin(ctx: McpCtx): Promise<ActorScope> {
  // An admin-scoped token only verifies for a global instance admin; the
  // role row is re-read so a demoted owner loses the tools immediately.
  if (ctx.scope === "admin") {
    const row = await ctx.env.DB.prepare("SELECT role FROM users WHERE id = ?").bind(ctx.userId).first<{ role: string }>().catch(() => null);
    if (!row || row.role !== "admin") {
      throw new ToolError("This token's owner no longer holds the admin role — the action was refused before anything changed. Mint a new token from the panel if the role was restored.");
    }
    return actorScopeBoundTo(await loadActorScope(ctx.env.DB, ctx.userId, "admin"), ctx.binding);
  }
  // The reload is the owner's unbound scope; a bound token acts with
  // the intersection, or pathless people reads answer for everyone.
  const actor = actorScopeBoundTo(await loadActorScope(ctx.env.DB, ctx.userId, ctx.role), ctx.binding);
  if (!actor.isInstance && !actor.managePairs.length) {
    throw new ToolError("This action requires an instance admin or a batch_admin grant.");
  }
  return actor;
}
function batchesClause(ctx: McpCtx, actor: ActorScope, column: string, nullMeansDefault = false): { clause: string; params: string[] } {
  // A named workspace confines even an instance admin's list to that
  // batch; pathless is the instance/global door.
  if (actor.isInstance) {
    return workspaceIsNamed(ctx)
      ? { clause: ` AND ${column} = ?`, params: [String((ctx.env as any).COHORT ?? "default")] }
      : { clause: "", params: [] };
  }
  const named = namedWorkspaceCohort(ctx);
  const manage = actor.batches.filter((c) => actor.canManageBatch(c) && (!named || c === named));
  const expr = nullMeansDefault ? `COALESCE(${column}, 'default')` : column;
  return { clause: ` AND ${expr} IN (${manage.map(() => "?").join(", ") || "NULL"})`, params: manage };
}
/** Pair clause for rows naming their semester (invites, grants). */
function pairsClause(ctx: McpCtx, actor: ActorScope, cohortColumn: string, semesterColumn: string): { clause: string; params: string[] } {
  // Intersect with the named pair: a named semester slices even an
  // instance admin's invites/grants, and a semester admin naming
  // only the batch stays in their grant's slice.
  const pairs = confinePairsToNamed(actor.isInstance ? null : actor.managePairs, namedWorkspacePair(ctx));
  return pairs === null ? { clause: "", params: [] } : pairClause(pairs, cohortColumn, semesterColumn);
}
/** The batch this request named, or null pathless (the instance door). */
function namedWorkspaceCohort(ctx: McpCtx): string | null {
  return workspaceIsNamed(ctx) ? String((ctx.env as any).COHORT ?? "default") : null;
}

/**
 * A body/row cohort id inside a named workspace must BE that batch.
 * Documenting the default was not confinement: an instance admin in
 * `/c/batch-61/v1/mcp` could mint invites, grant staff, create
 * semesters or approve access into batch-62 by naming it in the body,
 * and a null/global spelling (grant_staff cohortId:null) escaped the
 * workspace entirely. Pathless keeps the instance door.
 */
function refuseOutsideNamedWorkspace(ctx: McpCtx, cohortId: string | null | undefined, what: string): void {
  const named = namedWorkspaceCohort(ctx);
  if (named && cohortId !== named) {
    throw new ToolError(`${what} is outside the named workspace (${named}). Call the pathless instance door, or name that batch's workspace.`);
  }
}

async function targetInBatches(ctx: McpCtx, actor: ActorScope, userId: string): Promise<boolean> {
  // A named workspace confines even an instance admin's people
  // by-id access to accounts in that batch; pathless is the
  // instance/global door. (list_users already narrowed this way;
  // get/update/revoke did not, so the list hid people the by-id
  // tools still reached.)
  const named = namedWorkspaceCohort(ctx);
  if (named) {
    const semester = namedWorkspaceSemester(ctx);
    return semester
      ? targetInSemester(ctx.env.DB, userId, named, semester).catch(() => false)
      : targetIsCohortMember(ctx.env.DB, userId, named).catch(() => false);
  }
  if (actor.isInstance) return true;
  for (const pair of actor.managePairs) {
    const inside = pair.semesterId
      ? await targetInSemester(ctx.env.DB, userId, pair.cohortId, pair.semesterId).catch(() => false)
      : await targetIsCohortMember(ctx.env.DB, userId, pair.cohortId).catch(() => false);
    if (inside) return true;
  }
  return false;
}

async function requireAdminRole(ctx: McpCtx): Promise<void> {
  if (ctx.scope !== "admin") {
    throw new ToolError(`This action requires an API token with 'admin' privilege (current scope: '${ctx.scope}').`);
  }
  const row = await ctx.env.DB.prepare("SELECT role FROM users WHERE id = ?").bind(ctx.userId).first<{ role: string }>();
  if (!row || row.role !== "admin") {
    throw new ToolError("This token's owner no longer holds the admin role — the action was refused before anything changed. Mint a new token from the panel if the role was restored.");
  }
}

/** True when the instance is configured to keep its content tree read-only
 *  (managed elsewhere). Mirrors the HTTP routes' isManagedOnly. */
function isManagedOnly(env: { CONTENT_ONLY_MANAGED?: string | boolean } | undefined): boolean {
  const flag = env?.CONTENT_ONLY_MANAGED;
  return flag === "true" || flag === "1" || flag === true;
}

/** The public shape of a user row, identical to the panel's. */
function publicUser(user: any) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    role: user.role,
    email: user.email ?? null,
    cohortId: user.cohort_id ?? null,
    createdAt: user.created_at,
    updatedAt: user.updated_at ?? user.created_at,
  };
}


/** Round 95 (admin slice): a present-but-unusable selector refuses, it
 *  never coerces, drops or widens. String(args.id) read id:["u1"] as
 *  "u1" and executed the role change / session revocation; a blank
 *  optional batchId/cohortId widened to the unfiltered list; an unknown
 *  status answered the pending queue. Omitted stays the one spelling
 *  of "no selector", and documented nulls (update_user cohortId,
 *  grant_staff cohortId) keep their meaning. Validation runs before
 *  any database read, so a refused call costs no D1 rows. */
function refuseUnknown(args: any, allowed: readonly string[]): void {
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new ToolError(`unknown argument "${key}" — this tool takes ${allowed.length ? allowed.join(", ") : "no arguments"}`);
  }
}
function exactId(args: any, field: string): string {
  const value = args?.[field];
  if (typeof value !== "string" || !value || value.trim() !== value) {
    throw new ToolError(`${field} must be a non-empty string`);
  }
  return value;
}
function optionalExactId(args: any, field: string): string | undefined {
  return args?.[field] === undefined ? undefined : exactId(args, field);
}
/** A present null is not "omitted" in this suite unless the tool
 *  documents it as such; the shared panel parsers read null as absent,
 *  so the MCP layer refuses it before dispatch. */
function refuseNulls(args: any, fields: readonly string[]): void {
  for (const field of fields) {
    if (args?.[field] === null) throw new ToolError(`${field} must not be null — omit it instead`);
  }
}

const USER_COLUMNS = "id, username, display_name, role, email, cohort_id, created_at, updated_at";

export const ADMIN_TOOLS: ToolDef[] = [
  // ─── People ───────────────────────────────────────────────────────────────
  {
    name: "list_users",
    scopes: ["admin", "content_admin"],
    description:
      "List the instance's accounts — id, username, display name, role, email, cohort, dates — with the same attribute filters the admin Users screen uses (q over username/display name/email, role, sort). Accounts only: anonymous guests are not people you can administer. Page with page/limit; total is the filtered count. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        q: str("Substring match on username, display name or email"),
        role: { type: "string", enum: [...ROLES], description: "Only accounts with this role" },
        sort: { type: "string", enum: ["newest", "oldest", "name", "updated"], description: "Order (default newest)" },
        page: int("1-based page (default 1)"),
        limit: int("Page size, 1-100 (default 25)"),
        cohortId: str("Only accounts in this cohort (must be one of your batches)"),
      },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["q", "role", "sort", "page", "limit", "cohortId"]);
      const page = parseWindowArg("page", args?.page, 1, 100000, 1);
      const limit = parseWindowArg("limit", args?.limit, 1, 100, 25);
      // Present-but-unusable filters used to drop and widen the list.
      if (args?.q !== undefined && (typeof args.q !== "string" || !args.q.trim())) throw new ToolError("q must be a non-empty string — omit it for every account");
      if (args?.role !== undefined && !(ROLES as readonly string[]).includes(args.role)) throw new ToolError(`role must be one of ${ROLES.join(", ")}`);
      if (args?.sort !== undefined && !["newest", "oldest", "name", "updated"].includes(args.sort)) throw new ToolError("sort must be newest, oldest, name or updated");
      optionalExactId(args, "cohortId");
      const actor = await requireBatchAdmin(ctx);
      const where: string[] = [];
      const binds: unknown[] = [];
      const q = typeof args?.q === "string" ? args.q.trim() : "";
      if (q) {
        where.push("(username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')");
        const like = `%${q.replace(/[%_\\]/g, (c: string) => `\\${c}`)}%`;
        binds.push(like, like, like);
      }
      if ((ROLES as readonly string[]).includes(args?.role)) {
        where.push("role = ?");
        binds.push(args.role);
      }
      // Membership, not the home-cohort column — the same people predicate
      // the panel list uses, so a second membership lists here too. A named
      // cohort narrows to it; otherwise a scoped actor sees their batches
      // and a global one everyone. Pre-0044 databases retry legacy-only.
      // A body cohortId may narrow the pathless door, never override
      // a named workspace: naming another batch there refused, where
      // it used to silently list that batch instead.
      if (typeof args?.cohortId === "string" && args.cohortId) {
        refuseOutsideNamedWorkspace(ctx, args.cohortId, "That cohort");
      }
      const named = typeof args?.cohortId === "string" && args.cohortId ? args.cohortId
        : namedWorkspaceCohort(ctx);
      if (named && !actor.isInstance && !actor.managePairs.some((pair) => pair.cohortId === named)) throw new ToolError("That cohort is outside your batches.");
      const pairs = confinePairsToNamed(
        actor.isInstance
          ? (named ? [{ cohortId: named, semesterId: null }] : null)
          : named ? actor.managePairs.filter((pair) => pair.cohortId === named) : actor.managePairs,
        namedWorkspacePair(ctx),
      );
      const orderBy =
        args?.sort === "oldest" ? "created_at ASC" : args?.sort === "name" ? "display_name ASC" : args?.sort === "updated" ? "updated_at DESC" : "created_at DESC";
      const runList = (membership: boolean) => {
        const predicate = usersPairPredicate(pairs, membership);
        const conds = predicate.clause ? [...where, predicate.clause.replace(/^ AND /, "")] : where;
        const allBinds = [...binds, ...predicate.params];
        const whereSql = conds.length ? ` WHERE ${conds.join(" AND ")}` : "";
        // Page and total in one statement (efficiency 122); a
        // pre-membership database still fails naming user_cohorts.
        return readMcpUserPage(ctx.env.DB, {
          columns: USER_COLUMNS,
          whereSql,
          params: allBinds,
          orderBy,
          limit,
          offset: (page - 1) * limit,
        });
      };
      const { rows, total } = await runList(true).catch((error) => {
        if (!isMissingUserCohortsTable(error)) throw error;
        return runList(false);
      });
      return { users: rows.map(publicUser), total, page, limit };
    },
  },
  {
    name: "get_user",
    scopes: ["admin", "content_admin"],
    description:
      "One account in full: profile, whether it has a password, whether it holds a Gemini key, email verification, live session count, and the 25 most recently updated content objects it owns. The orientation call before any people action — role changes and session revocation are refused against an id you have not looked at. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { id: str("User id (from list_users)") },
      required: ["id"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["id"]);
      const id = exactId(args, "id");
      const actor = await requireBatchAdmin(ctx);
      if (!(await targetInBatches(ctx, actor, id))) throw new ToolError("User not found");
      const user = await ctx.env.DB.prepare(
        "SELECT u.*, (SELECT group_concat(scope) FROM user_scopes WHERE user_id = u.id) AS _scopes FROM users u WHERE u.id = ?",
      ).bind(id).first<any>();
      if (!user) throw new ToolError("User not found");
      // Session count and recent content in one statement
      // (efficiency 122), through the panel user detail's fold.
      const { activeSessionCount, content } = await readAdminUserSessionsAndContent(ctx.env.DB, {
        targetId: id,
        nowMs: Date.now(),
        cohorts: namedWorkspaceCohort(ctx) ? [namedWorkspaceCohort(ctx)!]
          : actor.isInstance ? null : actor.batches.filter((c) => actor.canPublish(c)),
        pairs: confinePairsToNamed(actor.isInstance ? null : actor.publishPairs, namedWorkspacePair(ctx)),
      });
      return {
        ...publicUser(user),
        hasPassword: !!user.has_password,
        hasGeminiKey: !!user.gemini_api_key,
        emailVerified: !!user.email_verified_at && user.email_verified_at > 0,
        activeSessionCount,
        content: content.map((c: any) => ({ id: c.id, title: c.title, status: c.status, contentType: c.content_type, updatedAt: c.updated_at })),
        note: "Exam attempts and per-user progress are not exposed here; read them from the panel or the exams tools.",
      };
    },
  },
  {
    name: "update_user",
    scopes: ["admin", "content_admin"],
    description:
      "Change an account's display name, cohort, or role — role limited to student or content_admin. This tool cannot create an admin, promote anyone to admin, or change the role of an account that is already an admin: those stay in the panel, deliberately, so a stolen admin token cannot mint itself successors or lock the real admins out. Refuses to demote the caller. Every change is audited with from → to. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        id: str("User id"),
        displayName: str("New display name (1-80 chars)"),
        cohortId: { type: "string", description: "Cohort to place the account in; pass null for the default cohort" },
        role: { type: "string", enum: [...ASSIGNABLE_ROLES], description: "student or content_admin. admin is refused here — use the panel" },
      },
      required: ["id"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["id", "displayName", "cohortId", "role"]);
      const id = exactId(args, "id");
      const actor = await requireBatchAdmin(ctx);
      if (!(await targetInBatches(ctx, actor, id))) throw new ToolError("User not found");
      const user = await ctx.env.DB.prepare(
        "SELECT u.*, (SELECT group_concat(scope) FROM user_scopes WHERE user_id = u.id) AS _scopes FROM users u WHERE u.id = ?",
      ).bind(id).first<any>();
      if (!user) throw new ToolError("User not found");
      // The effective role, not the column: a content admin is a scope row.
      const currentRole = effectiveRole(user.role, parseScopes(user._scopes));

      // Role first: it is the field with the blast radius.
      let newRole: string = currentRole;
      if (args?.role !== undefined) {
        const wanted = args.role;
        if (wanted === "admin") {
          throw new ToolError("This tool cannot grant the admin role. Promote an account to admin in the panel, where the change is deliberate and visible.");
        }
        if (!(ASSIGNABLE_ROLES as readonly string[]).includes(wanted)) {
          throw new ToolError(`role must be one of: ${ASSIGNABLE_ROLES.join(", ")}`);
        }
        if (currentRole === "admin") {
          throw new ToolError("That account is an admin. Admin roles are managed in the panel, never from a token.");
        }
        if (id === ctx.userId) {
          throw new ToolError("You cannot change your own role — ask another admin, or use the panel.");
        }
        newRole = wanted;
      }

      if (args?.displayName !== undefined &&
          (typeof args.displayName !== "string" || !args.displayName.trim() || args.displayName.trim().length > 80)) {
        throw new ToolError("displayName must contain 1-80 characters");
      }
      const newName = typeof args?.displayName === "string" ? args.displayName.trim() : "";
      const displayName = newName || user.display_name;
      let cohortId = user.cohort_id?.trim() || "default";
      if (args?.cohortId !== undefined) {
        if (args.cohortId === null) cohortId = "default";
        else if (typeof args.cohortId === "string" && args.cohortId.trim() === args.cohortId && args.cohortId.length > 0 && args.cohortId.length <= 80) cohortId = args.cohortId;
        else throw new ToolError("cohortId must be null or 1-80 characters");
        // Moving an account is a body-cohort write: inside a named
        // workspace the destination (null spelling default) must be
        // that batch, not a batch the workspace never named.
        refuseOutsideNamedWorkspace(ctx, cohortId, "That cohort move");
      }

      if (newRole === currentRole && displayName === user.display_name && cohortId === (user.cohort_id?.trim() || "default")) {
        return { ok: true, unchanged: true, user: publicUser(user) };
      }

      // A membership edit on a staff account is an instance act, as on
      // the panel twin: a scoped token must not re-home the instance
      // admin (or any staff account) out of their batch.
      if (!actor.isInstance && cohortId !== (user.cohort_id?.trim() || "default") && await targetHoldsStaffPower(ctx.env.DB, id)) {
        throw new ToolError("That account holds staff powers; its membership is managed by an instance admin.");
      }
      if (!actor.isInstance && cohortId !== (user.cohort_id?.trim() || "default") && !(actor.canManageBatch(user.cohort_id?.trim() || "default") && actor.canManageBatch(cohortId))) {
        // Whole-batch only: canManageBatch without a semester is the
        // whole-batch question, so a semester admin cannot move people.
        throw new ToolError("That cohort move is outside your batches.");
      }
      if (!actor.isInstance && newRole === "content_admin" && newRole !== currentRole) {
        // The grant lands in a batch the target is actually a member of —
        // not merely the first batch the actor manages, which could be one
        // the target has never belonged to (the grant alone would open it).
        let grantPair: { cohortId: string; semesterId: string | null } | undefined;
        for (const pair of actor.managePairs) {
          // The grant minted here is confined like every other body
          // write: a whole-batch pair inside a named semester mints
          // a semester grant, a sibling pair mints nothing here.
          const confined = confinePairsToNamed([pair], namedWorkspacePair(ctx)) ?? [];
          if (!confined.length) continue;
          const candidate = confined[0];
          const inside = candidate.semesterId
            ? await targetInSemester(ctx.env.DB, id, candidate.cohortId, candidate.semesterId).catch(() => false)
            : await targetIsCohortMember(ctx.env.DB, id, candidate.cohortId).catch(() => false);
          if (inside) { grantPair = candidate; break; }
        }
        if (!grantPair) throw new ToolError(GRANT_TARGET_NOT_MEMBER);
        const inserted = await ctx.env.DB.prepare("INSERT INTO staff_grants (id, user_id, cohort_id, semester_id, role, granted_by, granted_at, note) SELECT ?, ?, ?, ?, 'content_admin', ?, ?, 'granted via MCP update_user' WHERE NOT EXISTS (SELECT 1 FROM staff_grants WHERE user_id = ? AND cohort_id = ? AND COALESCE(semester_id, '') = ? AND role = 'content_admin' AND revoked_at IS NULL)")
          .bind(ctx.uuid(), id, grantPair.cohortId, grantPair.semesterId, ctx.userId, Date.now(), id, grantPair.cohortId, grantPair.semesterId ?? "").run()
          .catch(async (error) => {
            if (grantPair!.semesterId || !/no such column/i.test(String(error))) throw error;
            return ctx.env.DB.prepare("INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_by, granted_at, note) SELECT ?, ?, ?, 'content_admin', ?, ?, 'granted via MCP update_user' WHERE NOT EXISTS (SELECT 1 FROM staff_grants WHERE user_id = ? AND cohort_id = ? AND role = 'content_admin' AND revoked_at IS NULL)")
              .bind(ctx.uuid(), id, grantPair!.cohortId, ctx.userId, Date.now(), id, grantPair!.cohortId).run();
          });
        void inserted;
        await ctx.audit("mcp_grant_staff", id, { role: "content_admin", cohortId: grantPair.cohortId, semesterId: grantPair.semesterId, via: "mcp" });
        const updatedScoped = await ctx.env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).bind(id).first<any>();
        return { ok: true, user: publicUser(updatedScoped), granted: { role: "content_admin", cohortId: grantPair.cohortId, semesterId: grantPair.semesterId } };
      }
      if (!actor.isInstance && newRole !== currentRole) throw new ToolError("Role changes are instance acts; use grant_staff for a cohort-bound grant.");
      const plan = roleWritePlan(newRole as Role);
      // Guarded on the snapshot read above (roles.ts), like the panel
      // twin: absent fields were filled from that row, so a bare
      // WHERE id = ? let a stale rename overwrite an edit that landed
      // in between — racing a promotion to admin it demoted the new
      // admin back to student, racing a scope removal it re-granted
      // content_admin. Zero rows changed refuses, nothing else runs.
      const guard = userSnapshotGuard(user);
      const written = await ctx.env.DB.prepare(
        `UPDATE users SET role = ?, display_name = ?, cohort_id = ?, updated_at = ? WHERE id = ? AND ${guard.clause}`,
      )
        .bind(plan.storedRole, displayName, cohortId, Date.now(), id, ...guard.binds)
        .run();
      if (((written as any)?.meta?.changes ?? 0) === 0) {
        throw new ToolError("That account changed since it was read. Re-read it and re-apply the edit — nothing was written.");
      }
      if (plan.scope) {
        await ctx.env.DB.prepare("INSERT OR IGNORE INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?, ?, ?, ?)")
          .bind(id, plan.scope, Date.now(), ctx.userId)
          .run();
      } else {
        await ctx.env.DB.prepare("DELETE FROM user_scopes WHERE user_id = ?").bind(id).run();
      }
      // Sync only what this edit decided (the panel twin's rule): a
      // rename filling the absent role from the legacy tier reads a
      // grant-only staff account as "student", and syncing that tier
      // revoked its global staff_grants row — a scoped token stripping
      // power it may not touch. Same for the membership mirror on an
      // edit that named no move.
      if (cohortId !== (user.cohort_id?.trim() || "default")) {
        await syncMembership(ctx.env.DB, { userId: id, cohortId, source: "manual", grantedBy: ctx.userId, nowMs: Date.now() });
      }
      if (newRole !== currentRole) {
        await syncStaffGrant(ctx.env.DB, { userId: id, role: newRole as Role, grantedBy: ctx.userId, nowMs: Date.now() });
      }
      await ctx.audit("mcp_change_role", id, { from: currentRole, to: newRole, displayName, cohortId, via: "mcp" });
      const updated = await ctx.env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).bind(id).first<any>();
      return { ok: true, user: publicUser(updated), changed: { role: newRole !== currentRole, displayName: displayName !== user.display_name, cohortId: cohortId !== (user.cohort_id?.trim() || "default") } };
    },
  },
  {
    name: "revoke_user_sessions",
    scopes: ["admin", "content_admin"],
    description:
      "Sign an account out everywhere: revoke every live session, refresh token and MCP/api token, delete pending credential artifacts (OAuth codes, handoff tickets, login codes, reset links) and push subscriptions, and close live sockets. The account and its data stay; it has to sign in again and mint fresh tokens. The offboarding step that follows a role change or a lost device. Audited. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { id: str("User id") },
      required: ["id"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["id"]);
      const id = exactId(args, "id");
      const actor = await requireBatchAdmin(ctx);
      if (!(await targetInBatches(ctx, actor, id))) throw new ToolError("User not found");
      const user = await ctx.env.DB.prepare("SELECT id, username FROM users WHERE id = ?").bind(id).first<any>();
      if (!user) throw new ToolError("User not found");
      // Signing a staff account out everywhere is an instance act (the
      // panel twin refuses it too): a scoped token revoking the
      // instance admin's sessions and api tokens is a lockout attack.
      if (!actor.isInstance && await targetHoldsStaffPower(ctx.env.DB, id)) {
        throw new ToolError("That account holds staff powers; its sessions are managed by an instance admin.");
      }
      const stamp = Date.now();
      const [sessions, refresh, apiTokens] = await Promise.all([
        ctx.env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(stamp, id).run(),
        ctx.env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(stamp, id).run(),
        // Sign-out-everywhere that left api tokens live would leave the
        // account answering through MCP after offboarding.
        revokeApiTokens(ctx.env.DB, id, stamp),
      ]);
      // The panel twin's full set: pending artifacts that mint fresh
      // credentials, push rows that keep delivering to the signed-out
      // device, and the live sockets (keyed by the now-dead sessions,
      // they otherwise keep receiving pokes until they reconnect).
      await revokePendingCredentials(ctx.env.DB, id);
      await deletePushSubscriptions(ctx.env.DB, id);
      await closeRealtimeSocketsNow(ctx.env as any, id).catch(() => {});
      await ctx.audit("mcp_revoke_sessions", id, { username: user.username, sessions: (sessions as any)?.meta?.changes ?? null, refreshTokens: (refresh as any)?.meta?.changes ?? null, apiTokens: (apiTokens as any)?.meta?.changes ?? null, via: "mcp" });
      return { ok: true, userId: id, sessionsRevoked: (sessions as any)?.meta?.changes ?? null, refreshTokensRevoked: (refresh as any)?.meta?.changes ?? null, apiTokensRevoked: (apiTokens as any)?.meta?.changes ?? null };
    },
  },

  // ─── Invites ──────────────────────────────────────────────────────────────
  {
    name: "list_invites",
    scopes: ["admin", "content_admin"],
    description:
      "The 200 most recent invite codes as metadata only — id, the last four characters as a hint, cohort, note, uses/maxUses, expiry, revocation, who minted it. The code itself is never stored, so it can never be listed: a lost code is replaced, not recovered. (Admin only).",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, args) {
      refuseUnknown(args, []);
      const actor = await requireBatchAdmin(ctx);
      const scope = pairsClause(ctx, actor, "cohort_id", "semester_id");
      const rows = await ctx.env.DB.prepare(
        `SELECT id, code_hint, cohort_id, semester_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at FROM invites WHERE 1 = 1${scope.clause} ORDER BY created_at DESC LIMIT 200`,
      ).bind(...scope.params).all<any>().catch(async () => {
        const legacy = batchesClause(ctx, actor, "cohort_id");
        return ctx.env.DB.prepare(
          `SELECT id, code_hint, cohort_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at FROM invites WHERE 1 = 1${legacy.clause} ORDER BY created_at DESC LIMIT 200`,
        ).bind(...legacy.params).all<any>();
      });
      const now = Date.now();
      return {
        invites: (rows.results ?? []).map((r: any) => ({
          id: r.id,
          codeHint: r.code_hint,
          cohortId: r.cohort_id,
          note: r.note,
          uses: r.uses,
          maxUses: r.max_uses,
          expiresAt: r.expires_at,
          revokedAt: r.revoked_at,
          createdBy: r.created_by,
          createdAt: r.created_at,
          usable: r.revoked_at === null && r.uses < r.max_uses && (r.expires_at === null || r.expires_at > now),
        })),
      };
    },
  },
  {
    name: "create_invite",
    scopes: ["admin", "content_admin"],
    description:
      "Mint an invite code and return it ONCE. The database keeps only its hash, so this is the only time the code exists in readable form — hand it to the person, or lose it and mint another. An invite never carries a role: redeeming one creates a plain account, so this cannot create an admin. cohortId places the account; maxUses 1-500; expiresInDays 1-365. Audited. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        cohortId: str("Cohort the redeemed account lands in (default: the named workspace batch)"),
        semesterId: str("Semester inside that cohort the account lands in"),
        note: str("Why this invite exists, for the list (≤200 chars)"),
        maxUses: int("Redemptions allowed, 1-500 (default 1)"),
        expiresInDays: int("Days until it stops working, 1-365 (omit for no expiry)"),
      },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "semesterId", "note", "maxUses", "expiresInDays"]);
      refuseNulls(args, ["cohortId", "semesterId", "note", "maxUses", "expiresInDays"]);
      optionalExactId(args, "cohortId");
      optionalExactId(args, "semesterId");
      for (const field of ["maxUses", "expiresInDays"] as const) {
        if (args?.[field] !== undefined && (typeof args[field] !== "number" || !Number.isInteger(args[field]))) {
          throw new ToolError(`${field} must be a whole number`);
        }
      }
      const actor = await requireBatchAdmin(ctx);
      // Absent cohort/semester default to the workspace this request
      // selected, never the literal 'default' batch — a batch_admin
      // minting pathless in their own batch used to be refused for
      // naming a batch they do not manage.
      const mintArgs = { ...(args ?? {}) };
      if (mintArgs.cohortId === undefined) mintArgs.cohortId = String((ctx.env as any).COHORT ?? "default");
      if (mintArgs.semesterId === undefined && ctx.semesterId) mintArgs.semesterId = ctx.semesterId;
      const parsed = parseMintInvite(mintArgs, Date.now());
      if (!parsed.ok) throw new ToolError(parsed.error);
      refuseOutsideNamedWorkspace(ctx, parsed.value.cohortId, "That invite cohort");
      refuseOutsideNamedSemester(ctx, parsed.value.semesterId ?? null, "That invite semester");
      if (!actor.canManageBatch(parsed.value.cohortId, parsed.value.semesterId ?? null)) throw new ToolError("That cohort is outside your batches.");
      const code = generateInviteCode();
      const inviteId = ctx.uuid();
      const inviteHash = await inviteCodeHash(code);
      const minted = await insertUnlessDeleting((guard) => ctx.env.DB.prepare(
        `INSERT INTO invites (id, code_hash, code_hint, cohort_id, semester_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`,
      ).bind(...(guard
        ? [inviteId, inviteHash, code.slice(-4), parsed.value.cohortId, parsed.value.semesterId ?? null, parsed.value.note, parsed.value.maxUses, parsed.value.expiresAt, ctx.userId, Date.now(), ctx.userId]
        : [inviteId, inviteHash, code.slice(-4), parsed.value.cohortId, parsed.value.semesterId ?? null, parsed.value.note, parsed.value.maxUses, parsed.value.expiresAt, ctx.userId, Date.now()])).run());
      if (!minted) throw new ToolError("This account is being deleted.");
      await ctx.audit("mcp_create_invite", inviteId, { cohortId: parsed.value.cohortId, maxUses: parsed.value.maxUses, expiresAt: parsed.value.expiresAt, via: "mcp" });
      return {
        ok: true,
        id: inviteId,
        code,
        cohortId: parsed.value.cohortId,
        maxUses: parsed.value.maxUses,
        expiresAt: parsed.value.expiresAt,
        note: "This is the only time the code is readable. It cannot be recovered later.",
      };
    },
  },
  {
    name: "revoke_invite",
    scopes: ["admin", "content_admin"],
    description:
      "Stop an invite from being redeemed again. Refuses when the id is unknown or the invite is already revoked, so a typo is an error rather than a silent no-op. Audited. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { id: str("Invite id from list_invites") },
      required: ["id"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["id"]);
      const id = exactId(args, "id");
      const actor = await requireBatchAdmin(ctx);
      // Fail closed on a lookup error: swallowing it read as "no row
      // to scope-check" and the UPDATE below revoked ANY invite,
      // including another batch's, whenever the read hiccuped.
      const invite = await ctx.env.DB.prepare("SELECT cohort_id, semester_id FROM invites WHERE id = ?").bind(id).first<any>();
      if (!invite) throw new ToolError("No such invite, or it is already revoked");
      if (!namedPairCovers(namedWorkspacePair(ctx), invite.cohort_id, invite.semester_id ?? null)) throw new ToolError("No such invite, or it is already revoked");
      if (!actor.canManageBatch(invite.cohort_id, invite.semester_id ?? null)) throw new ToolError("No such invite, or it is already revoked");
      const result: any = await ctx.env.DB.prepare("UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(Date.now(), id).run();
      if ((result?.meta?.changes ?? 0) === 0) throw new ToolError("No such invite, or it is already revoked");
      await ctx.audit("mcp_revoke_invite", id, { via: "mcp" });
      return { ok: true, id };
    },
  },

  // ─── Access requests ──────────────────────────────────────────────────────
  {
    name: "list_access_requests",
    scopes: ["admin", "content_admin"],
    description:
      "Requests to join the instance: who asked, their email, note and when. Pending by default; status 'all' includes decided ones. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string", enum: ["pending", "all"], description: "Which requests to list (default pending)" } },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["status"]);
      const status = parseOptionalEnum(args?.status, ["pending", "all"] as const);
      if (status === null) throw new ToolError("status must be pending or all");
      const actor = await requireBatchAdmin(ctx);
      const onlyPending = status !== "all";
      const scope = batchesClause(ctx, actor, "cohort_id", true);
      const rows = await ctx.env.DB.prepare(
        onlyPending
          ? `SELECT * FROM access_requests WHERE status = 'pending'${scope.clause} ORDER BY created_at DESC LIMIT 200`
          : `SELECT * FROM access_requests WHERE 1 = 1${scope.clause} ORDER BY created_at DESC LIMIT 200`,
      ).bind(...scope.params).all<any>();
      return { status: onlyPending ? "pending" : "all", count: rows.results?.length ?? 0, requests: rows.results ?? [] };
    },
  },
  {
    name: "decide_access_request",
    scopes: ["admin", "content_admin"],
    description:
      "Approve or deny one pending access request. Denying marks it denied. Approving mints a SINGLE-USE invite in the default cohort and returns its code once, so you can pass it to the person in the reply you are already writing — nothing is emailed from here. Only a pending request can be decided, so a retried call reports the conflict instead of minting a second code. Audited. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Access request id from list_access_requests"),
        decision: { type: "string", enum: ["approve", "deny"], description: "approve mints a single-use invite; deny closes the request" },
        cohortId: str("Cohort the approved invite lands in (default: the request's cohort)"),
        semesterId: str("Semester inside that cohort the approved invite lands in"),
      },
      required: ["id", "decision"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["id", "decision", "cohortId", "semesterId"]);
      const id = exactId(args, "id");
      const decision = parseOptionalEnum(args?.decision, ["approve", "deny"] as const);
      if (!decision) throw new ToolError("decision must be approve or deny");
      const namedCohort = optionalExactId(args, "cohortId");
      const namedSemester = optionalExactId(args, "semesterId");
      const actor = await requireBatchAdmin(ctx);
      const row = await ctx.env.DB.prepare("SELECT id, email, cohort_id FROM access_requests WHERE id = ? AND status = 'pending'").bind(id).first<{ id: string; email: string; cohort_id?: string | null }>();
      if (!row) throw new ToolError("No pending request with that id — it may already have been decided");
      if (!actor.isInstance && !actor.canManageBatch(row.cohort_id || "default")) throw new ToolError("That request is outside your batches.");
      // Named workspace: the request (null cohort = default) and any
      // body cohort must be that batch — deciding another batch's
      // request, or approving into it, is the instance door's act.
      if (namedWorkspaceCohort(ctx)) {
        refuseOutsideNamedWorkspace(ctx, row.cohort_id || "default", "That request");
        if (namedCohort) refuseOutsideNamedWorkspace(ctx, namedCohort, "That cohort");
      }
      const approveCohort = namedCohort || row.cohort_id || String((ctx.env as any).COHORT ?? "default");
      // No body semester lands in the named semester; a sibling
      // body semester refuses instead of escaping the slice.
      const approveSemester = namedSemester ?? namedWorkspaceSemester(ctx);
      refuseOutsideNamedSemester(ctx, approveSemester, "That semester");
      if (!actor.canManageBatch(approveCohort, approveSemester)) throw new ToolError("That cohort is outside your batches.");
      const stamp = Date.now();
      if (decision === "deny") {
        // The pending guard is the claim, as on the HTTP door: a racing
        // decision that landed first makes this update change nothing, and
        // reporting success (plus an audit row) for a denial that never
        // happened would leave the queue believing two opposite answers.
        const denied = await ctx.env.DB.prepare("UPDATE access_requests SET status = 'denied', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").bind(stamp, ctx.userId, id).run();
        if (((denied as any).meta?.changes ?? 0) === 0) throw new ToolError("That request was already decided");
        await ctx.audit("mcp_deny_access_request", id, { via: "mcp" });
        return { ok: true, decision: "deny", id };
      }
      const code = generateInviteCode();
      const inviteId = ctx.uuid();
      const approveHash = await inviteCodeHash(code);
      const approveNote = `access request from ${row.email}`.slice(0, 200);
      const minted = await insertUnlessDeleting((guard) => ctx.env.DB.prepare(
        `INSERT INTO invites (id, code_hash, code_hint, cohort_id, semester_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at) SELECT ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, ?, ? WHERE 1 = 1${guard ? deletionGuardSql("?") : ""}`,
      ).bind(...(guard
        ? [inviteId, approveHash, code.slice(-4), approveCohort, approveSemester, approveNote, ctx.userId, stamp, ctx.userId]
        : [inviteId, approveHash, code.slice(-4), approveCohort, approveSemester, approveNote, ctx.userId, stamp])).run());
      if (!minted) throw new ToolError("This account is being deleted.");
      // Claim the request with the invite attached, as on the HTTP door. A
      // racing decision that landed first makes this update change
      // nothing: the minted invite is then deleted before its code was
      // ever returned to anyone, so a denied (or already-approved)
      // applicant never holds a working code and no orphan invite
      // outlives the queue row that should name it.
      const claimed = await ctx.env.DB.prepare("UPDATE access_requests SET status = 'approved', decided_at = ?, decided_by = ?, invite_id = ? WHERE id = ? AND status = 'pending'").bind(stamp, ctx.userId, inviteId, id).run();
      if (((claimed as any).meta?.changes ?? 0) === 0) {
        await ctx.env.DB.prepare("DELETE FROM invites WHERE id = ? AND uses = 0").bind(inviteId).run().catch(() => null);
        throw new ToolError("That request was already decided");
      }
      await ctx.audit("mcp_approve_access_request", id, { inviteId, via: "mcp" });
      return { ok: true, decision: "approve", id, inviteId, code, cohortId: approveCohort, semesterId: approveSemester, note: "Single use. This is the only time the code is readable." };
    },
  },

  // ─── Publish batches ──────────────────────────────────────────────────────
  {
    name: "list_publish_batches",
    scopes: ["admin"],
    description:
      "The 20 most recent publish batches: id, when, how many files, how many published/failed, and whether the batch has been undone. Pass batchId to see that batch's files (destination key, staged key, status, the etag it published, and whether a backup of the previous file exists) — which is what tells you whether an undo would restore, delete or refuse. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { batchId: str("Optional: list the files of this batch instead of the batch list") },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["batchId"]);
      const batchId = optionalExactId(args, "batchId");
      requireInstanceDoor(ctx, "list_publish_batches");
      await requireAdminRole(ctx);
      if (batchId) {
        const batch = await ctx.env.DB.prepare("SELECT * FROM content_publish_batches WHERE id = ?").bind(batchId).first<any>();
        if (!batch) throw new ToolError("No such batch");
        const rows = await ctx.env.DB.prepare("SELECT staged_key, dst_key, status, prior_etag, new_etag, backup_key, created_at FROM content_publish_batch_items WHERE batch_id = ?").bind(batchId).all<any>();
        return {
          batch,
          items: (rows.results ?? []).map((r: any) => ({
            dstKey: r.dst_key,
            stagedKey: r.staged_key,
            status: r.status,
            priorEtag: r.prior_etag,
            newEtag: r.new_etag,
            hasBackup: Boolean(r.backup_key),
            createdAt: r.created_at,
          })),
        };
      }
      const rows = await ctx.env.DB.prepare(
        "SELECT id, actor_id, created_at, files, published, failed, status, undone_at FROM content_publish_batches ORDER BY created_at DESC LIMIT 20",
      ).all<any>();
      return { batches: rows.results ?? [] };
    },
  },
  {
    name: "undo_publish_batch",
    scopes: ["admin"],
    description:
      "Put a publish batch back the way it was: restore the previous bytes of every file the batch overwrote, delete the files it created, and leave alone anything that changed since (reported as a conflict, never silently reverted). Human approval required: the first call parks the plan (restore/delete/conflict counts and verdict) for a human to approve in Settings → AI Agents, then re-call with approvalId. A partial run leaves the batch open so you can call again; it closes only when every file is accounted for. Manifests and the search index are rebuilt for the categories it touched. Refuses in managed-only mode. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        batchId: str("Batch id from list_publish_batches"),
        confirm: { type: "boolean", description: "Set true on the second call, together with continueToken, to actually undo" },
        continueToken: str("Legacy agent-only token; authorizes nothing — human approval is required"),
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["batchId"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["batchId", "confirm", "continueToken", "approvalId"]);
      const batchId = exactId(args, "batchId");
      if (parseBooleanFlag(args?.confirm, false) === null) throw new ToolError("confirm must be a boolean");
      optionalExactId(args, "continueToken");
      requireInstanceDoor(ctx, "undo_publish_batch");
      await requireAdminRole(ctx);
      if (isManagedOnly(ctx.env as any)) throw new ToolError("Direct R2 operations are disabled in managed-only mode");
      const batch = await ctx.env.DB.prepare("SELECT * FROM content_publish_batches WHERE id = ?").bind(batchId).first<any>();
      if (!batch) throw new ToolError("No such batch");
      if (batch.status === "undone") throw new ToolError("That batch is already undone");

      const rows = await ctx.env.DB.prepare("SELECT * FROM content_publish_batch_items WHERE batch_id = ?").bind(batchId).all<any>();
      const items = rows.results ?? [];
      if (!items.length) throw new ToolError("That batch recorded no files");

      // Budget-sized: three R2 ops per item (head, get backup, put/delete).
      const cap = ctx.ledger.cap;
      const undoMax = Math.max(1, Math.min(items.length, Math.floor((cap - ctx.ledger.used - 6) / 3)));
      const facts: Array<{ item: BatchItemFacts; current: { exists: boolean; etag: string | null } }> = [];
      for (const row of items.slice(0, undoMax)) {
        const head = await ctx.env.CONTENT!.head(row.dst_key);
        ctx.ledger.used += 1;
        facts.push({
          item: { dstKey: row.dst_key, newEtag: row.new_etag ?? null, backupKey: row.backup_key ?? null, alreadyUndone: row.status === "undone" },
          current: { exists: Boolean(head), etag: head?.etag ?? null },
        });
      }
      const plan = planUndo(facts);
      const remaining = Math.max(0, items.length - undoMax);

      await requireConfirmation(
        ctx,
        "undo_publish_batch",
        batchId,
        args,
        [
          `Undo publish batch ${batchId} (${batch.files} files, ${batch.published} published).`,
          `Would restore ${plan.restore.length} file(s) from backup, delete ${plan.delete.length} file(s) this batch created, skip ${plan.skipped.length}, and leave ${plan.conflicts.length} conflict(s) untouched because they changed since the batch.`,
          `Verdict: ${plan.verdict}.`,
          remaining > 0 ? `${remaining} file(s) are beyond this invocation's budget and stay for a follow-up call.` : "Every file is covered by this call.",
          ...[...plan.restore.map((e) => `• restore ${e.dstKey}`),
              ...plan.delete.map((e) => `• delete ${e.dstKey}`),
              ...plan.conflicts.map((e) => `• conflict (left alone) ${e.dstKey}`)],
        ].join("\n"),
        { cohortId: null, semesterId: null },
        // The plan is the approval: a file whose etag moved after
        // the human approved the restore/delete/conflict split must
        // re-park, not ride the old plan.
        { binding: approvalFingerprint("undo-plan", {
          batch: { id: batch.id, status: batch.status, files: batch.files, published: batch.published },
          facts: facts.map((f) => ({ item: f.item, current: f.current })),
          remaining,
        }) },
      );

      for (const entry of plan.restore) {
        const backup = await ctx.env.CONTENT!.get(entry.backupKey!);
        ctx.ledger.used += 1;
        if (!backup?.body) continue;
        await ctx.r2Put(entry.dstKey, new Uint8Array(await backup.arrayBuffer()), "application/octet-stream");
        await ctx.r2Delete(entry.backupKey!);
      }
      for (const entry of plan.delete) {
        await ctx.r2Delete(entry.dstKey);
      }
      const undoneEntries = [...plan.restore, ...plan.delete];
      if (undoneEntries.length) {
        await ctx.env.DB.batch(undoneEntries.map((entry) =>
          ctx.env.DB.prepare("UPDATE content_publish_batch_items SET status = 'undone' WHERE batch_id = ? AND dst_key = ?").bind(batchId, entry.dstKey),
        ));
        ctx.ledger.used += 1;
      }

      // An undo is a publish in reverse, so the manifest (and the index synced
      // from it) is rebuilt for exactly the categories it touched.
      const touched = undoCategories([...plan.restore, ...plan.delete]);
      const staleCategories: string[] = [];
      for (const category of touched) {
        try {
          if (ctx.regenerateManifestScope) await ctx.regenerateManifestScope(category, "");
          else staleCategories.push(category);
        } catch {
          staleCategories.push(category);
        }
      }

      if (remaining === 0 && !plan.nothingToDo) {
        await ctx.env.DB.prepare("UPDATE content_publish_batches SET status = 'undone', undone_at = ? WHERE id = ?").bind(Date.now(), batchId).run();
      }
      await ctx.audit("mcp_undo_publish_batch", batchId, {
        restored: plan.restore.length,
        deleted: plan.delete.length,
        conflicts: plan.conflicts.length,
        skipped: plan.skipped.length,
        remaining,
        staleCategories,
        via: "mcp",
      });
      return {
        ok: true,
        batchId,
        verdict: plan.verdict,
        restored: plan.restore.map((e) => e.dstKey),
        deleted: plan.delete.map((e) => e.dstKey),
        conflicts: plan.conflicts.map((e) => ({ dstKey: e.dstKey, reason: e.reason })),
        skipped: plan.skipped.map((e) => ({ dstKey: e.dstKey, reason: e.reason })),
        remaining,
        complete: remaining === 0,
        ...(staleCategories.length ? { manifestStale: staleCategories, warning: "The files are back but their manifest could not be rebuilt — republish or regenerate that category before students see a consistent tree." } : {}),
        ...(remaining > 0 ? { note: "Call undo_publish_batch again for the rest; the batch stays open until every file is accounted for." } : {}),
      };
    },
  },

  // ─── Cohorts, semesters, staff grants ───────────────────────────────────
  {
    name: "list_cohorts",
    scopes: ["admin", "content_admin"],
    description:
      "The cohort/semester registry you may administer: batches with their semesters and member counts. A scoped admin sees only their batches. Also reports your own scope (global or batches) and the active cohort/semester this request resolved to.",
    inputSchema: { type: "object", properties: {} },
    async run(ctx, args) {
      refuseUnknown(args, []);
      const actor = actorScopeBoundTo(await loadActorScope(ctx.env.DB, ctx.userId, ctx.role), ctx.binding);
      if (!actor.isStaff) throw new ToolError("This action requires a staff grant.");
      const full = await readCohortRegistry(ctx.env.DB);
      const registry = actor.scope.global ? full : full.filter((c) => actor.covers(c.id));
      return {
        cohorts: registry,
        scope: { global: actor.scope.global, instance: actor.isInstance, batches: actor.batches, pairs: actor.pairs, grants: actor.grants },
        activeCohort: (ctx.env as any).COHORT ?? null,
        activeSemester: ctx.semesterId ?? null,
      };
    },
  },
  {
    name: "create_semester",
    scopes: ["admin", "content_admin"],
    description:
      "Create a semester inside a cohort you administer (instance admin or its batch_admin). slug is the short name (s9); the id defaults to <cohort>-<slug>. Audited.",
    inputSchema: {
      type: "object",
      properties: {
        cohortId: str("Cohort the semester belongs to"),
        slug: str("Short semester slug, e.g. s9"),
        label: str("Display label"),
        listed: { type: "boolean", description: "Show in pickers (default true)" },
        guestOpen: { type: "boolean", description: "Guests may enter (default true)" },
        id: str("Semester id (default <cohort>-<slug>)"),
        startsOn: str("First day, YYYY-MM-DD"),
        endsOn: str("Last day, YYYY-MM-DD"),
        sortOrder: int("Order in pickers (default 0)"),
      },
      required: ["cohortId", "slug"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "slug", "label", "listed", "guestOpen", "id", "startsOn", "endsOn", "sortOrder"]);
      refuseNulls(args, ["cohortId", "slug", "label", "listed", "guestOpen", "id", "startsOn", "endsOn", "sortOrder"]);
      const cohortId = exactId(args, "cohortId");
      if (cohortId !== cohortId.toLowerCase()) throw new ToolError("cohortId must be a lowercase cohort slug");
      for (const field of ["listed", "guestOpen"] as const) {
        if (parseBooleanFlag(args?.[field], true) === null) throw new ToolError(`${field} must be a boolean`);
      }
      if (args?.sortOrder !== undefined && (typeof args.sortOrder !== "number" || !Number.isInteger(args.sortOrder))) {
        throw new ToolError("sortOrder must be a whole number");
      }
      const actor = await requireBatchAdmin(ctx);
      refuseOutsideNamedWorkspace(ctx, cohortId, "That cohort");
      if (namedWorkspaceSemester(ctx)) {
        throw new ToolError(`Creating a semester is outside the named workspace (${cohortId}/s/${namedWorkspaceSemester(ctx)}). Name the batch workspace, or use the pathless instance door.`);
      }
      if (!actor.canManageBatch(cohortId)) throw new ToolError("That cohort is outside your batches.");
      const parsed = parseCreateSemester(args ?? {}, cohortId);
      if (!parsed.ok) throw new ToolError(parsed.error);
      const cohort = await ctx.env.DB.prepare("SELECT id, status FROM cohorts WHERE id = ?").bind(cohortId).first<any>().catch(() => null);
      if (!cohort) throw new ToolError("No such cohort");
      const at = Date.now();
      // Guarded insert: a racing create (panel or MCP) must answer the
      // clash, not a unique-index throw.
      const inserted = await ctx.env.DB.prepare(
        `INSERT INTO semesters (id, cohort_id, slug, label, starts_on, ends_on, listed, guest_open, sort_order, created_at, updated_at, created_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM semesters WHERE id = ? OR (cohort_id = ? AND slug = ?))`,
      ).bind(parsed.value.id, cohortId, parsed.value.slug, parsed.value.label, parsed.value.startsOn, parsed.value.endsOn, parsed.value.listed ? 1 : 0, parsed.value.guestOpen ? 1 : 0, parsed.value.sortOrder, at, at, ctx.userId, parsed.value.id, cohortId, parsed.value.slug).run();
      if ((inserted.meta?.changes ?? 0) === 0) throw new ToolError("A semester with that id or slug already exists");
      await ctx.audit("mcp_create_semester", parsed.value.id, { cohortId, slug: parsed.value.slug, via: "mcp" });
      return { ok: true, semester: { id: parsed.value.id, cohortId, slug: parsed.value.slug, label: parsed.value.label } };
    },
  },
  {
    name: "list_staff_grants",
    scopes: ["admin", "content_admin"],
    description:
      "Who administers which batch: live staff grants (instance_admin global, batch_admin and content_admin bound to a cohort). Scoped admins see only their batches' grants. Filter with cohortId or userId.",
    inputSchema: {
      type: "object",
      properties: { cohortId: str("Only grants on this cohort"), userId: str("Only grants held by this user") },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "userId"]);
      const bodyCohort = optionalExactId(args, "cohortId");
      if (bodyCohort) refuseOutsideNamedWorkspace(ctx, bodyCohort, "That cohort");
      const requested = bodyCohort ?? namedWorkspaceCohort(ctx);
      const namedUser = optionalExactId(args, "userId");
      const actor = actorScopeBoundTo(await loadActorScope(ctx.env.DB, ctx.userId, ctx.role), ctx.binding);
      if (!actor.isStaff) throw new ToolError("This action requires a staff grant.");
      if (requested && !actor.scope.global && !actor.covers(requested)) throw new ToolError("That cohort is outside your batches.");
      const scope = pairsClause(ctx, actor, "g.cohort_id", "g.semester_id");
      const globalClause = actor.isInstance && !workspaceIsNamed(ctx) ? " OR g.cohort_id IS NULL" : "";
      const rows = await ctx.env.DB.prepare(
        `SELECT g.*, u.username, u.display_name FROM staff_grants g JOIN users u ON u.id = g.user_id
          WHERE g.revoked_at IS NULL AND (1 = 1${scope.clause}${globalClause})${requested ? " AND g.cohort_id = ?" : ""}${namedUser ? " AND g.user_id = ?" : ""}
          ORDER BY g.cohort_id, g.role, u.username LIMIT 500`,
      ).bind(...scope.params, ...(requested ? [requested] : []), ...(namedUser ? [namedUser] : [])).all<any>().catch(() => ({ results: [] }));
      return { grants: (rows.results ?? []).map(grantView) };
    },
  },
  {
    name: "grant_staff",
    scopes: ["admin", "content_admin"],
    description:
      "Grant a staff role bound to a cohort: batch_admin (people, invites, publishing in that batch) or content_admin (authoring there). Granting is strictly downward: instance admins grant either role in any batch, a batch_admin grants content_admin in their own batch, content admins grant nothing. A scoped grantor may only appoint a member of that batch — the grant alone would open the batch to a non-member past the membership checklist; an instance admin may appoint staff with no membership. Global grants are never minted here: instance_admin and null-cohort (global) grants are panel-deliberate, so a stolen token cannot mint itself a successor. Audited.",
    inputSchema: {
      type: "object",
      properties: {
        userId: str("Account receiving the grant"),
        username: str("Account receiving the grant, by username (alternative to userId)"),
        role: { type: "string", enum: ["batch_admin", "content_admin"], description: "Role to grant (instance_admin is panel-only)" },
        cohortId: str("Batch the grant is bound to (required — global/null-cohort grants are panel-only)"),
        semesterId: str("Semester inside that batch the grant is bound to (omit for the whole batch)"),
        note: str("Why this grant exists"),
      },
      required: ["userId", "role", "cohortId"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["userId", "username", "role", "cohortId", "semesterId", "note"]);
      refuseNulls(args, ["userId", "username", "role", "note"]);
      optionalExactId(args, "userId");
      optionalExactId(args, "username");
      if (args?.semesterId !== undefined && args.semesterId !== null) exactId(args, "semesterId");
      // cohortId:null is the documented global spelling; "" used to
      // widen a cohort grant to the global tier the same way.
      if (args?.cohortId !== undefined && args.cohortId !== null) exactId(args, "cohortId");
      const actor = actorScopeBoundTo(await loadActorScope(ctx.env.DB, ctx.userId, ctx.role), ctx.binding);
      const parsed = parseGrantInput(args ?? {});
      if (!parsed.ok) throw new ToolError(parsed.error);
      // Global grants stay panel-deliberate, like admin promotion in
      // update_user: an instance_admin grant (or the null-cohort
      // global content_admin spelling) minted from a token would let
      // a stolen instance token create its own successor with full
      // reach. Cohort-bound grants only, whoever asks.
      if (parsed.value.role === "instance_admin" || parsed.value.cohortId === null) {
        throw new ToolError("Global grants (instance_admin, or a null-cohort grant) cannot be minted through MCP — grant them in the panel, where the change is deliberate and visible. Name a cohortId for a batch-bound grant.");
      }
      // Includes the null/global spelling: a global grant minted
      // inside a named workspace escaped it entirely.
      refuseOutsideNamedWorkspace(ctx, parsed.value.cohortId, "That grant");
      // A whole-batch (or sibling-semester) grant minted inside a
      // named semester would escape the slice the URL named.
      refuseOutsideNamedSemester(ctx, parsed.value.semesterId, "That grant");
      if (!actor.mayGrant(parsed.value.role, parsed.value.cohortId, parsed.value.semesterId)) {
        throw new ToolError("You cannot grant that role on that cohort — granting is strictly downward inside your batches.");
      }
      const target = await ctx.env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(parsed.value.userId).first<any>();
      if (!target) throw new ToolError("User not found");
      // Same rule as the panel route: a scoped grantor appoints only from
      // inside the batch, or the grant itself pulls a non-member in past
      // the membership checklist. An instance admin may appoint staff with
      // no membership. See targetIsCohortMember in staff-scope.ts.
      if (parsed.value.cohortId && parsed.value.semesterId && !(await semesterInCohort(ctx.env.DB, parsed.value.cohortId, parsed.value.semesterId))) {
        throw new ToolError(`No semester "${parsed.value.semesterId}" in cohort "${parsed.value.cohortId}".`);
      }
      if (!actor.isInstance && parsed.value.cohortId && !(await targetIsCohortMember(ctx.env.DB, parsed.value.userId, parsed.value.cohortId))) {
        throw new ToolError(GRANT_TARGET_NOT_MEMBER);
      }
      if (!actor.isInstance && parsed.value.cohortId && parsed.value.semesterId
        && !actor.canManageBatch(parsed.value.cohortId)
        && !(await targetInSemester(ctx.env.DB, parsed.value.userId, parsed.value.cohortId, parsed.value.semesterId).catch(() => false))) {
        throw new ToolError(GRANT_TARGET_NOT_MEMBER);
      }
      const existing = await ctx.env.DB.prepare(
        "SELECT id FROM staff_grants WHERE user_id = ? AND role = ? AND revoked_at IS NULL AND ((cohort_id IS NULL AND ? IS NULL) OR cohort_id = ?) AND COALESCE(semester_id, '') = ?",
      ).bind(parsed.value.userId, parsed.value.role, parsed.value.cohortId, parsed.value.cohortId, parsed.value.semesterId ?? "").first<any>()
        .catch(async (error) => {
          if (parsed.value.semesterId || !/no such column/i.test(String(error))) return null;
          return ctx.env.DB.prepare(
            "SELECT id FROM staff_grants WHERE user_id = ? AND role = ? AND revoked_at IS NULL AND ((cohort_id IS NULL AND ? IS NULL) OR cohort_id = ?)",
          ).bind(parsed.value.userId, parsed.value.role, parsed.value.cohortId, parsed.value.cohortId).first<any>().catch(() => null);
        });
      if (existing) return { ok: true, id: existing.id, alreadyGranted: true };
      const grantId = ctx.uuid();
      await ctx.env.DB.prepare(
        "INSERT INTO staff_grants (id, user_id, cohort_id, semester_id, role, granted_by, granted_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(grantId, parsed.value.userId, parsed.value.cohortId, parsed.value.semesterId, parsed.value.role, ctx.userId, Date.now(), parsed.value.note).run()
        .catch(async (error) => {
          if (parsed.value.semesterId || !/no such column/i.test(String(error))) throw error;
          await ctx.env.DB.prepare(
            "INSERT INTO staff_grants (id, user_id, cohort_id, role, granted_by, granted_at, note) VALUES (?, ?, ?, ?, ?, ?, ?)",
          ).bind(grantId, parsed.value.userId, parsed.value.cohortId, parsed.value.role, ctx.userId, Date.now(), parsed.value.note).run();
        });
      // Same rule as the panel route: replacing the legacy GLOBAL content
      // tier with a cohort-bound grant demotes a global holder, so only an
      // instance admin triggers the clear. A batch_admin's scoped grant must
      // never strip a global content_admin down to their one batch.
      if (actor.isInstance && parsed.value.cohortId) {
        const cleared = await ctx.env.DB.prepare("DELETE FROM user_scopes WHERE user_id = ? AND scope = 'content_admin'").bind(parsed.value.userId).run().catch(() => null);
        if (Number((cleared as any)?.meta?.changes ?? 0) > 0) {
          await ctx.env.DB.prepare("UPDATE staff_grants SET revoked_at = ?, revoked_by = ? WHERE user_id = ? AND cohort_id IS NULL AND role = 'content_admin' AND revoked_at IS NULL")
            .bind(Date.now(), ctx.userId, parsed.value.userId).run().catch(() => undefined);
        }
      }
      await ctx.audit("mcp_grant_staff", parsed.value.userId, { role: parsed.value.role, cohortId: parsed.value.cohortId, semesterId: parsed.value.semesterId, via: "mcp" });
      return { ok: true, id: grantId, role: parsed.value.role, cohortId: parsed.value.cohortId, semesterId: parsed.value.semesterId };
    },
  },
  {
    name: "revoke_staff_grant",
    scopes: ["admin", "content_admin"],
    description:
      "Revoke one cohort-bound staff grant by id (from list_staff_grants). Needs the same reach granting did. Instance-admin grants are panel-only in both directions: this tool cannot revoke one, so a stolen token cannot lock the real instance admins out. Audited.",
    inputSchema: {
      type: "object",
      properties: { id: str("Grant id") },
      required: ["id"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["id"]);
      const id = exactId(args, "id");
      const actor = actorScopeBoundTo(await loadActorScope(ctx.env.DB, ctx.userId, ctx.role), ctx.binding);
      const row = await ctx.env.DB.prepare("SELECT * FROM staff_grants WHERE id = ? AND revoked_at IS NULL").bind(id).first<any>().catch(() => null);
      if (!row) throw new ToolError("No such grant");
      if (!namedPairCovers(namedWorkspacePair(ctx), row.cohort_id, row.semester_id ?? null)) throw new ToolError("No such grant");
      if (row.role === "instance_admin") throw new ToolError("Instance admin grants are managed in the panel, never from a token — this grant cannot be revoked through MCP.");
      if (!actor.isInstance && !actor.mayGrant(row.role, row.cohort_id, row.semester_id ?? null)) throw new ToolError("That grant is outside your reach.");
      // The revoke is the claim (round 136), as on the panel door: a
      // racing revoke that landed first makes this UPDATE change
      // nothing, and answering ok with a second audit would attribute
      // the removal to a caller who removed nothing.
      const claimed: any = await ctx.env.DB.prepare("UPDATE staff_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL").bind(Date.now(), ctx.userId, id).run();
      if (Number(claimed?.meta?.changes ?? 0) === 0) throw new ToolError("No such grant");
      // The panel twin's mirror rule: a global grant revoked here must
      // not leave the legacy tier re-adding the power (scope-sync.ts).
      if (row.cohort_id === null) {
        await clearLegacyGlobalTier(ctx.env.DB, { userId: row.user_id, role: row.role, nowMs: Date.now() });
      }
      await ctx.audit("mcp_revoke_staff", row.user_id, { role: row.role, cohortId: row.cohort_id, semesterId: row.semester_id ?? null, via: "mcp" });
      return { ok: true, id };
    },
  },

  // ─── Paid access (Content packs + student unlocks) ─────────────────────
  // Mirrors the panel: a pack's lock/price/protection lives on the pack
  // inside its batch, and unlocking a student is a scoped grant. Every
  // tool is confined to the caller's managed batches and to a named
  // workspace; a global (null-cohort) spelling never escapes either.
  {
    name: "list_paid_packs",
    scopes: ["admin", "content_admin"],
    description:
      "Paid packs in one cohort: pack id, price label, and copy-protection switches, plus the plans that bundle packs. cohortId defaults to the named workspace; a batch_admin sees only batches they manage.",
    inputSchema: {
      type: "object",
      properties: { cohortId: str("Batch whose paid packs to list") },
    },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId"]);
      refuseNulls(args, ["cohortId"]);
      const cohortId = optionalExactId(args, "cohortId") ?? namedWorkspaceCohort(ctx);
      if (!cohortId) throw new ToolError("cohortId is required outside a named workspace.");
      refuseOutsideNamedWorkspace(ctx, cohortId, "That cohort");
      const actor = await requireBatchAdmin(ctx);
      if (!actor.isInstance && !actor.canManageBatch(cohortId)) throw new ToolError("That cohort is outside your batches.");
      if (!isBillingConfigKnown()) throw new ToolError("Billing configuration is unavailable; retry shortly.");
      const billing = billingSettings();
      return {
        cohortId,
        packs: paidPackIds(billing, cohortId).map((packId) => ({
          packId,
          priceLabel: packPriceLabel(billing, cohortId, packId),
          cohortScoped: (billing.cohortPaidPacks[cohortId] ?? []).includes(packId),
          protection: protectionForPack(billing, cohortId, packId),
        })),
        plans: billing.plans.map((plan) => ({ id: plan.id, name: plan.name, priceLabel: plan.priceLabel, packIds: plan.packIds ?? [] })),
      };
    },
  },
  {
    name: "set_paid_pack",
    scopes: ["admin", "content_admin"],
    description:
      "Lock or unlock one pack as paid inside one cohort, with its price label and copy-protection switches — the same control as Content's pack panel. Cohort-scoped: a namesake pack in another batch is untouched. Needs whole-batch reach (or instance admin). This rewrites the billing config students are gated by, so human approval is required: call once to park, then re-call with approvalId. Audited.",
    inputSchema: {
      type: "object",
      properties: {
        cohortId: str("Batch the pack belongs to"),
        packId: str("Pack id, category/pack"),
        paid: { type: "boolean", description: "True locks the pack behind paid access; false opens it" },
        priceLabel: str("Price shown on the pack card (omit to keep, empty string to clear)"),
        protection: {
          type: "object",
          description: "Copy-protection switches for this pack",
          properties: {
            blockCopy: { type: "boolean" }, blockPrint: { type: "boolean" },
            blockSelect: { type: "boolean" }, blockContextMenu: { type: "boolean" },
          },
        },
        approvalId: str("Human approval id from the first call, after a human approved it in Settings → AI Agents"),
      },
      required: ["cohortId", "packId", "paid"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["cohortId", "packId", "paid", "priceLabel", "protection", "approvalId"]);
      refuseNulls(args, ["cohortId", "packId", "paid", "priceLabel", "protection"]);
      const cohortId = exactId(args, "cohortId").toLowerCase();
      const packId = normalizePackId(args?.packId);
      if (!packId || packId !== args?.packId) throw new ToolError("packId must be an exact category/pack id (exactly two segments, a known lowercase category, no whitespace or case variant).");
      if (typeof args?.paid !== "boolean") throw new ToolError("paid must be true or false.");
      if (args?.priceLabel !== undefined && (typeof args.priceLabel !== "string" || args.priceLabel.trim().length > MAX_PRICE_LABEL)) {
        throw new ToolError(`priceLabel must be a string of at most ${MAX_PRICE_LABEL} characters.`);
      }
      if (args?.protection !== undefined) {
        if (!args.protection || typeof args.protection !== "object" || Array.isArray(args.protection)) throw new ToolError("protection must be an object.");
        for (const [key, value] of Object.entries(args.protection)) {
          if (!["blockCopy", "blockPrint", "blockSelect", "blockContextMenu"].includes(key) || typeof value !== "boolean") {
            throw new ToolError(`protection.${key} must be true or false.`);
          }
        }
      }
      refuseOutsideNamedWorkspace(ctx, cohortId, "That cohort");
      const actor = await requireBatchAdmin(ctx);
      if (!actor.isInstance && !actor.canManageBatch(cohortId)) throw new ToolError("That cohort is outside your batches.");
      if (!(ctx.env as any).CONTENT) throw new ToolError("Content storage not configured.");
      const key = packScopeKey(cohortId, packId);
      // A billing-config write on the token's say-so alone: paid:false
      // un-paywalls a sold pack for the whole batch, paid:true locks
      // a free one, and price/protection rewrite what students see —
      // the same config document update_config parks for. Read the
      // current slice fresh from the document (never the cached
      // billing snapshot) so the summary names the state being
      // replaced and the binding refuses a spend after a panel edit
      // moved it. A corrupt document refuses here, as mutate would.
      const currentBilling = await (async () => {
        const obj = await (ctx.env as any).CONTENT.get(WORKER_CONFIG_KEY).catch(() => null);
        if (!obj) return parseBillingSettings(null);
        let cfg: any;
        try { cfg = JSON.parse(await obj.text()); } catch { throw new ToolError("Corrupt config."); }
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new ToolError("Corrupt config.");
        return parseBillingSettings(cfg.worker?.billing);
      })();
      const current = {
        cohortPaid: (currentBilling.cohortPaidPacks[cohortId] ?? []).includes(packId),
        globalPaid: currentBilling.paidPacks.includes(packId),
        priceLabel: packPriceLabel(currentBilling, cohortId, packId),
        protection: protectionForPack(currentBilling, cohortId, packId),
      };
      const priceNote = args.priceLabel === undefined
        ? `price stays ${current.priceLabel ? `"${current.priceLabel}"` : "(none)"}`
        : args.priceLabel.trim()
          ? `price "${current.priceLabel ?? "(none)"}" → "${args.priceLabel.trim()}"`
          : `price "${current.priceLabel ?? "(none)"}" cleared`;
      const protectionNote = args.protection === undefined
        ? "protection unchanged"
        : `protection → ${JSON.stringify(parseProtection(args.protection))}`;
      await requireHumanApproval(ctx, "set_paid_pack", args,
        `${args.paid ? "Lock" : "Unlock"} pack ${packId} as ${args.paid ? "paid" : "free"} in cohort ${cohortId} `
        + `(currently ${current.cohortPaid ? "paid in this cohort" : "not paid in this cohort"}`
        + `${current.globalPaid ? ", also paid instance-wide (that lock is untouched)" : ""}; ${priceNote}; ${protectionNote}).`,
        { cohortId, semesterId: null },
        { binding: approvalFingerprint("paid-pack", { cohortId, packId, ...current }) });
      const mutated = await mutateWorkerConfig(ctx.env as any, (cfg: any) => {
        const workerSection = cfg.worker && typeof cfg.worker === "object" && !Array.isArray(cfg.worker) ? { ...cfg.worker } : {};
        const billing = parseBillingSettings(workerSection.billing);
        const cohortPacks = new Set(billing.cohortPaidPacks[cohortId] ?? []);
        if (args.paid) cohortPacks.add(packId); else cohortPacks.delete(packId);
        if (cohortPacks.size) billing.cohortPaidPacks[cohortId] = [...cohortPacks];
        else delete billing.cohortPaidPacks[cohortId];
        if (args.priceLabel !== undefined) {
          const label = args.priceLabel.trim();
          if (label) billing.packPrices[key] = label; else delete billing.packPrices[key];
        }
        if (args.protection !== undefined) billing.packProtection[key] = parseProtection(args.protection);
        workerSection.billing = { plans: billing.plans, paidPacks: billing.paidPacks, cohortPaidPacks: billing.cohortPaidPacks, packPrices: billing.packPrices, packProtection: billing.packProtection, protection: billing.protection };
        cfg.worker = workerSection;
      });
      if (!mutated.ok) throw new ToolError(mutated.reason === "corrupt" ? "Corrupt config." : "The config changed while saving; retry.");
      await invalidateWorkerConfigCache(ctx.env as any);
      resetCacheFlags();
      invalidateWorkerPlan();
      await ctx.audit("mcp_set_paid_pack", packId, { cohortId, paid: args.paid, via: "mcp" });
      return { ok: true, cohortId, packId, paid: args.paid };
    },
  },
  {
    name: "grant_paid_access",
    scopes: ["admin", "content_admin"],
    description:
      "Unlock a paid pack or plan for one student (or a whole cohort) inside a batch — the Users-tab control. Scoped admins grant only to students in batches they manage, always with that batch as the scope; a global grant needs the instance door and an instance admin. Audited.",
    inputSchema: {
      type: "object",
      properties: {
        subjectType: { type: "string", enum: ["user", "cohort"], description: "Who receives the unlock" },
        subjectId: str("User id, or cohort id when subjectType is cohort"),
        kind: { type: "string", enum: ["pack", "plan"], description: "What is unlocked" },
        packId: str("Pack id when kind is pack"),
        planId: str("Plan id when kind is plan"),
        cohortId: str("Batch the grant is sold for (required for scoped admins)"),
        semesterId: str("Semester inside that batch (omit for the whole batch)"),
        expiresInDays: { type: "number", description: "Days until the grant expires (omit for no expiry)" },
        note: str("Why this grant exists"),
      },
      required: ["subjectType", "subjectId", "kind"],
    },
    async run(ctx, args) {
      const fields = ["subjectType", "subjectId", "kind", "packId", "planId", "cohortId", "semesterId", "expiresInDays", "note"];
      refuseUnknown(args, fields);
      refuseNulls(args, fields);
      const actor = await requireBatchAdmin(ctx);
      const named = namedWorkspaceCohort(ctx);
      const body = { ...(args ?? {}) };
      if (body.cohortId === undefined && named) body.cohortId = named;
      if (body.semesterId === undefined && namedWorkspaceSemester(ctx)) body.semesterId = namedWorkspaceSemester(ctx);
      if (!isBillingConfigKnown()) throw new ToolError("Billing configuration is unavailable; retry shortly.");
      const parsed = parseGrant(body, billingSettings(), Date.now());
      if (!parsed.ok) throw new ToolError(parsed.error);
      const grant = parsed.value;
      // A semester names its cohort (the panel door derives it the
      // same way): a semester-only grant stored with cohort_id NULL
      // resolved in the same slice as the stamped spelling but was a
      // second live row, so revoking one left the other open. An
      // unknown semester/cohort likewise refuses here instead of
      // storing a grant that silently never resolves — or resolves
      // for a future cohort that reuses the id.
      if (grant.semesterId) {
        const semester = await ctx.env.DB.prepare("SELECT id, cohort_id FROM semesters WHERE id = ?")
          .bind(grant.semesterId).first<{ id: string; cohort_id: string }>().catch(() => null);
        if (!semester) throw new ToolError("semesterId does not name a known semester");
        if (grant.subjectType === "cohort" && semester.cohort_id !== grant.subjectId) {
          throw new ToolError("semesterId belongs to a different cohort than the subject");
        }
        if (grant.cohortId && grant.cohortId !== semester.cohort_id) {
          throw new ToolError("cohortId and semesterId disagree");
        }
        if (!grant.cohortId) grant.cohortId = semester.cohort_id;
      } else if (grant.cohortId) {
        const cohort = await ctx.env.DB.prepare("SELECT id FROM cohorts WHERE id = ?")
          .bind(grant.cohortId).first().catch(() => undefined);
        if (cohort === null) throw new ToolError("cohortId does not name a known cohort");
      }
      const scopeCohort = grant.subjectType === "cohort" ? grant.subjectId : grant.cohortId;
      refuseOutsideNamedWorkspace(ctx, scopeCohort, "That grant");
      refuseOutsideNamedSemester(ctx, grant.semesterId, "That grant");
      if (!actor.isInstance) {
        if (!scopeCohort || !actor.canManageBatch(scopeCohort, grant.semesterId)) {
          throw new ToolError("That grant is outside your batches — name a cohortId you manage.");
        }
      }
      if (scopeCohort && grant.semesterId && !(await semesterInCohort(ctx.env.DB, scopeCohort, grant.semesterId))) {
        throw new ToolError(`No semester "${grant.semesterId}" in cohort "${scopeCohort}".`);
      }
      if (grant.subjectType === "user") {
        const target = await ctx.env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(grant.subjectId).first<any>();
        if (!target) throw new ToolError("User not found");
        if (scopeCohort && !(await targetIsCohortMember(ctx.env.DB, grant.subjectId, scopeCohort).catch(() => false))) {
          throw new ToolError("That student is not in that batch.");
        }
        if (scopeCohort && grant.semesterId && !(await targetInSemester(ctx.env.DB, grant.subjectId, scopeCohort, grant.semesterId).catch(() => false))) {
          throw new ToolError("That student is not in that semester.");
        }
      }
      const result = await grantEntitlement(ctx.env.DB, grant, { id: ctx.uuid(), actorId: ctx.userId, source: "mcp", nowMs: Date.now() });
      await ctx.audit("mcp_grant_paid_access", grant.subjectId, { kind: grant.kind, itemKey: grant.itemKey, cohortId: scopeCohort, semesterId: grant.semesterId, via: "mcp" });
      return { ok: true, id: result.id, extended: result.extended };
    },
  },
  {
    name: "list_paid_access",
    scopes: ["admin", "content_admin"],
    description:
      "A student's (or cohort's) paid grants, live and historical. Scoped admins see only grants in their batches; a named workspace shows only that batch's grants.",
    inputSchema: {
      type: "object",
      properties: {
        subjectType: { type: "string", enum: ["user", "cohort"] },
        subjectId: str("User id, or cohort id when subjectType is cohort"),
      },
      required: ["subjectType", "subjectId"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["subjectType", "subjectId"]);
      refuseNulls(args, ["subjectType", "subjectId"]);
      if (args?.subjectType !== "user" && args?.subjectType !== "cohort") throw new ToolError("subjectType must be user or cohort.");
      // Cohort subjects are stored under the canonical lowercase slug.
      const subjectId = args.subjectType === "cohort" ? exactId(args, "subjectId").toLowerCase() : exactId(args, "subjectId");
      const actor = await requireBatchAdmin(ctx);
      if (args.subjectType === "cohort") refuseOutsideNamedWorkspace(ctx, subjectId.toLowerCase(), "That cohort");
      if (!actor.isInstance && args.subjectType === "cohort" && !actor.canManageBatch(subjectId.toLowerCase())) {
        throw new ToolError("That cohort is outside your batches.");
      }
      if (!actor.isInstance && args.subjectType === "user" && !(await targetInBatches(ctx, actor, subjectId))) {
        throw new ToolError("That student is outside your batches.");
      }
      const rows = await listEntitlements(ctx.env.DB, args.subjectType, subjectId);
      // A legacy semester grant may carry cohort_id NULL; its
      // semester names the cohort, and judging it as global hid it
      // from the batch admin whose slice it opens in.
      const semesterCohorts = new Map<string, string>();
      const orphanSemesters = [...new Set(rows.filter((r) => !r.cohort_id && r.semester_id).map((r) => r.semester_id as string))];
      if (orphanSemesters.length) {
        const found = await ctx.env.DB.prepare(
          `SELECT id, cohort_id FROM semesters WHERE id IN (${orphanSemesters.map(() => "?").join(", ")})`,
        ).bind(...orphanSemesters).all<{ id: string; cohort_id: string }>().catch(() => ({ results: [] as Array<{ id: string; cohort_id: string }> }));
        for (const s of found.results ?? []) semesterCohorts.set(s.id, s.cohort_id);
      }
      const visible = rows.filter((row) => {
        const rowCohort = row.cohort_id
          ?? (args.subjectType === "cohort" ? subjectId.toLowerCase() : null)
          ?? (row.semester_id ? semesterCohorts.get(row.semester_id) ?? null : null);
        if (!namedPairCovers(namedWorkspacePair(ctx), rowCohort, row.semester_id ?? null)) return false;
        if (actor.isInstance) return true;
        return !!rowCohort && actor.canManageBatch(rowCohort, row.semester_id ?? null);
      });
      return { entitlements: visible };
    },
  },
  {
    name: "revoke_paid_access",
    scopes: ["admin", "content_admin"],
    description:
      "Revoke one paid grant by id (from list_paid_access). Scoped admins revoke only grants in their batches; a global grant is instance-door only. Audited.",
    inputSchema: {
      type: "object",
      properties: { id: str("Grant id") },
      required: ["id"],
    },
    async run(ctx, args) {
      refuseUnknown(args, ["id"]);
      const id = exactId(args, "id");
      const actor = await requireBatchAdmin(ctx);
      const row = await ctx.env.DB.prepare("SELECT * FROM entitlements WHERE id = ? AND revoked_at IS NULL").bind(id).first<any>().catch(() => null);
      if (!row) throw new ToolError("No such grant");
      // Legacy semester spelling: cohort_id NULL, semester names it.
      let rowCohort = row.cohort_id ?? (row.subject_type === "cohort" ? String(row.subject_id).toLowerCase() : null);
      if (!rowCohort && row.semester_id) {
        const semester = await ctx.env.DB.prepare("SELECT cohort_id FROM semesters WHERE id = ?")
          .bind(row.semester_id).first<{ cohort_id: string }>().catch(() => null);
        rowCohort = semester?.cohort_id ?? null;
      }
      if (!namedPairCovers(namedWorkspacePair(ctx), rowCohort, row.semester_id ?? null)) throw new ToolError("No such grant");
      if (!actor.isInstance && (!rowCohort || !actor.canManageBatch(rowCohort, row.semester_id ?? null))) {
        throw new ToolError("That grant is outside your batches.");
      }
      const revoked = await revokeEntitlement(ctx.env.DB, id, ctx.userId, Date.now());
      if (!revoked) throw new ToolError("No such grant");
      await ctx.audit("mcp_revoke_paid_access", row.subject_id, { kind: row.kind, itemKey: row.item_key, cohortId: rowCohort, via: "mcp" });
      return { ok: true, id };
    },
  },
];
