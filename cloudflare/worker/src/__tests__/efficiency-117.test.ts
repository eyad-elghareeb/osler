/**
 * Efficiency round 117: three paths paid two D1 statements where one
 * carries the answer.
 *
 * 1. Minting a session read the primary membership and the
 *    global-grant probe as a two-statement batch. Two scalar answers
 *    about the same account ride one statement now, membership still
 *    winning over a global grant.
 * 2. The memoised announcements read fetched the visible rows and
 *    the next publish/expire boundary as a two-statement batch. The
 *    boundary is a one-row CTE LEFT JOINed to the rows now, so an
 *    empty scope still wakes at its first scheduled publish.
 * 3. The semester-request queue listed its rows and counted the
 *    pending ones as a two-statement batch. The count is a one-row
 *    CTE riding on every listed row now; an empty list is zero
 *    pending by construction, since count and list share a scope.
 *
 * Counted at the D1 boundary against a real D1, with the same
 * answers throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { clearAnnouncementsRouteMemo, readAnnouncementsMemoised } from "../announcements";
import { listSemesterRequests } from "../semester-requests";
import { resolveSessionCohort } from "../session-scope";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    return (env.DB as any).prepare(sql);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

const T0 = 1_700_000_000_000;

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of [
    "semester_requests",
    "announcements",
    "staff_grants",
    "user_cohorts",
    "semesters",
    "cohorts",
    "users",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, email TEXT)").run();
  await db.prepare("INSERT INTO users (id, username, display_name, email) VALUES ('eff117-u1', 'eff117-u1', 'Eff One', 'one@example.test')").run();
  await db.prepare("CREATE TABLE cohorts (id TEXT PRIMARY KEY, label TEXT)").run();
  await db.prepare("INSERT INTO cohorts (id, label) VALUES ('eff117-b1', 'Batch One'), ('eff117-b2', 'Batch Two')").run();
  await db.prepare("CREATE TABLE semesters (id TEXT PRIMARY KEY, slug TEXT, label TEXT)").run();
  await db.prepare("INSERT INTO semesters (id, slug, label) VALUES ('eff117-s1', 's1', 'Semester One')").run();
  await db.prepare(
    "CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, is_primary INTEGER, joined_at INTEGER, left_at INTEGER)",
  ).run();
  await db.prepare(
    `INSERT INTO user_cohorts (user_id, cohort_id, is_primary, joined_at, left_at) VALUES
       ('eff117-member', 'eff117-b2', 0, 10, NULL),
       ('eff117-member', 'eff117-b1', 1, 20, NULL),
       ('eff117-left', 'eff117-b1', 1, 10, 5),
       ('eff117-both', 'eff117-b2', 0, 10, NULL)`,
  ).run();
  await db.prepare("CREATE TABLE staff_grants (user_id TEXT, cohort_id TEXT, revoked_at INTEGER)").run();
  await db.prepare(
    `INSERT INTO staff_grants (user_id, cohort_id, revoked_at) VALUES
       ('eff117-left', NULL, NULL),
       ('eff117-both', NULL, NULL),
       ('eff117-revoked', NULL, 9),
       ('eff117-scoped', 'eff117-b1', NULL)`,
  ).run();
  await db.prepare(
    `CREATE TABLE announcements (id TEXT PRIMARY KEY, cohort_id TEXT, semester_id TEXT, title TEXT,
       body_md TEXT, level TEXT, status TEXT, pinned INTEGER, publish_at INTEGER, expires_at INTEGER,
       created_at INTEGER)`,
  ).run();
  await db.prepare(
    `INSERT INTO announcements (id, cohort_id, semester_id, title, body_md, level, status, pinned, publish_at, expires_at, created_at) VALUES
       ('eff117-a1', 'eff117-b1', NULL, 'Batch wide', 'body', 'info', 'published', 0, NULL, NULL, ?),
       ('eff117-a2', 'eff117-b1', 'eff117-s1', 'Pinned semester', 'body', 'info', 'published', 1, NULL, NULL, ?),
       ('eff117-a3', 'eff117-b1', 'eff117-s1', 'Later', 'body', 'info', 'published', 0, ?, NULL, ?),
       ('eff117-a4', 'eff117-b2', NULL, 'First later', 'body', 'info', 'published', 0, ?, NULL, ?)`,
  ).bind(T0, T0, T0 + 5_000, T0, T0 + 5_000, T0).run();
  await db.prepare(
    `CREATE TABLE semester_requests (id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, semester_id TEXT,
       status TEXT, created_at INTEGER, decided_at INTEGER, decided_by TEXT)`,
  ).run();
  await db.prepare(
    `INSERT INTO semester_requests (id, user_id, cohort_id, semester_id, status, created_at, decided_at, decided_by) VALUES
       ('eff117-r1', 'eff117-u1', 'eff117-b1', 'eff117-s1', 'pending', 10, NULL, NULL),
       ('eff117-r2', 'eff117-u1', 'eff117-b1', 'eff117-s1', 'approved', 5, 6, 'admin'),
       ('eff117-r3', 'eff117-u1', 'eff117-b2', 'eff117-s1', 'pending', 7, NULL, NULL),
       ('eff117-r4', 'eff117-u1', 'eff117-b1', 'eff117-s1', 'pending', 12, NULL, NULL)`,
  ).run();
});

describe("session cohort fold", () => {
  it("primary membership answers in one statement", async () => {
    seen.length = 0;
    expect(await resolveSessionCohort(countingDb, "eff117-member")).toEqual({
      cohortId: "eff117-b1",
      why: "membership",
    });
    expect(seen).toHaveLength(1);
  });

  it("membership still wins over a global grant, in one statement", async () => {
    seen.length = 0;
    expect(await resolveSessionCohort(countingDb, "eff117-both")).toEqual({
      cohortId: "eff117-b2",
      why: "membership",
    });
    expect(seen).toHaveLength(1);
  });

  it("a left membership falls through to the global grant, in one statement", async () => {
    seen.length = 0;
    expect(await resolveSessionCohort(countingDb, "eff117-left")).toEqual({
      cohortId: null,
      why: "global",
    });
    expect(seen).toHaveLength(1);
  });

  it("revoked and batch-scoped grants are not global, in one statement each", async () => {
    seen.length = 0;
    expect(await resolveSessionCohort(countingDb, "eff117-revoked")).toEqual({
      cohortId: null,
      why: "none",
    });
    expect(await resolveSessionCohort(countingDb, "eff117-scoped")).toEqual({
      cohortId: null,
      why: "none",
    });
    expect(seen).toHaveLength(2);
  });
});

describe("announcements boundary fold", () => {
  it("visible rows and boundary ride one statement, pinned first", async () => {
    clearAnnouncementsRouteMemo();
    seen.length = 0;
    const items = await readAnnouncementsMemoised({
      db: countingDb,
      cohortId: "eff117-b1",
      semesterId: "eff117-s1",
      nowMs: T0,
    });
    expect(items.map((a) => a.id)).toEqual(["eff117-a2", "eff117-a1"]);
    expect(seen).toHaveLength(1);
    // The memo was bounded by the scheduled publish, not the plain
    // TTL: at the boundary instant the later row appears.
    const later = await readAnnouncementsMemoised({
      db: countingDb,
      cohortId: "eff117-b1",
      semesterId: "eff117-s1",
      nowMs: T0 + 5_000,
    });
    expect(later.map((a) => a.id).sort()).toEqual(["eff117-a1", "eff117-a2", "eff117-a3"]);
  });

  it("an empty scope still answers with its boundary, in one statement", async () => {
    clearAnnouncementsRouteMemo();
    seen.length = 0;
    const items = await readAnnouncementsMemoised({
      db: countingDb,
      cohortId: "eff117-b2",
      semesterId: null,
      nowMs: T0,
    });
    expect(items).toEqual([]);
    expect(seen).toHaveLength(1);
    const later = await readAnnouncementsMemoised({
      db: countingDb,
      cohortId: "eff117-b2",
      semesterId: null,
      nowMs: T0 + 5_000,
    });
    expect(later.map((a) => a.id)).toEqual(["eff117-a4"]);
  });
});

describe("semester-request queue fold", () => {
  it("pending list and count ride one statement", async () => {
    seen.length = 0;
    const { requests, pendingCount } = await listSemesterRequests(countingDb, {
      batches: ["eff117-b1"],
      status: "pending",
    });
    expect(requests.map((r) => r.id)).toEqual(["eff117-r1", "eff117-r4"]);
    expect(requests[0]).toMatchObject({
      username: "eff117-u1",
      cohortLabel: "Batch One",
      semesterLabel: "Semester One",
      status: "pending",
    });
    expect(pendingCount).toBe(2);
    expect(seen).toHaveLength(1);
  });

  it("history list still counts only pending, in one statement", async () => {
    seen.length = 0;
    const { requests, pendingCount } = await listSemesterRequests(countingDb, {
      batches: ["eff117-b1"],
      status: "all",
    });
    expect(requests.map((r) => r.id)).toEqual(["eff117-r2", "eff117-r1", "eff117-r4"]);
    expect(pendingCount).toBe(2);
    expect(seen).toHaveLength(1);
  });

  it("a cohort filter narrows list and count together, in one statement", async () => {
    seen.length = 0;
    const { requests, pendingCount } = await listSemesterRequests(countingDb, {
      batches: null,
      status: "all",
      cohortId: "eff117-b2",
    });
    expect(requests.map((r) => r.id)).toEqual(["eff117-r3"]);
    expect(pendingCount).toBe(1);
    expect(seen).toHaveLength(1);
  });

  it("an empty scope is zero pending, in one statement", async () => {
    seen.length = 0;
    const { requests, pendingCount } = await listSemesterRequests(countingDb, {
      batches: ["eff117-nowhere"],
      status: "all",
    });
    expect(requests).toEqual([]);
    expect(pendingCount).toBe(0);
    expect(seen).toHaveLength(1);
  });

  it("a pre-0061 database still reads as an empty queue", async () => {
    await (env.DB as any).prepare("DROP TABLE semester_requests").run();
    seen.length = 0;
    const { requests, pendingCount } = await listSemesterRequests(countingDb, {
      batches: null,
      status: "pending",
    });
    expect(requests).toEqual([]);
    expect(pendingCount).toBe(0);
    expect(seen).toHaveLength(1);
  });
});
