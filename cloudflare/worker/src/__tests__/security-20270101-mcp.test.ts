/**
 * Security round 2027-01-01, MCP lane:
 *  1. grant_staff mints no global grant (instance_admin or null-cohort)
 *     and revoke_staff_grant revokes no instance-admin grant — both
 *     stay panel-deliberate, like admin promotion in update_user.
 *  2. create_content_pack publishImmediately (and its bulk twin) park
 *     for human approval before anything is created/published.
 *  3. Approval twins park too: exam_action delete/release,
 *     create_exam (starts active + push), import_grades,
 *     set_review_weight, curriculum_write, copy_prefix overwrite,
 *     adopt_folder/backfill_folder. HUMAN_APPROVAL_TOOLS is pinned
 *     against the catalogue, the schemas and the gate call sites
 *     (complement/allowlist), so a new publish/destructive tool
 *     cannot quietly ship ungated.
 *  4. question_read reveal needs a completed, answered, live session
 *     record — a bare fabricated sync record naming the pack is not
 *     a review.
 *  5. set_folder_icon classifies as system (instance config), not
 *     content; revoke_invite fails closed on a lookup error;
 *     list_announcements' pair clause matches pairCovers (a semester
 *     pair does not list batch-wide rows); ops effectivePairs narrows
 *     a whole-batch pair to the named semester.
 * Real D1 (vitest pool) so approval park/consume and the SQL clauses
 * are proven against actual statements.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { ALL_TOOLS, HUMAN_APPROVAL_TOOLS, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { toolPermissionGroup } from "../mcp/token-binding";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";
import { sourceText } from "./source-text";
import rawTools from "../mcp/tools.ts?raw";
import rawAdminTools from "../mcp/admin-tools.ts?raw";
import rawOpsTools from "../mcp/ops-tools.ts?raw";
import rawExamTools from "../mcp/exam-tools.ts?raw";
import rawFolderIconTools from "../mcp/folder-icon-tools.ts?raw";

const db = () => env.DB as any;
const stored = new Map<string, string>();
const published: string[] = [];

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
      published.push(id);
      return { hybridKeys: [], moved: false, previousKey: null, publishedKey: `content-files/qbank/${id}.json` };
    },
    regenerateManifestScope: async () => ({ manifest: true, partial: false, listingTruncated: false }),
    ...overrides,
  } as McpCtx;
}

async function callRaw(ctx: McpCtx, name: string, args: any = {}) {
  const r: any = await handleRpc(ctx, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return r.result ?? { isError: true, content: [{ type: "text", text: String(r.error?.message ?? "refused") }] };
}
const text = (r: any) => String(r.content?.[0]?.text ?? "");

async function parkAndApprove(ctx: McpCtx, name: string, args: any) {
  const parked = await callRaw(ctx, name, args);
  expect(parked.isError, `${name} should park`).toBe(true);
  expect(text(parked)).toContain("HUMAN APPROVAL REQUIRED");
  const approvalId = approvalIdFrom(text(parked))!;
  expect(approvalId).toBeTruthy();
  await approveInDb(db(), approvalId);
  return { parked, approvalId };
}

beforeAll(async () => {
  for (const t of ["mcp_approvals", "announcements", "staff_grants", "users", "user_scopes",
    "user_cohorts", "semesters", "cohorts", "invites", "content_objects"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, semester_id TEXT, created_at INTEGER, updated_at INTEGER)").run();
  await db().prepare(`CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT,
    role TEXT, granted_by TEXT, granted_at INTEGER, note TEXT, revoked_at INTEGER, revoked_by TEXT)`).run();
  await db().prepare("CREATE TABLE user_scopes (user_id TEXT, scope TEXT, granted_at INTEGER, granted_by TEXT)").run();
  await db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, semester_id TEXT, left_at INTEGER)").run();
  await db().prepare("CREATE TABLE cohorts (id TEXT PRIMARY KEY, label TEXT, kind TEXT, parent_id TEXT, listed INTEGER, guest_open INTEGER, starts_on TEXT, ends_on TEXT, sort_order INTEGER, status TEXT DEFAULT 'active', created_at INTEGER, updated_at INTEGER, created_by TEXT)").run();
  await db().prepare("CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT, slug TEXT, label TEXT, status TEXT DEFAULT 'active', listed INTEGER DEFAULT 1, guest_open INTEGER DEFAULT 0, starts_on TEXT, ends_on TEXT, sort_order INTEGER DEFAULT 0)").run();
  await db().prepare(`CREATE TABLE invites (id TEXT PRIMARY KEY, code_hash TEXT, code_hint TEXT, cohort_id TEXT, semester_id TEXT,
    note TEXT, max_uses INTEGER, uses INTEGER, expires_at INTEGER, revoked_at INTEGER, created_by TEXT, created_at INTEGER)`).run();
  await db().prepare(`CREATE TABLE announcements (id TEXT PRIMARY KEY, cohort_id TEXT, semester_id TEXT, title TEXT, body_md TEXT,
    level TEXT, status TEXT, pinned INTEGER, publish_at INTEGER, expires_at INTEGER, created_by TEXT, created_at INTEGER, updated_at INTEGER)`).run();
  await db().prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT, content_type TEXT, title TEXT,
    language TEXT, status TEXT, target_path TEXT, created_by TEXT, created_at INTEGER, updated_at INTEGER,
    cohort_id TEXT, semester_id TEXT, published_r2_key TEXT)`).run();

  await db().prepare(`INSERT INTO users (id, username, display_name, role, cohort_id, created_at, updated_at) VALUES
    ('root','root','Root','admin','batch-a',1,1),
    ('victim','victim','Victim','student','batch-a',1,1),
    ('sem-admin','sem-admin','Sem Admin','student','batch-a',1,1)`).run();
  await db().prepare(`INSERT INTO staff_grants (id, user_id, cohort_id, semester_id, role, granted_by, granted_at) VALUES
    ('g-instance','victim',NULL,NULL,'instance_admin','root',1),
    ('g-sem','sem-admin','batch-a','batch-a-s1','batch_admin','root',1)`).run();
  await db().prepare("INSERT INTO cohorts (id,label,kind,listed,guest_open,sort_order,created_at,updated_at) VALUES ('batch-a','Batch A','batch',1,0,1,1,1)").run();
  await db().prepare("INSERT INTO semesters (id,cohort_id,slug,label) VALUES ('batch-a-s1','batch-a','s1','S1'),('batch-a-s2','batch-a','s2','S2')").run();
  await db().prepare(`INSERT INTO invites (id, cohort_id, semester_id, max_uses, uses, created_at) VALUES
    ('inv-a','batch-a',NULL,1,0,1),('inv-b','batch-b',NULL,1,0,1)`).run();
  await db().prepare(`INSERT INTO announcements (id, cohort_id, semester_id, title, body_md, level, status, pinned, created_at, updated_at) VALUES
    ('ann-wide','batch-a',NULL,'Batch-wide','b','info','published',0,1,1),
    ('ann-s1','batch-a','batch-a-s1','S1 only','b','info','published',0,2,2),
    ('ann-s2','batch-a','batch-a-s2','S2 only','b','info','published',0,3,3)`).run();
});

describe("approval allowlist (complement)", () => {
  it("registry == tools carrying approvalId == gate call sites", () => {
    const byName = new Map(ALL_TOOLS.map((t) => [t.name, t]));
    for (const name of HUMAN_APPROVAL_TOOLS) {
      expect(byName.has(name), `${name} is a real tool`).toBe(true);
      expect(byName.get(name)!.inputSchema.properties.approvalId, `${name} schema carries approvalId`).toBeTruthy();
    }
    const withApprovalId = ALL_TOOLS
      .filter((t) => t.inputSchema.properties.approvalId)
      .map((t) => t.name)
      .sort();
    expect(withApprovalId).toEqual([...HUMAN_APPROVAL_TOOLS].sort());

    const sources = [rawTools, rawAdminTools, rawOpsTools, rawExamTools, rawFolderIconTools].map(sourceText).join("\n");
    const gated = new Set<string>();
    for (const m of sources.matchAll(/require(?:HumanApproval|Confirmation|BatchConfirmation|ExamApproval)\(\s*ctx,\s*"([a-z_]+)"/g)) {
      gated.add(m[1]);
    }
    expect([...gated].sort()).toEqual([...HUMAN_APPROVAL_TOOLS].sort());
  });
});

describe("grant_staff / revoke_staff_grant global grants", () => {
  it("refuses instance_admin and null-cohort grants even for an instance admin", async () => {
    const ctx = makeCtx();
    for (const args of [
      { userId: "victim", role: "instance_admin" },
      { userId: "victim", role: "instance_admin", cohortId: null },
      { userId: "victim", role: "content_admin", cohortId: null },
      { userId: "victim", role: "content_admin" },
    ]) {
      const r = await callRaw(ctx, "grant_staff", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(text(r)).toMatch(/panel|cohort/i);
    }
    const rows = await db().prepare(
      "SELECT COUNT(*) AS n FROM staff_grants WHERE user_id = 'victim' AND cohort_id IS NULL AND id != 'g-instance'",
    ).first();
    expect(Number(rows.n)).toBe(0);
  });

  it("still grants cohort-bound staff", async () => {
    const ctx = makeCtx();
    const r = await callRaw(ctx, "grant_staff", { userId: "victim", role: "content_admin", cohortId: "batch-a" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.cohortId).toBe("batch-a");
  });

  it("refuses revoking an instance-admin grant (own or another's)", async () => {
    const ctx = makeCtx();
    const r = await callRaw(ctx, "revoke_staff_grant", { id: "g-instance" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("panel");
    const row = await db().prepare("SELECT revoked_at FROM staff_grants WHERE id = 'g-instance'").first();
    expect(row.revoked_at).toBeNull();
  });
});

describe("create_content_pack publishImmediately approval", () => {
  const pack = {
    contentType: "quiz", title: "Cardio pack",
    body: JSON.stringify({ title: "Cardio pack", questions: [] }),
  };

  it("draft creation stays free; publishImmediately parks and creates nothing", async () => {
    const ctx = makeCtx();
    const draft = await callRaw(ctx, "create_content_pack", pack);
    expect(draft.isError).toBeFalsy();
    expect(draft.structuredContent.status).toBe("draft");

    const before = await db().prepare("SELECT COUNT(*) AS n FROM content_objects").first();
    const { approvalId } = await parkAndApprove(ctx, "create_content_pack", { ...pack, title: "Publish me", publishImmediately: true });
    const mid = await db().prepare("SELECT COUNT(*) AS n FROM content_objects").first();
    expect(Number(mid.n)).toBe(Number(before.n));

    const done = await callRaw(ctx, "create_content_pack", { ...pack, title: "Publish me", publishImmediately: true, approvalId });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent.status).toBe("published");
    expect(published).toContain(done.structuredContent.id);
  });

  it("bulk twin parks the whole call when any pack publishes", async () => {
    const ctx = makeCtx();
    const args = { packs: [pack, { ...pack, title: "Bulk publish", publishImmediately: true }] };
    const before = await db().prepare("SELECT COUNT(*) AS n FROM content_objects").first();
    const { approvalId } = await parkAndApprove(ctx, "bulk_create_content_packs", args);
    const mid = await db().prepare("SELECT COUNT(*) AS n FROM content_objects").first();
    expect(Number(mid.n)).toBe(Number(before.n));
    const done = await callRaw(ctx, "bulk_create_content_packs", { ...args, approvalId });
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent.succeeded).toBe(2);
  });
});

describe("approval twins park", () => {
  it("create_exam, exam_action delete/release/close and import_grades park", async () => {
    const ctx = makeCtx();
    await parkAndApprove(ctx, "create_exam", {
      contentId: "pack-1", durationMinutes: 60, attemptsPolicy: "single", releasePolicy: "manual",
    });
    await parkAndApprove(ctx, "exam_action", { examId: "exam-1", action: "delete" });
    await parkAndApprove(ctx, "exam_action", { examId: "exam-1", action: "release" });
    await parkAndApprove(ctx, "import_grades", { grades: [{ attemptId: "a1", questionId: "q1", score: 80 }] });
    await parkAndApprove(ctx, "import_grades", { csv: "attemptId,questionId,score\na1,q1,80" });
    // close stops every new attempt with no reopen action: it parks
    // too (round 2); convert (a draft clone) stays free.
    await parkAndApprove(ctx, "exam_action", { examId: "exam-1", action: "close" });
    const convert = await callRaw(ctx, "exam_action", { examId: "exam-missing", action: "convert" });
    expect(text(convert)).not.toContain("HUMAN APPROVAL REQUIRED");
  });

  it("set_review_weight parks, then lands after approval", async () => {
    const ctx = makeCtx();
    const key = "content-files/qbank/cardio/questions.json";
    stored.set(key, JSON.stringify({ type: "quiz", questions: [] }));
    const read = await callRaw(ctx, "read_content_file", { key });
    const sha = read.structuredContent.bodySha1 as string;
    const args = { key, weight: 50, expectedCurrentBody: sha, silent: true };
    const { approvalId } = await parkAndApprove(ctx, "set_review_weight", args);
    expect(JSON.parse(stored.get(key)!).reviewWeight).toBeUndefined();
    const done = await callRaw(ctx, "set_review_weight", { ...args, approvalId });
    expect(done.isError).toBeFalsy();
    expect(JSON.parse(stored.get(key)!).reviewWeight).toBe(50);
  });

  it("curriculum_write parks, then lands after approval", async () => {
    const ctx = makeCtx();
    const args = { tree: [{ id: "f1", type: "folder", name: "Cardio", children: [] }] };
    const { approvalId } = await parkAndApprove(ctx, "curriculum_write", args);
    expect(stored.has("_osler.curriculum.json")).toBe(false);
    const done = await callRaw(ctx, "curriculum_write", { ...args, approvalId });
    expect(done.isError).toBeFalsy();
    expect(stored.has("_osler.curriculum.json")).toBe(true);
  });

  it("copy_prefix parks only on overwrite; adopt/backfill park", async () => {
    const ctx = makeCtx();
    stored.set("content-files/qbank/src/a.json", "{}");
    stored.set("content-files/qbank/dst/a.json", "{\"old\":true}");
    const plain = await callRaw(ctx, "copy_prefix", { from: "content-files/qbank/src/", to: "content-files/qbank/dst/" });
    expect(plain.isError).toBeFalsy();
    expect(plain.structuredContent.skippedExisting).toBe(1);
    expect(stored.get("content-files/qbank/dst/a.json")).toContain("old");

    const args = { from: "content-files/qbank/src/", to: "content-files/qbank/dst/", overwrite: true };
    const { approvalId } = await parkAndApprove(ctx, "copy_prefix", args);
    expect(stored.get("content-files/qbank/dst/a.json")).toContain("old");
    const done = await callRaw(ctx, "copy_prefix", { ...args, approvalId });
    expect(done.isError).toBeFalsy();
    expect(stored.get("content-files/qbank/dst/a.json")).toBe("{}");

    await parkAndApprove(ctx, "adopt_folder", { prefix: "content-files/qbank/src/" });
    await parkAndApprove(ctx, "backfill_folder", { prefix: "content-files/qbank/src/" });
  });
});

describe("question_read reveal session shape", () => {
  const packJson = JSON.stringify({
    questions: [{ id: "q1", question: "Stem?", options: ["A", "B"], correct: 0, explanation: "Because A." }],
  });
  function studentCtx(session: any) {
    stored.set("content-manifests/qbank/manifest.json", JSON.stringify({
      items: [{ title: "AFib", uid: "pk-afib", type: "quiz", path: "cardiology/afib/", files: ["pack.json"], items: [] }],
    }));
    stored.set("content-files/qbank/cardiology/afib/pack.json", packJson);
    return makeCtx({
      scope: "student", role: "student", userId: "student-1", isInstance: false,
      syncRead: async () => ({
        docs: { sessions: { records: session ? { "se-1": session } : {}, updatedAt: 1 } },
        quota: { usedBytes: 0, limitBytes: 1 },
      }),
    } as Partial<McpCtx>);
  }
  const reveal = (ctx: McpCtx) => callRaw(ctx, "question_read", { category: "qbank", packPath: "cardiology/afib", reveal: true });

  it("a bare fabricated record, in-progress, zero-answer and deleted sessions do not reveal", async () => {
    for (const session of [
      { packUid: "pk-afib" },
      { packUid: "pk-afib", answeredCount: 3, startedAt: 1 },
      { packUid: "pk-afib", answeredCount: 0, startedAt: 1, completedAt: 2 },
      { packUid: "pk-afib", answeredCount: 3, startedAt: 1, completedAt: 2, deletedAt: 3 },
    ]) {
      const r = await reveal(studentCtx(session));
      expect(r.isError, JSON.stringify(session)).toBeFalsy();
      expect(JSON.stringify(r.structuredContent)).not.toContain("Because A");
      expect(JSON.stringify(r.structuredContent)).toContain("stay hidden");
    }
  });

  it("a completed answered session reveals", async () => {
    const r = await reveal(studentCtx(
      { packUid: "pk-afib", answeredCount: 3, startedAt: 1, completedAt: 2 },
    ));
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.structuredContent)).toContain("Because A");
  });
});

describe("classification, invite fail-closed, announcement pairs", () => {
  it("set_folder_icon is a system tool, not content", () => {
    expect(toolPermissionGroup("set_folder_icon")).toBe("system");
  });

  it("revoke_invite refuses another batch's invite and fails closed on lookup error", async () => {
    const batchAdmin = makeCtx({
      scope: "content_admin", role: "student", userId: "sem-admin", isInstance: false,
      actorBatches: ["batch-a"], publishBatches: ["batch-a"],
      publishPairs: [{ cohortId: "batch-a", semesterId: null }],
      authorPairs: [{ cohortId: "batch-a", semesterId: null }],
    });
    // sem-admin's real grant is semester-bound; give the actor a
    // whole-batch grant row so requireBatchAdmin admits them, then
    // the cross-batch invite must still refuse.
    await db().prepare(
      "INSERT INTO staff_grants (id, user_id, cohort_id, semester_id, role, granted_by, granted_at) VALUES ('g-batch','sem-admin','batch-a',NULL,'batch_admin','root',1)",
    ).run();
    const cross = await callRaw(batchAdmin, "revoke_invite", { id: "inv-b" });
    expect(cross.isError).toBe(true);
    let row = await db().prepare("SELECT revoked_at FROM invites WHERE id = 'inv-b'").first();
    expect(row.revoked_at).toBeNull();

    // Lookup error (table gone) must refuse, never fall through to
    // the unconditional UPDATE.
    await db().prepare("ALTER TABLE invites RENAME TO invites_gone").run();
    try {
      const broken = await callRaw(makeCtx(), "revoke_invite", { id: "inv-a" });
      expect(broken.isError).toBe(true);
    } finally {
      await db().prepare("ALTER TABLE invites_gone RENAME TO invites").run();
    }
    row = await db().prepare("SELECT revoked_at FROM invites WHERE id = 'inv-a'").first();
    expect(row.revoked_at).toBeNull();
    await db().prepare("DELETE FROM staff_grants WHERE id = 'g-batch'").run();
  });

  it("a semester pair lists only its semester's announcements, even in a named semester workspace", async () => {
    // Semester-bound batch_admin (grant row g-sem): list must align
    // with pairCovers — no batch-wide, no sibling-semester rows.
    const semAdmin = makeCtx({
      scope: "content_admin", role: "student", userId: "sem-admin", isInstance: false,
      actorBatches: ["batch-a"], publishBatches: [],
      publishPairs: [{ cohortId: "batch-a", semesterId: "batch-a-s1" }],
      authorPairs: [{ cohortId: "batch-a", semesterId: "batch-a-s1" }],
    });
    const list = await callRaw(semAdmin, "list_announcements", {});
    expect(list.structuredContent.announcements.map((a: any) => a.id)).toEqual(["ann-s1"]);

    // Whole-batch admin inside the named S1 workspace: effectivePairs
    // narrows the whole-batch pair to S1 instead of keeping it.
    const inSemester = makeCtx();
    (inSemester.env as any).WORKSPACE_NAMED = true;
    (inSemester.env as any).WORKSPACE_EXPLICIT = true;
    (inSemester.env as any).WORKSPACE_SEMESTER_NAMED = true;
    (inSemester.env as any).WORKSPACE_SEMESTER = "batch-a-s1";
    inSemester.semesterId = "batch-a-s1";
    const narrowed = await callRaw(inSemester, "list_announcements", {});
    expect(narrowed.structuredContent.announcements.map((a: any) => a.id)).toEqual(["ann-s1"]);
  });
});
