import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { handleRpc } from "../mcp/rpc";
import type { McpCtx } from "../mcp/tools";
import { ensureExamSchema } from "../exams";

// Round 95: the exam and folder-icon MCP tools must refuse a
// present-but-unusable selector, not widen, drop or coerce it. The HTTP
// exam routes learned this in earlier rounds (a blank ?examId= on the
// grading export refuses rather than widening to every exam's student
// and model answers), but the MCP layer in front of them stripped the
// blank before dispatch, so the refusal never fired: export_grading_
// queue { examId: "" } exported every exam, export_exam_csv widened to
// the cross-exam gradebook, a format/include typo silently read the
// default view, String() coercion turned examId: ["x"] and even
// action: ["delete"] into the real thing, import_grades dropped
// whichever of csv/grades it did not pick, a typo'd key beside valid
// ones was ignored (update_exam dropped title entirely), and
// set_folder_icon path: null wrote the category root. Beside that,
// get_exam dispatched GET /v1/admin/exams/:id[?include=…], a route that
// did not exist — every call answered 404.

const suffix = crypto.randomUUID();
const examId = `exam-${suffix}`;
const attemptId = `attempt-${suffix}`;
const contentId = `content-${suffix}`;
const draftKey = `content/exam/${contentId}/draft.json`;
const PACK = JSON.stringify({
  questions: [{ id: "q2", type: "mcq", question: "Pick one", options: ["A", "B"], correct: 0 }],
  prompts: [{ id: "q1", prompt: "Explain the mechanism", modelAnswer: "Because" }],
});

function baseCtx(extra: Record<string, unknown> = {}) {
  const calls = { putConfig: 0 };
  let config: Record<string, any> = {};
  const ctx = {
    env: {} as unknown as McpCtx["env"],
    userId: "user-1",
    username: "tester",
    tokenId: "tok-1",
    scope: "admin",
    humanApprovalPregranted: true, // folder-icon gate pinned in security-20270101-mcp-r2
    log: { info() {}, warn() {}, error() {} },
    audit: async () => {},
    r2Get: async () => null,
    r2GetBinary: async () => null,
    r2Put: async () => {},
    r2Delete: async () => {},
    uuid: () => "uuid-test",
    getConfig: async () => config,
    putConfig: async (next: any) => {
      config = next;
      calls.putConfig += 1;
    },
    updateManifestIncremental: async () => ({ ok: true }),
    ...extra,
  } as unknown as McpCtx;
  return { ctx, calls, config: () => config };
}

/** No EXAMS_DB: a call that passes MCP argument validation reaches the
 *  exam dispatcher and answers "not configured"; a refusal names the
 *  argument instead. That gap is what these cases assert. */
function bareCtx() {
  return baseCtx();
}

async function call(ctx: McpCtx, name: string, args: any) {
  const r: any = await handleRpc(ctx, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return r.result;
}

async function callError(ctx: McpCtx, name: string, args: any) {
  const result = await call(ctx, name, args);
  expect(result.isError).toBe(true);
  return String(result.content?.[0]?.text ?? "");
}

async function reachesDispatcher(name: string, args: any) {
  const { ctx } = bareCtx();
  const msg = await callError(ctx, name, args);
  expect(msg).toContain("not configured");
}

describe("an optional examId must refuse, not widen to every exam", () => {
  it.each([
    ["blank", ""],
    ["whitespace only", "   "],
    ["null", null],
    ["a number", 123],
    ["a one-item array (String() read it as the id)", ["exam-1"]],
    ["padded", " exam-1 "],
  ])("export_grading_queue refuses %s", async (_label, value) => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "export_grading_queue", { examId: value });
    expect(msg).toContain("examId");
    expect(msg).not.toContain("not configured");
  });

  it.each([
    ["blank", ""],
    ["null", null],
    ["a number", 123],
  ])("export_exam_csv refuses %s instead of the gradebook", async (_label, value) => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "export_exam_csv", { examId: value });
    expect(msg).toContain("examId");
    expect(msg).not.toContain("not configured");
  });

  it("omitted still means every exam, a real id still scopes", async () => {
    await reachesDispatcher("export_grading_queue", {});
    await reachesDispatcher("export_grading_queue", { examId: "exam-1" });
    await reachesDispatcher("export_exam_csv", {});
    await reachesDispatcher("export_exam_csv", { examId: "exam-1" });
  });
});

describe("include/format must refuse, not read the default view", () => {
  it.each([
    ["a typo", "score"],
    ["a case variant", "Scores"],
    ["null", null],
    ["a number", 123],
  ])("get_exam refuses include %s", async (_label, include) => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "get_exam", { examId: "exam-1", include });
    expect(msg).toContain("include");
  });

  it.each([
    ["a typo", "csvv"],
    ["a case variant", "CSV"],
    ["null", null],
  ])("export_grading_queue refuses format %s", async (_label, format) => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "export_grading_queue", { format });
    expect(msg).toContain("format");
  });

  it("listed values still dispatch", async () => {
    await reachesDispatcher("get_exam", { examId: "exam-1" });
    await reachesDispatcher("get_exam", { examId: "exam-1", include: "scores" });
    await reachesDispatcher("get_exam", { examId: "exam-1", include: "attempts" });
    await reachesDispatcher("export_grading_queue", { format: "csv" });
    await reachesDispatcher("export_grading_queue", { format: "json" });
  });
});

describe("required ids and actions must refuse, not coerce", () => {
  it.each([
    ["a one-item array", ["exam-1"]],
    ["a number", 123],
    ["padded", " exam-1 "],
    ["blank", ""],
    ["null", null],
  ])("get_exam refuses examId %s", async (_label, value) => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "get_exam", { examId: value });
    expect(msg).toContain("examId");
    expect(msg).not.toContain("not configured");
  });

  it("exam_action refuses action as an array instead of deleting", async () => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "exam_action", { examId: "exam-1", action: ["delete"] });
    expect(msg).toContain("action");
    expect(msg).not.toContain("not configured");
  });

  it("exam_action refuses a padded action and a coerced examId", async () => {
    const { ctx } = bareCtx();
    expect(await callError(ctx, "exam_action", { examId: "exam-1", action: " delete" })).toContain("action");
    expect(await callError(ctx, "exam_action", { examId: ["exam-1"], action: "close" })).toContain("examId");
  });

  it("get_exam_attempt refuses a coerced attemptId", async () => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "get_exam_attempt", { examId: "exam-1", attemptId: 123 });
    expect(msg).toContain("attemptId");
  });

  it("create_exam refuses a coerced contentId", async () => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "create_exam", {
      contentId: ["content-1"],
      durationMinutes: 30,
      attemptsPolicy: "single",
      releasePolicy: "manual",
    });
    expect(msg).toContain("contentId");
  });

  it("grade_attempt refuses written as an array", async () => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "grade_attempt", {
      examId: "exam-1",
      attemptId: "attempt-1",
      written: [{ score: 50 }],
    });
    expect(msg).toContain("written");
    expect(msg).not.toContain("not configured");
  });
});

describe("import_grades must refuse, not drop one of its inputs", () => {
  const grades = [{ attemptId: "attempt-1", questionId: "q1", score: 80 }];

  it("csv beside grades refuses instead of silently dropping grades", async () => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "import_grades", { csv: "attemptId,questionId,score\na,q1,80", grades });
    expect(msg).toMatch(/csv|grades/);
    expect(msg).not.toContain("not configured");
  });

  it.each([
    ["a number", 123],
    ["blank", ""],
    ["whitespace only", "  \n "],
    ["null", null],
  ])("csv %s refuses instead of falling through to grades", async (_label, csv) => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "import_grades", { csv, grades });
    expect(msg).toContain("csv");
    expect(msg).not.toContain("not configured");
  });

  it("either input alone still dispatches", async () => {
    await reachesDispatcher("import_grades", { grades });
    await reachesDispatcher("import_grades", { csv: "attemptId,questionId,score\na,q1,80" });
  });
});

describe("an unknown key must refuse, not be dropped beside valid ones", () => {
  it("list_grading_queue refuses an examId it cannot honour", async () => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "list_grading_queue", { examId: "exam-1" });
    expect(msg).toContain("examId");
  });

  it("list_exams refuses an unknown selector", async () => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "list_exams", { cohort: "batch-61" });
    expect(msg).toContain("cohort");
  });

  it("create_exam refuses a typo'd config key beside valid ones", async () => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "create_exam", {
      contentId: "content-1",
      durationMinutes: 30,
      attemptsPolicy: "single",
      releasePolicy: "manual",
      durationMinute: 45,
    });
    expect(msg).toContain("durationMinute");
  });

  it("update_exam refuses a typo'd key, and honours title", async () => {
    const { ctx } = bareCtx();
    const msg = await callError(ctx, "update_exam", { examId: "exam-1", passingPercen: 50 });
    expect(msg).toContain("passingPercen");
    // Title is a real PATCH field the tool used to drop on the floor.
    await reachesDispatcher("update_exam", { examId: "exam-1", title: "Midterm" });
  });
});

describe("set_folder_icon must refuse, not widen to the category root", () => {
  it.each([
    ["null", null],
    ["a number", 123],
  ])("path %s refuses and writes nothing", async (_label, path) => {
    const { ctx, calls } = bareCtx();
    const msg = await callError(ctx, "set_folder_icon", { category: "qbank", path, icon: "heart" });
    expect(msg).toContain("path");
    expect(calls.putConfig).toBe(0);
  });

  it.each([
    ["a one-item array", ["qbank"]],
    ["padded", " qbank "],
  ])("category %s refuses and writes nothing", async (_label, category) => {
    const { ctx, calls } = bareCtx();
    const msg = await callError(ctx, "set_folder_icon", { category, path: "cardio", icon: "heart" });
    expect(msg).toContain("category");
    expect(calls.putConfig).toBe(0);
  });

  it("the documented root and slash-wrapped paths still write", async () => {
    const root = bareCtx();
    const r1 = await call(root.ctx, "set_folder_icon", { category: "library", path: "", icon: "book" });
    expect(r1.isError).toBeUndefined();
    expect(root.config().folderIcons).toEqual({ library: "book" });
    const wrapped = bareCtx();
    const r2 = await call(wrapped.ctx, "set_folder_icon", { category: "qbank", path: "/cardiology/", icon: "heart-pulse" });
    expect(r2.isError).toBeUndefined();
    expect(wrapped.config().folderIcons).toEqual({ "qbank/cardiology": "heart-pulse" });
  });
});

describe("get_exam answers the detail it promises", () => {
  async function seed() {
    await ensureExamSchema(env as any);
    const now = Date.now();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS content_objects (
      id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL, title TEXT,
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`).run();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)
       VALUES (?, ?, 'exam', 'Rounds 95', 'user-1', ?, ?)`,
    ).bind(contentId, `content/exam/${contentId}`, now, now).run();
    await env.EXAMS_DB.prepare(
      `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at, release_policy, show_answers, notify_email, question_count)
       VALUES (?, ?, 'Rounds 95', 30, 'active', 'user-1', ?, ?, 'manual', 'score_only', 0, 2)`,
    ).bind(examId, contentId, now, now).run();
    await env.EXAMS_DB.prepare(
      `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, submitted_at,
         answers, answers_compressed, question_results, question_results_compressed, score_percent, correct_count,
         total_questions, auto_submitted, grading_status)
       VALUES (?, ?, 'student-1', 1, 'submitted', ?, ?, ?, '{}', 0, '[]', 0, 50, 1, 2, 0, 'pending')`,
    ).bind(attemptId, examId, now, now + 1000, now).run();
    await env.EXAMS_DB.prepare(
      `INSERT INTO exam_question_stats (exam_id, question_id, attempts, correct, wrong, skipped, score_sum)
       VALUES (?, 'q2', 1, 1, 0, 0, 1)`,
    ).bind(examId).run();
  }

  function realCtx() {
    return baseCtx({
      env: { ...env, JWT_SECRET: "test-jwt-secret" },
      origin: "https://worker.test",
      r2Get: async (key: string) => (key === draftKey ? PACK : null),
    }).ctx;
  }

  afterEach(async () => {
    await env.EXAMS_DB.prepare("DELETE FROM exam_question_stats WHERE exam_id = ?").bind(examId).run();
    await env.EXAMS_DB.prepare("DELETE FROM exam_attempts WHERE exam_id = ?").bind(examId).run();
    await env.EXAMS_DB.prepare("DELETE FROM exams WHERE id = ?").bind(examId).run();
    await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(contentId).run();
  });

  it("default view: config, pack summary, per-question stats, attempts", async () => {
    await seed();
    const r = await call(realCtx(), "get_exam", { examId });
    expect(r.isError).toBeUndefined();
    const body = r.structuredContent;
    expect(body.exam.id).toBe(examId);
    expect(body.exam.title).toBe("Rounds 95");
    expect(body.exam.attempts).toBe(1);
    expect(body.pack).toEqual({ itemCount: 2, byType: { written: 1, mcq: 1 } });
    const q2 = body.questions.find((q: any) => q.id === "q2");
    expect(q2).toMatchObject({ type: "mcq", attempts: 1, correct: 1, wrong: 0 });
    expect(body.attempts).toHaveLength(1);
    expect(body.attempts[0].id).toBe(attemptId);
  });

  it("include=attempts answers the attempt list", async () => {
    await seed();
    const r = await call(realCtx(), "get_exam", { examId, include: "attempts" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.exam.id).toBe(examId);
    expect(r.structuredContent.attempts).toHaveLength(1);
    expect(r.structuredContent.attempts[0].id).toBe(attemptId);
  });

  it("include=scores answers the scores panel payload", async () => {
    await seed();
    const r = await call(realCtx(), "get_exam", { examId, include: "scores" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.exam.id).toBe(examId);
    expect(r.structuredContent.summary.totalAttempts).toBe(1);
    expect(r.structuredContent.questions).toHaveLength(2);
  });
});
