import { describe, expect, it } from "vitest";
import { instanceHealth } from "../instance-health";

/** A D1 stand-in that answers COUNT queries and can be made to fail. */
function fakeDb(counts: Record<string, number>, opts: { fail?: boolean } = {}) {
  const seen: string[] = [];
  return {
    seen,
    prepare(sql: string) {
      seen.push(sql);
      return {
        async first() {
          if (opts.fail) throw new Error("D1_ERROR: no such table");
          // The folded count names both tables and answers both;
          // the per-table fallback counts one.
          if (sql.includes("FROM users") && sql.includes("FROM invites")) {
            return { users: counts.users ?? 0, invites: counts.invites ?? 0 };
          }
          const table = /FROM\s+(\w+)/i.exec(sql)?.[1] ?? "";
          return { n: counts[table] ?? 0 };
        },
      };
    },
  } as unknown as D1Database & { seen: string[] };
}

describe("instanceHealth", () => {
  it("reports counts and both dependencies healthy", async () => {
    const db = fakeDb({ users: 42, invites: 3 });
    const listed: unknown[] = [];
    const health = await instanceHealth({
      DB: db,
      CONTENT: { async list(o: unknown) { listed.push(o); return { objects: [] }; } } as unknown as R2Bucket,
      CF_VERSION_METADATA: { id: "build-123" },
    });
    expect(health.version).toBe("build-123");
    expect(health.database).toEqual({ ok: true, users: 42, invites: 3 });
    expect(health.storage).toEqual({ ok: true, bound: true });
    expect(typeof health.now).toBe("number");
    expect(listed).toHaveLength(1);
  });

  it("survives a D1 that throws and says so", async () => {
    const health = await instanceHealth({ DB: fakeDb({}, { fail: true }) });
    expect(health.database).toEqual({ ok: false, users: null, invites: null });
    expect(health.storage).toEqual({ ok: false, bound: false });
  });

  it("reports an unbound bucket as not bound, not as an error", async () => {
    const health = await instanceHealth({ DB: fakeDb({ users: 1, invites: 0 }) });
    expect(health.storage).toEqual({ ok: false, bound: false });
    expect(health.database.ok).toBe(true);
  });

  it("reports a bucket that refuses the list", async () => {
    const health = await instanceHealth({
      DB: fakeDb({ users: 1, invites: 0 }),
      CONTENT: { async list() { throw new Error("R2 down"); } } as unknown as R2Bucket,
    });
    expect(health.storage).toEqual({ ok: false, bound: true });
  });

  it("has no version when the platform supplies none", async () => {
    const health = await instanceHealth({ DB: fakeDb({ users: 0, invites: 0 }) });
    expect(health.version).toBeNull();
  });

  it("asks D1 for the two tables it reports on, in one statement", async () => {
    const db = fakeDb({ users: 2, invites: 1 });
    await instanceHealth({ DB: db });
    const seen = (db as unknown as { seen: string[] }).seen;
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("FROM users");
    expect(seen[0]).toContain("FROM invites");
  });
});
