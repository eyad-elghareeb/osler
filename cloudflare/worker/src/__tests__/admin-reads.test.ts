// The admin dashboard's consolidated reads (src/admin-reads.ts): one badges
// query instead of two list fetches, conditional-aggregate stats behind a
// 60s cache, and JOIN-free content/audit totals. These tests pin the query
// shapes and the cache/count decisions; scripts/admin-reads-sqlite.test.mjs
// proves the SQL against a seeded database at audit scale.
import { describe, expect, it } from "vitest";
import {
  ADMIN_READ_CACHE_TTL_MS,
  ADMIN_STATS_CONTENT_SQL,
  ADMIN_STATS_PEOPLE_SQL,
  ADMIN_STATS_TICKETS_SQL,
  BindingTtlCache,
  adminAuditCountQuery,
  adminBadgesSql,
  adminContentCountSql,
  shouldCountContent,
} from "../admin-reads";

describe("badges: one statement, two counts, no list payload", () => {
  it("counts pending content and open tickets without a JOIN or LIMIT-less list", () => {
    const sql = adminBadgesSql("");
    expect(sql).toContain("COUNT(*) FROM content_objects");
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain("COUNT(*) FROM support_tickets");
    expect(sql).toContain("status = 'open'");
    expect(sql).not.toMatch(/JOIN/i);
    expect(sql).not.toContain("SELECT co.*");
  });

  it("carries the cohort clause on the pending half only", () => {
    const sql = adminBadgesSql(" AND co.cohort_id = ?");
    expect(sql.indexOf("cohort_id")).toBeLessThan(sql.indexOf("support_tickets"));
  });
});

describe("stats: one scan per table", () => {
  it("content totals are a conditional aggregate, not four COUNTs", () => {
    expect(ADMIN_STATS_CONTENT_SQL.match(/FROM content_objects/g)).toHaveLength(1);
    for (const status of ["pending", "published", "draft"]) {
      expect(ADMIN_STATS_CONTENT_SQL).toContain(`SUM(status = '${status}')`);
    }
  });

  it("ticket totals fold active/total/stalest into one scan", () => {
    expect(ADMIN_STATS_TICKETS_SQL.match(/FROM support_tickets/g)).toHaveLength(1);
    expect(ADMIN_STATS_TICKETS_SQL).toContain("MIN(CASE WHEN");
  });

  it("people counts share one statement", () => {
    expect(ADMIN_STATS_PEOPLE_SQL).toContain("FROM users");
    expect(ADMIN_STATS_PEOPLE_SQL).toContain("FROM sessions");
    expect(ADMIN_STATS_PEOPLE_SQL).not.toMatch(/JOIN/i);
  });
});

describe("content total: JOIN-free and only when usable", () => {
  it("counts content_objects alone", () => {
    const sql = adminContentCountSql(" WHERE co.status = ?");
    expect(sql).toBe("SELECT COUNT(*) AS n FROM content_objects co WHERE co.status = ?");
    expect(sql).not.toMatch(/JOIN/i);
  });

  it("counts page 1 by default, skips later pages, honours count=0/1", () => {
    expect(shouldCountContent(1, null)).toBe(true);
    expect(shouldCountContent(2, null)).toBe(false);
    expect(shouldCountContent(10, null)).toBe(false);
    expect(shouldCountContent(1, "0")).toBe(false);
    expect(shouldCountContent(5, "0")).toBe(false);
    expect(shouldCountContent(5, "1")).toBe(true);
  });
});

describe("audit total: no per-row users JOIN", () => {
  it("unfiltered count touches admin_audit only", () => {
    const { sql, args } = adminAuditCountQuery({ action: "", q: "", from: 0, to: 0, like: null });
    expect(sql).toBe("SELECT COUNT(*) AS n FROM admin_audit a");
    expect(args).toEqual([]);
  });

  it("q matches actor names via an IN-subquery, target/action on the row", () => {
    const { sql, args } = adminAuditCountQuery({ action: "login", q: "eyad", from: 10, to: 20, like: "%eyad%" });
    expect(sql).not.toMatch(/JOIN/i);
    expect(sql).toContain("a.actor_id IN (SELECT id FROM users");
    expect(sql).toContain("a.target_id LIKE ?");
    expect(args).toEqual(["login", "%eyad%", "%eyad%", "%eyad%", "%eyad%", 10, 20]);
  });
});

describe("60s per-binding cache", () => {
  it("serves within the TTL, expires after it, never crosses bindings", () => {
    const cache = new BindingTtlCache<number>();
    const dbA = {};
    const dbB = {};
    cache.set(dbA, "stats", 42, 1_000);
    expect(cache.get(dbA, "stats", 1_000 + ADMIN_READ_CACHE_TTL_MS - 1)).toBe(42);
    expect(cache.get(dbA, "stats", 1_000 + ADMIN_READ_CACHE_TTL_MS)).toBeUndefined();
    expect(cache.get(dbB, "stats", 1_000)).toBeUndefined();
  });

  it("invalidates one key or the whole binding", () => {
    const cache = new BindingTtlCache<number>();
    const db = {};
    cache.set(db, "a", 1, 0);
    cache.set(db, "b", 2, 0);
    cache.invalidate(db, "a");
    expect(cache.get(db, "a", 0)).toBeUndefined();
    expect(cache.get(db, "b", 0)).toBe(2);
    cache.invalidate(db);
    expect(cache.get(db, "b", 0)).toBeUndefined();
  });

  it("bounds caller-shaped keys", () => {
    const cache = new BindingTtlCache<number>();
    const db = {};
    for (let i = 0; i < 200; i++) cache.set(db, `k${i}`, i, i);
    // Oldest keys were evicted; the newest survive.
    expect(cache.get(db, "k0", 200)).toBeUndefined();
    expect(cache.get(db, "k199", 200)).toBe(199);
  });
});
