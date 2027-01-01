/**
 * Security QC round 3 (2027-01-01): a semester-bound MCP token must
 * never widen to the whole batch (docs/mcp.md: "Naming only the batch
 * never widens a semester-bound token to the whole batch").
 *
 * The owner's batch-wide (semester_id NULL) pair survived the binding
 * intersection in auth/ops, and the admin tools reloaded the owner's
 * raw actor scope with no binding at all — so a token bound to
 * batch-a/batch-a-s1, owned by a super admin, listed every account
 * pathless and could grant whole-batch staff in the batch workspace.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

const db = () => env.DB as any;
const stored = new Map<string, string>();

function makeCtx(overrides: Partial<McpCtx> = {}): McpCtx {
  return {
    env: {
      DB: db(),
      CONTENT: {
        put: async (k: string, v: any) => void stored.set(k, String(v)),
        get: async (k: string) => (stored.has(k) ? { text: async () => stored.get(k)! } : null),
        delete: async (k: string) => void stored.delete(k),
        list: async ({ prefix }: any) => ({
          objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
          truncated: false,
        }),
      },
      COHORT: "batch-a",
    } as any,
    userId: "root", username: "root", tokenId: "tok-bound",
    scope: "content_admin", role: "admin",
    cohortId: "batch-a", semesterId: "batch-a-s1",
    actorBatches: ["batch-a"], publishBatches: [],
    publishPairs: [{ cohortId: "batch-a", semesterId: "batch-a-s1" }],
    authorPairs: [{ cohortId: "batch-a", semesterId: "batch-a-s1" }],
    isInstance: false, isGlobalAuthor: false,
    binding: { cohortId: "batch-a", semesterId: "batch-a-s1", permissions: null },
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (k: string) => stored.get(k) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (k: string, v: any) => void stored.set(k, String(v)),
    r2Delete: async (k: string) => void stored.delete(k),
    r2List: async (prefix: string) => ({ keys: [...stored.keys()].filter((k) => k.startsWith(prefix)), truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => crypto.randomUUID(),
    ...overrides,
  } as McpCtx;
}

async function callRaw(ctx: McpCtx, name: string, args: any = {}) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result ?? { isError: true, content: [{ type: "text", text: String(r.error?.message ?? "refused") }] };
}

beforeAll(async () => {
  for (const t of ["announcements", "user_cohorts", "staff_grants", "cohorts", "semesters", "users", "user_scopes"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT,
    email TEXT, cohort_id TEXT, semester_id TEXT, created_at INTEGER, updated_at INTEGER,
    has_password INTEGER DEFAULT 1, gemini_api_key TEXT, email_verified_at INTEGER)`).run();
  await db().prepare(`CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT,
    semester_id TEXT, role TEXT, granted_by TEXT, granted_at INTEGER, note TEXT,
    revoked_at INTEGER, revoked_by TEXT)`).run();
  await db().prepare("CREATE TABLE user_scopes (user_id TEXT, scope TEXT)").run();
  await db().prepare(`CREATE TABLE cohorts (id TEXT PRIMARY KEY, label TEXT, kind TEXT, parent_id TEXT,
    listed INTEGER, guest_open INTEGER, starts_on TEXT, ends_on TEXT, sort_order INTEGER,
    status TEXT DEFAULT 'active', created_at INTEGER, updated_at INTEGER, created_by TEXT)`).run();
  await db().prepare(`CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT, slug TEXT, label TEXT,
    status TEXT DEFAULT 'active', listed INTEGER DEFAULT 1, guest_open INTEGER DEFAULT 0,
    starts_on TEXT, ends_on TEXT, sort_order INTEGER DEFAULT 0)`).run();
  await db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, semester_id TEXT, left_at INTEGER, is_primary INTEGER DEFAULT 0)").run();
  await db().prepare(`CREATE TABLE announcements (id TEXT PRIMARY KEY, cohort_id TEXT, semester_id TEXT,
    title TEXT, body_md TEXT, level TEXT, status TEXT, pinned INTEGER, publish_at INTEGER,
    expires_at INTEGER, created_by TEXT, created_at INTEGER, updated_at INTEGER)`).run();

  await db().prepare(`INSERT INTO users (id, username, display_name, role, email, cohort_id, semester_id, created_at, updated_at) VALUES
    ('root','root','Root','admin','root@x.test','batch-a','batch-a-s1',1,1),
    ('s1-student','s1-student','S1','student','s1@x.test','batch-a','batch-a-s1',2,2),
    ('s2-student','s2-student','S2','student','s2@x.test','batch-a','batch-a-s2',3,3),
    ('b-student','b-student','B','student','b@x.test','batch-b','batch-b-s1',4,4)`).run();
  await db().prepare(`INSERT INTO user_cohorts VALUES
    ('root','batch-a','batch-a-s1',NULL,1),
    ('s1-student','batch-a','batch-a-s1',NULL,1),
    ('s2-student','batch-a','batch-a-s2',NULL,1),
    ('b-student','batch-b','batch-b-s1',NULL,1)`).run();
  await db().prepare("INSERT INTO cohorts (id,label,kind,listed,guest_open,sort_order,created_at,updated_at) VALUES ('batch-a','Batch A','batch',1,0,1,1,1),('batch-b','Batch B','batch',1,0,2,1,1)").run();
  await db().prepare("INSERT INTO semesters (id,cohort_id,slug,label) VALUES ('batch-a-s1','batch-a','s1','S1'),('batch-a-s2','batch-a','s2','S2'),('batch-b-s1','batch-b','s1','S1')").run();
  await db().prepare(`INSERT INTO announcements VALUES
    ('ann-s1','batch-a','batch-a-s1','S1 notice','body','info','draft',0,NULL,NULL,'root',1,1),
    ('ann-s2','batch-a','batch-a-s2','S2 secret','body','info','draft',0,NULL,NULL,'root',1,1),
    ('ann-wide','batch-a',NULL,'Wide secret','body','info','draft',0,NULL,NULL,'root',1,1)`).run();
});

describe("semester-bound MCP token never widens to the whole batch", () => {
  it("list_users pathless answers only the bound semester, not every account", async () => {
    const r = await callRaw(makeCtx(), "list_users", {});
    expect(r.isError).toBeFalsy();
    const ids = r.structuredContent.users.map((u: any) => u.id).sort();
    expect(ids).toEqual(["root", "s1-student"]);
  });

  it("list_announcements excludes the sibling semester and batch-wide rows", async () => {
    // Aligned with pairCovers (2027-01-01): a semester pair lists
    // only its semester's rows. Batch-wide rows — drafts included —
    // are the whole-batch tier's, exactly as the by-id announcement
    // tools already answered not-found for them.
    const r = await callRaw(makeCtx(), "list_announcements", {});
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.announcements.map((a: any) => a.id).sort()).toEqual(["ann-s1"]);
  });

  it("grant_staff cannot mint a whole-batch grant from the batch workspace", async () => {
    const ctx = makeCtx();
    (ctx.env as any).WORKSPACE_NAMED = true;
    (ctx.env as any).WORKSPACE_EXPLICIT = true;
    const r = await callRaw(ctx, "grant_staff", { userId: "s2-student", role: "batch_admin", cohortId: "batch-a" });
    expect(r.isError).toBe(true);
    const grants = await db().prepare("SELECT COUNT(*) AS n FROM staff_grants WHERE user_id = 's2-student'").first();
    expect(grants.n).toBe(0);
  });

  it("grant_staff still grants downward inside the bound semester", async () => {
    const ctx = makeCtx();
    (ctx.env as any).WORKSPACE_NAMED = true;
    (ctx.env as any).WORKSPACE_EXPLICIT = true;
    const r = await callRaw(ctx, "grant_staff", {
      userId: "s1-student", role: "content_admin", cohortId: "batch-a", semesterId: "batch-a-s1",
    });
    expect(r.isError).toBeFalsy();
    const grant = await db().prepare("SELECT cohort_id, semester_id, role FROM staff_grants WHERE user_id = 's1-student'").first();
    expect(grant).toEqual({ cohort_id: "batch-a", semester_id: "batch-a-s1", role: "content_admin" });
  });
});
