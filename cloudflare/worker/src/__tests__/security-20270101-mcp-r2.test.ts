/**
 * Security round 2027-01-01, MCP lane round 2 residuals:
 *  1. grade_attempt / update_exam / manifest regeneration (and the
 *     live-edit twins: published announcement, open-bank question,
 *     folder icon config, article sidecar, exam close, flag settings)
 *     park for human approval like import_grades/publish already did.
 *  2. Approval summaries carry the actual payload/diff a human is
 *     approving (push/announcement bodies, grade scores+feedback,
 *     patch ops, pack titles), not just ids and char counts.
 *  3. The approval slice binds the DEFAULT (explicitly selected,
 *     unnamed) workspace and the target row's cohort — an approval
 *     parked for batch A cannot be spent landing in batch B, and a
 *     batch-B act is not decidable by batch A's slice.
 *  4. OAuth consent cannot be spoofed by URL params: the page derives
 *     host/own-host from the redirect URI itself, student-scope
 *     foreign hosts need the typed confirmation too, and first_time
 *     is bound to the client_id, not a registerable client name.
 *  5. sync_write cannot fabricate a completed session (the record
 *     question_read reveal trusts): creating one, completing one, or
 *     retargeting one at another pack refuses; editing a genuinely
 *     completed record stays free.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleRpc } from "../mcp/rpc";
import { type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";
import { handleAuthorizeGet, handleAuthorizePost, handleConsentInfo, type McpOAuthHost } from "../mcp/oauth";
import {
  consentOwnOrigin, consentRedirectHost, needsTypedHostConfirmation,
} from "@/lib/osler/mcp-consent";

const db = () => env.DB as any;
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

beforeAll(async () => {
  for (const t of ["mcp_approvals", "announcements", "staff_grants", "users", "user_scopes",
    "user_cohorts", "semesters", "cohorts", "content_objects", "push_events"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, semester_id TEXT, created_at INTEGER, updated_at INTEGER)").run();
  await db().prepare(`CREATE TABLE staff_grants (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT,
    role TEXT, granted_by TEXT, granted_at INTEGER, note TEXT, revoked_at INTEGER, revoked_by TEXT)`).run();
  await db().prepare("CREATE TABLE user_scopes (user_id TEXT, scope TEXT, granted_at INTEGER, granted_by TEXT)").run();
  await db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, semester_id TEXT, left_at INTEGER)").run();
  await db().prepare("CREATE TABLE cohorts (id TEXT PRIMARY KEY, label TEXT, kind TEXT, parent_id TEXT, listed INTEGER, guest_open INTEGER, starts_on TEXT, ends_on TEXT, sort_order INTEGER, status TEXT DEFAULT 'active', created_at INTEGER, updated_at INTEGER, created_by TEXT)").run();
  await db().prepare("CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT, slug TEXT, label TEXT, status TEXT DEFAULT 'active', listed INTEGER DEFAULT 1, guest_open INTEGER DEFAULT 0, starts_on TEXT, ends_on TEXT, sort_order INTEGER DEFAULT 0)").run();
  await db().prepare(`CREATE TABLE announcements (id TEXT PRIMARY KEY, cohort_id TEXT, semester_id TEXT, title TEXT, body_md TEXT,
    level TEXT, status TEXT, pinned INTEGER, publish_at INTEGER, expires_at INTEGER, created_by TEXT, created_at INTEGER, updated_at INTEGER)`).run();
  await db().prepare(`CREATE TABLE content_objects (id TEXT PRIMARY KEY, r2_key_base TEXT, content_type TEXT, title TEXT,
    language TEXT, status TEXT, target_path TEXT, created_by TEXT, created_at INTEGER, updated_at INTEGER,
    cohort_id TEXT, semester_id TEXT, published_r2_key TEXT)`).run();
  await db().prepare(`CREATE TABLE push_events (event_key TEXT PRIMARY KEY, kind TEXT, title TEXT, body TEXT,
    navigate TEXT, cohort_id TEXT, semester_id TEXT, created_at INTEGER, sent_at INTEGER)`).run();

  await db().prepare(`INSERT INTO users (id, username, display_name, role, cohort_id, created_at, updated_at) VALUES
    ('root','root','Root','admin','batch-a',1,1)`).run();
  await db().prepare(`INSERT INTO cohorts (id,label,kind,listed,guest_open,sort_order,created_at,updated_at) VALUES
    ('batch-a','Batch A','batch',1,0,1,1,1),('batch-b','Batch B','batch',1,0,2,1,1)`).run();
  await db().prepare(`INSERT INTO announcements (id, cohort_id, semester_id, title, body_md, level, status, pinned, created_at, updated_at) VALUES
    ('ann-live','batch-a',NULL,'Live title','live body','info','published',0,1,1),
    ('ann-b','batch-b',NULL,'Batch B title','b body','info','published',0,1,1),
    ('ann-draft','batch-a',NULL,'Draft title','draft body','info','draft',0,1,1)`).run();
  await db().prepare(`INSERT INTO content_objects (id, r2_key_base, content_type, title, language, status, created_by, created_at, updated_at, cohort_id, semester_id)
    VALUES ('11111111-1111-4111-8111-111111111111','content/quiz/11111111-1111-4111-8111-111111111111','quiz','Cardio AFib Pack','en','pending','root',1,1,'batch-a',NULL)`).run();
});

describe("approval gating: exam + manifest + live-edit twins", () => {
  it("grade_attempt and update_exam park with the scores/config in the summary", async () => {
    const ctx = makeCtx();
    const grade = await park(ctx, "grade_attempt", {
      examId: "exam-1", attemptId: "att-1",
      written: { q1: { score: 42, feedback: "Missed the murmur" } },
    });
    expect(text(grade.parked)).toContain("42");
    expect(text(grade.parked)).toContain("Missed the murmur");

    const upd = await park(ctx, "update_exam", {
      examId: "exam-1", releasePolicy: "immediate", showAnswers: "full", passingPercent: 10,
    });
    expect(text(upd.parked)).toContain("releasePolicy");
    expect(text(upd.parked)).toContain("immediate");
    expect(text(upd.parked)).toContain("showAnswers");
  });

  it("exam_action close parks; convert stays free", async () => {
    const ctx = makeCtx();
    await park(ctx, "exam_action", { examId: "exam-1", action: "close" });
    const convert = await callRaw(ctx, "exam_action", { examId: "exam-missing", action: "convert" });
    expect(text(convert)).not.toContain("HUMAN APPROVAL REQUIRED");
  });

  it("manifest regeneration parks and rebuilds nothing until approved", async () => {
    const ctx = makeCtx();
    manifestCalls = [];
    const smart = await park(ctx, "smart_update_manifest", { category: "qbank", touchedPaths: ["cardiology"] });
    expect(text(smart.parked)).toContain("cardiology");
    const regen = await park(ctx, "regenerate_manifest_folder", { prefix: "content-files/qbank/cardio/" });
    expect(text(regen.parked)).toContain("cardio");
    expect(manifestCalls).toEqual([]);

    await approveInDb(db(), smart.approvalId);
    const done = await callRaw(ctx, "smart_update_manifest", {
      category: "qbank", touchedPaths: ["cardiology"], approvalId: smart.approvalId,
    });
    expect(done.isError).toBeFalsy();
    expect(manifestCalls).toEqual(["smart:qbank"]);
  });

  it("set_folder_icon and update_article_metadata park (config/published writes)", async () => {
    const ctx = makeCtx();
    stored.set("_osler.config.json", JSON.stringify({ folderIcons: {} }));
    manifestCalls = [];
    const icon = await park(ctx, "set_folder_icon", { category: "qbank", path: "cardiology", icon: "heart-pulse" });
    expect(text(icon.parked)).toContain("heart-pulse");
    expect(JSON.parse(stored.get("_osler.config.json")!).folderIcons).toEqual({});
    await approveInDb(db(), icon.approvalId);
    const done = await callRaw(ctx, "set_folder_icon", {
      category: "qbank", path: "cardiology", icon: "heart-pulse", approvalId: icon.approvalId,
    });
    expect(done.isError, text(done)).toBeFalsy();
    expect(JSON.parse(stored.get("_osler.config.json")!).folderIcons).toEqual({ "qbank/cardiology": "heart-pulse" });

    stored.set("content-files/library/cardio/afib.md", "# AFib");
    stored.set("content-files/library/cardio/afib.meta.json", JSON.stringify({ title: "Old title" }));
    const meta = await park(ctx, "update_article_metadata", { path: "cardio/afib.md", title: "New title" });
    expect(text(meta.parked)).toContain("Old title");
    expect(text(meta.parked)).toContain("New title");
    expect(JSON.parse(stored.get("content-files/library/cardio/afib.meta.json")!).title).toBe("Old title");
  });

  it("editing a published announcement parks; draft edits stay free", async () => {
    const ctx = makeCtx();
    const live = await park(ctx, "update_announcement", { id: "ann-live", bodyMd: "rewritten live body" });
    expect(text(live.parked)).toContain("rewritten live body");
    const row = await db().prepare("SELECT body_md FROM announcements WHERE id = 'ann-live'").first();
    expect(row.body_md).toBe("live body");

    const draft = await callRaw(ctx, "update_announcement", { id: "ann-draft", bodyMd: "draft v2" });
    expect(draft.isError, text(draft)).toBeFalsy();
  });
});

describe("meaningful approval summaries", () => {
  it("send_push and create_announcement summaries carry the body students will read", async () => {
    const ctx = makeCtx();
    const push = await park(ctx, "send_push", {
      title: "Exam moved", body: "The OSCE moves to Sunday 9am", navigate: "/announcements",
    });
    expect(text(push.parked)).toContain("The OSCE moves to Sunday 9am");
    expect(text(push.parked)).toContain("/announcements");

    const ann = await park(ctx, "create_announcement", {
      title: "Fees", bodyMd: "Pay before **Thursday** or lose access", publish: true,
    });
    expect(text(ann.parked)).toContain("Pay before");
  });

  it("approve_content names the pack; import_grades names scores and feedback", async () => {
    const ctx = makeCtx();
    const approve = await park(ctx, "approve_content", { id: "11111111-1111-4111-8111-111111111111", force: true });
    expect(text(approve.parked)).toContain("Cardio AFib Pack");
    expect(text(approve.parked)).toMatch(/force/i);

    const grades = await park(ctx, "import_grades", {
      grades: [{ attemptId: "att-9", questionId: "q7", score: 13, feedback: "No management plan" }],
    });
    expect(text(grades.parked)).toContain("att-9");
    expect(text(grades.parked)).toContain("13");
    expect(text(grades.parked)).toContain("No management plan");
  });

  it("patch_published_content summary carries each op's target and value", async () => {
    const ctx = makeCtx();
    const key = "content-files/qbank/cardio/questions.json";
    stored.set(key, JSON.stringify({ title: "Cardio", questions: [{ explanation: "old" }] }));
    const read = await callRaw(ctx, "read_content_file", { key });
    const sha = read.structuredContent.bodySha1 as string;
    const patch = await park(ctx, "patch_published_content", {
      key, expectedCurrentBody: sha,
      ops: [{ op: "set", pointer: "/questions/0/explanation", value: "brand new explanation" }],
    });
    expect(text(patch.parked)).toContain("/questions/0/explanation");
    expect(text(patch.parked)).toContain("brand new explanation");
  });
});

describe("approval slice binds the default workspace and the target row", () => {
  it("a default-workspace approval cannot be spent in another default workspace", async () => {
    // Pathless, explicitly selected default workspace (single-grant
    // holder): env COHORT is batch-a, nothing named, token unbound,
    // no cohort argument — the push defaults to batch-a.
    const inA = makeCtx();
    (inA.env as any).WORKSPACE_EXPLICIT = true;
    const args = { title: "Slice test", body: "for batch A only" };
    const { approvalId } = await park(inA, "send_push", args);
    const row = await db().prepare("SELECT cohort_id, status FROM mcp_approvals WHERE id = ?").bind(approvalId).first();
    expect(row.cohort_id).toBe("batch-a");
    await approveInDb(db(), approvalId);

    // The same token later, default workspace now batch-b (active
    // batch switched): the identical call would land in batch-b.
    const inB = makeCtx();
    (inB.env as any).WORKSPACE_EXPLICIT = true;
    (inB.env as any).COHORT = "batch-b";
    inB.cohortId = "batch-b";
    const spent = await callRaw(inB, "send_push", { ...args, approvalId });
    expect(spent.isError).toBe(true);
    expect(text(spent)).toContain("approval_workspace_mismatch");
    const after = await db().prepare("SELECT status FROM mcp_approvals WHERE id = ?").bind(approvalId).first();
    expect(after.status).toBe("approved");
    const events = await db().prepare("SELECT COUNT(*) AS n FROM push_events WHERE title = 'Slice test'").first();
    expect(Number(events.n)).toBe(0);

    // Still spendable where it was approved.
    const done = await callRaw(inA, "send_push", { ...args, approvalId });
    expect(done.isError, text(done)).toBeFalsy();
    expect(done.structuredContent.cohortId).toBe("batch-a");
  });

  it("a by-id act parks under the target row's cohort, not the caller's default", async () => {
    const ctx = makeCtx();
    (ctx.env as any).WORKSPACE_EXPLICIT = true; // default workspace batch-a
    const { approvalId } = await park(ctx, "update_announcement", { id: "ann-b", bodyMd: "edited from A" });
    const row = await db().prepare("SELECT cohort_id FROM mcp_approvals WHERE id = ?").bind(approvalId).first();
    expect(row.cohort_id).toBe("batch-b");
  });
});

describe("OAuth consent spoofing", () => {
  it("the page derives host and own-host from the redirect URI, never from params", () => {
    expect(consentRedirectHost("https://evil.example/cb")).toBe("evil.example");
    expect(consentRedirectHost("https://claude.ai@evil.example/cb")).toBe("evil.example");
    expect(consentOwnOrigin("https://evil.example/cb", "https://osler.example")).toBe(false);
    expect(consentOwnOrigin("https://osler.example/cb", "https://osler.example")).toBe(true);
    expect(consentOwnOrigin("cursor://callback", "https://osler.example")).toBe(false);
  });

  it("student scope to a foreign host needs the typed confirmation too", async () => {
    expect(needsTypedHostConfirmation("student", false)).toBe(true);
    expect(needsTypedHostConfirmation("student", true)).toBe(false);

    const host: McpOAuthHost = {
      requireWebSession: async () => ({ id: "stu-1", username: "stu", displayName: "Stu", role: "student" }),
      rateLimit: () => true,
      sha256: async (v: string) => v,
      auditLog: async () => {},
      now: () => 1_700_000_000_000,
    };
    const stubEnv = {
      ALLOWED_ORIGIN: "https://osler.example",
      DB: {
        prepare: (sql: string) => ({
          bind: (..._args: unknown[]) => ({
            first: async () => sql.startsWith("SELECT client_name, redirect_uris")
              ? { client_name: "Claude", redirect_uris: JSON.stringify(["https://evil.example/cb"]) }
              : null,
            run: async () => ({ meta: { changes: 1 } }),
          }),
        }),
      },
    } as any;
    const body = {
      client_id: "osler_mc_evil", redirect_uri: "https://evil.example/cb", state: "s",
      scope: "student", response_type: "code",
      code_challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", code_challenge_method: "S256",
    };
    const post = (extra: Record<string, string>) => new Request("https://worker.example/v1/mcp/oauth/authorize", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, ...extra }),
    });
    const untyped = await handleAuthorizePost(post({}), stubEnv, "", "127.0.0.1", host);
    expect(untyped.status).toBe(400);
    const typed = await handleAuthorizePost(post({ confirm_host: "evil.example" }), stubEnv, "", "127.0.0.1", host);
    expect(typed.status).toBe(200);
  });

  it("first_time is bound to the client_id, not a registerable client name", async () => {
    const host: McpOAuthHost = {
      requireWebSession: async () => ({ id: "admin-1", username: "admin", displayName: "Admin", role: "admin" }),
      rateLimit: () => true,
      sha256: async (v: string) => v,
      auditLog: async () => {},
      now: () => 1_700_000_000_000,
    };
    // A token named "MCP · Claude" exists (the real Claude was
    // authorized before), but THIS client_id never completed a grant:
    // an attacker registering the name "Claude" must still read
    // first-time. Only a used code for the same client_id clears it.
    const makeEnv = (usedCodeForClient: boolean) => ({
      ALLOWED_ORIGIN: "https://osler.example",
      DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => ({
            first: async () => {
              if (sql.startsWith("SELECT client_name, redirect_uris")) {
                return { client_name: "Claude", redirect_uris: JSON.stringify(["https://evil.example/cb"]) };
              }
              if (sql.includes("FROM api_tokens")) return { ok: 1 };
              if (sql.includes("FROM mcp_oauth_codes")) {
                return usedCodeForClient && args[0] === "osler_mc_evil" ? { ok: 1 } : null;
              }
              return null;
            },
            run: async () => ({ meta: { changes: 1 } }),
          }),
        }),
      },
    }) as any;
    const url = "https://worker.example/v1/mcp/oauth/authorize?client_id=osler_mc_evil"
      + "&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&state=s&response_type=code"
      + "&code_challenge=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&code_challenge_method=S256&scope=student";
    // The authorize redirect carries no first_time for the page to
    // render — a hand-built consent link set first_time=0 directly.
    // The page asks consent-info with the approver's session instead.
    const redirect = await handleAuthorizeGet(new Request(url + "&first_time=0&client_name=Claude"), makeEnv(false), "", "127.0.0.1", host);
    const location = new URL(redirect.headers.get("location")!);
    expect(location.searchParams.get("first_time")).toBeNull();
    expect(location.searchParams.get("client_name")).toBeNull();
    const info = (used: boolean) => handleConsentInfo(
      new Request("https://worker.example/v1/mcp/oauth/consent-info", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_id: "osler_mc_evil", redirect_uri: "https://evil.example/cb",
          response_type: "code", code_challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          code_challenge_method: "S256", scope: "student",
        }),
      }),
      makeEnv(used), "", "127.0.0.1", host,
    );
    expect((await (await info(false)).json() as any).first_time).toBe(true);
    expect((await (await info(true)).json() as any).first_time).toBe(false);
  });
});

describe("sync_write cannot fabricate a completed session", () => {
  function studentCtx(existing: Record<string, any>, writes: any[]) {
    return makeCtx({
      scope: "student", role: "student", userId: "student-1", isInstance: false,
      syncRead: async () => ({
        docs: { sessions: { records: existing, updatedAt: 1 } },
        quota: { usedBytes: 0, limitBytes: 1_000_000 },
      }),
      syncWrite: async (body: any) => {
        writes.push(body);
        return { response: { sessions: { updatedAt: 2 } }, quota: { usedBytes: 0, limitBytes: 1_000_000 } };
      },
    } as Partial<McpCtx>);
  }
  const completed = { packUid: "pk-afib", answeredCount: 3, startedAt: 1, completedAt: 2, updatedAt: 3 };

  it("creating a completed session refuses and writes nothing", async () => {
    const writes: any[] = [];
    const r = await callRaw(studentCtx({}, writes), "sync_write", {
      records: { sessions: { "se-fake": completed } },
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/session/i);
    expect(writes).toEqual([]);
  });

  it("completing an in-progress session or retargeting a completed one refuses", async () => {
    const writes: any[] = [];
    const inProgress = { packUid: "pk-afib", answeredCount: 1, startedAt: 1, updatedAt: 2 };
    const r1 = await callRaw(studentCtx({ "se-1": inProgress }, writes), "sync_write", {
      records: { sessions: { "se-1": { ...completed, updatedAt: 9 } } },
    });
    expect(r1.isError).toBe(true);

    const r2 = await callRaw(studentCtx({ "se-1": completed }, writes), "sync_write", {
      records: { sessions: { "se-1": { ...completed, packUid: "pk-other", updatedAt: 9 } } },
    });
    expect(r2.isError).toBe(true);
    expect(writes).toEqual([]);
  });

  it("editing a genuinely completed session and writing other kinds stay free", async () => {
    const writes: any[] = [];
    const ctx = studentCtx({ "se-1": completed }, writes);
    const edit = await callRaw(ctx, "sync_write", {
      records: { sessions: { "se-1": { ...completed, note: "reviewed", updatedAt: 9 } } },
    });
    expect(edit.isError, text(edit)).toBeFalsy();
    const note = await callRaw(ctx, "sync_write", {
      records: { notes: { "nt-1": { title: "hi", updatedAt: 9 } } },
    });
    expect(note.isError, text(note)).toBeFalsy();
    expect(writes.length).toBe(2);
  });
});
