/**
 * Round 111: a done analysis run is terminal, and a flag decision must
 * land on a real flag.
 *
 * Step already treats 'done' as terminal (it answers remaining: 0 and
 * spends nothing), but pause/resume had no status check at all: pausing
 * a finished run flipped it to 'paused' and resuming flipped it back to
 * 'running', re-arming step over a bank that may have gained questions
 * since — model spend nobody asked for, on a run whose finished_at
 * still says it completed. Pause is for a running run, resume is for a
 * paused one; both refuse a done run with 409, and the UPDATE is
 * guarded on the status it may leave so a step finishing in between
 * wins honestly.
 *
 * The flag PATCH answered ok:true for a question/code pair that does
 * not exist in the run — the UPDATE touched zero rows and the admin
 * was told the decision landed, so a mistyped or stale flag silently
 * stayed open. It now answers 404 when nothing changed. It also read
 * the status through String(...), so ["agreed"] coerced to "agreed"
 * and landed; only a real string names a status now.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureQuestionBankSchema } from "../question-banks";
import { handleQbankAnalysisRoutes, type AnalysisCtx } from "../qbank-analysis";

const suffix = crypto.randomUUID();
const adminId = `admin-${suffix}`;
const bankId = `bank-${suffix}`;
const runId = `run-${suffix}`;
let clock = Date.now();

async function seed(status: string) {
  await ensureQuestionBankSchema(env.DB);
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS qbank_analysis_runs (id TEXT PRIMARY KEY, bank_id TEXT NOT NULL, bank_slug TEXT NOT NULL, bank_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', model TEXT NOT NULL, classes TEXT NOT NULL, thresholds TEXT NOT NULL, item_total INTEGER NOT NULL DEFAULT 0, item_done INTEGER NOT NULL DEFAULT 0, tokens_used INTEGER NOT NULL DEFAULT 0, est_tokens INTEGER, est_usd REAL, window_tokens INTEGER NOT NULL DEFAULT 0, window_started_at INTEGER NOT NULL DEFAULT 0, step_claimed_at INTEGER, step_claim_token TEXT, last_error TEXT, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER)`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS qbank_analysis_flags (run_id TEXT NOT NULL, question_id TEXT NOT NULL, code TEXT NOT NULL, probability REAL, margin REAL, reason TEXT NOT NULL, payload TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT, PRIMARY KEY (run_id, question_id, code))`,
  ).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO question_banks (id, slug, name, db_binding, table_name, media_prefix, status, created_at, updated_at, created_by) VALUES (?, ?, 'Rounds 111', 'DB', 'bank_rounds_111', NULL, 'open', ?, ?, ?)",
  ).bind(bankId, `rounds111-${suffix}`, clock, clock, adminId).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO qbank_analysis_runs (id, bank_id, bank_slug, bank_name, status, model, classes, thresholds, item_total, item_done, created_by, created_at, updated_at, finished_at)
     VALUES (?, ?, ?, 'Rounds 111', ?, 'test-model', '[]', '{}', 3, 3, ?, ?, ?, ?)`,
  ).bind(runId, bankId, `rounds111-${suffix}`, status, adminId, clock, clock, status === "done" ? clock : null).run();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO qbank_analysis_flags (run_id, question_id, code, reason, status, created_at, updated_at)
     VALUES (?, 'q1', 'answer_key', 'Rounds 111 flag', 'open', ?, ?)`,
  ).bind(runId, clock, clock).run();
}

function route(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const ctx = {
    request,
    env,
    url: new URL(request.url),
    origin: "https://worker.test",
    log: { requestId: suffix },
    isAdmin: true,
    userId: adminId,
    cohort: "default",
    cohortDefault: "default",
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(),
    now: () => clock,
    newId: () => `run-${crypto.randomUUID()}`,
    auditLog: async () => {},
    decryptField: async () => null,
  } as unknown as AnalysisCtx;
  return handleQbankAnalysisRoutes(ctx);
}

async function runStatus() {
  const row = (await env.DB.prepare("SELECT status FROM qbank_analysis_runs WHERE id = ?").bind(runId).first()) as any;
  return row?.status;
}

beforeEach(() => {
  clock += 1_000;
});

describe("rounds-111: done analysis run is terminal", () => {
  it("pause refuses a done run and leaves it done", async () => {
    await seed("done");
    const res = await route("POST", `/v1/admin/qbank-analysis/runs/${runId}/pause`);
    expect(res!.status).toBe(409);
    expect(await runStatus()).toBe("done");
  });

  it("resume refuses a done run and leaves it done", async () => {
    await seed("done");
    const res = await route("POST", `/v1/admin/qbank-analysis/runs/${runId}/resume`);
    expect(res!.status).toBe(409);
    expect(await runStatus()).toBe("done");
  });

  it("pause and resume still work on a live run", async () => {
    await seed("running");
    const paused = await route("POST", `/v1/admin/qbank-analysis/runs/${runId}/pause`);
    expect(paused!.status).toBe(200);
    expect(await runStatus()).toBe("paused");
    const resumed = await route("POST", `/v1/admin/qbank-analysis/runs/${runId}/resume`);
    expect(resumed!.status).toBe(200);
    expect(await runStatus()).toBe("running");
  });
});

describe("rounds-111: a flag decision must land on a real flag", () => {
  it("PATCH on a flag that does not exist answers 404, not ok", async () => {
    await seed("done");
    const res = await route("PATCH", `/v1/admin/qbank-analysis/runs/${runId}/flags/q-missing/answer_key`, { status: "agreed" });
    expect(res!.status).toBe(404);
  });

  it("an array status does not coerce into a decision", async () => {
    await seed("done");
    const res = await route("PATCH", `/v1/admin/qbank-analysis/runs/${runId}/flags/q1/answer_key`, { status: ["agreed"] });
    expect(res!.status).toBe(400);
    const flag = (await env.DB.prepare("SELECT status FROM qbank_analysis_flags WHERE run_id = ? AND question_id = 'q1'").bind(runId).first()) as any;
    expect(flag.status).toBe("open");
  });

  it("PATCH on a real flag still lands", async () => {
    await seed("done");
    const res = await route("PATCH", `/v1/admin/qbank-analysis/runs/${runId}/flags/q1/answer_key`, { status: "agreed" });
    expect(res!.status).toBe(200);
    const flag = (await env.DB.prepare("SELECT status FROM qbank_analysis_flags WHERE run_id = ? AND question_id = 'q1'").bind(runId).first()) as any;
    expect(flag.status).toBe("agreed");
  });
});
