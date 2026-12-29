import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMcpCtx } from "../mcp";
import { handleRpc } from "../mcp/rpc";
import { ensureExamSchema } from "../exams";

/**
 * MCP exam tools answered `Invalid URL: null/v1/admin/exams` for every
 * actor. createMcpCtx built the context with a bare `origin` shorthand
 * that was never a parameter: @cloudflare/workers-types declares a
 * global `origin`, so tsc stayed silent while workerd supplied null.
 * examAdmin then fabricated `null/v1/admin/exams`. The hand-built
 * contexts in rounds-95 set origin explicitly, which masked it — so
 * these cases go through createMcpCtx, the builder both transports
 * (MCP endpoint and admin assistant) actually use, and pin list/get
 * isolation for each actor shape on top of the origin fix.
 */

const B1 = "batch-61";
const B2 = "batch-62";
const S1 = "batch-61-s1";
const S2 = "batch-61-s2";
const S3 = "batch-62-s1";

const suffix = crypto.randomUUID();
const contentId = `content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const PACK = JSON.stringify({
  questions: [{ id: "q1", type: "mcq", question: "Pick one", options: ["A", "B"], correct: 0 }],
});

const EXAMS = {
  b1s1: { id: `exam-b1s1-${suffix}`, cohort: B1, semester: S1 as string | null },
  b1s2: { id: `exam-b1s2-${suffix}`, cohort: B1, semester: S2 as string | null },
  b1wide: { id: `exam-b1wide-${suffix}`, cohort: B1, semester: null as string | null },
  b2s1: { id: `exam-b2s1-${suffix}`, cohort: B2, semester: S3 as string | null },
  b2wide: { id: `exam-b2wide-${suffix}`, cohort: B2, semester: null as string | null },
};
const ALL_IDS = Object.values(EXAMS).map((e) => e.id).sort();

const host = {
  auditLog: async () => {},
  r2Get: async (_env: unknown, key: string) => (key === draftKey ? PACK : null),
  r2Put: async () => {},
  validateContent: () => [],
} as any;

type Actor = {
  identity: Record<string, unknown>;
  cohort?: string;
  semester?: string | null;
  named?: boolean;
  /** The semester itself was named in the URL (/c/<batch>/s/<semester>/…),
   *  distinct from `semester` carrying a grant/fallback slice. */
  namedSemester?: boolean;
  explicit?: boolean;
  origin?: string;
};

function ctxFor(actor: Actor) {
  return createMcpCtx({
    env: {
      ...env,
      JWT_SECRET: "test-jwt-secret",
      COHORT: actor.cohort ?? B1,
      SEMESTER: actor.semester ?? null,
      COHORT_DEFAULT: "",
      WORKSPACE_NAMED: actor.named ?? false,
      WORKSPACE_SEMESTER_NAMED: actor.namedSemester ?? false,
      WORKSPACE_SEMESTER: actor.namedSemester ? actor.semester ?? null : null,
      WORKSPACE_EXPLICIT: actor.explicit ?? true,
    } as any,
    log: { info() {}, warn() {}, error() {} },
    host,
    identity: {
      userId: "actor-1",
      username: "actor",
      tokenId: "tok-1",
      scope: "content_admin",
      role: "student",
      cohortId: actor.cohort ?? B1,
      semesterId: actor.semester ?? null,
      actorBatches: null,
      publishBatches: null,
      publishPairs: null,
      authorPairs: null,
      isInstance: false,
      ...actor.identity,
    } as any,
    origin: actor.origin ?? "https://worker.test",
  });
}

const superPathless: Actor = {
  explicit: false,
  identity: { scope: "admin", role: "admin", isInstance: true },
};
const superNamedBatch: Actor = {
  named: true,
  identity: { scope: "admin", role: "admin", isInstance: true },
};
const superNamedSemester: Actor = {
  named: true,
  namedSemester: true,
  semester: S1,
  identity: { scope: "admin", role: "admin", isInstance: true },
};
const batchAdmin: Actor = {
  identity: {
    actorBatches: [B1],
    publishBatches: [B1],
    publishPairs: [{ cohortId: B1, semesterId: null }],
    authorPairs: [{ cohortId: B1, semesterId: null }],
  },
};
const semesterAdmin: Actor = {
  semester: S1,
  identity: {
    actorBatches: [B1],
    publishBatches: [],
    publishPairs: [{ cohortId: B1, semesterId: S1 }],
    authorPairs: [{ cohortId: B1, semesterId: S1 }],
  },
};
const semesterAdminNamed: Actor = { ...semesterAdmin, named: true };
const multiGrant: Actor = {
  explicit: false,
  identity: {
    actorBatches: [B1, B2],
    publishBatches: [B2],
    publishPairs: [
      { cohortId: B1, semesterId: S1 },
      { cohortId: B2, semesterId: null },
    ],
    authorPairs: [
      { cohortId: B1, semesterId: S1 },
      { cohortId: B2, semesterId: null },
    ],
  },
};

async function call(actor: Actor, name: string, args: any = {}) {
  const r: any = await handleRpc(ctxFor(actor), {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return r.result;
}

async function listedIds(actor: Actor): Promise<string[]> {
  const r = await call(actor, "list_exams");
  expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
  return (r.structuredContent.exams as any[])
    .map((e) => e.id)
    .filter((id) => ALL_IDS.includes(id))
    .sort();
}

async function expectGet(actor: Actor, exam: { id: string }, ok: boolean) {
  const r = await call(actor, "get_exam", { examId: exam.id, include: "attempts" });
  if (ok) {
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(r.structuredContent.exam.id).toBe(exam.id);
  } else {
    expect(r.isError).toBe(true);
    const text = String(r.content?.[0]?.text ?? "");
    // Out of scope answers exactly like missing: no existence oracle.
    expect(text).toContain("Exam not found");
    expect(text).not.toContain("Invalid URL");
  }
}

beforeAll(async () => {
  await ensureExamSchema(env as any);
  const now = Date.now();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
    id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
     VALUES (?, ?, 'exam', 'Origin isolation', 'actor-1', ?, ?)`,
  ).bind(contentId, `content/exam/${contentId}`, now, now).run();
  for (const exam of Object.values(EXAMS)) {
    await env.EXAMS_DB.prepare(
      `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at,
         release_policy, show_answers, notify_email, question_count, cohort_id, semester_id)
       VALUES (?, ?, ?, 30, 'active', 'actor-1', ?, ?, 'manual', 'score_only', 0, 1, ?, ?)`,
    ).bind(exam.id, contentId, `Exam ${exam.id}`, now, now, exam.cohort, exam.semester).run();
  }
});

afterAll(async () => {
  for (const id of ALL_IDS) {
    await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(id).run();
  }
  await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
});

describe("createMcpCtx carries the transport origin", () => {
  it("passes a real origin through instead of the workerd global", () => {
    expect(ctxFor(superPathless).origin).toBe("https://worker.test");
  });

  it.each([["the opaque-origin string", "null"], ["empty", ""], ["not a URL", "worker.test"]])(
    "normalizes %s origin away so tools fabricate their own base",
    (_label, origin) => {
      expect(ctxFor({ ...superPathless, origin }).origin).toBeUndefined();
    },
  );

  it.each([["null", "null"], ["empty", ""], ["garbage", "://nope"]])(
    "list_exams still answers with a %s origin",
    async (_label, origin) => {
      expect(await listedIds({ ...superPathless, origin })).toEqual(ALL_IDS);
    },
  );
});

describe("list_exams / get_exam isolation per actor", () => {
  it("super admin pathless sees every batch and semester", async () => {
    expect(await listedIds(superPathless)).toEqual(ALL_IDS);
    await expectGet(superPathless, EXAMS.b2s1, true);
    await expectGet(superPathless, EXAMS.b1wide, true);
  });

  it("super admin in a named batch workspace is confined to that batch", async () => {
    expect(await listedIds(superNamedBatch)).toEqual(
      [EXAMS.b1s1.id, EXAMS.b1s2.id, EXAMS.b1wide.id].sort(),
    );
    await expectGet(superNamedBatch, EXAMS.b1s2, true);
    await expectGet(superNamedBatch, EXAMS.b2s1, false);
    await expectGet(superNamedBatch, EXAMS.b2wide, false);
  });

  it("super admin in a named batch+semester workspace is confined to the pair", async () => {
    expect(await listedIds(superNamedSemester)).toEqual([EXAMS.b1s1.id]);
    await expectGet(superNamedSemester, EXAMS.b1s1, true);
    await expectGet(superNamedSemester, EXAMS.b1s2, false);
    await expectGet(superNamedSemester, EXAMS.b1wide, false);
  });

  it("whole-batch grant (batch_admin) sees its batch, every semester", async () => {
    expect(await listedIds(batchAdmin)).toEqual(
      [EXAMS.b1s1.id, EXAMS.b1s2.id, EXAMS.b1wide.id].sort(),
    );
    await expectGet(batchAdmin, EXAMS.b1wide, true);
    await expectGet(batchAdmin, EXAMS.b2s1, false);
  });

  it("semester grant sees only its pair, pathless and named alike", async () => {
    for (const actor of [semesterAdmin, semesterAdminNamed]) {
      expect(await listedIds(actor)).toEqual([EXAMS.b1s1.id]);
      await expectGet(actor, EXAMS.b1s1, true);
      await expectGet(actor, EXAMS.b1s2, false);
      await expectGet(actor, EXAMS.b1wide, false);
      await expectGet(actor, EXAMS.b2wide, false);
    }
  });

  it("multi-grant actor sees the union of its grants and nothing wider", async () => {
    expect(await listedIds(multiGrant)).toEqual(
      [EXAMS.b1s1.id, EXAMS.b2s1.id, EXAMS.b2wide.id].sort(),
    );
    await expectGet(multiGrant, EXAMS.b2wide, true);
    await expectGet(multiGrant, EXAMS.b1s2, false);
    await expectGet(multiGrant, EXAMS.b1wide, false);
  });

  it("an author with no publish grant gets no exam surface at all", async () => {
    const author: Actor = {
      identity: { actorBatches: [B1], publishBatches: [], publishPairs: [], authorPairs: [{ cohortId: B1, semesterId: null }] },
    };
    const r = await call(author, "list_exams");
    expect(r.isError).toBe(true);
    expect(String(r.content?.[0]?.text ?? "")).not.toContain("Invalid URL");
  });
});
