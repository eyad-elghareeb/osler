/**
 * Efficiency round 5 — rows_read, not just statements.
 *
 * The D1 question-bank page carried `COUNT(*) OVER ()` for its total and
 * `ORDER BY RANDOM()` for random order. Both return one page but read
 * every matching row: measured against a 5,000-question bank, a
 * 20-question page cost 20,001 rows_read sequential and 10,000 random,
 * against 20 for the plain page. The total and the random sampling pool
 * now ride a one-minute coalesced cache, so a warm page reads its rows
 * and nothing else. Bank counts and topic trees coalesce too, so a cold
 * isolate answering a burst runs each scan once, not once per caller.
 *
 * Review and attempt ingest keep their statements but lose round-trips:
 * independent lookups ride one batch instead of sequential chunk loops.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ensureQuestionBankAttemptSchema,
  ensureQuestionBankSchema,
  handleQuestionBankRoutes,
  handleQuestionBankStudentRoutes,
} from "../question-banks";
import { applyReviewBatch } from "../reviews";
import { applyAttemptBatch } from "../attempts";

const db = (env as any).DB as D1Database;
const suffix = crypto.randomUUID().slice(0, 8);
let clock = Date.now();

interface Counted { statements: number; rowsRead: number; sqls: string[]; trips: number }

function counting(stats: Counted) {
  const wrap = (stmt: any): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
    first: async (...args: unknown[]) => { stats.trips += 1; return stmt.first(...args); },
    all: async () => {
      stats.trips += 1;
      const res = await stmt.all();
      stats.rowsRead += Number(res?.meta?.rows_read ?? 0);
      return res;
    },
    run: async () => { stats.trips += 1; return stmt.run(); },
    raw: async () => stmt.raw(),
  });
  return {
    prepare(sql: string) { stats.statements += 1; stats.sqls.push(sql); return wrap(db.prepare(sql)); },
    batch: async (stmts: any[]) => {
      stats.trips += 1;
      const res = await db.batch(stmts.map((s) => s.__stmt ?? s));
      for (const r of res as any[]) stats.rowsRead += Number(r?.meta?.rows_read ?? 0);
      return res;
    },
    exec: (sql: string) => db.exec(sql),
  } as unknown as D1Database;
}

function ctxWith(countedDb: D1Database, path: string, method: string, body?: unknown, isAdmin = false) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const proxiedEnv = new Proxy(env, {
    get(target, prop) { return prop === "DB" ? countedDb : (target as any)[prop]; },
  });
  return {
    request, env: proxiedEnv as any, url: new URL(request.url), origin: "https://worker.test",
    log: { requestId: suffix }, isAdmin, userId: `eff5-${suffix}`,
    json: (payload: unknown, status = 200) => Response.json(payload, { status }),
    readJson: (req: Request) => req.json(), r2Get: async () => null,
    auditLog: async () => {}, now: () => clock, cohort: "default", cohortDefault: "default",
    newId: () => `qb-${crypto.randomUUID()}`,
  } as any;
}

const call = (countedDb: D1Database, handler: any, method: string, path: string, body?: unknown, isAdmin = false) =>
  handler(ctxWith(countedDb, path, method, body, isAdmin));

const QUESTIONS = 600;
let bank: any;

beforeAll(async () => {
  await ensureQuestionBankSchema(db);
  await ensureQuestionBankAttemptSchema(db);
  const slug = `eff5-${suffix}`;
  const created = await call(db, handleQuestionBankRoutes, "POST", "/v1/admin/question-banks",
    { slug, name: slug, tableName: `bank_eff5_${suffix}` }, true);
  bank = (await created.json<any>()).bank;
  await call(db, handleQuestionBankRoutes, "PATCH", `/v1/admin/question-banks/${bank.id}`, { status: "open" }, true);
  for (let start = 0; start < QUESTIONS; start += 50) {
    const values = Array.from({ length: 50 }, (_, k) => {
      const i = start + k;
      return `('${bank.id}-q${i}', 'Stem ${i}?', '["A","B"]', '[0]', 'Because.', '["t${i % 5}"]', 'medium', 'ch${i % 10}', 'published', ${i}, ${i})`;
    }).join(",");
    await db.exec(`INSERT INTO ${bank.tableName} (id, stem, options, correct, explanation, tags, difficulty, chapter, status, created_at, updated_at) VALUES ${values}`);
  }
});

describe("student bank page reads its page, not the bank", () => {
  it("warm sequential page: total from cache, rows_read is the page", async () => {
    const path = `/v1/question-banks/${bank.id}/questions?page=1&limit=20`;
    const cold: Counted = { statements: 0, rowsRead: 0, sqls: [], trips: 0 };
    const first = await call(counting(cold), handleQuestionBankStudentRoutes, "GET", path);
    expect(first.status).toBe(200);
    expect((await first.json<any>()).total).toBe(QUESTIONS);

    const warm: Counted = { statements: 0, rowsRead: 0, sqls: [], trips: 0 };
    const res = await call(counting(warm), handleQuestionBankStudentRoutes, "GET", path);
    const body = await res.json<any>();
    expect(body.total).toBe(QUESTIONS);
    expect(body.questions).toHaveLength(20);
    // Registry row + the 20 page rows. The window count read ~2,401 here.
    expect(warm.rowsRead).toBeLessThanOrEqual(30);
    expect(warm.sqls.some((sql) => sql.includes("OVER ()"))).toBe(false);
  });

  it("warm random page samples cached ids, no bank sort", async () => {
    const path = `/v1/question-banks/${bank.id}/questions?limit=20&order=random`;
    const cold: Counted = { statements: 0, rowsRead: 0, sqls: [], trips: 0 };
    const first = await call(counting(cold), handleQuestionBankStudentRoutes, "GET", path);
    expect((await first.json<any>()).total).toBe(QUESTIONS);

    const warm: Counted = { statements: 0, rowsRead: 0, sqls: [], trips: 0 };
    const res = await call(counting(warm), handleQuestionBankStudentRoutes, "GET", path);
    const body = await res.json<any>();
    expect(body.total).toBe(QUESTIONS);
    expect(body.questions).toHaveLength(20);
    expect(new Set(body.questions.map((q: any) => q.id)).size).toBe(20);
    expect(warm.rowsRead).toBeLessThanOrEqual(60);
    expect(warm.sqls.some((sql) => sql.includes("RANDOM()"))).toBe(false);
  });

  it("filtered total is cached per filter set and stays exact", async () => {
    const path = `/v1/question-banks/${bank.id}/questions?limit=5&chapter=ch3`;
    for (let i = 0; i < 2; i += 1) {
      const stats: Counted = { statements: 0, rowsRead: 0, sqls: [], trips: 0 };
      const res = await call(counting(stats), handleQuestionBankStudentRoutes, "GET", path);
      const body = await res.json<any>();
      expect(body.total).toBe(QUESTIONS / 10);
      expect(body.questions.every((q: any) => q.chapter === "ch3")).toBe(true);
      if (i === 1) expect(stats.sqls.some((sql) => sql.includes("COUNT(*)"))).toBe(false);
    }
  });
});

describe("cold-isolate bursts coalesce bank scans", () => {
  it("ten concurrent topic opens run one grouped scan", async () => {
    clock += 10 * 60_000; // past every cache window
    const stats: Counted = { statements: 0, rowsRead: 0, sqls: [], trips: 0 };
    const counted = counting(stats);
    const results = await Promise.all(Array.from({ length: 10 }, () =>
      call(counted, handleQuestionBankStudentRoutes, "GET", `/v1/question-banks/${bank.id}/topics`)));
    for (const res of results) {
      expect(res.status).toBe(200);
      expect((await res.json<any>()).total).toBe(QUESTIONS);
    }
    expect(stats.sqls.filter((sql) => sql.includes("GROUP BY chapter"))).toHaveLength(1);
  });

  it("ten concurrent bank lists run one count scan for this bank", async () => {
    clock += 10 * 60_000;
    const stats: Counted = { statements: 0, rowsRead: 0, sqls: [], trips: 0 };
    const counted = counting(stats);
    const results = await Promise.all(Array.from({ length: 10 }, () =>
      call(counted, handleQuestionBankStudentRoutes, "GET", "/v1/question-banks")));
    for (const res of results) expect(res.status).toBe(200);
    const counts = stats.sqls.filter((sql) => sql.includes(`COUNT(*) AS n FROM ${bank.tableName}`));
    expect(counts).toHaveLength(1);
  });
});

describe("ingest lookups ride one batch", () => {
  it("review batch: cards + duplicate check in a single trip", async () => {
    await db.prepare(`CREATE TABLE IF NOT EXISTS cards (
      id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, state TEXT,
      due_at INTEGER, stability REAL, difficulty REAL, elapsed_days INTEGER, scheduled_days INTEGER,
      learning_step INTEGER, reps INTEGER, lapses INTEGER, last_review_at INTEGER, updated_at INTEGER)`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS card_reviews (
      id TEXT PRIMARY KEY, card_id TEXT, user_id TEXT, cohort_id TEXT, semester_id TEXT, rating INTEGER,
      state_before TEXT, state_after TEXT, due_at INTEGER, stability REAL, difficulty REAL,
      elapsed_days INTEGER, scheduled_days INTEGER, duration_ms INTEGER, params_id TEXT,
      reviewed_at INTEGER, client_review_id TEXT)`).run();
    const userId = `eff5-rev-${suffix}`;
    const reviews = Array.from({ length: 30 }, (_, i) => ({
      cardId: `eff5-card-${suffix}-${i}`, rating: 3, reviewedAt: 2_000 + i,
      clientReviewId: `eff5-client-${suffix}-${i}`, durationMs: 100,
      state: { state: "review", dueAt: 9_000, stability: 2, difficulty: 5, elapsedDays: 1, scheduledDays: 3, learningStep: 0, reps: 2, lapses: 0 },
    }));
    for (const r of reviews) {
      await db.prepare("INSERT OR REPLACE INTO cards (id, user_id, cohort_id, semester_id, state, last_review_at, updated_at) VALUES (?,?,?,?,?,1000,1000)")
        .bind(r.cardId, userId, "default", "s1", "review").run();
    }
    const stats: Counted = { statements: 0, rowsRead: 0, sqls: [], trips: 0 };
    const result = await applyReviewBatch({
      db: counting(stats), userId, readableCohorts: ["default"], reviews: reviews as never, nowMs: 3_000,
    });
    expect(result.accepted).toBe(30);
    // One read batch + one write batch. Sequential loops paid 3 trips.
    expect(stats.trips).toBe(2);
  });

  it("attempt batch: counters increment in place, no counter reads", async () => {
    await db.prepare(`CREATE TABLE IF NOT EXISTS attempt_items (
      id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT, source TEXT, session_id TEXT,
      exam_id TEXT, pack_uid TEXT, item_id TEXT, item_index INTEGER, correct INTEGER, skipped INTEGER,
      chosen TEXT, ms INTEGER, flagged INTEGER, revealed INTEGER, created_at INTEGER,
      UNIQUE (user_id, source, session_id, pack_uid, item_id))`).run().catch(() => {});
    await db.prepare(`CREATE TABLE IF NOT EXISTS attempt_session_markers (
      user_id TEXT, cohort_id TEXT, semester_id TEXT, source TEXT, session_id TEXT, pack_uid TEXT,
      created_at INTEGER, PRIMARY KEY (user_id, cohort_id, semester_id, source, session_id, pack_uid))`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS pack_scores (
      user_id TEXT, cohort_id TEXT, semester_id TEXT, pack_uid TEXT, attempts INTEGER,
      best_percent REAL, last_percent REAL, last_at INTEGER,
      PRIMARY KEY (user_id, cohort_id, semester_id, pack_uid))`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS score_buckets (
      cohort_id TEXT, semester_id TEXT, source TEXT, item_key TEXT, bucket INTEGER, n INTEGER,
      PRIMARY KEY (cohort_id, semester_id, source, item_key, bucket))`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS question_item_stats (
      cohort_id TEXT, semester_id TEXT, pack_uid TEXT, item_id TEXT, attempts INTEGER, correct INTEGER,
      wrong INTEGER, skipped INTEGER, ms_sum INTEGER, ms_count INTEGER, flag_count INTEGER,
      revealed_count INTEGER, options_json TEXT, time_json TEXT, updated_at INTEGER,
      PRIMARY KEY (cohort_id, semester_id, pack_uid, item_id))`).run();
    const stats: Counted = { statements: 0, rowsRead: 0, sqls: [], trips: 0 };
    const items = Array.from({ length: 200 }, (_, i) => ({
      itemId: `eff5-item-${suffix}-${i}`, correct: i % 2 === 0, skipped: false,
      chosen: "[0]", ms: 1000, flagged: false, revealed: false,
    }));
    const result = await applyAttemptBatch({
      db: counting(stats), userId: `eff5-att-${suffix}`, cohortId: "default", semesterId: "s1",
      source: "session", sessionId: `eff5-session-${suffix}`, packUid: `eff5-pack-${suffix}`,
      percent: 50, items: items as never, nowMs: Date.now(),
    });
    expect(result.inserted).toBe(200);
    // Insert batch, then score + histogram + counter increments in one
    // atomic batch: 2 trips, and the counters are never read back at all
    // (the read-modify-write this replaced lost concurrent counts).
    expect(stats.trips).toBe(2);
    expect(stats.sqls.filter((sql) => sql.includes("FROM question_item_stats"))).toHaveLength(0);
  });
});
