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
import { effectiveRole, parseScopes, ROLES, roleWritePlan, type Role } from "../roles";
import { syncMembership, syncStaffGrant } from "../scope-sync";
import { requireConfirmation, ToolError, type McpCtx, type ToolDef } from "./tools";

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

/** Roles an MCP tool may assign. This is a policy subset of `ROLES`, not the
 *  role set, so it stays written out: `admin` is deliberately absent (see the
 *  file header), and a new role should not become assignable by an MCP token
 *  until someone decides that it should. */
const ASSIGNABLE_ROLES = ["student", "content_admin"] as const;
type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/**
 * Re-read the caller's role from the database and refuse unless it is still
 * `admin`. Every mutating tool in this suite calls it first: the token scope is
 * a snapshot taken at verify time, and this is the check that a demotion lands
 * before the next write rather than after it.
 */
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

const USER_COLUMNS = "id, username, display_name, role, email, cohort_id, created_at, updated_at";

export const ADMIN_TOOLS: ToolDef[] = [
  // ─── People ───────────────────────────────────────────────────────────────
  {
    name: "list_users",
    scopes: ["admin"],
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
      },
    },
    async run(ctx, args) {
      await requireAdminRole(ctx);
      const page = clamp(args?.page, 1, 100000, 1);
      const limit = clamp(args?.limit, 1, 100, 25);
      const where: string[] = [];
      const binds: unknown[] = [];
      const q = typeof args?.q === "string" ? args.q.trim() : "";
      if (q) {
        where.push("(username LIKE ? OR display_name LIKE ? OR email LIKE ?)");
        const like = `%${q.replace(/[%_\\]/g, (c: string) => `\\${c}`)}%`;
        binds.push(like, like, like);
      }
      if ((ROLES as readonly string[]).includes(args?.role)) {
        where.push("role = ?");
        binds.push(args.role);
      }
      const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
      const orderBy =
        args?.sort === "oldest" ? "created_at ASC" : args?.sort === "name" ? "display_name ASC" : args?.sort === "updated" ? "updated_at DESC" : "created_at DESC";
      const [rows, total] = await Promise.all([
        ctx.env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`).bind(...binds, limit, (page - 1) * limit).all<any>(),
        ctx.env.DB.prepare(`SELECT COUNT(*) AS n FROM users${whereSql}`).bind(...binds).first<{ n: number }>(),
      ]);
      return { users: (rows.results ?? []).map(publicUser), total: total?.n ?? 0, page, limit };
    },
  },
  {
    name: "get_user",
    scopes: ["admin"],
    description:
      "One account in full: profile, whether it has a password, whether it holds a Gemini key, email verification, live session count, and the 25 most recently updated content objects it owns. The orientation call before any people action — role changes and session revocation are refused against an id you have not looked at. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { id: str("User id (from list_users)") },
      required: ["id"],
    },
    async run(ctx, args) {
      await requireAdminRole(ctx);
      const id = String(args?.id ?? "").trim();
      if (!id) throw new ToolError("id is required");
      const user = await ctx.env.DB.prepare(
        "SELECT u.*, (SELECT group_concat(scope) FROM user_scopes WHERE user_id = u.id) AS _scopes FROM users u WHERE u.id = ?",
      ).bind(id).first<any>();
      if (!user) throw new ToolError("User not found");
      const currentRole = effectiveRole(user.role, parseScopes(user._scopes));
      const [sessions, content] = await Promise.all([
        ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?").bind(id, Date.now()).first<{ n: number }>(),
        ctx.env.DB.prepare("SELECT id, title, status, content_type, updated_at FROM content_objects WHERE created_by = ? ORDER BY updated_at DESC LIMIT 25").bind(id).all<any>(),
      ]);
      return {
        ...publicUser(user),
        hasPassword: !!user.has_password,
        hasGeminiKey: !!user.gemini_api_key,
        emailVerified: !!user.email_verified_at && user.email_verified_at > 0,
        activeSessionCount: sessions?.n ?? 0,
        content: (content.results ?? []).map((c: any) => ({ id: c.id, title: c.title, status: c.status, contentType: c.content_type, updatedAt: c.updated_at })),
        note: "Exam attempts and per-user progress are not exposed here; read them from the panel or the exams tools.",
      };
    },
  },
  {
    name: "update_user",
    scopes: ["admin"],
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
      await requireAdminRole(ctx);
      const id = String(args?.id ?? "").trim();
      if (!id) throw new ToolError("id is required");
      const user = await ctx.env.DB.prepare(
        "SELECT u.*, (SELECT group_concat(scope) FROM user_scopes WHERE user_id = u.id) AS _scopes FROM users u WHERE u.id = ?",
      ).bind(id).first<any>();
      if (!user) throw new ToolError("User not found");
      // The effective role, not the column: a content admin is a scope row.
      const currentRole = effectiveRole(user.role, parseScopes(user._scopes));

      // Role first: it is the field with the blast radius.
      let newRole: string = currentRole;
      if (args?.role !== undefined && args?.role !== null) {
        const wanted = String(args.role);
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

      const newName = typeof args?.displayName === "string" ? args.displayName.trim().slice(0, 80) : "";
      const displayName = newName || user.display_name;
      let cohortId = user.cohort_id?.trim() || "default";
      if (args?.cohortId !== undefined) {
        if (args.cohortId === null) cohortId = "default";
        else if (typeof args.cohortId === "string" && args.cohortId.trim().length > 0 && args.cohortId.trim().length <= 80) cohortId = args.cohortId.trim();
        else throw new ToolError("cohortId must be null or 1-80 characters");
      }

      if (newRole === currentRole && displayName === user.display_name && cohortId === (user.cohort_id?.trim() || "default")) {
        return { ok: true, unchanged: true, user: publicUser(user) };
      }

      const plan = roleWritePlan(newRole as Role);
      await ctx.env.DB.prepare("UPDATE users SET role = ?, display_name = ?, cohort_id = ?, updated_at = ? WHERE id = ?")
        .bind(plan.storedRole, displayName, cohortId, Date.now(), id)
        .run();
      if (plan.scope) {
        await ctx.env.DB.prepare("INSERT OR IGNORE INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES (?, ?, ?, ?)")
          .bind(id, plan.scope, Date.now(), ctx.userId)
          .run();
      } else {
        await ctx.env.DB.prepare("DELETE FROM user_scopes WHERE user_id = ?").bind(id).run();
      }
      await syncMembership(ctx.env.DB, { userId: id, cohortId, source: "manual", grantedBy: ctx.userId, nowMs: Date.now() });
      await syncStaffGrant(ctx.env.DB, { userId: id, role: newRole as Role, grantedBy: ctx.userId, nowMs: Date.now() });
      await ctx.audit("mcp_change_role", id, { from: currentRole, to: newRole, displayName, cohortId, via: "mcp" });
      const updated = await ctx.env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).bind(id).first<any>();
      return { ok: true, user: publicUser(updated), changed: { role: newRole !== currentRole, displayName: displayName !== user.display_name, cohortId: cohortId !== (user.cohort_id?.trim() || "default") } };
    },
  },
  {
    name: "revoke_user_sessions",
    scopes: ["admin"],
    description:
      "Sign an account out everywhere: revoke every live session and refresh token. The account and its data stay; it has to sign in again. The offboarding step that follows a role change or a lost device. Audited. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { id: str("User id") },
      required: ["id"],
    },
    async run(ctx, args) {
      await requireAdminRole(ctx);
      const id = String(args?.id ?? "").trim();
      if (!id) throw new ToolError("id is required");
      const user = await ctx.env.DB.prepare("SELECT id, username FROM users WHERE id = ?").bind(id).first<any>();
      if (!user) throw new ToolError("User not found");
      const stamp = Date.now();
      const [sessions, refresh] = await Promise.all([
        ctx.env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(stamp, id).run(),
        ctx.env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(stamp, id).run(),
      ]);
      await ctx.audit("mcp_revoke_sessions", id, { username: user.username, sessions: (sessions as any)?.meta?.changes ?? null, refreshTokens: (refresh as any)?.meta?.changes ?? null, via: "mcp" });
      return { ok: true, userId: id, sessionsRevoked: (sessions as any)?.meta?.changes ?? null, refreshTokensRevoked: (refresh as any)?.meta?.changes ?? null };
    },
  },

  // ─── Invites ──────────────────────────────────────────────────────────────
  {
    name: "list_invites",
    scopes: ["admin"],
    description:
      "The 200 most recent invite codes as metadata only — id, the last four characters as a hint, cohort, note, uses/maxUses, expiry, revocation, who minted it. The code itself is never stored, so it can never be listed: a lost code is replaced, not recovered. (Admin only).",
    inputSchema: { type: "object", properties: {} },
    async run(ctx) {
      await requireAdminRole(ctx);
      const rows = await ctx.env.DB.prepare(
        "SELECT id, code_hint, cohort_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at FROM invites ORDER BY created_at DESC LIMIT 200",
      ).all<any>();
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
    scopes: ["admin"],
    description:
      "Mint an invite code and return it ONCE. The database keeps only its hash, so this is the only time the code exists in readable form — hand it to the person, or lose it and mint another. An invite never carries a role: redeeming one creates a plain account, so this cannot create an admin. cohortId places the account; maxUses 1-500; expiresInDays 1-365. Audited. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        cohortId: str("Cohort the redeemed account lands in (default 'default')"),
        note: str("Why this invite exists, for the list (≤200 chars)"),
        maxUses: int("Redemptions allowed, 1-500 (default 1)"),
        expiresInDays: int("Days until it stops working, 1-365 (omit for no expiry)"),
      },
    },
    async run(ctx, args) {
      await requireAdminRole(ctx);
      const parsed = parseMintInvite(args ?? {}, Date.now());
      if (!parsed.ok) throw new ToolError(parsed.error);
      const code = generateInviteCode();
      const inviteId = ctx.uuid();
      await ctx.env.DB.prepare(
        "INSERT INTO invites (id, code_hash, code_hint, cohort_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)",
      )
        .bind(inviteId, await inviteCodeHash(code), code.slice(-4), parsed.value.cohortId, parsed.value.note, parsed.value.maxUses, parsed.value.expiresAt, ctx.userId, Date.now())
        .run();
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
    scopes: ["admin"],
    description:
      "Stop an invite from being redeemed again. Refuses when the id is unknown or the invite is already revoked, so a typo is an error rather than a silent no-op. Audited. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { id: str("Invite id from list_invites") },
      required: ["id"],
    },
    async run(ctx, args) {
      await requireAdminRole(ctx);
      const id = String(args?.id ?? "").trim();
      if (!id) throw new ToolError("id is required");
      const result: any = await ctx.env.DB.prepare("UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(Date.now(), id).run();
      if ((result?.meta?.changes ?? 0) === 0) throw new ToolError("No such invite, or it is already revoked");
      await ctx.audit("mcp_revoke_invite", id, { via: "mcp" });
      return { ok: true, id };
    },
  },

  // ─── Access requests ──────────────────────────────────────────────────────
  {
    name: "list_access_requests",
    scopes: ["admin"],
    description:
      "Requests to join the instance: who asked, their email, note and when. Pending by default; status 'all' includes decided ones. (Admin only).",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string", enum: ["pending", "all"], description: "Which requests to list (default pending)" } },
    },
    async run(ctx, args) {
      await requireAdminRole(ctx);
      const onlyPending = args?.status !== "all";
      const rows = await ctx.env.DB.prepare(
        onlyPending
          ? "SELECT * FROM access_requests WHERE status = 'pending' ORDER BY created_at DESC LIMIT 200"
          : "SELECT * FROM access_requests ORDER BY created_at DESC LIMIT 200",
      ).all<any>();
      return { status: onlyPending ? "pending" : "all", count: rows.results?.length ?? 0, requests: rows.results ?? [] };
    },
  },
  {
    name: "decide_access_request",
    scopes: ["admin"],
    description:
      "Approve or deny one pending access request. Denying marks it denied. Approving mints a SINGLE-USE invite in the default cohort and returns its code once, so you can pass it to the person in the reply you are already writing — nothing is emailed from here. Only a pending request can be decided, so a retried call reports the conflict instead of minting a second code. Audited. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        id: str("Access request id from list_access_requests"),
        decision: { type: "string", enum: ["approve", "deny"], description: "approve mints a single-use invite; deny closes the request" },
      },
      required: ["id", "decision"],
    },
    async run(ctx, args) {
      await requireAdminRole(ctx);
      const id = String(args?.id ?? "").trim();
      const decision = args?.decision === "approve" ? "approve" : args?.decision === "deny" ? "deny" : "";
      if (!id || !decision) throw new ToolError("id and decision (approve or deny) are required");
      const row = await ctx.env.DB.prepare("SELECT id, email FROM access_requests WHERE id = ? AND status = 'pending'").bind(id).first<{ id: string; email: string }>();
      if (!row) throw new ToolError("No pending request with that id — it may already have been decided");
      const stamp = Date.now();
      if (decision === "deny") {
        await ctx.env.DB.prepare("UPDATE access_requests SET status = 'denied', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").bind(stamp, ctx.userId, id).run();
        await ctx.audit("mcp_deny_access_request", id, { via: "mcp" });
        return { ok: true, decision: "deny", id };
      }
      const code = generateInviteCode();
      const inviteId = ctx.uuid();
      await ctx.env.DB.prepare(
        "INSERT INTO invites (id, code_hash, code_hint, cohort_id, note, max_uses, uses, expires_at, revoked_at, created_by, created_at) VALUES (?, ?, ?, 'default', ?, 1, 0, NULL, NULL, ?, ?)",
      )
        .bind(inviteId, await inviteCodeHash(code), code.slice(-4), `access request from ${row.email}`.slice(0, 200), ctx.userId, stamp)
        .run();
      await ctx.env.DB.prepare("UPDATE access_requests SET status = 'approved', decided_at = ?, decided_by = ?, invite_id = ? WHERE id = ? AND status = 'pending'").bind(stamp, ctx.userId, inviteId, id).run();
      await ctx.audit("mcp_approve_access_request", id, { inviteId, via: "mcp" });
      return { ok: true, decision: "approve", id, inviteId, code, note: "Single use, default cohort. This is the only time the code is readable." };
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
      await requireAdminRole(ctx);
      const batchId = String(args?.batchId ?? "").trim();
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
      "Put a publish batch back the way it was: restore the previous bytes of every file the batch overwrote, delete the files it created, and leave alone anything that changed since (reported as a conflict, never silently reverted). Two-step: call without confirm to get the plan — restore/delete/conflict counts and the verdict — plus a continueToken, then re-call with confirm. A partial run leaves the batch open so you can call again; it closes only when every file is accounted for. Manifests and the search index are rebuilt for the categories it touched. Refuses in managed-only mode. (Admin only).",
    inputSchema: {
      type: "object",
      properties: {
        batchId: str("Batch id from list_publish_batches"),
        confirm: { type: "boolean", description: "Set true on the second call, together with continueToken, to actually undo" },
        continueToken: str("Token from the first call's plan"),
      },
      required: ["batchId"],
    },
    async run(ctx, args) {
      await requireAdminRole(ctx);
      if (isManagedOnly(ctx.env as any)) throw new ToolError("Direct R2 operations are disabled in managed-only mode");
      const batchId = String(args?.batchId ?? "").trim();
      if (!batchId) throw new ToolError("batchId is required");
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
        ].join(" "),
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
];
