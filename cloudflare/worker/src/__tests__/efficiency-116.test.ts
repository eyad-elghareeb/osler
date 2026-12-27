/**
 * Efficiency round 116: three paths paid sequential D1 statements
 * where fewer carry the answer.
 *
 * 1. A semester ask read the membership, then the requestable /
 *    already-open gate — two sequential statements on every ask.
 *    One statement now, with the refusal precedence (not-a-member,
 *    then archived, then unknown semester) and the half-migrated
 *    fallbacks kept.
 * 2. The push test send read the student's devices, then their
 *    stored language — two sequential reads. One LEFT JOIN now.
 * 3. The due-count-only preference report probed for a subscribed
 *    device, then upserted — two sequential statements on a report
 *    every deck-open sends. The EXISTS guard folds the probe into
 *    the upsert; no device still writes nothing.
 *
 * Counted at the D1 boundary against a real D1, with the same
 * answers and refusals throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { readPushTestState, upsertPushPreferences } from "../push";
import {
  createSemesterRequest,
  readSemesterRequestDecision,
  resetSemesterRequestsSchemaCache,
} from "../semester-requests";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    return (env.DB as any).prepare(sql);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

const ask = (userId: string, cohortId: string, semesterId: string) =>
  createSemesterRequest(countingDb, {
    userId,
    cohortId,
    semesterId,
    homeSemesterId: null,
    nowMs: 1_700_000_000_000,
    newId: () => `eff116-req-${userId}-${semesterId}`,
  });

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of [
    "semester_requests",
    "user_semesters",
    "semesters",
    "user_cohorts",
    "cohorts",
    "push_subscriptions",
    "push_preferences",
    "users",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  resetSemesterRequestsSchemaCache();
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY)").run();
  await db.prepare("INSERT INTO users (id) VALUES ('eff116-member')").run();
  await db.prepare("CREATE TABLE cohorts (id TEXT PRIMARY KEY, status TEXT)").run();
  await db.prepare(
    "CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, semester_id TEXT, is_primary INTEGER, left_at INTEGER)",
  ).run();
  await db.prepare(
    "CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT, status TEXT, listed INTEGER)",
  ).run();
  await db.prepare("CREATE TABLE user_semesters (user_id TEXT, semester_id TEXT)").run();
  await db.prepare(
    `CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT, endpoint TEXT, p256dh TEXT, auth TEXT)`,
  ).run();
  await db.prepare(
    `CREATE TABLE push_preferences (user_id TEXT PRIMARY KEY, content_enabled INTEGER, review_enabled INTEGER,
       reminder_time TEXT, timezone TEXT, due_count INTEGER, due_reported_at INTEGER, language TEXT, updated_at INTEGER)`,
  ).run();

  await db.prepare(
    "INSERT INTO cohorts (id, status) VALUES ('eff116-live', 'active'), ('eff116-old', 'archived')",
  ).run();
  await db.prepare(
    `INSERT INTO user_cohorts (user_id, cohort_id, semester_id, is_primary, left_at) VALUES
       ('eff116-member', 'eff116-live', 'eff116-s1', 1, NULL),
       ('eff116-archived-member', 'eff116-old', NULL, 1, NULL),
       ('eff116-left', 'eff116-live', NULL, 0, 5)`,
  ).run();
  await db.prepare(
    `INSERT INTO semesters (id, cohort_id, status, listed) VALUES
       ('eff116-s1', 'eff116-live', 'active', 1),
       ('eff116-s2', 'eff116-live', 'active', 1),
       ('eff116-s3', 'eff116-live', 'active', 1),
       ('eff116-unlisted', 'eff116-live', 'active', 0)`,
  ).run();
  // s2 is already open to the member through history; s1 is the
  // membership's own pointer.
  await db.prepare(
    "INSERT INTO user_semesters (user_id, semester_id) VALUES ('eff116-member', 'eff116-s2')",
  ).run();

  await db.prepare(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES
       ('eff116-sub1', 'eff116-push', 'https://push.example/1', 'k1', 'a1'),
       ('eff116-sub2', 'eff116-push', 'https://push.example/2', 'k2', 'a2')`,
  ).run();
  await db.prepare(
    `INSERT INTO push_preferences (user_id, content_enabled, review_enabled, reminder_time, timezone, due_count, due_reported_at, language, updated_at)
     VALUES ('eff116-push', 0, 1, '07:30', 'Africa/Cairo', 4, 100, 'ar', 100)`,
  ).run();
});

describe("semester ask decision fold", () => {
  it("membership and gate ride one statement", async () => {
    seen.length = 0;
    const decision = await readSemesterRequestDecision(countingDb, {
      userId: "eff116-member",
      cohortId: "eff116-live",
      semesterId: "eff116-s3",
    });
    expect(decision.membership).toEqual({
      membership_semester_id: "eff116-s1",
      is_primary: 1,
      cohort_status: "active",
    });
    expect(decision.semesterKnown).toBe(true);
    expect(decision.alreadyOpened).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it("history-open and unlisted answers keep their shape in one statement", async () => {
    seen.length = 0;
    const opened = await readSemesterRequestDecision(countingDb, {
      userId: "eff116-member",
      cohortId: "eff116-live",
      semesterId: "eff116-s2",
    });
    expect(opened).toMatchObject({ semesterKnown: true, alreadyOpened: true });
    const unlisted = await readSemesterRequestDecision(countingDb, {
      userId: "eff116-member",
      cohortId: "eff116-live",
      semesterId: "eff116-unlisted",
    });
    expect(unlisted).toMatchObject({ semesterKnown: false, alreadyOpened: false });
    expect(seen).toHaveLength(2);
  });

  it("refusals keep their precedence and cost one statement each", async () => {
    seen.length = 0;
    expect((await ask("eff116-stranger", "eff116-live", "eff116-s3")).kind).toBe("not_a_member");
    expect((await ask("eff116-left", "eff116-live", "eff116-s3")).kind).toBe("not_a_member");
    // Archived wins over the unknown semester, as the two reads ordered it.
    expect((await ask("eff116-archived-member", "eff116-old", "eff116-nope")).kind).toBe("cohort_archived");
    expect((await ask("eff116-member", "eff116-live", "eff116-unlisted")).kind).toBe("semester_unknown");
    expect((await ask("eff116-member", "eff116-live", "eff116-s1")).kind).toBe("already_open");
    expect((await ask("eff116-member", "eff116-live", "eff116-s2")).kind).toBe("already_open");
    expect(seen).toHaveLength(6);
  });

  it("a created ask is decision + pending probe + insert (was four statements)", async () => {
    // Warm the schema memo on this db handle first: the DDL is a
    // once-per-isolate cost, not part of the ask being counted.
    await ask("eff116-member", "eff116-live", "eff116-s3");
    await (env.DB as any).prepare("DELETE FROM semester_requests WHERE user_id = 'eff116-member'").run();
    seen.length = 0;
    const created = await ask("eff116-member", "eff116-live", "eff116-s3");
    expect(created.kind).toBe("created");
    expect(seen).toHaveLength(3);
    seen.length = 0;
    const again = await ask("eff116-member", "eff116-live", "eff116-s3");
    expect(again.kind).toBe("already_pending");
    expect(seen).toHaveLength(2);
  });

  it("a database without the history table keeps the gate's per-table answer", async () => {
    const db = env.DB as any;
    await db.prepare("ALTER TABLE user_semesters RENAME TO user_semesters_eff116").run();
    try {
      const decision = await readSemesterRequestDecision(countingDb, {
        userId: "eff116-member",
        cohortId: "eff116-live",
        semesterId: "eff116-s2",
      });
      expect(decision.membership?.cohort_status).toBe("active");
      expect(decision.semesterKnown).toBe(true);
      expect(decision.alreadyOpened).toBe(false);
      // A membership refusal never reaches the missing gate table.
      expect((await ask("eff116-stranger", "eff116-live", "eff116-s3")).kind).toBe("not_a_member");
    } finally {
      await db.prepare("ALTER TABLE user_semesters_eff116 RENAME TO user_semesters").run();
    }
  });
});

describe("push test state fold", () => {
  it("devices and language ride one statement (was two)", async () => {
    seen.length = 0;
    const state = await readPushTestState(countingDb, "eff116-push");
    expect(state.language).toBe("ar");
    expect(state.subscriptions.map((s) => s.id).sort()).toEqual(["eff116-sub1", "eff116-sub2"]);
    expect(state.subscriptions[0]).not.toHaveProperty("language");
    expect(seen).toHaveLength(1);
  });

  it("no device answers empty in one statement", async () => {
    seen.length = 0;
    expect(await readPushTestState(countingDb, "eff116-nobody")).toEqual({
      subscriptions: [],
      language: null,
    });
    expect(seen).toHaveLength(1);
  });

  it("a database without preferences still answers the devices", async () => {
    const db = env.DB as any;
    await db.prepare("ALTER TABLE push_preferences RENAME TO push_preferences_eff116").run();
    try {
      const state = await readPushTestState(countingDb, "eff116-push");
      expect(state.subscriptions).toHaveLength(2);
      expect(state.language).toBeNull();
    } finally {
      await db.prepare("ALTER TABLE push_preferences_eff116 RENAME TO push_preferences").run();
    }
  });
});

describe("push due-count upsert fold", () => {
  const dueOnly = (userId: string, dueCount: number) =>
    upsertPushPreferences(countingDb, {
      userId,
      contentEnabled: null,
      reviewEnabled: null,
      reminderTime: null,
      hasReminder: false,
      timezone: null,
      dueCount,
      language: null,
      stamp: 200,
      requireSubscription: true,
    });

  it("a subscribed student's due report is one statement and keeps their choices", async () => {
    seen.length = 0;
    await dueOnly("eff116-push", 9);
    expect(seen).toHaveLength(1);
    const row = await (env.DB as any)
      .prepare("SELECT * FROM push_preferences WHERE user_id = 'eff116-push'")
      .first();
    expect(row).toMatchObject({
      content_enabled: 0,
      review_enabled: 1,
      reminder_time: "07:30",
      timezone: "Africa/Cairo",
      due_count: 9,
      due_reported_at: 200,
      language: "ar",
      updated_at: 200,
    });
  });

  it("a student with no device writes nothing, in one statement (was probe + no write)", async () => {
    seen.length = 0;
    await dueOnly("eff116-deviceless", 3);
    expect(seen).toHaveLength(1);
    const row = await (env.DB as any)
      .prepare("SELECT * FROM push_preferences WHERE user_id = 'eff116-deviceless'")
      .first();
    expect(row).toBeNull();
  });

  it("an unguarded preference save still creates the row without a device", async () => {
    seen.length = 0;
    await upsertPushPreferences(countingDb, {
      userId: "eff116-deviceless",
      contentEnabled: 1,
      reviewEnabled: 0,
      reminderTime: null,
      hasReminder: true,
      timezone: null,
      dueCount: null,
      language: "en",
      stamp: 300,
      requireSubscription: false,
    });
    expect(seen).toHaveLength(1);
    const row = await (env.DB as any)
      .prepare("SELECT * FROM push_preferences WHERE user_id = 'eff116-deviceless'")
      .first();
    expect(row).toMatchObject({ content_enabled: 1, language: "en", due_count: 0, updated_at: 300 });
  });

  it("a database without the subscriptions table answers a due report with no write", async () => {
    const db = env.DB as any;
    await db.prepare("ALTER TABLE push_subscriptions RENAME TO push_subscriptions_eff116").run();
    try {
      await dueOnly("eff116-push", 12);
      const row = await db
        .prepare("SELECT due_count FROM push_preferences WHERE user_id = 'eff116-push'")
        .first();
      expect(Number(row.due_count)).toBe(9);
    } finally {
      await db.prepare("ALTER TABLE push_subscriptions_eff116 RENAME TO push_subscriptions").run();
    }
  });
});
