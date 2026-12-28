/**
 * Student push separation between sibling semesters of one batch.
 *
 * A semester-stamped content/exam event must reach only the students
 * whose current pointer in that batch sits in that semester — the
 * membership pointer first, the legacy `users.semester_id` mirror
 * only where the pointer is unset or no membership row exists (the
 * staff-scope `targetInSemester` rule). History does not count:
 * having opened a semester (`user_semesters`) is not being in it,
 * and a left membership is a removal, not a recipient. A batch-wide
 * event (semester NULL) still reaches the whole batch.
 *
 * Before this, push events carried cohort only: a semester exam
 * announcement fanned out to the whole cohort (the sibling-semester
 * leak), and semester content was suppressed entirely at the publish
 * doors because there was no slice to aim it at.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { queueContentPublished, queueExamPublished, runPushCron, syncExamPublished } from "../push";
import adminSource from "../admin.ts?raw";
import contentSource from "../content.ts?raw";
import examsSource from "../exams.ts?raw";
import migration0076 from "../../migrations/0076_push_event_semester.sql?raw";

const db = () => (env as any).DB as D1Database;
const b64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

let vapid: { publicKey: string; privateKey: string };
let uaPublicB64: string;

const pushEnv = () => ({
  DB: db(),
  VAPID_PUBLIC_KEY: vapid.publicKey,
  VAPID_PRIVATE_KEY: vapid.privateKey,
  VAPID_SUBJECT: "mailto:test@example.com",
  PUSH_CRON_ENABLED: "true",
}) as never;

function mockFetch() {
  const sent: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    sent.push(String(url).split("/").pop()!);
    return new Response(null, { status: 201 });
  }) as never;
  return { sent, restore: () => { globalThis.fetch = original; } };
}

/** One subscribed student per audience case; sub id = `sub-<name>`. */
async function seedAudience() {
  const nowMs = Date.now();
  // [name, home cohort, home semester, memberships [cohort, semester, left]]
  const students: Array<[string, string, string | null, Array<[string, string | null, boolean]>]> = [
    ["s9-member", "batch-10", null, [["batch-10", "s9", false], ["batch-11", "sx", false]]],
    ["s10-sibling", "batch-10", "s10", [["batch-10", "s10", false]]],
    ["s9-null-pointer", "batch-10", "s9", [["batch-10", null, false]]],
    ["s9-legacy", "batch-10", "s9", []],
    ["s9-left", "batch-10", "s9", [["batch-10", "s9", true]]],
    ["batch-no-semester", "batch-10", null, [["batch-10", null, false]]],
    ["other-batch", "batch-11", "s9", [["batch-11", "s9", false]]],
    ["opened-only", "batch-10", "s10", [["batch-10", "s10", false]]],
  ];
  const stmts: D1PreparedStatement[] = [];
  for (const [name, homeCohort, homeSemester, memberships] of students) {
    stmts.push(db().prepare("INSERT INTO users (id, cohort_id, semester_id) VALUES (?, ?, ?)")
      .bind(name, homeCohort, homeSemester));
    for (const [cohort, semester, left] of memberships) {
      stmts.push(db().prepare(
        "INSERT INTO user_cohorts (user_id, cohort_id, semester_id, left_at) VALUES (?, ?, ?, ?)",
      ).bind(name, cohort, semester, left ? nowMs : null));
    }
    stmts.push(db().prepare(
      `INSERT INTO push_preferences (user_id, content_enabled, review_enabled, language, updated_at)
       VALUES (?, 1, 0, 'en', ?)`,
    ).bind(name, nowMs));
    stmts.push(db().prepare(
      "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(`sub-${name}`, name, `https://web.push.apple.com/sub-${name}`, uaPublicB64,
      b64(crypto.getRandomValues(new Uint8Array(16))), nowMs, nowMs));
  }
  // Opened s9 in the past, currently sitting in s10: history, not membership.
  stmts.push(db().prepare(
    "INSERT INTO user_semesters (user_id, semester_id, joined_at, left_at) VALUES ('opened-only', 's9', ?, NULL)",
  ).bind(nowMs));
  await db().batch(stmts);
}

beforeEach(async () => {
  if (!vapid) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    vapid = {
      publicKey: b64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
      privateKey: jwk.d!,
    };
    const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    uaPublicB64 = b64(new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey)));
  }
  for (const table of ["push_events", "push_subscriptions", "push_preferences", "user_semesters", "user_cohorts", "users"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  await db().batch([
    db().prepare("CREATE TABLE users (id TEXT PRIMARY KEY, cohort_id TEXT, semester_id TEXT)"),
    db().prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, semester_id TEXT, left_at INTEGER)"),
    db().prepare("CREATE TABLE user_semesters (user_id TEXT, semester_id TEXT, joined_at INTEGER, left_at INTEGER)"),
    db().prepare(`CREATE TABLE push_subscriptions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
    db().prepare(`CREATE TABLE push_preferences (
      user_id TEXT PRIMARY KEY, content_enabled INTEGER NOT NULL DEFAULT 1,
      review_enabled INTEGER NOT NULL DEFAULT 0, reminder_time TEXT, timezone TEXT,
      due_count INTEGER NOT NULL DEFAULT 0, due_reported_at INTEGER, language TEXT,
      updated_at INTEGER NOT NULL)`),
    db().prepare(`CREATE TABLE push_events (
      event_key TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
      body TEXT NOT NULL, navigate TEXT NOT NULL, cohort_id TEXT, semester_id TEXT,
      created_at INTEGER NOT NULL, sent_at INTEGER,
      user_id TEXT, fanout_cursor TEXT, claimed_at INTEGER,
      claim_token TEXT, fanout_attempts INTEGER NOT NULL DEFAULT 0)`),
  ]);
  await seedAudience();
});

describe("student push semester scope", () => {
  it("semester content reaches that semester only, never the sibling", async () => {
    await queueContentPublished(pushEnv(), {
      objectId: "pack-s9", title: "S9 ENT notes", cohortId: "batch-10", semesterId: "s9",
    } as never);
    const row = await db().prepare("SELECT cohort_id, semester_id FROM push_events").first<any>();
    expect(row).toMatchObject({ cohort_id: "batch-10", semester_id: "s9" });

    const mock = mockFetch();
    try {
      const result = await runPushCron(pushEnv());
      expect(result.events).toBe(1);
      expect(mock.sent.sort()).toEqual([
        "sub-s9-legacy", "sub-s9-member", "sub-s9-null-pointer",
      ]);
    } finally { mock.restore(); }
  }, 30_000);

  it("batch-wide content still reaches the whole batch", async () => {
    await queueContentPublished(pushEnv(), {
      objectId: "pack-batch", title: "Batch announcement pack", cohortId: "batch-10", semesterId: null,
    } as never);
    const mock = mockFetch();
    try {
      const result = await runPushCron(pushEnv());
      expect(result.events).toBe(1);
      expect(mock.sent.sort()).toEqual([
        "sub-batch-no-semester", "sub-opened-only", "sub-s10-sibling",
        "sub-s9-legacy", "sub-s9-member", "sub-s9-null-pointer",
      ]);
    } finally { mock.restore(); }
  }, 30_000);

  it("semester exam queue and sync carry the slice, and fan-out follows it", async () => {
    await queueExamPublished(pushEnv(), {
      examId: "exam-s9", title: "S9 final", cohortId: "batch-10", semesterId: "s9", availableFrom: null,
    } as never);
    let row = await db().prepare("SELECT cohort_id, semester_id FROM push_events WHERE event_key = 'exam:exam-s9'").first<any>();
    expect(row).toMatchObject({ cohort_id: "batch-10", semester_id: "s9" });

    // An edit that re-slices the pending announcement moves the audience.
    await syncExamPublished(pushEnv(), {
      examId: "exam-s9", title: "S10 final", cohortId: "batch-10", semesterId: "s10", availableFrom: null,
    } as never);
    row = await db().prepare("SELECT body, semester_id FROM push_events WHERE event_key = 'exam:exam-s9'").first<any>();
    expect(row).toMatchObject({ body: "S10 final", semester_id: "s10" });

    const mock = mockFetch();
    try {
      await runPushCron(pushEnv());
      expect(mock.sent.sort()).toEqual(["sub-opened-only", "sub-s10-sibling"]);
    } finally { mock.restore(); }
  }, 30_000);

  it("pre-migration database: semester events fail closed, batch-wide still queue and send", async () => {
    await db().prepare("DROP TABLE push_events").run();
    await db().prepare(`CREATE TABLE push_events (
      event_key TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
      body TEXT NOT NULL, navigate TEXT NOT NULL, cohort_id TEXT,
      created_at INTEGER NOT NULL, sent_at INTEGER,
      user_id TEXT, fanout_cursor TEXT, claimed_at INTEGER,
      claim_token TEXT, fanout_attempts INTEGER NOT NULL DEFAULT 0)`).run();

    await queueContentPublished(pushEnv(), {
      objectId: "pack-s9-old", title: "S9 notes", cohortId: "batch-10", semesterId: "s9",
    } as never);
    await queueExamPublished(pushEnv(), {
      examId: "exam-s9-old", title: "S9 final", cohortId: "batch-10", semesterId: "s9", availableFrom: null,
    } as never);
    // No cohort-wide fallback row for a semester slice that cannot be stored.
    expect((await db().prepare("SELECT COUNT(*) AS n FROM push_events").first<any>()).n).toBe(0);

    // A semester exam announcement queued cohort-wide before the
    // column existed must not survive a sync that cannot narrow it:
    // the sync tombstones it instead of leaving the leak pending.
    await db().prepare(
      "INSERT INTO push_events (event_key, kind, title, body, navigate, cohort_id, created_at) VALUES ('exam:exam-pending-old', 'exam', 'New exam published', 'S9 final', '/', 'batch-10', ?)",
    ).bind(Date.now()).run();
    await syncExamPublished(pushEnv(), {
      examId: "exam-pending-old", title: "S9 final", cohortId: "batch-10", semesterId: "s9", availableFrom: null,
    } as never);
    const tombstoned = await db().prepare(
      "SELECT sent_at FROM push_events WHERE event_key = 'exam:exam-pending-old'",
    ).first<any>();
    expect(tombstoned.sent_at).not.toBeNull();
    await db().prepare("DELETE FROM push_events WHERE event_key = 'exam:exam-pending-old'").run();

    await queueContentPublished(pushEnv(), {
      objectId: "pack-batch-old", title: "Batch pack", cohortId: "batch-10", semesterId: null,
    } as never);
    expect((await db().prepare("SELECT COUNT(*) AS n FROM push_events").first<any>()).n).toBe(1);

    const mock = mockFetch();
    try {
      const result = await runPushCron(pushEnv());
      expect(result.events).toBe(1);
      expect(mock.sent).toHaveLength(6);
      expect(mock.sent).not.toContain("sub-other-batch");
      expect(mock.sent).not.toContain("sub-s9-left");
    } finally { mock.restore(); }
  }, 30_000);

  it("every publish door passes the semester instead of suppressing semester content", () => {
    for (const src of [contentSource, adminSource] as string[]) {
      expect(src).not.toContain("!(obj.semester_id ?? env.SEMESTER)");
      expect(src).toContain("semesterId: obj.semester_id ?? null");
    }
    const exams = examsSource as string;
    expect(exams).toContain("semesterId: obj.semester_id ?? null");
    expect(exams).toContain("semesterId: exam.semester_id ?? null");
  });

  it("migration 0076 adds the slice and drops pending cohort-wide exam announcements", () => {
    // Pending exam rows queued before the column existed carry no
    // slice and cannot be narrowed from the core DB (exams live in
    // EXAMS_DB), so the migration tombstones them rather than let a
    // semester exam fan out cohort-wide after the deploy.
    const sql = migration0076 as string;
    expect(sql).toContain("ALTER TABLE push_events ADD COLUMN semester_id TEXT");
    expect(sql).toMatch(/UPDATE push_events\s+SET sent_at[\s\S]*kind = 'exam' AND sent_at IS NULL/);
  });
});
