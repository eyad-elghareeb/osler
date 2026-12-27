/**
 * Efficiency round 123: three admin reads paid one statement per
 * answer where one statement carries them all.
 *
 * 1. GET /v1/admin/stats read people, content, tickets and guests as
 *    four parallel core statements behind its 60s cache. They are one
 *    statement now — each table still scans once, as its own CTE built
 *    from the same aggregate SQL — beside the exam counters on their
 *    own database. A database without `guest_presence` retries
 *    without the guest CTE and still reads zero guests.
 * 2. GET /v1/admin/instance/version read the recorded version, the
 *    schema version and the upgrade history as three statements. One
 *    tagged-row statement answers all three; a half-migrated database
 *    keeps the per-table answers through the fallback.
 * 3. The instance health probe counted users and invites in two
 *    statements. One statement of scalar subqueries answers both; a
 *    missing invites table still leaves the users count standing.
 *
 * Counted at the D1 boundary against a real D1, with the same
 * answers throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { instanceHealth } from "../instance-health";
import { readInstanceVersionSnapshot } from "../instance-version";

const origin = "https://worker.test";
const log = { requestId: "eff123", info() {}, warn() {}, error() {} } as any;
const session = {
  sessionId: "eff123-session",
  user: {
    id: "eff123-admin", username: "eff123", display_name: "Eff123",
    email: null, role: "admin", cohort_id: null, created_at: 0, updated_at: 0,
  },
} as any;

const seen: string[] = [];
/** A fresh wrapper per call: the stats cache keys on the binding, so
 *  a new wrapper is a cold cache, and every statement is counted. */
function countingDb() {
  return {
    prepare(sql: string) {
      seen.push(sql.replace(/\s+/g, " "));
      return (env.DB as any).prepare(sql);
    },
    batch: (statements: unknown[]) => (env.DB as any).batch(statements),
  } as any;
}

async function adminStats() {
  seen.length = 0;
  const request = new Request(`${origin}/v1/admin/stats`);
  const res = await handleAdmin(
    request, { DB: countingDb() } as any, session, new URL(request.url), origin, log, {} as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any, sql: [...seen] };
}

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of [
    "users", "sessions", "content_objects", "support_tickets", "guest_presence",
    "invites", "instance_meta", "instance_upgrades", "d1_migrations", "staff_grants",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, email TEXT, role TEXT, cohort_id TEXT, created_at INTEGER, updated_at INTEGER)").run();
  await db.prepare("CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, revoked_at INTEGER, expires_at INTEGER)").run();
  await db.prepare("CREATE TABLE content_objects (id TEXT PRIMARY KEY, status TEXT, cohort_id TEXT)").run();
  await db.prepare("CREATE TABLE support_tickets (id TEXT PRIMARY KEY, status TEXT, updated_at INTEGER, deleted_at INTEGER)").run();
  await db.prepare("CREATE TABLE guest_presence (id TEXT PRIMARY KEY)").run();
  await db.prepare("CREATE TABLE invites (id TEXT PRIMARY KEY)").run();
  await db.prepare("CREATE TABLE instance_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
  await db.prepare("CREATE TABLE instance_upgrades (id TEXT PRIMARY KEY, from_version TEXT, to_version TEXT NOT NULL, recorded_at INTEGER NOT NULL, actor TEXT, status TEXT NOT NULL, detail TEXT)").run();
  await db.prepare("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)").run();

  await db.prepare("INSERT INTO users (id, username, role) VALUES ('u1', 'u1', 'admin'), ('u2', 'u2', 'student'), ('u3', 'u3', 'student')").run();
  const future = Date.now() + 86_400_000;
  await db.prepare("INSERT INTO sessions (id, user_id, revoked_at, expires_at) VALUES ('s1', 'u1', NULL, ?), ('s2', 'u2', NULL, ?), ('s3', 'u3', 1, ?), ('s4', 'u3', NULL, 1)")
    .bind(future, future, future).run();
  await db.prepare("INSERT INTO content_objects (id, status, cohort_id) VALUES ('c1', 'pending', 'default'), ('c2', 'published', 'default'), ('c3', 'published', 'default'), ('c4', 'draft', 'default')").run();
  await db.prepare(
    `INSERT INTO support_tickets (id, status, updated_at, deleted_at) VALUES
       ('t1', 'open', 100, NULL), ('t2', 'in_progress', 50, NULL),
       ('t3', 'resolved', 10, NULL), ('t4', 'open', 5, 9)`,
  ).run();
  await db.prepare("INSERT INTO guest_presence (id) VALUES ('g1'), ('g2')").run();
  await db.prepare("INSERT INTO invites (id) VALUES ('i1'), ('i2')").run();

  await db.prepare("INSERT INTO instance_meta (key, value, updated_at) VALUES ('app_version', 'v1.2.3', 123)").run();
  await db.prepare("INSERT INTO d1_migrations (id, name) VALUES (1, '0001_init'), (2, '0002_more')").run();
  await db.prepare(
    `INSERT INTO instance_upgrades (id, from_version, to_version, recorded_at, actor, status, detail) VALUES
       ('up1', 'v1.2.2', 'v1.2.3', 300, 'eyad', 'ok', NULL),
       ('up2', NULL, 'v1.2.2', 200, NULL, 'ok', 'first')`,
  ).run();
});

describe("efficiency 123: admin stats in one core statement", () => {
  it("answers every count from a single statement", async () => {
    const res = await adminStats();
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      userCount: 3,
      sessionCount: 2,
      contentCount: 4,
      pendingCount: 1,
      publishedCount: 2,
      draftCount: 1,
      guestCount: 2,
      ticketCount: 2,
      ticketTotalCount: 3,
      stalestActiveTicketAt: 50,
      activeExams: 0,
      pendingGrading: 0,
    });
    const core = res.sql.filter((sql) => sql.includes("user_count"));
    expect(core).toHaveLength(1);
    expect(core[0]).toContain("FROM guest_presence");
    expect(core[0].match(/FROM content_objects/g)).toHaveLength(1);
    expect(core[0].match(/FROM support_tickets/g)).toHaveLength(1);
  });

  it("a missing guest table still reads zero guests, other counts standing", async () => {
    await (env.DB as any).prepare("DROP TABLE guest_presence").run();
    const res = await adminStats();
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ userCount: 3, guestCount: 0, ticketCount: 2 });
    // The folded statement fails on the missing table and retries
    // without the guest CTE: two core statements, only the first
    // naming guest_presence.
    const core = res.sql.filter((sql) => sql.includes("user_count"));
    expect(core).toHaveLength(2);
    expect(core[0]).toContain("FROM guest_presence");
    expect(core[1]).not.toContain("guest_presence");
  });
});

describe("efficiency 123: instance version in one statement", () => {
  it("answers recorded, schema and upgrades together", async () => {
    seen.length = 0;
    const snapshot = await readInstanceVersionSnapshot(countingDb(), 10);
    expect(snapshot.recorded).toEqual({ version: "v1.2.3", recordedAt: 123 });
    expect(snapshot.schema).toEqual({ last: "0002_more", count: 2 });
    expect(snapshot.upgrades).toEqual([
      { id: "up1", fromVersion: "v1.2.2", toVersion: "v1.2.3", recordedAt: 300, actor: "eyad", status: "ok", detail: null },
      { id: "up2", fromVersion: null, toVersion: "v1.2.2", recordedAt: 200, actor: null, status: "ok", detail: "first" },
    ]);
    expect(seen).toHaveLength(1);
  });

  it("a missing migrations table keeps the recorded version and history", async () => {
    await (env.DB as any).prepare("DROP TABLE d1_migrations").run();
    const snapshot = await readInstanceVersionSnapshot(countingDb(), 10);
    expect(snapshot.recorded).toEqual({ version: "v1.2.3", recordedAt: 123 });
    expect(snapshot.schema).toEqual({ last: null, count: 0 });
    expect(snapshot.upgrades.map((u) => u.id)).toEqual(["up1", "up2"]);
  });
});

describe("efficiency 123: instance health counts in one statement", () => {
  it("counts users and invites together", async () => {
    seen.length = 0;
    const health = await instanceHealth({ DB: countingDb() });
    expect(health.database).toEqual({ ok: true, users: 3, invites: 2 });
    expect(seen).toHaveLength(1);
  });

  it("a missing invites table leaves the users count standing", async () => {
    await (env.DB as any).prepare("DROP TABLE invites").run();
    const health = await instanceHealth({ DB: countingDb() });
    expect(health.database).toEqual({ ok: true, users: 3, invites: null });
  });
});
