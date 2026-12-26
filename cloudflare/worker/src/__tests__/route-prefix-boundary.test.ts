import { describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { handleAiRoutes, type AiRouteCtx } from "../ai";
import { handleExamAdminRoutes, handleExamRoutes, type ExamRouteCtx } from "../exams";
import { handleQuestionBankRoutes, handleQuestionBankStudentRoutes, type QuestionBankCtx } from "../question-banks";
import { handleVoiceRoutes } from "../voice";

/**
 * A route family's prefix is a path segment, not a string prefix.
 *
 * `/v1/adminXYZ` starts with the characters `/v1/admin`, and a dispatcher
 * written as `startsWith("/v1/admin")` hands it to the admin handler: the
 * request spends the admin rate bucket, loads the actor's staff scope, and
 * answers with the handler's own 403/404 instead of falling through as the
 * unknown path it is. The same shape held for `/v1/ai`, `/v1/exams` and
 * `/v1/question-banks`, and for those families mounted under `/v1/admin`.
 * Nothing inside the handlers matched the sibling either — every inner route
 * is exact or anchored — so this was never an authorization bypass; it is
 * the boundary being a label instead of a segment, and the next inner route
 * written as a loose prefix would have inherited the hole.
 *
 * Each handler is asked directly, because that is where the boundary has to
 * hold even if a future caller dispatches loosely: a sibling path must come
 * back `null` (not mine), while the bare family path and an unknown path
 * under it must still be claimed, so the fix cannot pass by refusing
 * everything.
 */

const json = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
const log = { warn() {}, error() {}, info() {} };

function stubDb() {
  const statement = {
    bind: () => statement,
    async run() { return { success: true, meta: { changes: 0 } }; },
    async first() { return null; },
    async all() { return { results: [] }; },
  };
  return { prepare: () => statement, async batch(statements: unknown[]) { return statements.map(() => ({ success: true, results: [] })); } };
}

function aiCtx(path: string): AiRouteCtx {
  const url = new URL(`https://school.example${path}`);
  return {
    request: new Request(url.toString(), { method: "GET" }),
    env: { DB: stubDb() },
    session: { user: { id: "u-1", username: "u-1", role: "student" } },
    url,
    origin: "https://school.example",
    log,
    isAdmin: false,
    isAdminOrContent: false,
    ip: "203.0.113.9",
    json,
    readJson: async () => ({}),
    rateLimit: () => true,
    rateLimitUser: () => true,
    readDailyCounter: async () => 0,
    readDailyCounterStrict: async () => 0,
    bumpDailyCounter: async () => undefined,
    sumDailyCounters: async () => 0,
    sumDailyCountersByDay: async () => new Map(),
    sumDailyCountersByDayStrict: async () => new Map(),
    sumDailyCountersStrict: async () => 0,
    auditLog: async () => undefined,
    waitUntil: () => undefined,
    readConfig: async () => ({}),
    mcpHost: {} as any,
  } as AiRouteCtx;
}

function examCtx(path: string, isAdmin = false): ExamRouteCtx {
  const url = new URL(`https://school.example${path}`);
  return {
    request: new Request(url.toString(), { method: "GET" }),
    // No EXAMS_DB: the family answers its not-configured shape, which is
    // enough to tell "claimed" from "declined" without a schema.
    env: { DB: stubDb() } as any,
    session: { user: { id: "u-1", role: isAdmin ? "admin" : "student" } } as any,
    url,
    origin: "https://school.example",
    log: log as any,
    isAdmin,
    json,
    readJson: async () => ({}),
    r2Get: async () => null,
    r2Put: async () => undefined,
    auditLog: async () => undefined,
    id: () => "id-1",
    now: () => 0,
    rateLimitUser: () => true,
    waitUntil: () => undefined,
  } as ExamRouteCtx;
}

function bankCtx(path: string, isAdmin = false): QuestionBankCtx {
  const url = new URL(`https://school.example${path}`);
  return {
    request: new Request(url.toString(), { method: "GET" }),
    env: { DB: stubDb() },
    url,
    origin: "https://school.example",
    log,
    isAdmin,
    userId: null,
    json,
    readJson: async () => ({}),
    r2Get: async () => null,
    auditLog: async () => undefined,
    now: () => 0,
    newId: () => "id-1",
    cohort: "default",
    cohortDefault: "default",
    semester: null,
  } as QuestionBankCtx;
}

describe("route prefix boundaries", () => {
  it("does not hand /v1/adminXYZ to the admin handler", async () => {
    const url = new URL("https://school.example/v1/adminXYZ");
    const request = new Request(url.toString(), { method: "GET" });
    const session = { user: { id: "u-1", role: "student" } } as any;
    const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
    expect(await handleAdmin(request, { DB: stubDb() } as any, session, url, "https://school.example", log as any, ctx)).toBeNull();
  });

  it("does not hand /v1/aiXYZ or /v1/admin/aiXYZ to the AI handler", async () => {
    expect(await handleAiRoutes(aiCtx("/v1/aiXYZ"))).toBeNull();
    expect(await handleAiRoutes(aiCtx("/v1/admin/aiXYZ"))).toBeNull();
    // The family itself is still claimed: a real route under it answers.
    // (An unknown path under it declines to the dispatch's 404 by design.)
    const usage = await handleAiRoutes(aiCtx("/v1/ai/usage"));
    expect(usage).not.toBeNull();
    expect(usage!.status).toBe(200);
  });

  it("does not hand /v1/ai/voiceXYZ to the voice handler", async () => {
    expect(await handleVoiceRoutes(aiCtx("/v1/ai/voiceXYZ"))).toBeNull();
    expect(await handleVoiceRoutes(aiCtx("/v1/ai/voice/definitely-not-a-route"))).not.toBeNull();
  });

  it("does not hand /v1/examsXYZ or /v1/admin/examsXYZ to the exam handlers", async () => {
    expect(await handleExamRoutes(examCtx("/v1/examsXYZ"))).toBeNull();
    expect(await handleExamAdminRoutes(examCtx("/v1/admin/examsXYZ"))).toBeNull();
    // Bare family paths are real routes and stay claimed.
    const list = await handleExamRoutes(examCtx("/v1/exams"));
    expect(list).not.toBeNull();
    expect(list!.status).toBe(200);
    const adminList = await handleExamAdminRoutes(examCtx("/v1/admin/exams", true));
    expect(adminList).not.toBeNull();
    expect(adminList!.status).toBe(200);
  });

  it("does not hand /v1/question-banksXYZ or /v1/admin/question-banksXYZ to the bank handlers", async () => {
    expect(await handleQuestionBankStudentRoutes(bankCtx("/v1/question-banksXYZ"))).toBeNull();
    expect(await handleQuestionBankRoutes(bankCtx("/v1/admin/question-banksXYZ"))).toBeNull();
    // Unknown paths under the family are still the handler's own 404, and
    // the admin family still refuses a non-admin rather than declining.
    const student = await handleQuestionBankStudentRoutes(bankCtx("/v1/question-banks/definitely-not-a-route"));
    expect(student).not.toBeNull();
    expect(student!.status).toBe(404);
    const admin = await handleQuestionBankRoutes(bankCtx("/v1/admin/question-banks"));
    expect(admin).not.toBeNull();
    expect(admin!.status).toBe(403);
  });
});
