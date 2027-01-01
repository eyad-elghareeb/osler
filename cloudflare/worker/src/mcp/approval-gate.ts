/**
 * Human-approval gate + workspace-slice helpers, in a leaf module:
 * tool suites that the registry (tools.ts) imports (folder icons)
 * must gate through the same code without a value-import cycle back
 * through the registry. tools.ts re-exports everything here, so
 * existing callers keep importing from "./tools".
 */
import { canonicalArgs, consumeApproval, createApproval } from "./approvals";
import { ToolError } from "./errors";
import { DEFAULT_COHORT } from "../tenant";
import type { ScopePair } from "../staff-scope";
import type { TokenBinding } from "./token-binding";

/** The slice of McpCtx the workspace helpers read. */
export interface WorkspaceCtx {
  env: { COHORT?: string; WORKSPACE_EXPLICIT?: boolean; COHORT_DEFAULT?: string;
    WORKSPACE_NAMED?: boolean; WORKSPACE_SEMESTER_NAMED?: boolean; WORKSPACE_SEMESTER?: string | null };
  semesterId?: string | null;
}

/** The slice of McpCtx the approval gate reads. */
export interface ApprovalGateCtx extends WorkspaceCtx {
  env: WorkspaceCtx["env"] & { DB: D1Database };
  userId: string;
  tokenId: string;
  binding?: TokenBinding;
  humanApprovalPregranted?: boolean;
  audit(action: string, targetId: string | null, detail: Record<string, unknown> | null): Promise<void>;
}

/** The cohort the calling request belongs to, bound by the scope seam. */
export function cohortOf(env: { COHORT?: string } | undefined): string {
  return env?.COHORT ?? DEFAULT_COHORT;
}

/** Was a workspace explicitly selected for this request? The seam
 *  binds WORKSPACE_EXPLICIT on every staff resolution; a seam-bound
 *  env (COHORT_DEFAULT "") missing the flag fails closed rather
 *  than inheriting the hand-built-host default. Absent on an
 *  unbound env (tests, cron) keeps the historical behaviour. */
export function workspaceIsExplicit(ctx: WorkspaceCtx): boolean {
  const env = ctx.env as { WORKSPACE_EXPLICIT?: boolean; COHORT_DEFAULT?: string };
  if (env.WORKSPACE_EXPLICIT !== undefined) return env.WORKSPACE_EXPLICIT;
  return env.COHORT_DEFAULT !== "";
}

/** The workspace was named in the URL: confine to that batch. */
export function workspaceIsNamed(ctx: WorkspaceCtx): boolean {
  return (ctx.env as { WORKSPACE_NAMED?: boolean } | undefined)?.WORKSPACE_NAMED === true;
}

/** The named semester (`/c/<batch>/s/<semester>/…`), or null in a
 *  batch workspace / on the instance door. `ctx.semesterId` alone
 *  cannot spell this: in a batch-only workspace it carries the
 *  reader's own active/enrolled fallback, which must not slice the
 *  batch workspace. */
export function namedWorkspaceSemester(ctx: WorkspaceCtx): string | null {
  const env = ctx.env as { WORKSPACE_SEMESTER_NAMED?: boolean; WORKSPACE_SEMESTER?: string | null } | undefined;
  return workspaceIsNamed(ctx) && env?.WORKSPACE_SEMESTER_NAMED
    ? env.WORKSPACE_SEMESTER ?? ctx.semesterId ?? null
    : null;
}

/** The workspace pair the URL named: whole batch, or one semester
 *  slice of it. Null on the pathless instance door. Every MCP list,
 *  by-id and body check intersects with this pair — confinement,
 *  never a grant (staff-scope.ts confinePairsToNamed). */
export function namedWorkspacePair(ctx: WorkspaceCtx): ScopePair | null {
  return workspaceIsNamed(ctx)
    ? { cohortId: cohortOf(ctx.env as { COHORT?: string }), semesterId: namedWorkspaceSemester(ctx) }
    : null;
}

/** Refuse a body/row semester outside the named slice: a sibling, or
 *  the batch-wide null spelling inside a named semester. */
export function refuseOutsideNamedSemester(ctx: WorkspaceCtx, semesterId: string | null | undefined, what: string): void {
  const named = namedWorkspaceSemester(ctx);
  if (named && semesterId !== named) {
    throw new ToolError(`${what} is outside the named workspace (${cohortOf(ctx.env as { COHORT?: string })}/s/${named}). Name that semester's workspace, the batch workspace, or use the pathless instance door.`);
  }
}

/**
 * Human approval outside the agent (Eyad, 2026-12-29) for destructive
 * and publish actions. The first call parks a pending approval and
 * refuses with its id; a human approves in Settings → AI Agents with
 * a web session (the token can never approve itself); the agent
 * re-calls with the same arguments plus `approvalId` and the parked
 * row is consumed atomically. `confirm`/`continueToken` from the old
 * agent-only flow are accepted in schemas for compatibility but
 * authorize nothing on their own.
 */
/** One-line excerpt of a payload a human is being asked to approve:
 *  the summary is the decision, so bodies/feedback/stems ride in it
 *  (bounded, whitespace-collapsed, cut marked) instead of a char
 *  count the approver cannot judge. */
export function approvalExcerpt(value: unknown, max = 240): string {
  const text = (typeof value === "string" ? value : JSON.stringify(value) ?? "")
    .replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export interface ApprovalSlice { cohortId: string | null; semesterId: string | null }

/**
 * Fingerprint of the server state the human is approving, folded into
 * the args hash via `opts.binding`. The args alone do not name that
 * state — publish_content's args are an id, grade_attempt's are scores
 * — so without this, state changed between park and spend (a draft
 * body edited during review, an exam's release policy flipped, a row
 * retitled) rode the approval unseen. Callers pass the row/body
 * hashes their summary describes; the spend recomputes and a mismatch
 * refuses with the approval left unspent for a fresh decision.
 */
export function approvalFingerprint(label: string, value: unknown): string {
  return `${label}:${canonicalArgs(value)}`;
}

export async function requireHumanApproval(
  ctx: ApprovalGateCtx, toolName: string, args: any, summary: string,
  /** The resolved target slice when the tool knows it (a target row's
   *  cohort, a resolved targetSlice): it outranks every workspace
   *  spelling, because the decider door judges by this slice — a
   *  batch-B act parked under the caller's batch-A default was
   *  decidable by batch A's admins. Instance acts pass both null. */
  target?: ApprovalSlice,
  /** Server-side state folded into the args hash (see approvals.ts). */
  opts?: { binding?: string },
): Promise<void> {
  if (ctx.humanApprovalPregranted) return;
  // The slice this call acts in, resolved the same way at park and at
  // spend: the resolved target first, then the named workspace, the
  // token binding, an explicit cohort/semester argument, and finally
  // the explicitly selected DEFAULT workspace (a single-grant holder
  // pathless: env.COHORT is where workspace-defaulted tools land, so
  // leaving the slice null let an approval parked for that batch be
  // spent after the default switched to another, and hid it from the
  // batch's own deciders as a cohort-less instance row). A global
  // identity's home fallback is NOT explicit, so instance-door acts
  // stay cohort-less. Workspace-defaulted tools (send_push,
  // create_announcement) carry no cohort in their args, so this
  // slice is the only thing tying the human's approval to the batch
  // it named — spending it in another workspace refuses and leaves
  // the approval unspent for the approved workspace.
  const slice: ApprovalSlice = target ?? {
    cohortId: workspaceIsNamed(ctx) ? cohortOf(ctx.env)
      : ctx.binding?.cohortId
      ?? (typeof args?.cohortId === "string" && args.cohortId ? args.cohortId : null)
      ?? (workspaceIsExplicit(ctx) ? cohortOf(ctx.env) : null),
    semesterId: namedWorkspaceSemester(ctx)
      ?? ctx.binding?.semesterId
      ?? (typeof args?.semesterId === "string" && args.semesterId ? args.semesterId : null),
  };
  const approvalId = typeof args?.approvalId === "string" && args.approvalId ? args.approvalId : null;
  if (approvalId) {
    const refusal = await consumeApproval(ctx.env.DB, {
      approvalId, tokenId: ctx.tokenId, userId: ctx.userId, tool: toolName, args,
      cohortId: slice.cohortId, semesterId: slice.semesterId, binding: opts?.binding,
    });
    if (!refusal) {
      await ctx.audit("mcp_approval_consumed", approvalId, { tool: toolName, via: "mcp" });
      return;
    }
    throw new ToolError(
      refusal === "approval_pending"
        ? `Approval ${approvalId} is still pending — a human must approve it in Settings → AI Agents before re-calling ${toolName}. Nothing was changed.`
        : `Approval ${approvalId} cannot authorize this call (${refusal}). Call ${toolName} without approvalId to request a fresh approval. Nothing was changed.`,
    );
  }
  let approval;
  try {
    approval = await createApproval(ctx.env.DB, {
      tokenId: ctx.tokenId, userId: ctx.userId, tool: toolName, args, summary,
      cohortId: slice.cohortId,
      semesterId: slice.semesterId,
      binding: opts?.binding,
    });
  } catch (err) {
    if (err instanceof Error && /pending approval limit/i.test(err.message)) {
      throw new ToolError(`${err.message} Nothing was changed.`);
    }
    throw err;
  }
  if (!approval.reused) {
    await ctx.audit("mcp_approval_requested", approval.id, { tool: toolName, summary, via: "mcp" });
  }
  throw new ToolError(
    [
      `⏸ HUMAN APPROVAL REQUIRED — ${summary}`,
      "",
      `Approval id: ${approval.id} (expires in 24h). Nothing was changed.`,
      approval.status === "approved"
        ? "This exact request was already approved — re-call with the approvalId below to spend it."
        : "A human must approve this in the admin panel (Settings → AI Agents → Pending approvals) — the agent cannot approve its own request.",
      `After approval, re-call \`${toolName}\` with the same arguments plus "approvalId": "${approval.id}".`,
    ].join("\n"),
  );
}

export async function requireConfirmation(
  ctx: ApprovalGateCtx, toolName: string, id: string, args: any, summary: string, target?: ApprovalSlice,
  opts?: { binding?: string },
): Promise<void> {
  void id;
  return requireHumanApproval(ctx, toolName, args, summary, target, opts);
}

