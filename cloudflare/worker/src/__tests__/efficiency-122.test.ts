/**
 * Efficiency round 122: five admin reads paid two statements where
 * one carries the answer.
 *
 * 1. The MCP user page and its total were two parallel reads (2 -> 1),
 *    including under the cohort-membership predicate, whose legacy
 *    retry still keys off the missing-table error naming
 *    `user_cohorts`.
 * 2. The MCP user detail's live-session count and recent content were
 *    two parallel reads (2 -> 1), through the panel user detail's
 *    fold from round 120.
 * 3. The analytics overview's range and all-time daily rollups were
 *    two scans of `analytics_daily` (2 -> 1), reading the range rows
 *    once instead of twice.
 * 4. The AI-adoption key presence and model mix were two parallel
 *    reads in each usage branch (2 -> 1).
 * 5. The question-choice all-time totals and today's count were two
 *    parallel reads over the same table (2 -> 1).
 *
 * Counted at the D1 boundary against a real D1, with the same
 * payloads, ordering, filters and empty-page totals throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  readAdminAiKeyStats,
  readAdminAnalyticsDailyRollup,
  readAdminUserSessionsAndContent,
  readMcpUserPage,
  readQuestionChoiceStatsTotals,
} from "../admin-reads";
import { usersCohortPredicate } from "../staff-scope";

const seen: string[] = [];
const metas: Array<{ rows_read?: number }> = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    const stmt: any = (env.DB as any).prepare(sql);
    const wrap = (s: any): any => ({
      bind: (...args: unknown[]) => wrap(s.bind(...args)),
      all: async () => {
        const r = await s.all();
        metas.push(r.meta ?? {});
        return r;
      },
      first: async () => s.first(),
      run: async () => s.run(),
    });
    return wrap(stmt);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

const USER_COLUMNS = "id, username, display_name, role, email, cohort_id, created_at, updated_at";

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of ["user_cohorts", "sessions", "content_objects", "users", "analytics_daily", "question_choice_stats"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(
    `CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT,
       email TEXT, cohort_id TEXT, created_at INTEGER, updated_at INTEGER,
       gemini_api_key TEXT, gemini_model TEXT)`,
  ).run();
  await db.prepare(
    "CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, left_at INTEGER)",
  ).run();
  await db.prepare(
    "CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, revoked_at INTEGER, expires_at INTEGER)",
  ).run();
  await db.prepare(
    `CREATE TABLE content_objects (id TEXT PRIMARY KEY, title TEXT, status TEXT,
       content_type TEXT, created_by TEXT, updated_at INTEGER, cohort_id TEXT)`,
  ).run();
  await db.prepare(
    "CREATE TABLE analytics_daily (day TEXT, event_type TEXT, events INTEGER)",
  ).run();
  await db.prepare(
    "CREATE TABLE question_choice_stats (uid TEXT, qid TEXT, choice INTEGER, count INTEGER, updated_at INTEGER)",
  ).run();

  await db.prepare(
    `INSERT INTO users (id, username, display_name, role, email, cohort_id, created_at, updated_at, gemini_api_key, gemini_model)
     VALUES
       ('eff122-a', 'alice', 'Alice', 'student', 'a@x', 'batch-a', 300, 310, 'k-a', 'model-a'),
       ('eff122-b', 'bob', 'Bob', 'student', NULL, 'batch-b', 200, 210, NULL, NULL),
       ('eff122-c', 'carol', 'Carol', 'content_admin', 'c@x', 'batch-a', 100, 110, 'k-c', NULL),
       ('eff122-d', 'dan', 'Dan', 'student', NULL, 'batch-a', 400, 410, NULL, NULL)`,
  ).run();
  // alice is a live member of batch-b as well as home batch-a; dan's
  // batch-a membership was left, so home alone must not list him there.
  await db.prepare(
    `INSERT INTO user_cohorts (user_id, cohort_id, left_at) VALUES
       ('eff122-a', 'batch-b', NULL),
       ('eff122-d', 'batch-a', 999)`,
  ).run();
  await db.prepare(
    `INSERT INTO sessions (id, user_id, revoked_at, expires_at) VALUES
       ('eff122-s1', 'eff122-a', NULL, 9999),
       ('eff122-s2', 'eff122-a', NULL, 9999),
       ('eff122-s3', 'eff122-a', 5, 9999),
       ('eff122-s4', 'eff122-a', NULL, 50)`,
  ).run();
  await db.prepare(
    `INSERT INTO content_objects (id, title, status, content_type, created_by, updated_at, cohort_id)
     VALUES
       ('eff122-c1', 'One', 'published', 'quiz', 'eff122-a', 300, 'batch-a'),
       ('eff122-c2', 'Two', 'draft', 'bank', 'eff122-a', 200, 'batch-b')`,
  ).run();
  await db.prepare(
    `INSERT INTO analytics_daily (day, event_type, events) VALUES
       ('2026-12-20', 'page_view', 10),
       ('2026-12-20', 'js_error', 1),
       ('2026-12-20', 'ping', 100),
       ('2026-12-25', 'page_view', 20),
       ('2026-12-25', 'api_call', 5),
       ('2026-12-25', 'ping', 50),
       ('2026-12-27', 'web_vital', 3),
       ('2026-12-27', 'route_change', 2),
       ('2026-12-27', 'js_error', 4),
       ('2026-12-28', 'page_view', 999)`,
  ).run();
  await db.prepare(
    `INSERT INTO question_choice_stats (uid, qid, choice, count, updated_at) VALUES
       ('u1', 'q1', 0, 5, 2000),
       ('u1', 'q2', 1, 7, 1000),
       ('u2', 'q1', 0, 3, 500)`,
  ).run();
});

describe("MCP user page fold", () => {
  it("page and total ride one statement under a role filter", async () => {
    seen.length = 0;
    const { rows, total } = await readMcpUserPage(countingDb, {
      columns: USER_COLUMNS,
      whereSql: " WHERE role = ?",
      params: ["student"],
      orderBy: "created_at DESC",
      limit: 2,
      offset: 0,
    });
    expect(seen).toHaveLength(1);
    expect(total).toBe(3);
    expect(rows.map((r) => r.id)).toEqual(["eff122-d", "eff122-a"]);
    expect(rows[0]).not.toHaveProperty("__total");
    expect(rows[0]).not.toHaveProperty("__present");
  });

  it("an empty page past the end still answers the honest total", async () => {
    seen.length = 0;
    const { rows, total } = await readMcpUserPage(countingDb, {
      columns: USER_COLUMNS,
      whereSql: " WHERE role = ?",
      params: ["student"],
      orderBy: "created_at DESC",
      limit: 10,
      offset: 50,
    });
    expect(seen).toHaveLength(1);
    expect(rows).toEqual([]);
    expect(total).toBe(3);
  });

  it("the cohort-membership predicate lists live members, not left ones", async () => {
    const predicate = usersCohortPredicate(["batch-a"], true);
    seen.length = 0;
    const { rows, total } = await readMcpUserPage(countingDb, {
      columns: USER_COLUMNS,
      whereSql: ` WHERE ${predicate.clause.replace(/^ AND /, "")}`,
      params: predicate.params,
      orderBy: "created_at ASC",
      limit: 10,
      offset: 0,
    });
    expect(seen).toHaveLength(1);
    // carol and alice by home cohort; dan left batch-a, bob is batch-b.
    expect(rows.map((r) => r.id)).toEqual(["eff122-c", "eff122-a"]);
    expect(total).toBe(2);
  });
});

describe("MCP user detail fold", () => {
  it("session count and content ride one statement for an instance admin", async () => {
    seen.length = 0;
    const { activeSessionCount, content } = await readAdminUserSessionsAndContent(countingDb, {
      targetId: "eff122-a",
      nowMs: 100,
      cohorts: null,
    });
    expect(seen).toHaveLength(1);
    expect(activeSessionCount).toBe(2);
    expect(content.map((c) => c.id)).toEqual(["eff122-c1", "eff122-c2"]);
  });

  it("a scoped admin sees only publish-batch content, count intact", async () => {
    seen.length = 0;
    const { activeSessionCount, content } = await readAdminUserSessionsAndContent(countingDb, {
      targetId: "eff122-a",
      nowMs: 100,
      cohorts: ["batch-b"],
    });
    expect(seen).toHaveLength(1);
    expect(activeSessionCount).toBe(2);
    expect(content.map((c) => c.id)).toEqual(["eff122-c2"]);
  });

  it("an empty publish-batch list sees no content, as IN (NULL) answered", async () => {
    seen.length = 0;
    const { activeSessionCount, content } = await readAdminUserSessionsAndContent(countingDb, {
      targetId: "eff122-a",
      nowMs: 100,
      cohorts: [],
    });
    expect(seen).toHaveLength(1);
    expect(activeSessionCount).toBe(2);
    expect(content).toEqual([]);
  });
});

describe("analytics daily rollup fold", () => {
  it("range and all-time rollups ride one scan, ping and today out", async () => {
    seen.length = 0;
    const rollup = await readAdminAnalyticsDailyRollup(countingDb, {
      sinceDay: "2026-12-25",
      todayDay: "2026-12-28",
    });
    expect(seen).toHaveLength(1);
    expect(rollup).toEqual({
      total_events: 34,
      page_views: 20,
      js_errors: 4,
      web_vitals: 3,
      api_calls: 5,
      route_changes: 2,
      all_time: 45,
    });
  });

  it("reads fewer rows than the two scans it replaces", async () => {
    const db = env.DB as any;
    const range = await db.prepare(
      "SELECT COALESCE(SUM(events), 0) AS total_events FROM analytics_daily WHERE day >= ? AND day < ? AND event_type != 'ping'",
    ).bind("2026-12-25", "2026-12-28").all();
    const all = await db.prepare(
      "SELECT COALESCE(SUM(events), 0) AS n FROM analytics_daily WHERE day < ? AND event_type != 'ping'",
    ).bind("2026-12-28").all();
    const twoScans = (range.meta?.rows_read ?? 0) + (all.meta?.rows_read ?? 0);
    seen.length = 0;
    metas.length = 0;
    // The helper answers with first(); count its rows through the
    // same statement shape via all() on the counting wrapper is not
    // exposed, so measure the statement the helper ran.
    const rollup = await readAdminAnalyticsDailyRollup(countingDb, {
      sinceDay: "2026-12-25",
      todayDay: "2026-12-28",
    });
    expect(seen).toHaveLength(1);
    expect(rollup.all_time).toBe(45);
    const folded = await db.prepare(seen[0]).bind(
      "2026-12-25", "2026-12-25", "2026-12-25", "2026-12-25", "2026-12-25", "2026-12-25", "2026-12-28",
    ).all();
    expect(folded.meta?.rows_read ?? 0).toBeLessThan(twoScans);
  });

  it("an empty rollup table answers zeroes", async () => {
    await (env.DB as any).prepare("DELETE FROM analytics_daily").run();
    seen.length = 0;
    const rollup = await readAdminAnalyticsDailyRollup(countingDb, {
      sinceDay: "2026-12-25",
      todayDay: "2026-12-28",
    });
    expect(seen).toHaveLength(1);
    expect(rollup).toEqual({
      total_events: 0,
      page_views: 0,
      js_errors: 0,
      web_vitals: 0,
      api_calls: 0,
      route_changes: 0,
      all_time: 0,
    });
  });
});

describe("question-choice totals fold", () => {
  it("all-time totals and today's count ride one statement", async () => {
    seen.length = 0;
    const totals = await readQuestionChoiceStatsTotals(countingDb, 1000);
    expect(seen).toHaveLength(1);
    // updated_at >= 1000 is today, boundary included.
    expect(totals).toEqual({ total: 3, total_responses: 15, today: 2 });
  });

  it("an empty table answers zeroes", async () => {
    await (env.DB as any).prepare("DELETE FROM question_choice_stats").run();
    seen.length = 0;
    const totals = await readQuestionChoiceStatsTotals(countingDb, 1000);
    expect(seen).toHaveLength(1);
    expect(totals).toEqual({ total: 0, total_responses: 0, today: 0 });
  });
});

describe("AI key stats fold", () => {
  it("key presence and model mix ride one statement, null model kept", async () => {
    seen.length = 0;
    const stats = await readAdminAiKeyStats(countingDb);
    expect(seen).toHaveLength(1);
    expect(stats.totalUsers).toBe(4);
    expect(stats.usersWithKey).toBe(2);
    expect(stats.models).toHaveLength(2);
    expect(stats.models).toContainEqual({ model: "model-a", users: 1 });
    expect(stats.models).toContainEqual({ model: null, users: 1 });
  });

  it("the model mix caps at the top 10 by user count", async () => {
    const db = env.DB as any;
    const extra: string[] = [];
    // model-00 gets 12 holders down to model-11 with 1: the top 10 are
    // model-00..model-09 plus the two seeded singletons compete for
    // the last slot, so assert the cap and the clear winners only.
    let n = 0;
    for (let m = 0; m < 12; m++) {
      for (let i = 0; i < 12 - m; i++) {
        extra.push(`('eff122-x${n++}', 'x${n}', 'X', 'student', NULL, 'batch-a', 1, 1, 'k', 'model-${String(m).padStart(2, "0")}')`);
      }
    }
    await db.prepare(
      `INSERT INTO users (id, username, display_name, role, email, cohort_id, created_at, updated_at, gemini_api_key, gemini_model)
       VALUES ${extra.join(",")}`,
    ).run();
    seen.length = 0;
    const stats = await readAdminAiKeyStats(countingDb);
    expect(seen).toHaveLength(1);
    expect(stats.totalUsers).toBe(4 + n);
    expect(stats.usersWithKey).toBe(2 + n);
    expect(stats.models).toHaveLength(10);
    expect(stats.models[0]).toEqual({ model: "model-00", users: 12 });
    expect(stats.models[1]).toEqual({ model: "model-01", users: 11 });
    expect(stats.models.map((m) => m.users)).toEqual(
      [...stats.models.map((m) => m.users)].sort((a, b) => b - a),
    );
  });

  it("an empty users table answers zeroes and no models", async () => {
    await (env.DB as any).prepare("DELETE FROM users").run();
    seen.length = 0;
    const stats = await readAdminAiKeyStats(countingDb);
    expect(seen).toHaveLength(1);
    expect(stats).toEqual({ totalUsers: 0, usersWithKey: 0, models: [] });
  });
});

describe("legacy membership retry", () => {
  it("a pre-membership database still fails naming user_cohorts", async () => {
    await (env.DB as any).prepare("DROP TABLE user_cohorts").run();
    const predicate = usersCohortPredicate(["batch-a"], true);
    await expect(
      readMcpUserPage(countingDb, {
        columns: USER_COLUMNS,
        whereSql: ` WHERE ${predicate.clause.replace(/^ AND /, "")}`,
        params: predicate.params,
        orderBy: "created_at DESC",
        limit: 10,
        offset: 0,
      }),
    ).rejects.toThrow(/no such table:\s*user_cohorts/);
  });
});
