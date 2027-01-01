/**
 * Security QC round 5 (2027-01-01): the approval queue list filtered
 * by cohort only, dropping the semester half of the pair.
 *
 * A semester-bound batch_admin (or a semester-bound token) listing
 * approvals saw sibling-semester and batch-wide summaries — titles,
 * keys and push copy for actions they cannot decide (the decide door
 * asks canManageBatch with the row's exact slice and refuses them).
 * The panel list had the same cohort-only filter, and in a named
 * semester workspace it also showed batch-wide rows the decide door
 * refuses there. The list must answer for exactly the pairs the
 * decider holds: a semester pair sees only its semester's rows, a
 * whole-batch pair sees the batch, cohort-less instance rows stay
 * instance-only.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { ensureApprovalSchema } from "../mcp/approvals";

const db = () => env.DB as any;

function makeCtx(overrides: Partial<McpCtx> = {}): McpCtx {
  return {
    env: { DB: db(), COHORT: "batch-a" } as any,
    userId: "sem-admin", username: "sem-admin", tokenId: "tok-sem",
    scope: "content_admin", role: "student",
    cohortId: "batch-a", semesterId: "batch-a-s1",
    actorBatches: ["batch-a"], publishBatches: [],
    publishPairs: [{ cohortId: "batch-a", semesterId: "batch-a-s1" }],
    authorPairs: [{ cohortId: "batch-a", semesterId: "batch-a-s1" }],
    isInstance: false, isGlobalAuthor: false,
    binding: { cohortId: "batch-a", semesterId: "batch-a-s1", permissions: null },
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async () => null,
    r2GetBinary: async () => null,
    r2Put: async () => {},
    r2Delete: async () => {},
    r2List: async () => ({ keys: [], truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => crypto.randomUUID(),
    ...overrides,
  } as McpCtx;
}

async function listIds(ctx: McpCtx): Promise<string[]> {
  const r: any = await handleRpc(ctx, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "list_mcp_approvals", arguments: { status: "pending" } },
  });
  const result = r.result ?? { isError: true, content: [{ type: "text", text: String(r.error?.message ?? "refused") }] };
  expect(result.isError).toBeFalsy();
  return result.structuredContent.approvals.map((a: any) => a.id).sort();
}

beforeAll(async () => {
  for (const t of ["mcp_approvals", "staff_grants", "users", "user_cohorts"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, role TEXT, cohort_id TEXT, semester_id TEXT)").run();
  await db().prepare("CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, role TEXT, revoked_at INTEGER)").run();
  await db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, semester_id TEXT, left_at INTEGER)").run();
  await db().prepare(`INSERT INTO users VALUES
    ('sem-admin','sem-admin','student','batch-a','batch-a-s1'),
    ('batch-admin','batch-admin','student','batch-a',NULL),
    ('root','root','admin','batch-a',NULL)`).run();
  await db().prepare(`INSERT INTO staff_grants VALUES
    ('g1','sem-admin','batch-a','batch-a-s1','batch_admin',NULL),
    ('g2','batch-admin','batch-a',NULL,'batch_admin',NULL)`).run();
  await ensureApprovalSchema(db());
  const at = Date.now();
  const rows: Array<[string, string | null, string | null, string]> = [
    ["ap-s1", "batch-a", "batch-a-s1", "S1 action"],
    ["ap-s2", "batch-a", "batch-a-s2", "S2 secret action"],
    ["ap-wide", "batch-a", null, "Batch-wide secret action"],
    ["ap-b", "batch-b", null, "Other batch secret"],
    ["ap-instance", null, null, "Instance secret"],
  ];
  for (const [id, cohort, semester, summary] of rows) {
    await db().prepare(
      `INSERT INTO mcp_approvals (id, token_id, user_id, tool, args_hash, summary, cohort_id, semester_id, status, created_at, expires_at)
       VALUES (?, 'tok-x', 'root', 'send_push', 'h', ?, ?, ?, 'pending', ?, ?)`,
    ).bind(id, summary, cohort, semester, at, at + 3_600_000).run();
  }
});

describe("approval list is pair-scoped, not cohort-scoped", () => {
  it("a semester-bound token lists only its semester's approvals", async () => {
    expect(await listIds(makeCtx())).toEqual(["ap-s1"]);
  });

  it("a whole-batch admin still lists the whole batch, never other batches or instance rows", async () => {
    const ctx = makeCtx({
      userId: "batch-admin", username: "batch-admin", tokenId: "tok-batch",
      semesterId: null, publishBatches: ["batch-a"],
      publishPairs: [{ cohortId: "batch-a", semesterId: null }],
      authorPairs: [{ cohortId: "batch-a", semesterId: null }],
      binding: { cohortId: null, semesterId: null, permissions: null },
    });
    expect(await listIds(ctx)).toEqual(["ap-s1", "ap-s2", "ap-wide"]);
  });

  it("a whole-batch admin inside a named semester workspace is confined to that semester", async () => {
    const ctx = makeCtx({
      userId: "batch-admin", username: "batch-admin", tokenId: "tok-batch",
      publishBatches: ["batch-a"],
      publishPairs: [{ cohortId: "batch-a", semesterId: null }],
      authorPairs: [{ cohortId: "batch-a", semesterId: null }],
      binding: { cohortId: null, semesterId: null, permissions: null },
    });
    (ctx.env as any).WORKSPACE_NAMED = true;
    (ctx.env as any).WORKSPACE_EXPLICIT = true;
    (ctx.env as any).WORKSPACE_SEMESTER_NAMED = true;
    (ctx.env as any).WORKSPACE_SEMESTER = "batch-a-s1";
    expect(await listIds(ctx)).toEqual(["ap-s1"]);
  });
});
