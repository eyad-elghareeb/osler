import { describe, it, expect } from "vitest";
import {
  DEFAULT_ACCESS_POLICY,
  resolveCohortContext,
  type ReaderIdentity,
} from "../cohort-context";
import { planActiveSemesterSwitch, planCohortSwitch } from "../me-scope";
import { usersCohortPredicate } from "../staff-scope";

/**
 * Cohort switching and content separation, reworked.
 *
 * The failures pinned here were all "switching seems to have problems"
 * shaped: a same-cohort semester pick was URL-only and the first
 * internal link dropped it; a staff read of a group cohort dragged the
 * home batch's semester along; and the legacy `users.cohort_id` mirror
 * resurrected a membership an admin had unchecked, listing the student
 * in a batch they had left.
 */

const student = (over: Partial<ReaderIdentity> = {}): ReaderIdentity => ({
  kind: "account",
  userId: "u1",
  memberships: [
    { cohortId: "batch-61", role: "student", isPrimary: true, semesterId: "b61-s9" },
    { cohortId: "mrcp", role: "student", semesterId: null },
  ],
  activeCohortId: "batch-61",
  semesterId: "b61-s9",
  semesterHistory: ["b61-s9", "b61-s10"],
  semesterCohorts: { "b61-s9": "batch-61", "b61-s10": "batch-61" },
  grants: [],
  emailVerified: true,
  ...over,
});

describe("the switched-to semester persists on the session", () => {
  it("an unscoped request resolves the switched semester, not the enrolled one", () => {
    const r = resolveCohortContext({
      identity: student({ activeSemesterId: "b61-s10" }),
      policy: DEFAULT_ACCESS_POLICY,
    });
    expect(r.ok && r.semesterId).toBe("b61-s10");
  });

  it("the URL still wins over the session pointer", () => {
    const r = resolveCohortContext({
      identity: student({ activeSemesterId: "b61-s10" }),
      policy: DEFAULT_ACCESS_POLICY,
      requested: "batch-61",
      requestedSemester: "b61-s9",
    });
    expect(r.ok && r.semesterId).toBe("b61-s9");
  });

  it("a stale pointer (semester no longer open) falls back to enrolled, never refuses", () => {
    const r = resolveCohortContext({
      identity: student({ activeSemesterId: "b61-s11" }),
      policy: DEFAULT_ACCESS_POLICY,
    });
    expect(r.ok && r.semesterId).toBe("b61-s9");
  });

  it("a pointer naming another cohort's semester does not scope this cohort", () => {
    const r = resolveCohortContext({
      identity: student({
        activeCohortId: "mrcp",
        activeSemesterId: "b61-s10",
      }),
      policy: DEFAULT_ACCESS_POLICY,
    });
    expect(r.ok && r.cohortId).toBe("mrcp");
    expect(r.ok && r.semesterId).toBeNull();
  });

  it("switching cohort without a semester lands batch-wide in a group cohort", () => {
    const r = resolveCohortContext({
      identity: student({ activeCohortId: "mrcp", activeSemesterId: null }),
      policy: DEFAULT_ACCESS_POLICY,
    });
    expect(r.ok && r.semesterId).toBeNull();
  });
});

describe("staff reads do not drag the home semester into another cohort", () => {
  it("a batch admin reading a group cohort gets no foreign semester", () => {
    const r = resolveCohortContext({
      identity: student({
        grants: [{ cohortId: "mrcp", role: "batch_admin" }],
        activeCohortId: "mrcp",
      }),
      policy: DEFAULT_ACCESS_POLICY,
      requested: "mrcp",
    });
    expect(r.ok && r.cohortId).toBe("mrcp");
    expect(r.ok && r.semesterId).toBeNull();
  });

  it("a global admin reading their own batch keeps its semester", () => {
    const r = resolveCohortContext({
      identity: student({ grants: [{ cohortId: null, role: "instance_admin" }] }),
      policy: DEFAULT_ACCESS_POLICY,
      requested: "batch-61",
    });
    expect(r.ok && r.semesterId).toBe("b61-s9");
  });
});

describe("planActiveSemesterSwitch: select among open, never grant", () => {
  const base = {
    cohortId: "batch-61",
    membershipSemesterId: "b61-s9",
    homeSemesterId: "b61-s9",
    semesterHistory: ["b61-s9", "b61-s10"],
    semesterCohorts: { "b61-s9": "batch-61", "b61-s10": "batch-61", "b62-s9": "batch-62" },
  };
  it("allows the enrolled and the approved semester, and batch-wide", () => {
    expect(planActiveSemesterSwitch({ ...base, semesterId: "b61-s9" })).toEqual({ ok: true, semesterId: "b61-s9" });
    expect(planActiveSemesterSwitch({ ...base, semesterId: "b61-s10" })).toEqual({ ok: true, semesterId: "b61-s10" });
    expect(planActiveSemesterSwitch({ ...base, semesterId: null })).toEqual({ ok: true, semesterId: null });
  });
  it("refuses a closed semester and another cohort's semester", () => {
    expect(planActiveSemesterSwitch({ ...base, semesterId: "b61-s11" }).ok).toBe(false);
    expect(planActiveSemesterSwitch({ ...base, semesterId: "b62-s9" }).ok).toBe(false);
  });
  it("a single-membership student may still switch (the semester is the switch)", () => {
    expect(planCohortSwitch({
      memberships: [{ cohortId: "batch-61", role: "student" }],
      requested: "batch-61",
    })).toEqual({ ok: true, cohortId: "batch-61" });
    expect(planCohortSwitch({
      memberships: [{ cohortId: "batch-61", role: "student" }],
      requested: "batch-62",
    }).ok).toBe(false);
  });
});

describe("the legacy home column never resurrects a left membership", () => {
  it("people-list predicate, executed against real D1", async () => {
    const { env: testEnv } = await import("cloudflare:test");
    const db = testEnv.DB;
    const t = crypto.randomUUID().slice(0, 8);
    await db.prepare(`CREATE TABLE users_${t} (id TEXT PRIMARY KEY, cohort_id TEXT)`).run();
    await db.prepare(`CREATE TABLE user_cohorts_${t} (user_id TEXT, cohort_id TEXT, left_at INTEGER)`).run();
    // The predicate names `users`/`user_cohorts`; alias via views is not
    // possible for the EXISTS subquery, so spell the same shape with the
    // test tables substituted — the clause under test is verbatim.
    const seed = async (sql: string, ...binds: unknown[]) => db.prepare(sql).bind(...binds).run();
    await seed(`INSERT INTO users_${t} VALUES ('left-student','batch-61'),('live-student','batch-62'),('legacy-student','batch-61'),('group-student','batch-62')`);
    await seed(`INSERT INTO user_cohorts_${t} VALUES ('left-student','batch-61',123),('live-student','batch-61',NULL),('group-student','mrcp',NULL)`);
    const list = async (cohorts: string[]) => {
      const { clause, params } = usersCohortPredicate(cohorts);
      const sql = `SELECT users.id FROM users_${t} AS users WHERE 1 = 1${clause.replaceAll("user_cohorts", `user_cohorts_${t}`)} ORDER BY users.id`;
      const rows = await db.prepare(sql).bind(...params).all<any>();
      return (rows.results ?? []).map((r) => r.id);
    };
    expect(await list(["batch-61"])).toEqual(["legacy-student", "live-student"]);
    expect(await list(["mrcp"])).toEqual(["group-student"]);
    expect(await list(["batch-61", "mrcp"])).toEqual(["group-student", "legacy-student", "live-student"]);
    await db.prepare(`DROP TABLE users_${t}`).run();
    await db.prepare(`DROP TABLE user_cohorts_${t}`).run();
  });
});

/* ── Exam folders are cohort-owned (0006) ───────────────────────────────
 * The tree was instance-wide: a batch admin listed every batch's folder
 * names, renamed/deleted another batch's empty folders, and two batches
 * could not both have a "Finals" folder. Driven through the real admin
 * routes against real D1. */
import { env } from "cloudflare:test";
import { ensureExamSchema, handleExamAdminRoutes } from "../exams";

const folderSuffix = crypto.randomUUID().slice(0, 8);
let folderSeq = 0;
function folderCtx(method: string, path: string, actorBatches: string[] | null, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return {
    request,
    env: { ...env, JWT_SECRET: "test-jwt-secret" } as any,
    cohort: actorBatches?.[0] ?? "batch-61",
    session: { user: { id: `admin-${folderSuffix}`, role: "admin" }, sessionId: `s-${folderSuffix}` },
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: folderSuffix, info() {}, warn() {}, error() {} },
    isAdmin: true,
    actorBatches,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    r2Get: async () => null,
    r2Put: async () => {},
    auditLog: async () => {},
    id: () => `folder-${folderSuffix}-${++folderSeq}`,
    now: () => Date.now(),
    rateLimitUser: () => true,
    waitUntil: () => {},
  } as any;
}

describe("exam folders belong to a cohort", () => {
  it("two batches may each have a Finals folder; lists and writes stay in scope", async () => {
    await ensureExamSchema(env as any);
    const a = await handleExamAdminRoutes(folderCtx("POST", "/v1/admin/exams/folders", ["batch-61"], { name: `Finals-${folderSuffix}`, cohortId: "batch-61" }));
    expect(a?.status).toBe(201);
    const folderA = (await a!.json() as any).folder;
    expect(folderA.cohortId).toBe("batch-61");

    const b = await handleExamAdminRoutes(folderCtx("POST", "/v1/admin/exams/folders", ["batch-62"], { name: `Finals-${folderSuffix}`, cohortId: "batch-62" }));
    expect(b?.status).toBe(201);
    const folderB = (await b!.json() as any).folder;

    // A batch admin lists only their own tree.
    const list = await handleExamAdminRoutes(folderCtx("GET", "/v1/admin/exams/folders", ["batch-61"]));
    const listed = (await list!.json() as any).folders.map((f: any) => f.id);
    expect(listed).toContain(folderA.id);
    expect(listed).not.toContain(folderB.id);

    // Renaming or deleting the other batch's (empty) folder is not found.
    const rename = await handleExamAdminRoutes(folderCtx("PATCH", `/v1/admin/exams/folders/${folderB.id}`, ["batch-61"], { name: "Hijacked" }));
    expect(rename?.status).toBe(404);
    const del = await handleExamAdminRoutes(folderCtx("DELETE", `/v1/admin/exams/folders/${folderB.id}`, ["batch-61"]));
    expect(del?.status).toBe(404);

    // Creating inside another batch, or under its folder, refuses.
    const cross = await handleExamAdminRoutes(folderCtx("POST", "/v1/admin/exams/folders", ["batch-61"], { name: `Cross-${folderSuffix}`, cohortId: "batch-62" }));
    expect(cross?.status).toBe(403);
    const nested = await handleExamAdminRoutes(folderCtx("POST", "/v1/admin/exams/folders", ["batch-61"], { name: `Nested-${folderSuffix}`, parentId: folderB.id }));
    expect(nested?.status).toBe(403);

    // Same name twice inside one cohort still conflicts.
    const dupe = await handleExamAdminRoutes(folderCtx("POST", "/v1/admin/exams/folders", ["batch-61"], { name: `finals-${folderSuffix}`, cohortId: "batch-61" }));
    expect(dupe?.status).toBe(409);

    await env.EXAMS_DB.prepare("DELETE FROM exam_folders WHERE id IN (?, ?)").bind(folderA.id, folderB.id).run();
  });
});
