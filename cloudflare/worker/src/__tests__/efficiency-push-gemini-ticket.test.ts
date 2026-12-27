/**
 * Efficiency round 111: three student-facing paths paid two statements
 * where one carries the answer.
 *
 * 1. GET /v1/push/config read the preferences, then sequentially read
 *    the subscribed-device count. One statement now (LEFT JOIN +
 *    scalar count), with the two-read fallback kept for a database
 *    missing one of the push tables.
 * 2. PUT /v1/account/gemini-key read the stored key only to answer
 *    hasKey, then updated. The UPDATE RETURNs has_key now.
 * 3. allocateTicketNumber seeded the counter, then incremented it —
 *    two writes per filing. One upsert RETURNING now, same sequence,
 *    same legacy continuation, same null on a counterless database.
 *
 * Counted at the D1 boundary against a real D1: each path sends 1
 * statement where it sent 2, with the same answers throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { saveAccountGeminiSettings } from "../ai";
import { readPushConfigState } from "../push";
import { allocateTicketNumber } from "../support";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    return (env.DB as any).prepare(sql);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of ["push_preferences", "push_subscriptions", "users", "counters", "support_tickets"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE push_preferences (user_id TEXT PRIMARY KEY, content_enabled INTEGER, review_enabled INTEGER, reminder_time TEXT, timezone TEXT, updated_at INTEGER)").run();
  await db.prepare("CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT, endpoint TEXT)").run();
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, gemini_api_key TEXT, gemini_model TEXT, gemini_max_wait INTEGER, updated_at INTEGER)").run();
  await db.prepare("CREATE TABLE counters (name TEXT PRIMARY KEY, next INTEGER NOT NULL)").run();
  await db.prepare("CREATE TABLE support_tickets (id TEXT PRIMARY KEY, ticket_no INTEGER)").run();

  await db.prepare("INSERT INTO push_preferences (user_id, content_enabled, review_enabled, reminder_time, timezone) VALUES ('eff111-a', 1, 0, '07:30', 'Africa/Cairo')").run();
  await db.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint) VALUES ('s1', 'eff111-a', 'https://push.example/1'), ('s2', 'eff111-a', 'https://push.example/2'), ('s3', 'eff111-b', 'https://push.example/3')").run();
  await db.prepare("INSERT INTO users (id, gemini_api_key) VALUES ('eff111-a', 'stored'), ('eff111-b', NULL), ('eff111-c', '')").run();
});

describe("push config fold", () => {
  it("preferences and device count ride one statement", async () => {
    seen.length = 0;
    const state = await readPushConfigState(countingDb, "eff111-a");
    expect(state).toEqual({
      subscriptions: 2,
      preferences: { contentEnabled: true, reviewEnabled: false, reminderTime: "07:30", timezone: "Africa/Cairo" },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("push_subscriptions");
    expect(seen[0]).toContain("push_preferences");
  });

  it("a student with devices but no preferences still counts them", async () => {
    seen.length = 0;
    const state = await readPushConfigState(countingDb, "eff111-b");
    expect(state).toEqual({ subscriptions: 1, preferences: null });
    expect(seen).toHaveLength(1);
  });

  it("a database missing the subscriptions table keeps the preferences half", async () => {
    const db = env.DB as any;
    await db.prepare("ALTER TABLE push_subscriptions RENAME TO push_subscriptions_eff111").run();
    try {
      const state = await readPushConfigState(countingDb, "eff111-a");
      expect(state.subscriptions).toBe(0);
      expect(state.preferences).toEqual({
        contentEnabled: true, reviewEnabled: false, reminderTime: "07:30", timezone: "Africa/Cairo",
      });
    } finally {
      await db.prepare("ALTER TABLE push_subscriptions_eff111 RENAME TO push_subscriptions").run();
    }
  });
});

describe("gemini settings fold", () => {
  it("a model-only save keeps the stored key and answers hasKey in one statement", async () => {
    seen.length = 0;
    const hasKey = await saveAccountGeminiSettings(countingDb, "eff111-a", {
      storedKey: null, model: "gemini-x", maxWait: 30, nowMs: 123,
    });
    expect(hasKey).toBe(true);
    expect(seen).toHaveLength(1);
    const row = await (env.DB as any).prepare("SELECT gemini_api_key, gemini_model, gemini_max_wait, updated_at FROM users WHERE id = 'eff111-a'").first();
    expect(row).toMatchObject({ gemini_api_key: "stored", gemini_model: "gemini-x", gemini_max_wait: 30, updated_at: 123 });
  });

  it("no stored key and none supplied answers false; an empty stored string too", async () => {
    expect(await saveAccountGeminiSettings(countingDb, "eff111-b", {
      storedKey: null, model: null, maxWait: null, nowMs: 124,
    })).toBe(false);
    expect(await saveAccountGeminiSettings(countingDb, "eff111-c", {
      storedKey: null, model: null, maxWait: null, nowMs: 125,
    })).toBe(false);
  });

  it("supplying a key stores it and answers true", async () => {
    seen.length = 0;
    expect(await saveAccountGeminiSettings(countingDb, "eff111-b", {
      storedKey: "encrypted", model: null, maxWait: null, nowMs: 126,
    })).toBe(true);
    expect(seen).toHaveLength(1);
  });
});

describe("ticket number fold", () => {
  it("allocates in one statement, in order", async () => {
    seen.length = 0;
    expect(await allocateTicketNumber(countingDb)).toBe(1);
    expect(seen).toHaveLength(1);
    expect(await allocateTicketNumber(countingDb)).toBe(2);
    expect(await allocateTicketNumber(countingDb)).toBe(3);
  });

  it("continues above pre-counter tickets and never reissues", async () => {
    const db = env.DB as any;
    await db.prepare("DELETE FROM counters").run();
    await db.prepare("INSERT INTO support_tickets (id, ticket_no) VALUES ('legacy', 41)").run();
    seen.length = 0;
    expect(await allocateTicketNumber(countingDb)).toBe(42);
    expect(seen).toHaveLength(1);
    await db.prepare("DELETE FROM support_tickets WHERE id = 'legacy'").run();
    expect(await allocateTicketNumber(countingDb)).toBe(43);
  });

  it("concurrent allocations still hand out distinct numbers", async () => {
    const db = env.DB as any;
    await db.prepare("DELETE FROM counters").run();
    await db.prepare("DELETE FROM support_tickets").run();
    const numbers = await Promise.all(Array.from({ length: 10 }, () => allocateTicketNumber(countingDb)));
    expect([...numbers].sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("a database without the counter answers null", async () => {
    const db = env.DB as any;
    await db.prepare("ALTER TABLE counters RENAME TO counters_eff111").run();
    try {
      expect(await allocateTicketNumber(countingDb)).toBeNull();
    } finally {
      await db.prepare("ALTER TABLE counters_eff111 RENAME TO counters").run();
    }
  });
});
