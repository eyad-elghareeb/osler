/**
 * Security round 2027-01-01, MCP lane round 3 residuals (audit of the
 * round-2 approval fixes):
 *  1. sync_write retarget check was intersection-based: keeping one
 *     genuine pack alias while ADDING another pack's alias fabricated
 *     a completed session for the added pack (question_read reveal).
 *  2. grade_attempt / import_grades parked under the caller's default
 *     workspace slice, not the exam's own cohort — a batch-B grading
 *     act was decidable by batch-A admins. update_exam on a legacy
 *     NULL-cohort exam did the same instead of the default cohort.
 *  3. set_folder_icon writes the INSTANCE config but parked under the
 *     workspace slice, so a batch admin could decide it.
 *  4. create_content_pack publishImmediately named no destination and
 *     bound no semester: the pack lands in the resolved semester,
 *     which could switch between park and spend.
 *  5. Manifest regeneration summaries named only the folder, and the
 *     approval was not bound to the loose-file set: files added after
 *     approval became student-visible on spend, unseen by the human.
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
let manifestCalls: string[] = [];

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
        head: async (k: string) => (stored.has(k) ? { key: k, etag: "e1" } : null),
        delete: async (k: string) => void stored.delete(k),
        list: async ({ prefix }: any) => ({
          objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
          truncated: false,
        }),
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
    publishObject: async (id: string) => ({ hybridKeys: [], moved: false, previousKey: null, publishedKey: `content-files/qbank/${id}.json` }),
    regenerateManifestScope: async (cat: string, folder: string) => {
      manifestCalls.push(`regen:${cat}/${folder}`);
      return { manifest: true, partial: false, listingTruncated: false, staleFolders: [] };
    },
    updateManifestIncremental: async (cat: string) => {
      manifestCalls.push(`smart:${cat}`);
      return { ok: true };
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

beforeAll(async () => {
  for (const t of ["mcp_approvals", "staff_grants", "users", "user_scopes",
    "user_cohorts", "semesters", "cohorts", "content_objects"]) {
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
  await db().prepare("INSERT INTO users (id, username, display_name, role, cohort_id, created_at, updated_at) VALUES ('root','root','Root','admin','batch-a',1,1)").run();
  await db().prepare(`INSERT INTO cohorts (id,label,kind,listed,guest_open,sort_order,created_at,updated_at) VALUES
    ('batch-a','Batch A','batch',1,0,1,1,1),('batch-b','Batch B','batch',1,0,2,1,1),('default','Default','batch',1,0,3,1,1)`).run();
  await db().prepare(`INSERT INTO semesters (id,cohort_id,slug,label,status) VALUES
    ('sem-1','batch-a','sem-1','Sem 1','active'),('sem-2','batch-a','sem-2','Sem 2','active')`).run();

  await db().prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id, semester_id)
    VALUES ('pack-1','content/exam/pack-1','exam','Exam Pack','en','draft','root',1,1,'batch-a','sem-1')`).run();
  await ensureExamSchema({ EXAMS_DB: env.EXAMS_DB } as any);
  for (const t of ["exam_attempts", "exams"]) {
    await examsDb().prepare(`DELETE FROM ${t}`).run().catch(() => undefined);
  }
  const exam = (id: string, title: string, cohort: string | null) =>
    examsDb().prepare(
      `INSERT INTO exams (id, content_id, title, duration_minutes, created_by, created_at, updated_at, cohort_id)
       VALUES (?, 'pack-1', ?, 60, 'root', 1, 1, ?)`,
    ).bind(id, title, cohort).run();
  await exam("exam-b", "Batch B Final", "batch-b");
  await exam("exam-legacy", "Legacy Final", null);
  const attempt = (id: string, examId: string) =>
    examsDb().prepare(
      `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at)
       VALUES (?, ?, 'student-1', 1, 'submitted', 1, 2)`,
    ).bind(id, examId).run();
  await attempt("att-b", "exam-b");
  await attempt("att-legacy", "exam-legacy");
});

describe("sync_write cannot fabricate a completed session by adding an alias", () => {
  it("keeping the genuine packUid while adding another packPath refuses", async () => {
    const writes: any[] = [];
    const completed = { packUid: "pk-afib", packPath: "cardio/afib", answeredCount: 3, startedAt: 1, completedAt: 2, updatedAt: 3 };
    const ctx = makeCtx({
      scope: "student", role: "student", userId: "student-1", isInstance: false,
      syncRead: async () => ({ docs: { sessions: { records: { "se-1": completed }, updatedAt: 1 } }, quota: { usedBytes: 0, limitBytes: 1_000_000 } }),
      syncWrite: async (body: any) => {
        writes.push(body);
        return { response: { sessions: { updatedAt: 2 } }, quota: { usedBytes: 0, limitBytes: 1_000_000 } };
      },
    } as Partial<McpCtx>);
    // The added alias is what question_read reveal matches on: the
    // record now claims a completed attempt at neuro/stroke too.
    const r = await callRaw(ctx, "sync_write", {
      records: { sessions: { "se-1": { ...completed, packPath: "neuro/stroke", updatedAt: 9 } } },
    });
    expect(r.isError, text(r)).toBe(true);
    expect(writes).toEqual([]);
    // Dropping an alias (narrowing) stays free.
    const { packPath: _drop, ...narrowed } = completed;
    const ok = await callRaw(ctx, "sync_write", {
      records: { sessions: { "se-1": { ...narrowed, updatedAt: 10 } } },
    });
    expect(ok.isError, text(ok)).toBeFalsy();
    expect(writes.length).toBe(1);
  });
});

describe("exam grading approvals bind the exam's own slice", () => {
  it("grade_attempt for a batch-B exam parks under batch-b, naming the exam", async () => {
    const ctx = makeCtx(); // default workspace batch-a
    const { parked, approvalId } = await park(ctx, "grade_attempt", {
      examId: "exam-b", attemptId: "att-b",
      written: { q1: { score: 42, feedback: "Missed the murmur" } },
    });
    expect(text(parked)).toContain("Batch B Final");
    expect(text(parked)).toContain("batch-b");
    expect((await sliceOf(approvalId)).cohort_id).toBe("batch-b");
  });

  it("import_grades parks under the attempts' exam cohort; mixed cohorts park cohort-less", async () => {
    const ctx = makeCtx();
    const one = await park(ctx, "import_grades", {
      grades: [{ attemptId: "att-b", questionId: "q7", score: 13, feedback: "No plan" }],
    });
    expect(text(one.parked)).toContain("Batch B Final");
    expect((await sliceOf(one.approvalId)).cohort_id).toBe("batch-b");

    const mixed = await park(ctx, "import_grades", {
      grades: [
        { attemptId: "att-b", questionId: "q7", score: 13 },
        { attemptId: "att-legacy", questionId: "q7", score: 20 },
      ],
    });
    expect((await sliceOf(mixed.approvalId)).cohort_id).toBeNull();
  });

  it("update_exam on a legacy NULL-cohort exam parks under the default cohort", async () => {
    const ctx = makeCtx();
    const { approvalId } = await park(ctx, "update_exam", {
      examId: "exam-legacy", releasePolicy: "immediate",
    });
    expect((await sliceOf(approvalId)).cohort_id).toBe("default");
  });
});

describe("instance acts park cohort-less", () => {
  it("set_folder_icon is not decidable by a batch slice", async () => {
    const ctx = makeCtx();
    stored.set("_osler.config.json", JSON.stringify({ folderIcons: {} }));
    const { approvalId } = await park(ctx, "set_folder_icon", {
      category: "qbank", path: "cardiology", icon: "heart-pulse",
    });
    const row = await sliceOf(approvalId);
    expect(row.cohort_id).toBeNull();
    expect(row.semester_id).toBeNull();
  });
});

describe("create_content_pack binds its resolved destination", () => {
  it("summary names cohort/semester and a semester switch cannot spend it", async () => {
    const ctx = makeCtx({ semesterId: "sem-1" } as Partial<McpCtx>);
    const args = {
      contentType: "quiz", title: "AFib Pack", publishImmediately: true,
      body: JSON.stringify({ title: "AFib Pack", questions: [] }),
    };
    const { parked, approvalId } = await park(ctx, "create_content_pack", args);
    expect(text(parked)).toContain("batch-a");
    expect(text(parked)).toContain("sem-1");
    const row = await sliceOf(approvalId);
    expect(row.cohort_id).toBe("batch-a");
    expect(row.semester_id).toBe("sem-1");
    await approveInDb(db(), approvalId);

    const switched = makeCtx({ semesterId: "sem-2" } as Partial<McpCtx>);
    const spent = await callRaw(switched, "create_content_pack", { ...args, approvalId });
    expect(spent.isError, text(spent)).toBe(true);
    expect(text(spent)).toContain("approval_workspace_mismatch");
    expect((await sliceOf(approvalId)).status).toBe("approved");
  });
});

describe("manifest regeneration approval binds the loose-file set", () => {
  it("summary lists the files; a file added after approval cannot ride the spend", async () => {
    const ctx = makeCtx();
    stored.set("content-files/qbank/cardio/afib.json", "{}");
    stored.set("content-files/qbank/cardio/images/fig.png", "x");
    manifestCalls = [];
    const args = { prefix: "content-files/qbank/cardio/" };
    const { parked, approvalId } = await park(ctx, "regenerate_manifest_folder", args);
    expect(text(parked)).toContain("afib.json");
    await approveInDb(db(), approvalId);

    // A new loose file lands after the human approved the old set.
    stored.set("content-files/qbank/cardio/secret-answers.json", "{}");
    const spent = await callRaw(ctx, "regenerate_manifest_folder", { ...args, approvalId });
    expect(spent.isError, text(spent)).toBe(true);
    expect(manifestCalls).toEqual([]);

    // Re-parking names the new file for a fresh decision.
    const again = await park(ctx, "regenerate_manifest_folder", args);
    expect(text(again.parked)).toContain("secret-answers.json");
    await approveInDb(db(), again.approvalId);
    const done = await callRaw(ctx, "regenerate_manifest_folder", { ...args, approvalId: again.approvalId });
    expect(done.isError, text(done)).toBeFalsy();
    expect(manifestCalls).toEqual(["regen:qbank/cardio"]);
  });
});

describe("whole-batch acts and exam creation bind their real slice", () => {
  it("a manifest rebuild parked in a named semester binds the whole batch", async () => {
    const ctx = makeCtx({ semesterId: "sem-1" } as Partial<McpCtx>);
    (ctx.env as any).WORKSPACE_NAMED = true;
    (ctx.env as any).WORKSPACE_SEMESTER_NAMED = true;
    (ctx.env as any).WORKSPACE_SEMESTER = "sem-1";
    const { approvalId } = await park(ctx, "smart_update_manifest", { category: "qbank", touchedPaths: ["neuro"] });
    const row = await sliceOf(approvalId);
    expect(row.cohort_id).toBe("batch-a");
    expect(row.semester_id).toBeNull();
  });

  it("create_exam binds the pack's semester, not the caller's", async () => {
    const ctx = makeCtx(); // no semester selected
    const { parked, approvalId } = await park(ctx, "create_exam", {
      contentId: "pack-1", title: "Sem Final", durationMinutes: 60,
      attemptsPolicy: "single", releasePolicy: "manual",
    });
    expect(text(parked)).toContain("sem-1");
    const row = await sliceOf(approvalId);
    expect(row.cohort_id).toBe("batch-a");
    expect(row.semester_id).toBe("sem-1");
  });
});
