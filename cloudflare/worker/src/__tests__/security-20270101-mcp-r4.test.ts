/**
 * Security round 2027-01-01, MCP lane round 4 residuals (audit of the
 * round-2/3 approval fixes):
 *  1. Approvals were bound to the ARGS, not the server state the human
 *     saw: publish/approve parked on a title, then the draft/pending
 *     body could be edited (update_draft_body moves the candidate
 *     during review) and the approved spend published unseen bytes.
 *     Same class: copy_prefix overwrite (file set), exam grading /
 *     config (exam state), announcement delete (row), staged-body
 *     publish (summary blind to the staged bytes).
 *  2. Blind summary truncation: import_grades / patch ops past 20
 *     were counted, not shown — the human approved unseen scores/ops.
 *  3. sync_write's completed-session guard read strict types while
 *     every other consumer coerces: completedAt/answeredCount as
 *     strings, or a completedAt claim with no answeredCount, stored
 *     a completed-shaped record the guard claimed to refuse.
 *  4. An exam act whose target could not be resolved parked under
 *     the caller's default-workspace slice (decidable by that
 *     batch's admins) instead of cohort-less.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { ensureExamSchema } from "../exams";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";

const db = () => env.DB as any;
const examsDb = () => env.EXAMS_DB as any;
const stored = new Map<string, string>();
let publishCalls: string[] = [];

function makeCtx(overrides: Partial<McpCtx> = {}): McpCtx {
  return {
    env: {
      DB: db(),
      EXAMS_DB: env.EXAMS_DB,
      CONTENT: {
        put: async (k: string, v: any) => void stored.set(k, typeof v === "string" ? v : new TextDecoder().decode(v)),
        get: async (k: string) => (stored.has(k)
          ? { text: async () => stored.get(k)!, arrayBuffer: async () => new TextEncoder().encode(stored.get(k)!).buffer, body: stored.get(k), httpMetadata: {} }
          : null),
        head: async (k: string) => (stored.has(k) ? { key: k, etag: `etag-${stored.get(k)!.length}-${stored.get(k)}` } : null),
        delete: async (k: string) => void stored.delete(k),
        list: async ({ prefix, limit }: any) => {
          const keys = [...stored.keys()].filter((k) => k.startsWith(prefix)).sort();
          const page = keys.slice(0, limit ?? 1000);
          return {
            objects: page.map((key) => ({ key, etag: `etag-${stored.get(key)!.length}-${stored.get(key)}`, size: stored.get(key)!.length })),
            truncated: keys.length > page.length,
            cursor: keys.length > page.length ? "more" : undefined,
          };
        },
      },
      COHORT: "batch-a",
      WORKSPACE_EXPLICIT: true,
    } as any,
    userId: "root", username: "root", tokenId: "tok-root",
    scope: "admin", role: "admin",
    cohortId: "batch-a", semesterId: null,
    actorBatches: null, publishBatches: null,
    publishPairs: null, authorPairs: null,
    isInstance: true, isGlobalAuthor: false,
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async (k: string) => stored.get(k) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (k: string, v: any) => void stored.set(k, typeof v === "string" ? v : new TextDecoder().decode(v)),
    r2Delete: async (k: string) => void stored.delete(k),
    r2List: async (prefix: string) => ({ keys: [...stored.keys()].filter((k) => k.startsWith(prefix)), truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (b: string) => `${b}/draft.json`,
    pendingKey: (b: string) => `${b}/pending.json`,
    publishedKey: (b: string) => `${b}/published.json`,
    validateContent: () => [],
    uuid: () => crypto.randomUUID(),
    publishObject: async (id: string) => {
      publishCalls.push(id);
      return { hybridKeys: [], moved: false, previousKey: null, publishedKey: `content-files/qbank/${id}.json` };
    },
    ...overrides,
  } as McpCtx;
}

async function callRaw(ctx: McpCtx, name: string, args: any = {}) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result ?? { isError: true, content: [{ type: "text", text: String(r.error?.message ?? "refused") }] };
}
const text = (r: any) => String(r.content?.[0]?.text ?? "");

async function park(ctx: McpCtx, name: string, args: any) {
  const parked = await callRaw(ctx, name, args);
  expect(parked.isError, `${name} should park: ${text(parked)}`).toBe(true);
  expect(text(parked)).toContain("HUMAN APPROVAL REQUIRED");
  const approvalId = approvalIdFrom(text(parked))!;
  expect(approvalId).toBeTruthy();
  return { parked, approvalId };
}
const sliceOf = async (approvalId: string) =>
  db().prepare("SELECT cohort_id, semester_id, status FROM mcp_approvals WHERE id = ?").bind(approvalId).first();

const PACK_ID = "11111111-1111-4111-8111-111111111111";

beforeAll(async () => {
  for (const t of ["mcp_approvals", "staff_grants", "users", "user_scopes",
    "user_cohorts", "semesters", "cohorts", "content_objects", "announcements"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, semester_id TEXT, created_at INTEGER, updated_at INTEGER)").run();
  await db().prepare(`CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT,
    role TEXT, granted_by TEXT, granted_at INTEGER, note TEXT, revoked_at INTEGER, revoked_by TEXT)`).run();
  await db().prepare("CREATE TABLE user_scopes (user_id TEXT, scope TEXT, granted_at INTEGER, granted_by TEXT)").run();
  await db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, semester_id TEXT, left_at INTEGER)").run();
  await db().prepare("CREATE TABLE cohorts (id TEXT PRIMARY KEY, label TEXT, kind TEXT, parent_id TEXT, listed INTEGER, guest_open INTEGER, starts_on TEXT, ends_on TEXT, sort_order INTEGER, status TEXT DEFAULT 'active', created_at INTEGER, updated_at INTEGER, created_by TEXT)").run();
  await db().prepare("CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT, slug TEXT, label TEXT, status TEXT DEFAULT 'active', listed INTEGER DEFAULT 1, guest_open INTEGER DEFAULT 0, starts_on TEXT, ends_on TEXT, sort_order INTEGER DEFAULT 0)").run();
  await db().prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT, content_type TEXT, title TEXT,
    language TEXT, status TEXT, target_path TEXT, created_by TEXT, created_at INTEGER, updated_at INTEGER,
    cohort_id TEXT, semester_id TEXT, published_r2_key TEXT)`).run();
  await db().prepare(`CREATE TABLE announcements (id TEXT PRIMARY KEY, cohort_id TEXT, semester_id TEXT, title TEXT,
    body_md TEXT, level TEXT, status TEXT, pinned INTEGER, publish_at INTEGER, expires_at INTEGER,
    created_by TEXT, created_at INTEGER, updated_at INTEGER)`).run();
  await db().prepare("INSERT INTO users (id, username, display_name, role, cohort_id, created_at, updated_at) VALUES ('root','root','Root','admin','batch-a',1,1)").run();
  await db().prepare(`INSERT INTO cohorts (id,label,kind,listed,guest_open,sort_order,created_at,updated_at) VALUES
    ('batch-a','Batch A','batch',1,0,1,1,1),('batch-b','Batch B','batch',1,0,2,1,1),('default','Default','batch',1,0,3,1,1)`).run();
  await db().prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id, semester_id)
    VALUES (?, 'content/quiz/pack-r4', 'quiz', 'R4 Pack', 'en', 'pending', 'root', 1, 1, 'batch-a', NULL)`).bind(PACK_ID).run();
  stored.set("content/quiz/pack-r4/draft.json", JSON.stringify({ title: "R4 Pack", marker: "APPROVED-BODY" }));
  stored.set("content/quiz/pack-r4/pending.json", JSON.stringify({ title: "R4 Pack", marker: "APPROVED-BODY" }));
  await db().prepare(`INSERT INTO announcements (id, cohort_id, semester_id, title, body_md, level, status, pinned, created_by, created_at, updated_at)
    VALUES ('ann-1','batch-a',NULL,'Exam moved','Room 4','info','published',0,'root',1,1)`).run();
  await ensureExamSchema({ EXAMS_DB: env.EXAMS_DB } as any);
  for (const t of ["exam_attempts", "exams"]) {
    await examsDb().prepare(`DELETE FROM ${t}`).run().catch(() => undefined);
  }
  await examsDb().prepare(
    `INSERT INTO exams (id, content_id, title, duration_minutes, created_by, created_at, updated_at, cohort_id, release_policy)
     VALUES ('exam-r4', ?, 'R4 Final', 60, 'root', 1, 1, 'batch-a', 'manual')`,
  ).bind(PACK_ID).run();
  await examsDb().prepare(
    `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at)
     VALUES ('att-r4', 'exam-r4', 'student-1', 1, 'submitted', 1, 2)`,
  ).run();
});

describe("approval binds the state the human saw", () => {
  it("publish_content: body edited after approval cannot ride the spend; summary shows the body", async () => {
    publishCalls = [];
    const ctx = makeCtx();
    const args = { id: PACK_ID };
    const { parked, approvalId } = await park(ctx, "publish_content", args);
    expect(text(parked)).toContain("APPROVED-BODY");
    await approveInDb(db(), approvalId);
    // The agent rewrites the candidate after the human approved it.
    stored.set("content/quiz/pack-r4/draft.json", JSON.stringify({ title: "R4 Pack", marker: "SWAPPED-BODY" }));
    stored.set("content/quiz/pack-r4/pending.json", JSON.stringify({ title: "R4 Pack", marker: "SWAPPED-BODY" }));
    const spent = await callRaw(ctx, "publish_content", { ...args, approvalId });
    expect(spent.isError, text(spent)).toBe(true);
    expect(publishCalls).toEqual([]);
    expect((await sliceOf(approvalId)).status).toBe("approved");
    // Restore: the same approval spends against the approved state.
    stored.set("content/quiz/pack-r4/draft.json", JSON.stringify({ title: "R4 Pack", marker: "APPROVED-BODY" }));
    stored.set("content/quiz/pack-r4/pending.json", JSON.stringify({ title: "R4 Pack", marker: "APPROVED-BODY" }));
    const done = await callRaw(ctx, "publish_content", { ...args, approvalId });
    expect(done.isError, text(done)).toBeFalsy();
    expect(publishCalls).toEqual([PACK_ID]);
  });

  it("delete_announcement: row edited after approval cannot ride the spend", async () => {
    const ctx = makeCtx();
    const args = { id: "ann-1" };
    const { approvalId } = await park(ctx, "delete_announcement", args);
    await approveInDb(db(), approvalId);
    await db().prepare("UPDATE announcements SET title = 'Exam cancelled', body_md = 'Stay home', updated_at = 2 WHERE id = 'ann-1'").run();
    const spent = await callRaw(ctx, "delete_announcement", { ...args, approvalId });
    expect(spent.isError, text(spent)).toBe(true);
    const row = await db().prepare("SELECT title FROM announcements WHERE id = 'ann-1'").first();
    expect(row.title).toBe("Exam cancelled");
  });

  it("copy_prefix overwrite: summary names replaced files; a source change after approval refuses", async () => {
    stored.set("content-files/qbank/src/a.json", "aaa");
    stored.set("content-files/qbank/dst/a.json", "old");
    const ctx = makeCtx();
    const args = { from: "content-files/qbank/src/", to: "content-files/qbank/dst/", overwrite: true };
    const { parked, approvalId } = await park(ctx, "copy_prefix", args);
    expect(text(parked)).toContain("content-files/qbank/dst/a.json");
    await approveInDb(db(), approvalId);
    stored.set("content-files/qbank/src/a.json", "SWAPPED-SOURCE-BYTES");
    const spent = await callRaw(ctx, "copy_prefix", { ...args, approvalId });
    expect(spent.isError, text(spent)).toBe(true);
    expect(stored.get("content-files/qbank/dst/a.json")).toBe("old");
  });

  it("grade_attempt: exam release policy flipped after approval cannot ride the spend", async () => {
    const ctx = makeCtx();
    const args = { examId: "exam-r4", attemptId: "att-r4", written: { q1: { score: 42, feedback: "ok" } } };
    const { approvalId } = await park(ctx, "grade_attempt", args);
    await approveInDb(db(), approvalId);
    await examsDb().prepare("UPDATE exams SET release_policy = 'immediate', updated_at = 2 WHERE id = 'exam-r4'").run();
    const spent = await callRaw(ctx, "grade_attempt", { ...args, approvalId });
    expect(spent.isError, text(spent)).toBe(true);
    await examsDb().prepare("UPDATE exams SET release_policy = 'manual', updated_at = 1 WHERE id = 'exam-r4'").run();
  });

  it("an unresolvable exam target parks cohort-less, not under the caller's default", async () => {
    const ctx = makeCtx(); // default workspace batch-a
    const { approvalId } = await park(ctx, "grade_attempt", {
      examId: "exam-missing", attemptId: "att-missing",
      written: { q1: { score: 1 } },
    });
    const row = await sliceOf(approvalId);
    expect(row.cohort_id).toBeNull();
    expect(row.semester_id).toBeNull();
  });
});

describe("approval summaries are not blind past a cap", () => {
  it("import_grades shows every score/feedback line, not 20 of 25", async () => {
    const ctx = makeCtx();
    const grades = Array.from({ length: 25 }, (_, i) => ({
      attemptId: "att-r4", questionId: `q${i}`, score: i, feedback: `feedback-${i}`,
    }));
    const { parked } = await park(ctx, "import_grades", { grades });
    expect(text(parked)).toContain("feedback-24");
  });

  it("patch_published_content shows every op, not 20 of 25", async () => {
    stored.set("content-files/qbank/live.json", JSON.stringify({ a: 1 }));
    const ctx = makeCtx();
    const ops = Array.from({ length: 25 }, (_, i) => ({ op: "set", pointer: `/field${i}`, value: `value-${i}` }));
    const { parked } = await park(ctx, "patch_published_content", {
      key: "content-files/qbank/live.json", ops, expectedCurrentBody: "whatever",
    });
    expect(text(parked)).toContain("value-24");
  });
});

describe("sync_write cannot fabricate a completed session by coercion spelling", () => {
  const studentCtx = (writes: any[]) => makeCtx({
    scope: "student", role: "student", userId: "student-1", isInstance: false,
    syncRead: async () => ({ docs: { sessions: { records: {}, updatedAt: 1 } }, quota: { usedBytes: 0, limitBytes: 1_000_000 } }),
    syncWrite: async (body: any) => {
      writes.push(body);
      return { response: { sessions: { updatedAt: 2 } }, quota: { usedBytes: 0, limitBytes: 1_000_000 } };
    },
  } as Partial<McpCtx>);

  it("string completedAt/answeredCount refuses and writes nothing", async () => {
    const writes: any[] = [];
    const r = await callRaw(studentCtx(writes), "sync_write", {
      records: { sessions: { "se-x": { packUid: "pk-1", answeredCount: "5", startedAt: 1, completedAt: "1730000000000", updatedAt: 9 } } },
    });
    expect(r.isError, text(r)).toBe(true);
    expect(writes).toEqual([]);
  });

  it("a completedAt claim with no answeredCount refuses", async () => {
    const writes: any[] = [];
    const r = await callRaw(studentCtx(writes), "sync_write", {
      records: { sessions: { "se-y": { packUid: "pk-1", answers: { 0: 1 }, startedAt: 1, completedAt: 1730000000000, updatedAt: 9 } } },
    });
    expect(r.isError, text(r)).toBe(true);
    expect(writes).toEqual([]);
  });

  it("an in-progress session still writes", async () => {
    const writes: any[] = [];
    const r = await callRaw(studentCtx(writes), "sync_write", {
      records: { sessions: { "se-z": { packUid: "pk-1", answeredCount: 2, startedAt: 1, updatedAt: 9 } } },
    });
    expect(r.isError, text(r)).toBeFalsy();
    expect(writes.length).toBe(1);
  });
});
