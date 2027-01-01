import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { applyAttemptBatch, type AttemptItemInput } from "../attempts";
import { applyBaselineSchema, seedScope } from "./helpers/schema";

/**
 * Security round 3 — fabricated attempts through the ingest door.
 *
 * The sync path bounds one account's influence on the shared aggregates
 * (question_item_stats, the peer histogram) to 20 sessions per pack per day.
 * POST /v1/attempts wrote into the SAME aggregates with no per-account bound
 * at all (30 requests/minute, each minting a fresh sessionId): one student
 * could stuff a pack's peer histogram and per-question counters at will, and
 * could label the fabrication source="exam" with an arbitrary examId even
 * though official exams are graded server-side in the exams DB and no client
 * reports them here.
 */

const db = () => (env as any).DB as D1Database;
const DAY = 86_400_000;
const today = Math.floor(Date.now() / DAY) * DAY + 3_600_000;

const item = (sessionId: string, packUid: string): AttemptItemInput => ({
  source: "session",
  sessionId,
  packUid,
  itemId: "q1",
  itemIndex: 0,
  correct: true,
  skipped: false,
  chosen: "1",
  ms: 1_000,
  flagged: false,
  revealed: false,
});

beforeAll(async () => {
  await applyBaselineSchema(db());
  await seedScope(db());
});

async function makeUser(userId: string) {
  await db().prepare(
    `INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at, updated_at)
     VALUES (?, ?, 'Student', 'hash', 'salt', 1000, 1000)`,
  ).bind(userId, userId).run();
  return userId;
}

describe("attempt ingest contribution bound", () => {
  it("stops moving the peer histogram and item counters past 20 sessions per pack per day", async () => {
    const packUid = `r3-pack-${crypto.randomUUID()}`;
    const userId = await makeUser(`r3-stuffer-${crypto.randomUUID()}`);
    for (let i = 0; i < 20; i++) {
      await db().prepare(
        `INSERT INTO attempt_session_markers (user_id, cohort_id, semester_id, source, session_id, pack_uid, created_at)
         VALUES (?, 'b1', 'sem-7', 'session', ?, ?, ?)`,
      ).bind(userId, `seed-${i}`, packUid, today).run();
    }
    const applied = await applyAttemptBatch({
      db: db(), userId, cohortId: "b1", semesterId: "sem-7", source: "session",
      sessionId: "one-too-many", packUid, percent: 100,
      items: [item("one-too-many", packUid)], nowMs: today + 1_000,
    });
    // The items themselves still land (the student's own record), but the
    // shared aggregates do not move.
    expect(applied.inserted).toBe(1);
    const buckets = await db().prepare(
      "SELECT COALESCE(SUM(n), 0) AS n FROM score_buckets WHERE item_key = ?",
    ).bind(packUid).first<{ n: number }>();
    expect(Number(buckets?.n)).toBe(0);
    const stats = await db().prepare(
      "SELECT COUNT(*) AS n FROM question_item_stats WHERE pack_uid = ?",
    ).bind(packUid).first<{ n: number }>();
    expect(Number(stats?.n)).toBe(0);
  });

  it("still counts a session inside the bound", async () => {
    const packUid = `r3-pack-ok-${crypto.randomUUID()}`;
    const userId = await makeUser(`r3-normal-${crypto.randomUUID()}`);
    const applied = await applyAttemptBatch({
      db: db(), userId, cohortId: "b1", semesterId: "sem-7", source: "session",
      sessionId: "normal-1", packUid, percent: 100,
      items: [item("normal-1", packUid)], nowMs: today + 2_000,
    });
    expect(applied.inserted).toBe(1);
    const buckets = await db().prepare(
      "SELECT COALESCE(SUM(n), 0) AS n FROM score_buckets WHERE item_key = ?",
    ).bind(packUid).first<{ n: number }>();
    expect(Number(buckets?.n)).toBe(1);
  });

  it("refuses a client-fabricated exam attempt outright", async () => {
    const packUid = `r3-pack-exam-${crypto.randomUUID()}`;
    const applied = await applyAttemptBatch({
      db: db(), userId: await makeUser(`r3-faker-${crypto.randomUUID()}`), cohortId: "b1", semesterId: "sem-7",
      source: "exam", sessionId: "fake-exam", packUid, examId: "some-official-exam",
      percent: 100, items: [{ ...item("fake-exam", packUid), source: "exam" }], nowMs: today + 3_000,
    });
    expect(applied.inserted).toBe(0);
    expect(applied.refused.length).toBeGreaterThan(0);
    const rows = await db().prepare(
      "SELECT COUNT(*) AS n FROM attempt_items WHERE pack_uid = ?",
    ).bind(packUid).first<{ n: number }>();
    expect(Number(rows?.n)).toBe(0);
    const buckets = await db().prepare(
      "SELECT COALESCE(SUM(n), 0) AS n FROM score_buckets WHERE item_key = ?",
    ).bind(packUid).first<{ n: number }>();
    expect(Number(buckets?.n)).toBe(0);
  });
});
