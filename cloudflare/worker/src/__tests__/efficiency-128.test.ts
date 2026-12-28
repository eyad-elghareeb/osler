/**
 * Efficiency round 128: GET /v1/admin/users paid its page and its
 * COUNT as two parallel D1 statements — the leftover shape the MCP
 * user page already folded in round 122. The panel page now rides
 * `readAdminUserPage`: the total as a one-row CTE LEFT JOINed to the
 * paged rows, so an empty page past the end still answers the honest
 * total, and the `_scopes` subquery the panel needs to tell a content
 * admin from a student stays on the page rows.
 *
 * Fallbacks preserved: a database with no `user_scopes` retries the
 * folded read without `_scopes` (the total still answers; a role
 * filter whose WHERE names `user_scopes` still propagates), and a
 * database with no `user_cohorts` still fails naming it, so the
 * route's legacy-column retry triggers exactly as before.
 *
 * Counted at the D1 boundary against a real D1, rows/total/order
 * checked identical to the two-statement read it replaces.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { readAdminUserPage } from "../admin-reads";
import { buildAdminUsersListQuery, type AdminUsersListParams } from "../admin-users";
import { isMissingUserCohortsTable, usersCohortPredicate } from "../staff-scope";

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    const stmt: any = (env.DB as any).prepare(sql);
    const wrap = (s: any): any => ({
      bind: (...args: unknown[]) => wrap(s.bind(...args)),
      all: async () => s.all(),
      first: async () => s.first(),
      run: async () => s.run(),
    });
    return wrap(stmt);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
} as any;

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of ["user_cohorts", "user_scopes", "auth_identities", "users"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(
    `CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT,
       email TEXT, cohort_id TEXT, created_at INTEGER, updated_at INTEGER,
       has_password INTEGER, gemini_api_key TEXT, email_verified_at INTEGER)`,
  ).run();
  await db.prepare("CREATE TABLE user_scopes (user_id TEXT, scope TEXT)").run();
  await db.prepare(
    "CREATE TABLE user_cohorts (user_id TEXT, cohort_id TEXT, left_at INTEGER)",
  ).run();
  await db.prepare(
    "CREATE TABLE auth_identities (user_id TEXT, provider TEXT)",
  ).run();

  await db.prepare(
    `INSERT INTO users (id, username, display_name, role, email, cohort_id, created_at, updated_at,
                        has_password, gemini_api_key, email_verified_at)
     VALUES
       ('eff128-a', 'alice', 'Alice', 'student', 'a@x', 'batch-a', 300, 310, 1, 'k-a', 100),
       ('eff128-b', 'bob', 'Bob', 'student', NULL, 'batch-b', 200, 210, 0, NULL, NULL),
       ('eff128-c', 'carol', 'Carol', 'student', 'c@x', 'batch-a', 100, 110, 1, NULL, 100),
       ('eff128-d', 'dan', 'Dan', 'admin', 'd@x', 'batch-a', 400, 410, 1, 'k-d', NULL),
       ('eff128-e', 'Erin', 'Erin', 'student', NULL, 'batch-b', 500, 510, 0, NULL, NULL)`,
  ).run();
  // carol is a content admin by scope row alone; her column says student.
  await db.prepare(
    "INSERT INTO user_scopes (user_id, scope) VALUES ('eff128-c', 'content_admin')",
  ).run();
  // alice is a live member of batch-b as well as home batch-a; dan's
  // batch-a membership was left, so home alone must not list him there.
  await db.prepare(
    `INSERT INTO user_cohorts (user_id, cohort_id, left_at) VALUES
       ('eff128-a', 'batch-b', NULL),
       ('eff128-d', 'batch-a', 999)`,
  ).run();
  await db.prepare(
    "INSERT INTO auth_identities (user_id, provider) VALUES ('eff128-a', 'google')",
  ).run();
});

/** The two-statement read the route ran before the fold. */
async function baseline(params: AdminUsersListParams, limit: number, offset: number) {
  const { where, binds, orderBy } = buildAdminUsersListQuery(params);
  seen.length = 0;
  const [page, count] = await Promise.all([
    countingDb
      .prepare(
        `SELECT users.*, (SELECT group_concat(scope) FROM user_scopes us2 WHERE us2.user_id = users.id) AS _scopes FROM users ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      )
      .bind(...binds, limit, offset)
      .all(),
    countingDb.prepare(`SELECT COUNT(*) as n FROM users ${where}`).bind(...binds).first(),
  ]);
  expect(seen).toHaveLength(2);
  return { rows: page.results as Array<Record<string, unknown>>, total: count.n as number };
}

/** The folded read, asserted to answer the baseline in one statement. */
async function foldedMatchesBaseline(
  params: AdminUsersListParams,
  limit: number,
  offset: number,
) {
  const expected = await baseline(params, limit, offset);
  const { where, binds, orderBy } = buildAdminUsersListQuery(params);
  seen.length = 0;
  const actual = await readAdminUserPage(countingDb, { where, binds, orderBy, limit, offset });
  expect(seen).toHaveLength(1);
  expect(actual.total).toBe(expected.total);
  expect(actual.rows).toEqual(expected.rows);
  for (const row of actual.rows) {
    expect(row).not.toHaveProperty("__total");
    expect(row).not.toHaveProperty("__present");
  }
  return actual;
}

describe("admin user page fold", () => {
  it("page and total ride one statement, newest first, _scopes carried", async () => {
    const { rows, total } = await foldedMatchesBaseline({}, 2, 0);
    expect(total).toBe(5);
    expect(rows.map((r) => r.id)).toEqual(["eff128-e", "eff128-d"]);
    expect(rows[0]._scopes).toBeNull();
  });

  it("a content admin lists by scope, not as a student", async () => {
    const { rows, total } = await foldedMatchesBaseline({ role: "content_admin" }, 10, 0);
    expect(total).toBe(1);
    expect(rows.map((r) => r.id)).toEqual(["eff128-c"]);
    expect(rows[0]._scopes).toBe("content_admin");
  });

  it("the student filter excludes scope and column admins, username sort is case-insensitive", async () => {
    const { rows, total } = await foldedMatchesBaseline(
      { role: "student", sort: "username" },
      2,
      1,
    );
    expect(total).toBe(3);
    // alice, bob, Erin under COLLATE NOCASE; the page is the last two.
    expect(rows.map((r) => r.id)).toEqual(["eff128-b", "eff128-e"]);
  });

  it("search binds and the google filter answer as the two reads did", async () => {
    const searched = await foldedMatchesBaseline({ q: "ali" }, 10, 0);
    expect(searched.rows.map((r) => r.id)).toEqual(["eff128-a"]);
    expect(searched.total).toBe(1);
    const google = await foldedMatchesBaseline({ hasGoogle: "1" }, 10, 0);
    expect(google.rows.map((r) => r.id)).toEqual(["eff128-a"]);
    expect(google.total).toBe(1);
  });

  it("the cohort-membership predicate lists live members, not left ones", async () => {
    const predicate = usersCohortPredicate(["batch-a"], true);
    const { rows, total } = await foldedMatchesBaseline(
      { sort: "oldest", cohort: { all: false, clause: predicate.clause, params: predicate.params } },
      10,
      0,
    );
    // carol and alice by home cohort; dan left batch-a, bob/Erin are batch-b.
    expect(rows.map((r) => r.id)).toEqual(["eff128-c", "eff128-a"]);
    expect(total).toBe(2);
  });

  it("an empty page past the end still answers the honest total", async () => {
    const { rows, total } = await foldedMatchesBaseline({}, 10, 50);
    expect(rows).toEqual([]);
    expect(total).toBe(5);
  });

  it("a filter matching nobody answers zero, not a phantom row", async () => {
    const { rows, total } = await foldedMatchesBaseline({ q: "zzz" }, 10, 0);
    expect(rows).toEqual([]);
    expect(total).toBe(0);
  });
});

describe("admin user page fallbacks", () => {
  it("missing user_scopes retries folded without _scopes, total intact", async () => {
    await (env.DB as any).prepare("DROP TABLE user_scopes").run();
    const { where, binds, orderBy } = buildAdminUsersListQuery({});
    seen.length = 0;
    const { rows, total } = await readAdminUserPage(countingDb, {
      where,
      binds,
      orderBy,
      limit: 2,
      offset: 0,
    });
    // The folded read fails naming user_scopes, the retry without the
    // subquery answers page and total together: two prepares, where
    // the old shape paid three (page, page retry, count).
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("user_scopes");
    expect(seen[1]).not.toContain("user_scopes");
    expect(total).toBe(5);
    expect(rows.map((r) => r.id)).toEqual(["eff128-e", "eff128-d"]);
    expect(rows[0]).not.toHaveProperty("_scopes");
  });

  it("a role filter naming user_scopes still propagates when the table is gone", async () => {
    const { where, binds, orderBy } = buildAdminUsersListQuery({ role: "content_admin" });
    seen.length = 0;
    await expect(
      readAdminUserPage(countingDb, { where, binds, orderBy, limit: 10, offset: 0 }),
    ).rejects.toThrow(/no such table:\s*user_scopes/);
    // Both the folded read and its no-_scopes retry carry the role
    // WHERE, so both fail on the same missing table.
    expect(seen).toHaveLength(2);
  });

  it("missing user_cohorts fails naming it, so the legacy retry triggers", async () => {
    const db = env.DB as any;
    await db.prepare("CREATE TABLE user_scopes (user_id TEXT, scope TEXT)").run();
    await db.prepare(
      "INSERT INTO user_scopes (user_id, scope) VALUES ('eff128-c', 'content_admin')",
    ).run();
    await db.prepare("DROP TABLE user_cohorts").run();

    const runList = (membership: boolean) => {
      const predicate = usersCohortPredicate(["batch-a"], membership);
      const { where, binds, orderBy } = buildAdminUsersListQuery({
        sort: "oldest",
        cohort: { all: false, clause: predicate.clause, params: predicate.params },
      });
      return readAdminUserPage(countingDb, { where, binds, orderBy, limit: 10, offset: 0 });
    };

    seen.length = 0;
    await expect(runList(true)).rejects.toThrow(/no such table:\s*user_cohorts/);
    expect(seen).toHaveLength(1);

    // The route's catch: legacy home column alone, one statement.
    seen.length = 0;
    const { rows, total } = await runList(true).catch((error) => {
      if (!isMissingUserCohortsTable(error)) throw error;
      return runList(false);
    });
    expect(seen).toHaveLength(2);
    // Legacy column: carol, alice and dan all call batch-a home.
    expect(rows.map((r) => r.id)).toEqual(["eff128-c", "eff128-a", "eff128-d"]);
    expect(total).toBe(3);
  });

  it("both tables missing still lands on the legacy list without scopes", async () => {
    await (env.DB as any).prepare("DROP TABLE user_scopes").run();
    const runList = (membership: boolean) => {
      const predicate = usersCohortPredicate(["batch-a"], membership);
      const { where, binds, orderBy } = buildAdminUsersListQuery({
        sort: "oldest",
        cohort: { all: false, clause: predicate.clause, params: predicate.params },
      });
      return readAdminUserPage(countingDb, { where, binds, orderBy, limit: 10, offset: 0 });
    };
    seen.length = 0;
    const { rows, total } = await runList(true).catch((error) => {
      if (!isMissingUserCohortsTable(error)) throw error;
      return runList(false);
    });
    expect(rows.map((r) => r.id)).toEqual(["eff128-c", "eff128-a", "eff128-d"]);
    expect(total).toBe(3);
    expect(rows[0]).not.toHaveProperty("_scopes");
    // Membership attempt (plus its no-scopes retry if SQLite names
    // user_scopes first) and the legacy attempt with its retry.
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.length).toBeLessThanOrEqual(4);
  });
});
