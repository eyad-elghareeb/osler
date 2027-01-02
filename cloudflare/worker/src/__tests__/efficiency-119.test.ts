/**
 * Efficiency round 119: four admin reads paid several D1 statements
 * where one carries the answer.
 *
 * 1. The cohort registry read cohorts, semesters and member counts
 *    as a three-statement batch on every admin cohort screen.
 *    One LEFT JOIN statement now (3 -> 1).
 * 2. The ticket queue page and its total/open counts were two
 *    parallel statements (2 -> 1).
 * 3. The guest-presence page and its total were two parallel
 *    statements (2 -> 1).
 * 4. The email stats aggregate and the recent log were two parallel
 *    statements (2 -> 1).
 *
 * Counted at the D1 boundary against a real D1, with the same
 * payloads, ordering and empty-page totals throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { readAdminEmailLog, readAdminGuestPage, readAdminTicketPage } from "../admin-reads";
import { readCohortRegistry } from "../cohort-admin";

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
  for (const t of [
    "email_log",
    "guest_presence",
    "support_tickets",
    "user_cohorts",
    "semesters",
    "cohorts",
    "users",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(
    `CREATE TABLE cohorts (id TEXT PRIMARY KEY, label TEXT, kind TEXT, parent_id TEXT, status TEXT,
       listed INTEGER, guest_open INTEGER, starts_on TEXT, ends_on TEXT, sort_order INTEGER)`,
  ).run();
  await db.prepare(
    `CREATE TABLE semesters (id TEXT PRIMARY KEY, cohort_id TEXT, slug TEXT, label TEXT, status TEXT,
       listed INTEGER, guest_open INTEGER, starts_on TEXT, ends_on TEXT, sort_order INTEGER)`,
  ).run();
  await db.prepare("CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, left_at INTEGER)").run();
  await db.prepare(
    "CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, email TEXT, role TEXT, created_at INTEGER)",
  ).run();
  await db.prepare(
    `CREATE TABLE support_tickets (id TEXT PRIMARY KEY, user_id TEXT, status TEXT, created_at INTEGER, deleted_at INTEGER)`,
  ).run();
  await db.prepare(
    "CREATE TABLE guest_presence (aid TEXT PRIMARY KEY, display_name TEXT, first_seen_at INTEGER, last_seen_at INTEGER)",
  ).run();
  await db.prepare(
    `CREATE TABLE email_log (id TEXT PRIMARY KEY, to_address TEXT, subject TEXT, provider TEXT,
       status TEXT, error TEXT, created_at INTEGER)`,
  ).run();
});

describe("cohort registry fold", () => {
  it("empty registry answers in one statement", async () => {
    seen.length = 0;
    expect(await readCohortRegistry(countingDb)).toEqual([]);
    expect(seen).toHaveLength(1);
  });

  it("cohorts, nested semesters and member counts ride one statement", async () => {
    const db = env.DB as any;
    await db.prepare(
      `INSERT INTO cohorts (id, label, kind, parent_id, status, listed, guest_open, starts_on, ends_on, sort_order) VALUES
         ('eff119-b', 'Batch B', 'batch', NULL, 'active', 1, 0, NULL, NULL, 2),
         ('eff119-a', 'Batch A', 'batch', NULL, 'active', 1, 1, '2026-09-01', NULL, 1),
         ('eff119-empty', 'No semesters', 'group', NULL, 'archived', 0, 0, NULL, NULL, 3)`,
    ).run();
    await db.prepare(
      `INSERT INTO semesters (id, cohort_id, slug, label, status, listed, guest_open, starts_on, ends_on, sort_order) VALUES
         ('eff119-a-s2', 'eff119-a', 's2', 'Semester 2', 'active', 1, 0, NULL, NULL, 2),
         ('eff119-a-s1', 'eff119-a', 's1', 'Semester 1', 'active', 1, 1, NULL, NULL, 1),
         ('eff119-b-s1', 'eff119-b', 's1', 'Semester 1', 'active', 0, 0, NULL, NULL, 1)`,
    ).run();
    await db.prepare(
      `INSERT INTO user_cohorts (user_id, cohort_id, left_at) VALUES
         ('u1', 'eff119-a', NULL), ('u2', 'eff119-a', NULL), ('u3', 'eff119-a', 5),
         ('u1', 'eff119-b', NULL)`,
    ).run();

    seen.length = 0;
    const registry = await readCohortRegistry(countingDb);
    expect(seen).toHaveLength(1);
    expect(registry.map((c) => c.id)).toEqual(["eff119-a", "eff119-b", "eff119-empty"]);
    expect(registry[0]).toMatchObject({ label: "Batch A", guestOpen: true, memberCount: 2 });
    expect(registry[0].semesters.map((s) => s.id)).toEqual(["eff119-a-s1", "eff119-a-s2"]);
    expect(registry[0].semesters[0]).toMatchObject({ cohortId: "eff119-a", slug: "s1", guestOpen: true });
    expect(registry[1].memberCount).toBe(1);
    expect(registry[2]).toMatchObject({ memberCount: 0, semesters: [] });
  });
});

describe("ticket page fold", () => {
  beforeAll(async () => {
    const db = env.DB as any;
    await db.prepare(
      "INSERT INTO users (id, username, display_name, email, role, created_at) VALUES ('eff119-user', 'eff119', 'Eff', 'e@example.com', 'student', 1)",
    ).run();
    await db.prepare(
      `INSERT INTO support_tickets (id, user_id, status, created_at, deleted_at) VALUES
         ('eff119-t1', 'eff119-user', 'open', 300, NULL),
         ('eff119-t2', NULL, 'in_progress', 200, NULL),
         ('eff119-t3', NULL, 'resolved', 100, NULL),
         ('eff119-t4', NULL, 'open', 400, 500)`,
    ).run();
  });

  it("page and counts ride one statement, newest first", async () => {
    seen.length = 0;
    const page = await readAdminTicketPage(countingDb, {
      where: "WHERE t.deleted_at IS NULL",
      countsFilter: "",
      binds: [],
      limit: 2,
      offset: 0,
    });
    expect(seen).toHaveLength(1);
    expect(page.rows.map((r) => r.id)).toEqual(["eff119-t1", "eff119-t2"]);
    expect(page.rows[0]).toMatchObject({ acct_username: "eff119" });
    expect(page.rows[0]).not.toHaveProperty("__total");
    expect(page).toMatchObject({ total: 3, openCount: 1 });
  });

  it("oldest sort reorders the whole queue, not just the page", async () => {
    const page = await readAdminTicketPage(countingDb, {
      where: "WHERE t.deleted_at IS NULL",
      countsFilter: "",
      binds: [],
      limit: 2,
      offset: 0,
      sort: "oldest",
    });
    expect(page.rows.map((r) => r.id)).toEqual(["eff119-t3", "eff119-t2"]);
    expect(page).toMatchObject({ total: 3, openCount: 1 });
  });

  it("status filter binds both clauses; empty page keeps its counts", async () => {
    seen.length = 0;
    const page = await readAdminTicketPage(countingDb, {
      where: "WHERE t.status = ? AND t.deleted_at IS NULL",
      countsFilter: " AND status = ?",
      binds: ["open"],
      limit: 25,
      offset: 25,
    });
    expect(seen).toHaveLength(1);
    expect(page.rows).toEqual([]);
    expect(page).toMatchObject({ total: 1, openCount: 1 });
  });
});

describe("guest page fold", () => {
  beforeAll(async () => {
    const db = env.DB as any;
    await db.prepare(
      `INSERT INTO guest_presence (aid, display_name, first_seen_at, last_seen_at) VALUES
         ('eff119-g1', 'Guest One', 1, 300),
         ('eff119-g2', 'Guest Two', 1, 200),
         ('eff119-g3', 'Other', 1, 100)`,
    ).run();
  });

  it("page and total ride one statement", async () => {
    seen.length = 0;
    const page = await readAdminGuestPage(countingDb, { where: "", binds: [], limit: 2, offset: 0 });
    expect(seen).toHaveLength(1);
    expect(page.rows.map((r) => r.aid)).toEqual(["eff119-g1", "eff119-g2"]);
    expect(page.total).toBe(3);
  });

  it("filtered empty page keeps its total", async () => {
    seen.length = 0;
    const page = await readAdminGuestPage(countingDb, {
      where: "WHERE display_name LIKE ? ESCAPE '\\' ",
      binds: ["%Guest%"],
      limit: 25,
      offset: 25,
    });
    expect(seen).toHaveLength(1);
    expect(page.rows).toEqual([]);
    expect(page.total).toBe(2);
  });
});

describe("email log fold", () => {
  it("empty log answers zeroed stats in one statement", async () => {
    seen.length = 0;
    const read = await readAdminEmailLog(countingDb, 1_000);
    expect(seen).toHaveLength(1);
    expect(read.log).toEqual([]);
    expect(read.stats).toMatchObject({ total: 0, last_at: null });
  });

  it("stats and log ride one statement", async () => {
    const db = env.DB as any;
    await db.prepare(
      `INSERT INTO email_log (id, to_address, subject, provider, status, error, created_at) VALUES
         ('eff119-e1', 'a@example.com', 'One', 'relay', 'sent', NULL, 2_000),
         ('eff119-e2', 'b@example.com', 'Two', 'relay', 'failed', 'boom', 3_000),
         ('eff119-e3', 'c@example.com', 'Old', 'relay', 'sent', NULL, 500)`,
    ).run();
    seen.length = 0;
    const read = await readAdminEmailLog(countingDb, 1_000);
    expect(seen).toHaveLength(1);
    expect(read.stats).toEqual({ total: 3, today: 2, failed: 1, last_at: 3_000 });
    expect(read.log.map((r) => r.subject)).toEqual(["Two", "One", "Old"]);
    expect(read.log[0]).not.toHaveProperty("__total");
  });
});
