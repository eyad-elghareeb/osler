import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { applyAttemptBatch, type AttemptItemInput } from "../attempts";
import { applyBaselineSchema, seedScope } from "./helpers/schema";

/**
 * The idempotency, against the REAL schema in a real SQLite.
 *
 * The unit tests around `applyAttemptBatch` use a stub whose `changes` value is
 * whatever the test hands it, so they cannot tell `INSERT OR IGNORE` from
 * `INSERT` — a stubbed zero is a zero either way. That is a test that cannot
 * fail for the reason it was written, which is worse than no test at all.
 *
 * So this file applies the seven migration files themselves and lets the
 * database answer: a replayed session must leave ONE row, and must not move the
 * peer count. Remove the `OR IGNORE` and the second call throws on the UNIQUE
 * constraint, which is exactly the failure this file exists to catch.
 */

const db = () => (env as any).DB as D1Database;

const ITEM: AttemptItemInput = {
  source: "session",
  sessionId: "session-1",
  packUid: "pack-a",
  itemId: "q1",
  itemIndex: 0,
  correct: true,
  skipped: false,
  chosen: "1",
  ms: 6_000,
  flagged: false,
  revealed: false,
};

beforeAll(async () => {
  await applyBaselineSchema(db());
  await seedScope(db());
});

describe("the real schema", () => {
  it("refuses a second row for the same attempt, which is what makes a replay safe", async () => {
    const insert = () => db().prepare(
      `INSERT INTO attempt_items (id, user_id, cohort_id, semester_id, source, session_id, pack_uid, item_id, created_at)
       VALUES (?, 'u1', 'b1', 'sem-7', 'session', 'session-x', 'pack-a', 'q1', 1000)`,
    ).bind(crypto.randomUUID()).run();
    await insert();
    await expect(insert()).rejects.toThrow();
  });
});

describe("applyAttemptBatch against the real schema", () => {
  const run = () => applyAttemptBatch({
    db: db(),
    userId: "u1",
    cohortId: "b1",
    semesterId: "sem-7",
    source: "session",
    sessionId: "session-1",
    packUid: "pack-a",
    percent: 80,
    items: [ITEM],
    nowMs: 2_000,
  });

  it("records the session once and reports the replay as a duplicate", async () => {
    const first = await run();
    expect(first).toMatchObject({ inserted: 1, duplicates: 0 });

    const second = await run();
    expect(second).toMatchObject({ inserted: 0, duplicates: 1 });

    const rows = await db().prepare("SELECT COUNT(*) AS n FROM attempt_items WHERE session_id = 'session-1'").first<{ n: number }>();
    expect(Number(rows?.n)).toBe(1);
  });

  it("does not move the peer count when the session is replayed", async () => {
    const rows = await db().prepare("SELECT COALESCE(SUM(n), 0) AS n FROM score_buckets WHERE cohort_id = 'b1'").first<{ n: number }>();
    expect(Number(rows?.n)).toBe(1);
  });

  it("writes the pack score and the per-question counters on the first pass", async () => {
    const score = await db().prepare(
      "SELECT attempts, last_percent FROM pack_scores WHERE user_id = 'u1' AND cohort_id = 'b1' AND semester_id = 'sem-7' AND pack_uid = 'pack-a'",
    ).first<{ attempts: number; last_percent: number }>();
    expect(Number(score?.attempts)).toBe(1);
    expect(Number(score?.last_percent)).toBe(80);

    const stats = await db().prepare(
      "SELECT attempts, correct, ms_count FROM question_item_stats WHERE cohort_id = 'b1' AND semester_id = 'sem-7' AND pack_uid = 'pack-a' AND item_id = 'q1'",
    ).first<{ attempts: number; correct: number; ms_count: number }>();
    expect(Number(stats?.attempts)).toBe(1);
    expect(Number(stats?.correct)).toBe(1);
    expect(Number(stats?.ms_count)).toBe(1);
  });

});

describe("a partial replay", () => {
  it("folds only the items that landed into the per-question counters", async () => {
    const item = (itemId: string): AttemptItemInput => ({ ...ITEM, sessionId: "session-partial", itemId });
    const runPartial = (items: AttemptItemInput[]) => applyAttemptBatch({
      db: db(),
      userId: "u1",
      cohortId: "b1",
      semesterId: "sem-7",
      source: "session",
      sessionId: "session-partial",
      packUid: "pack-partial",
      percent: 50,
      items,
      nowMs: 3_000,
    });
    // First pass lands q1 only; the retry carries q1 (duplicate) and q2 (new).
    await runPartial([item("q1")]);
    const second = await runPartial([item("q1"), item("q2")]);
    expect(second).toMatchObject({ inserted: 1, duplicates: 1 });

    const stats = await db().prepare(
      "SELECT item_id, attempts FROM question_item_stats WHERE pack_uid = 'pack-partial' ORDER BY item_id",
    ).all<{ item_id: string; attempts: number }>();
    // q1 was counted once, on the first pass — not again by the retry.
    expect((stats.results ?? []).map((r) => [r.item_id, Number(r.attempts)])).toEqual([["q1", 1], ["q2", 1]]);
  });

  it("counts the session once in pack_scores and the histogram, however many partial replays land items", async () => {
    const item = (itemId: string): AttemptItemInput => ({ ...ITEM, sessionId: "session-marker", itemId });
    const runMarker = (items: AttemptItemInput[], percent: number) => applyAttemptBatch({
      db: db(),
      userId: "u1",
      cohortId: "b1",
      semesterId: "sem-7",
      source: "session",
      sessionId: "session-marker",
      packUid: "pack-marker",
      percent,
      items,
      nowMs: 4_000,
    });
    await runMarker([item("q1")], 50);
    // Two partial replays, each landing a new item and reporting a
    // different percent: neither may move the score or the peer set.
    await runMarker([item("q1"), item("q2")], 90);
    await runMarker([item("q2"), item("q3")], 10);

    const score = await db().prepare(
      "SELECT attempts, best_percent, last_percent FROM pack_scores WHERE user_id = 'u1' AND pack_uid = 'pack-marker'",
    ).first<{ attempts: number; best_percent: number; last_percent: number }>();
    expect(Number(score?.attempts)).toBe(1);
    expect(Number(score?.best_percent)).toBe(50);
    expect(Number(score?.last_percent)).toBe(50);

    const buckets = await db().prepare(
      "SELECT COALESCE(SUM(n), 0) AS n FROM score_buckets WHERE item_key = 'pack-marker'",
    ).first<{ n: number }>();
    expect(Number(buckets?.n)).toBe(1);

    // The items themselves all landed and folded exactly once.
    const stats = await db().prepare(
      "SELECT item_id, attempts FROM question_item_stats WHERE pack_uid = 'pack-marker' ORDER BY item_id",
    ).all<{ item_id: string; attempts: number }>();
    expect((stats.results ?? []).map((r) => [r.item_id, Number(r.attempts)])).toEqual([["q1", 1], ["q2", 1], ["q3", 1]]);
  });

  it("a genuinely new session on the same pack still counts", async () => {
    const item: AttemptItemInput = { ...ITEM, sessionId: "session-marker-2", itemId: "q1" };
    await applyAttemptBatch({
      db: db(),
      userId: "u1",
      cohortId: "b1",
      semesterId: "sem-7",
      source: "session",
      sessionId: "session-marker-2",
      packUid: "pack-marker",
      percent: 70,
      items: [item],
      nowMs: 5_000,
    });
    const score = await db().prepare(
      "SELECT attempts, last_percent FROM pack_scores WHERE user_id = 'u1' AND pack_uid = 'pack-marker'",
    ).first<{ attempts: number; last_percent: number }>();
    expect(Number(score?.attempts)).toBe(2);
    expect(Number(score?.last_percent)).toBe(70);
  });
});

describe("concurrent sessions on the same item", () => {
  it("both land in the per-question counters, neither overwrites the other", async () => {
    const runFor = (userId: string, sessionId: string, percent: number) => applyAttemptBatch({
      db: db(),
      userId,
      cohortId: "b1",
      semesterId: "sem-7",
      source: "session",
      sessionId,
      packUid: "pack-race",
      percent,
      items: [{ ...ITEM, sessionId, packUid: "pack-race", itemId: "q1", chosen: "2", ms: 20_000 }],
      nowMs: 6_000,
    });
    for (const u of ["u-race-1", "u-race-2"]) {
      await db().prepare("INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, 'Student', 'hash', 'salt', 1000, 1000)").bind(u, u).run();
    }
    // A hall finishing together: both passes read the counters before
    // either writes, so an absolute read-modify-write loses one student.
    await Promise.all([runFor("u-race-1", "session-race-1", 80), runFor("u-race-2", "session-race-2", 80)]);
    const stats = await db().prepare(
      "SELECT attempts, correct, ms_sum, ms_count, options_json, time_json FROM question_item_stats WHERE pack_uid = 'pack-race' AND item_id = 'q1'",
    ).first<any>();
    expect(Number(stats?.attempts)).toBe(2);
    expect(Number(stats?.correct)).toBe(2);
    expect(Number(stats?.ms_sum)).toBe(40_000);
    expect(Number(stats?.ms_count)).toBe(2);
    expect(JSON.parse(stats.options_json)[2][8]).toBe(2);
    expect(JSON.parse(stats.time_json)[2]).toBe(2);
  });

  it("a session with no percent does not erase the last score", async () => {
    const runNull = (sessionId: string, percent: number | null) => applyAttemptBatch({
      db: db(),
      userId: "u1",
      cohortId: "b1",
      semesterId: "sem-7",
      source: "session",
      sessionId,
      packUid: "pack-nullpct",
      percent,
      items: [{ ...ITEM, sessionId, packUid: "pack-nullpct", itemId: "q1" }],
      nowMs: 7_000,
    });
    await runNull("session-nullpct-1", 80);
    await runNull("session-nullpct-2", null);
    const score = await db().prepare(
      "SELECT attempts, best_percent, last_percent FROM pack_scores WHERE user_id = 'u1' AND pack_uid = 'pack-nullpct'",
    ).first<any>();
    expect(Number(score?.attempts)).toBe(2);
    expect(Number(score?.best_percent)).toBe(80);
    expect(Number(score?.last_percent)).toBe(80);
  });
});

describe("a counter row written before the delta shape", () => {
  it("pads a short legacy matrix instead of dropping the new cell", async () => {
    await db().prepare(
      `INSERT INTO question_item_stats (cohort_id, semester_id, pack_uid, item_id, attempts, correct, options_json, time_json, updated_at)
       VALUES ('b1', 'sem-7', 'pack-legacy', 'q1', 3, 2, '[[0,0,0,0,0,0,0,0,1,0]]', '[2]', 1000)`,
    ).run();
    await applyAttemptBatch({
      db: db(), userId: "u1", cohortId: "b1", semesterId: "sem-7", source: "session",
      sessionId: "session-legacy", packUid: "pack-legacy", percent: 80,
      items: [{ ...ITEM, sessionId: "session-legacy", packUid: "pack-legacy", itemId: "q1", chosen: "4", ms: 90_000 }],
      nowMs: 8_000,
    });
    const stats = await db().prepare(
      "SELECT attempts, correct, options_json, time_json FROM question_item_stats WHERE pack_uid = 'pack-legacy' AND item_id = 'q1'",
    ).first<any>();
    expect(Number(stats?.attempts)).toBe(4);
    expect(Number(stats?.correct)).toBe(3);
    const options = JSON.parse(stats.options_json);
    expect(options[0][8]).toBe(1);
    expect(options[4][8]).toBe(1);
    const times = JSON.parse(stats.time_json);
    expect(times[0]).toBe(2);
    expect(times[4]).toBe(1);
  });
});
