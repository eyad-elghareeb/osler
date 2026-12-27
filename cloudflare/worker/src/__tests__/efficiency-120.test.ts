/**
 * Efficiency round 120: five admin/MCP reads paid two or three D1
 * statements where one carries the answer.
 *
 * 1. The admin content page and its total were two parallel reads
 *    whenever a total was wanted (2 -> 1; uncounted pages still run
 *    the page alone and answer total: null).
 * 2. The admin user detail's live-session count and recent content
 *    were two parallel reads (2 -> 1).
 * 3. The MCP content-object page and its total were two parallel
 *    reads (2 -> 1).
 * 4. The MCP instance overview's by-status, by-type and (admin only)
 *    user counts were two or three parallel reads (2/3 -> 1).
 * 5. The MCP ticket page and its per-status counts were two
 *    parallel reads (2 -> 1).
 *
 * Counted at the D1 boundary against a real D1, with the same
 * payloads, ordering, filters and empty-page totals throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  readAdminContentPage,
  readAdminUserSessionsAndContent,
  readInstanceOverviewCounts,
  readMcpContentPage,
  readMcpTicketPage,
} from "../admin-reads";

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
  for (const t of ["support_tickets", "sessions", "content_objects", "users"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT)").run();
  await db.prepare(
    `CREATE TABLE content_objects (id TEXT PRIMARY KEY, content_type TEXT, title TEXT, language TEXT,
       status TEXT, target_path TEXT, published_r2_key TEXT, created_by TEXT, created_at INTEGER,
       updated_at INTEGER, submitted_at INTEGER, rejection_reason TEXT, cohort_id TEXT, semester_id TEXT)`,
  ).run();
  await db.prepare(
    "CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, revoked_at INTEGER, expires_at INTEGER)",
  ).run();
  await db.prepare(
    `CREATE TABLE support_tickets (id TEXT PRIMARY KEY, status TEXT, version INTEGER, category TEXT,
       source TEXT, user_id TEXT, username TEXT, subject TEXT, message TEXT, created_at INTEGER,
       updated_at INTEGER, deleted_at INTEGER)`,
  ).run();

  await db.prepare("INSERT INTO users (id, username) VALUES ('eff120-a', 'alice'), ('eff120-b', 'bob')").run();
  await db.prepare(
    `INSERT INTO content_objects (id, content_type, title, language, status, created_by, created_at, updated_at, cohort_id)
     VALUES
       ('eff120-c1', 'quiz', 'One', 'en', 'published', 'eff120-a', 10, 300, 'batch-a'),
       ('eff120-c2', 'bank', 'Two', 'ar', 'pending', 'eff120-a', 20, 200, 'batch-b'),
       ('eff120-c3', 'quiz', 'Ghost', 'en', 'published', 'eff120-gone', 30, 400, 'batch-a'),
       ('eff120-c4', 'video', 'Four', 'en', 'draft', 'eff120-b', 40, 100, 'batch-a')`,
  ).run();
  await db.prepare(
    `INSERT INTO sessions (id, user_id, revoked_at, expires_at) VALUES
       ('eff120-s1', 'eff120-a', NULL, 9999),
       ('eff120-s2', 'eff120-a', NULL, 9999),
       ('eff120-s3', 'eff120-a', 5, 9999),
       ('eff120-s4', 'eff120-a', NULL, 50),
       ('eff120-s5', 'eff120-b', NULL, 9999)`,
  ).run();
  await db.prepare(
    `INSERT INTO support_tickets (id, status, version, category, source, user_id, username, subject, message, created_at, updated_at, deleted_at)
     VALUES
       ('eff120-t1', 'open', 1, 'bug', 'web', 'eff120-a', 'alice', 'First', 'm1', 10, 300, NULL),
       ('eff120-t2', 'open', 2, 'content', 'web', NULL, NULL, 'Second', 'm2', 20, 200, NULL),
       ('eff120-t3', 'resolved', 1, 'other', 'web', NULL, NULL, 'Third', 'm3', 30, 100, NULL),
       ('eff120-t4', 'open', 1, 'bug', 'web', NULL, NULL, 'Deleted', 'm4', 40, 400, 500)`,
  ).run();
});

describe("admin content page fold", () => {
  it("page and total ride one statement; a gone creator counts but does not list", async () => {
    seen.length = 0;
    const { rows, total } = await readAdminContentPage(countingDb, {
      whereSql: "",
      params: [],
      limit: 10,
      offset: 0,
      wantCount: true,
    });
    expect(seen).toHaveLength(1);
    expect(total).toBe(4);
    expect(rows.map((r) => r.id)).toEqual(["eff120-c1", "eff120-c2", "eff120-c4"]);
    expect(rows[0].creator_username).toBe("alice");
    expect(rows[0]).not.toHaveProperty("__total");
    expect(rows[0]).not.toHaveProperty("__present");
  });

  it("a filtered empty page past the end still answers the honest total", async () => {
    seen.length = 0;
    const { rows, total } = await readAdminContentPage(countingDb, {
      whereSql: " WHERE co.status = ?",
      params: ["published"],
      limit: 10,
      offset: 50,
      wantCount: true,
    });
    expect(seen).toHaveLength(1);
    expect(rows).toEqual([]);
    expect(total).toBe(2);
  });

  it("an uncounted page runs the page alone and answers total: null", async () => {
    seen.length = 0;
    const { rows, total } = await readAdminContentPage(countingDb, {
      whereSql: "",
      params: [],
      limit: 2,
      offset: 0,
      wantCount: false,
    });
    expect(seen).toHaveLength(1);
    expect(total).toBeNull();
    expect(rows.map((r) => r.id)).toEqual(["eff120-c1", "eff120-c2"]);
  });
});

describe("admin user sessions and content fold", () => {
  it("session count and content ride one statement for an instance admin", async () => {
    seen.length = 0;
    const { activeSessionCount, content } = await readAdminUserSessionsAndContent(countingDb, {
      targetId: "eff120-a",
      nowMs: 100,
      cohorts: null,
    });
    expect(seen).toHaveLength(1);
    expect(activeSessionCount).toBe(2);
    expect(content.map((c) => c.id)).toEqual(["eff120-c1", "eff120-c2"]);
    expect(content[0]).not.toHaveProperty("__sessions");
    expect(content[0]).not.toHaveProperty("__present");
  });

  it("a scoped admin's content stays in his publish batches", async () => {
    seen.length = 0;
    const scoped = await readAdminUserSessionsAndContent(countingDb, {
      targetId: "eff120-a",
      nowMs: 100,
      cohorts: ["batch-b"],
    });
    expect(seen).toHaveLength(1);
    expect(scoped.activeSessionCount).toBe(2);
    expect(scoped.content.map((c) => c.id)).toEqual(["eff120-c2"]);

    const none = await readAdminUserSessionsAndContent(countingDb, {
      targetId: "eff120-a",
      nowMs: 100,
      cohorts: [],
    });
    expect(none.activeSessionCount).toBe(2);
    expect(none.content).toEqual([]);
  });

  it("a user with no content still answers the count", async () => {
    seen.length = 0;
    const { activeSessionCount, content } = await readAdminUserSessionsAndContent(countingDb, {
      targetId: "eff120-nobody",
      nowMs: 100,
      cohorts: null,
    });
    expect(seen).toHaveLength(1);
    expect(activeSessionCount).toBe(0);
    expect(content).toEqual([]);
  });
});

describe("MCP content page fold", () => {
  it("page and total ride one statement, newest first", async () => {
    seen.length = 0;
    const { rows, total } = await readMcpContentPage(countingDb, {
      whereSql: " WHERE co.cohort_id = ?",
      params: ["batch-a"],
      limit: 2,
      offset: 0,
    });
    expect(seen).toHaveLength(1);
    expect(total).toBe(3);
    expect(rows.map((r) => r.id)).toEqual(["eff120-c3", "eff120-c1"]);
    expect(rows[0]).not.toHaveProperty("__total");
    expect(rows[0]).not.toHaveProperty("__present");
  });

  it("an empty page past the end still answers the honest total", async () => {
    seen.length = 0;
    const { rows, total } = await readMcpContentPage(countingDb, {
      whereSql: "",
      params: [],
      limit: 10,
      offset: 50,
    });
    expect(seen).toHaveLength(1);
    expect(rows).toEqual([]);
    expect(total).toBe(4);
  });
});

describe("MCP ticket page fold", () => {
  it("page and per-status counts ride one statement", async () => {
    seen.length = 0;
    const { rows, countsByStatus } = await readMcpTicketPage(countingDb, {
      where: "deleted_at IS NULL AND status = ?",
      params: ["open"],
      limit: 10,
    });
    expect(seen).toHaveLength(1);
    expect(rows.map((r) => r.id)).toEqual(["eff120-t1", "eff120-t2"]);
    expect(rows[0].subject).toBe("First");
    expect(rows[0]).not.toHaveProperty("__present");
    expect(rows[0]).not.toHaveProperty("__count_status");
    // Counts are instance-wide over live tickets, not the page filter.
    expect(countsByStatus).toEqual({ open: 2, resolved: 1 });
  });

  it("an empty filtered page still answers the counts", async () => {
    seen.length = 0;
    const { rows, countsByStatus } = await readMcpTicketPage(countingDb, {
      where: "deleted_at IS NULL AND status = ?",
      params: ["in_progress"],
      limit: 10,
    });
    expect(seen).toHaveLength(1);
    expect(rows).toEqual([]);
    expect(countsByStatus).toEqual({ open: 2, resolved: 1 });
  });
});

describe("instance overview counts fold", () => {
  it("by-status, by-type and user counts ride one statement for an admin", async () => {
    seen.length = 0;
    const { counts, types, users } = await readInstanceOverviewCounts(countingDb, {
      includeUsers: true,
    });
    expect(seen).toHaveLength(1);
    expect(counts).toEqual({ published: 2, pending: 1, draft: 1 });
    expect(types).toEqual({ quiz: 2, bank: 1, video: 1 });
    expect(users).toBe(2);
  });

  it("a non-admin statement never reads the users table", async () => {
    seen.length = 0;
    const { counts, types, users } = await readInstanceOverviewCounts(countingDb, {
      includeUsers: false,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain("FROM users");
    expect(counts).toEqual({ published: 2, pending: 1, draft: 1 });
    expect(types).toEqual({ quiz: 2, bank: 1, video: 1 });
    expect(users).toBeNull();
  });

  it("an empty instance answers empty counts in one statement", async () => {
    const db = env.DB as any;
    await db.prepare("DELETE FROM content_objects").run();
    await db.prepare("DELETE FROM users").run();
    seen.length = 0;
    const admin = await readInstanceOverviewCounts(countingDb, { includeUsers: true });
    expect(seen).toHaveLength(1);
    expect(admin).toEqual({ counts: {}, types: {}, users: 0 });
    const scoped = await readInstanceOverviewCounts(countingDb, { includeUsers: false });
    expect(scoped).toEqual({ counts: {}, types: {}, users: null });
  });
});
