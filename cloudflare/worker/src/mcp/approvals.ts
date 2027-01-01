/**
 * Human approval outside the agent for destructive/publish MCP actions
 * (Eyad, 2026-12-29). The old continueToken only proved the AGENT
 * re-read its own warning; now the action parks in `mcp_approvals`
 * until a human approves it in the admin panel with a web session —
 * the token itself can never approve, list-and-approve, or replay.
 *
 * Flow: tool called without `approvalId` → a pending row is created
 * and the call refuses with its id. A human approves/rejects in
 * Settings → AI Agents. The agent re-calls the SAME tool with the
 * SAME arguments plus `approvalId`; the stored args hash must match
 * exactly and the row flips approved→consumed in one statement, so a
 * second use, a retargeted argument, or another token all refuse.
 * The stored (cohort, semester) slice must match too: tools like
 * send_push default their target to the named workspace, so the
 * cohort is not in the hashed args — without the slice check an
 * approval parked (and human-approved) for batch A could be spent
 * inside batch B's workspace with identical arguments.
 */

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
/** Parked approvals one token may hold at once. The MCP bucket allows
 *  240 calls/min, so without a cap a token can bury the human's
 *  approval list (and D1 writes) under pending rows. */
export const MAX_PENDING_APPROVALS_PER_TOKEN = 20;

let schemaReady: Promise<void> | null = null;
/** Lazy schema so a Worker deployed a breath before migration 0077
 *  still parks approvals instead of crashing (same pattern as
 *  question-flags). */
export function ensureApprovalSchema(db: D1Database): Promise<void> {
  schemaReady ??= (async () => {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS mcp_approvals (
        id TEXT PRIMARY KEY, token_id TEXT NOT NULL, user_id TEXT NOT NULL,
        tool TEXT NOT NULL, args_hash TEXT NOT NULL, summary TEXT NOT NULL,
        cohort_id TEXT, semester_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','approved','rejected','consumed','expired')),
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        decided_by TEXT, decided_at INTEGER, consumed_at INTEGER)`,
    ).run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_mcp_approvals_status ON mcp_approvals(status, created_at DESC)").run();
  })().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

/** Canonical JSON (sorted keys) so argument order never changes the hash.
 *  The gate keys (approvalId/confirm/continueToken) are stripped only at
 *  the top level, where the re-call adds them: stripping them at every
 *  depth let a nested value (update_config hashes a whole config
 *  document) change after the human approved a different one. */
export function canonicalArgs(args: unknown, topLevel = true): string {
  if (args === null || typeof args !== "object") return JSON.stringify(args) ?? "null";
  if (Array.isArray(args)) return `[${args.map((item) => canonicalArgs(item, false)).join(",")}]`;
  const entries = Object.entries(args as Record<string, unknown>)
    .filter(([k, v]) => v !== undefined
      && !(topLevel && (k === "approvalId" || k === "confirm" || k === "continueToken")))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalArgs(v, false)}`).join(",")}}`;
}

export async function argsHash(tool: string, args: unknown, binding?: string): Promise<string> {
  // `binding` folds server-side state the human actually approved
  // (e.g. the loose-file set a manifest rebuild will publish) into
  // the hash: the args alone do not name it, so without this a file
  // added between approval and spend rode the approval unseen.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${tool}\n${canonicalArgs(args)}${binding ? `\n${binding}` : ""}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface ApprovalRequest {
  id: string; tool: string; summary: string; status: string;
  cohortId: string | null; semesterId: string | null;
  createdAt: number; expiresAt: number;
  /** True when an identical live request was already parked. */
  reused?: boolean;
}

export async function createApproval(
  db: D1Database,
  input: { tokenId: string; userId: string; tool: string; args: unknown; summary: string; cohortId: string | null; semesterId: string | null; binding?: string },
): Promise<ApprovalRequest> {
  await ensureApprovalSchema(db);
  const id = crypto.randomUUID();
  const at = Date.now();
  // Settled approvals are history (summaries can name content):
  // prune past 30 days, bounded, on the next request. A live
  // pending/approved row is never pruned, however old.
  await db.prepare(
    `DELETE FROM mcp_approvals WHERE id IN (
       SELECT id FROM mcp_approvals
        WHERE created_at < ?
          AND (status IN ('rejected', 'consumed', 'expired')
            OR (status IN ('pending', 'approved') AND expires_at <= ?))
        LIMIT 500)`,
  ).bind(at - 30 * 24 * 60 * 60 * 1000, at).run().catch(() => undefined);
  const hash = await argsHash(input.tool, input.args, input.binding);
  // The summary is what the human actually approves: a bulk damage
  // report (20 items with titles/keys) runs well past 500 chars, and
  // silently slicing it hid most targets from the approver. Keep the
  // whole report up to a generous cap, and mark any cut explicitly so
  // a truncated summary never reads as the complete list.
  const summary = input.summary.length > 10_000
    ? `${input.summary.slice(0, 10_000)}\n… [summary truncated — reject and ask the agent to split this into smaller calls]`
    : input.summary;
  // One guarded INSERT: an identical live request (same token, tool,
  // args hash and workspace slice) dedupes to its parked row instead
  // of minting a twin, and a token at the pending cap parks nothing
  // new. Both checks live in the statement so concurrent calls cannot
  // race past either.
  const inserted = await db.prepare(
    `INSERT INTO mcp_approvals (id, token_id, user_id, tool, args_hash, summary, cohort_id, semester_id, status, created_at, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?
      WHERE NOT EXISTS (
              SELECT 1 FROM mcp_approvals
               WHERE token_id = ? AND user_id = ? AND tool = ? AND args_hash = ?
                 AND cohort_id IS ? AND semester_id IS ?
                 AND status IN ('pending', 'approved') AND expires_at > ?)
        AND (SELECT COUNT(*) FROM mcp_approvals
              WHERE token_id = ? AND status = 'pending' AND expires_at > ?)
            < ${MAX_PENDING_APPROVALS_PER_TOKEN}`,
  ).bind(
    id, input.tokenId, input.userId, input.tool, hash, summary,
    input.cohortId, input.semesterId, at, at + APPROVAL_TTL_MS,
    input.tokenId, input.userId, input.tool, hash,
    input.cohortId, input.semesterId, at,
    input.tokenId, at,
  ).run();
  if (Number(inserted.meta?.changes ?? 0) > 0) {
    return { id, tool: input.tool, summary, status: "pending", cohortId: input.cohortId, semesterId: input.semesterId, createdAt: at, expiresAt: at + APPROVAL_TTL_MS };
  }
  const existing = await db.prepare(
    `SELECT id, summary, status, created_at, expires_at FROM mcp_approvals
      WHERE token_id = ? AND user_id = ? AND tool = ? AND args_hash = ?
        AND cohort_id IS ? AND semester_id IS ?
        AND status IN ('pending', 'approved') AND expires_at > ?
      ORDER BY created_at DESC LIMIT 1`,
  ).bind(input.tokenId, input.userId, input.tool, hash, input.cohortId, input.semesterId, at)
    .first<{ id: string; summary: string; status: string; created_at: number; expires_at: number }>()
    .catch(() => null);
  if (existing) {
    return {
      id: existing.id, tool: input.tool, summary: existing.summary, status: existing.status,
      cohortId: input.cohortId, semesterId: input.semesterId,
      createdAt: existing.created_at, expiresAt: existing.expires_at, reused: true,
    };
  }
  throw new Error(
    `Pending approval limit reached (${MAX_PENDING_APPROVALS_PER_TOKEN} per token): ` +
    "a human must decide or let expire the parked approvals before new destructive calls can park.",
  );
}

/**
 * Consume an approval for exactly this call. Returns null when it
 * landed; otherwise the refusal reason. The flip is one guarded
 * UPDATE — two concurrent re-calls cannot both spend it.
 */
export async function consumeApproval(
  db: D1Database,
  input: {
    approvalId: string; tokenId: string; userId: string; tool: string; args: unknown;
    cohortId: string | null; semesterId: string | null; binding?: string;
  },
): Promise<string | null> {
  await ensureApprovalSchema(db);
  const hash = await argsHash(input.tool, input.args, input.binding);
  const at = Date.now();
  const spent = await db.prepare(
    `UPDATE mcp_approvals SET status = 'consumed', consumed_at = ?
      WHERE id = ? AND token_id = ? AND user_id = ? AND tool = ? AND args_hash = ?
        AND cohort_id IS ? AND semester_id IS ?
        AND status = 'approved' AND expires_at > ?`,
  ).bind(at, input.approvalId, input.tokenId, input.userId, input.tool, hash,
    input.cohortId, input.semesterId, at).run();
  if (Number(spent.meta?.changes ?? 0) > 0) return null;
  const row = await db.prepare(
    "SELECT status, expires_at, tool, token_id, cohort_id, semester_id FROM mcp_approvals WHERE id = ?",
  ).bind(input.approvalId).first<{
    status: string; expires_at: number; tool: string; token_id: string;
    cohort_id: string | null; semester_id: string | null;
  }>().catch(() => null);
  // Out-of-scope ids answer exactly like missing ones: no oracle.
  if (!row || row.token_id !== input.tokenId || row.tool !== input.tool) return "approval_not_found";
  if ((row.cohort_id ?? null) !== input.cohortId || (row.semester_id ?? null) !== input.semesterId) {
    return "approval_workspace_mismatch";
  }
  if (row.status === "pending") return "approval_pending";
  if (row.status === "rejected") return "approval_rejected";
  if (row.status === "consumed") return "approval_consumed";
  if (row.expires_at <= at) return "approval_expired";
  return "approval_args_mismatch";
}

export async function listApprovals(
  db: D1Database,
  filter: {
    status?: string;
    /** Pairs the caller may decide; null = instance (every slice,
     *  cohort-less rows included). A semester pair sees only its
     *  semester's rows — batch-wide and sibling rows are the
     *  whole-batch tier's, exactly as the decide door answers. */
    pairs?: ReadonlyArray<{ cohortId: string; semesterId: string | null }> | null;
    limit?: number;
  },
): Promise<Record<string, unknown>[]> {
  await ensureApprovalSchema(db);
  const clauses: string[] = [];
  const params: unknown[] = [];
  const at = Date.now();
  if (filter.status === "expired") {
    // Expiry is a clock verdict, not a stored flip: a pending or
    // approved row past expires_at is expired wherever it is read.
    clauses.push("a.status IN ('pending', 'approved') AND a.expires_at <= ?");
    params.push(at);
  } else if (filter.status) {
    clauses.push("a.status = ?");
    params.push(filter.status);
    if (filter.status === "pending" || filter.status === "approved") {
      clauses.push("a.expires_at > ?");
      params.push(at);
    }
  }
  if (filter.pairs) {
    // Pair-scoped, never cohort-scoped: filtering on cohort alone
    // showed a semester admin sibling-semester and batch-wide
    // summaries for actions the decide door refuses them.
    if (!filter.pairs.length) {
      clauses.push("1 = 0");
    } else {
      const parts: string[] = [];
      for (const pair of filter.pairs) {
        if (pair.semesterId === null) {
          parts.push("a.cohort_id = ?");
          params.push(pair.cohortId);
        } else {
          parts.push("(a.cohort_id = ? AND a.semester_id = ?)");
          params.push(pair.cohortId, pair.semesterId);
        }
      }
      clauses.push(`(${parts.join(" OR ")})`);
    }
  }
  const rows = await db.prepare(
    `SELECT a.id, a.tool, a.summary, a.cohort_id, a.semester_id, a.status,
            a.created_at, a.expires_at, a.decided_by, a.decided_at,
            u.username AS requested_by
       FROM mcp_approvals a LEFT JOIN users u ON u.id = a.user_id
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY a.created_at DESC LIMIT ?`,
  ).bind(...params, Math.min(Math.max(filter.limit ?? 50, 1), 200)).all<Record<string, unknown>>();
  return (rows.results ?? []).map((r) => ({
    id: r.id, tool: r.tool, summary: r.summary,
    cohortId: r.cohort_id ?? null, semesterId: r.semester_id ?? null,
    status: (r.status === "pending" || r.status === "approved") && Number(r.expires_at) <= at
      ? "expired"
      : r.status,
    createdAt: r.created_at, expiresAt: r.expires_at,
    decidedBy: r.decided_by ?? null, decidedAt: r.decided_at ?? null,
    requestedBy: r.requested_by ?? null,
  }));
}

/** Decide a pending approval. One guarded UPDATE: a decided row can
 *  never be re-decided. Returns false when nothing landed. */
export async function decideApproval(
  db: D1Database,
  input: { id: string; approve: boolean; decidedBy: string },
): Promise<boolean> {
  await ensureApprovalSchema(db);
  const at = Date.now();
  const r = await db.prepare(
    `UPDATE mcp_approvals SET status = ?, decided_by = ?, decided_at = ?
      WHERE id = ? AND status = 'pending' AND expires_at > ?`,
  ).bind(input.approve ? "approved" : "rejected", input.decidedBy, at, input.id, at).run();
  return Number(r.meta?.changes ?? 0) > 0;
}
