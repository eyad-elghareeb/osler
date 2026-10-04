/**
 * The registry guard on the adopt paths: two concurrent runs must adopt ONE raw
 * pack.
 *
 * Every adopt path reads the registry, filters candidates, then inserts — which
 * leaves a window where an MCP agent and a UI click on the same folder both
 * judge one raw pack unadopted and both write a row. `r2_key_base` is UNIQUE
 * but is derived from a freshly minted id, so nothing caught it: the Content
 * Studio showed the pack twice and whichever published last silently replaced
 * the other's student-facing copy. The guard moves the check into the INSERT so
 * SQLite decides atomically (`SELECT … WHERE NOT EXISTS`), and a losing run
 * reads `meta.changes === 0` so it never reports progress it did not make.
 *
 * The SQL-level guarantees (real column names, guard present, placeholder
 * counts) are checked by `scripts/audit-content-inserts.mjs` rather than here:
 * the suite runs inside workerd, where host filesystem reads are unavailable.
 */

import { describe, it, expect } from "vitest";

/** The guarded statement shape the HTTP and MCP adopt paths share. */
const GUARDED =
  "INSERT INTO content_objects (id, title, content_type, status, r2_key_base, published_r2_key, origin_r2_key, created_by, created_at, updated_at) " +
  "SELECT ?, ?, ?, 'published', ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM content_objects WHERE published_r2_key = ?)";
/** The unguarded statement it replaced. */
const UNGUARDED =
  "INSERT INTO content_objects (id, title, content_type, status, r2_key_base, published_r2_key, origin_r2_key, created_by, created_at, updated_at) " +
  "VALUES (?, ?, ?, 'published', ?, ?, ?, ?, ?, ?)";

/**
 * D1 stand-in that understands exactly the guarded shape: the trailing bind is
 * the registry key, and the row is skipped when that key is present. An
 * unguarded statement inserts unconditionally — which is what makes the CONTROL
 * below meaningful rather than a test that cannot fail.
 */
function makeDb() {
  const rows: Array<{ id: string; published_r2_key: string }> = [];
  return {
    rows,
    prepare(sql: string) {
      const guarded = /WHERE NOT EXISTS \(SELECT 1 FROM content_objects WHERE published_r2_key = \?\)/.test(sql);
      return {
        bind: (...args: unknown[]) => ({
          run: () => {
            const guardKey = String(args[args.length - 1]);
            if (guarded && rows.some((r) => r.published_r2_key === guardKey)) return { meta: { changes: 0 } };
            rows.push({ id: String(args[0]), published_r2_key: guardKey });
            return { meta: { changes: 1 } };
          },
        }),
      };
    },
  };
}

/** One adopt attempt: read the registry, then insert. Both concurrent runs read
 *  the registry BEFORE either writes — that interleaving IS the race. */
function adoptAttempt(db: ReturnType<typeof makeDb>, registrySnapshot: Set<string>, sql: string, id: string, key: string) {
  if (registrySnapshot.has(key)) return { inserted: 0 };
  const res = db.prepare(sql).bind(id, "T", "quiz", "content/quiz/" + id, key, key, "u1", 1, 1, key).run();
  return { inserted: (res.meta as any).changes as number };
}

describe("the guarded adopt insert", () => {
  it("two runs racing one pack produce exactly one row", () => {
    const db = makeDb();
    const key = "content-files/qbank/cardio/pack.json";
    const snapshot = new Set<string>(); // neither run sees the other's row

    const a = adoptAttempt(db, snapshot, GUARDED, "run-a", key);
    const b = adoptAttempt(db, snapshot, GUARDED, "run-b", key);

    expect(db.rows).toHaveLength(1);
    // The loser must be told it lost, or it reports progress it did not make.
    expect([a.inserted, b.inserted].sort()).toEqual([0, 1]);
  });

  it("CONTROL: without the guard the same race duplicates the pack", () => {
    // If this ever stops duplicating, the test above has stopped testing the
    // thing it claims to.
    const db = makeDb();
    const key = "content-files/qbank/cardio/pack.json";
    const snapshot = new Set<string>();
    adoptAttempt(db, snapshot, UNGUARDED, "run-a", key);
    adoptAttempt(db, snapshot, UNGUARDED, "run-b", key);
    expect(db.rows).toHaveLength(2);
  });

  it("distinct packs are unaffected — the guard is per key", () => {
    const db = makeDb();
    const snapshot = new Set<string>();
    adoptAttempt(db, snapshot, GUARDED, "a", "content-files/qbank/x/one.json");
    adoptAttempt(db, snapshot, GUARDED, "b", "content-files/qbank/x/two.json");
    expect(db.rows).toHaveLength(2);
  });

  it("a re-run after the row exists is skipped by the registry read alone", () => {
    const db = makeDb();
    const key = "content-files/qbank/cardio/pack.json";
    adoptAttempt(db, new Set<string>(), GUARDED, "run-a", key);
    // Second run re-reads the registry and sees the committed row.
    expect(adoptAttempt(db, new Set([key]), GUARDED, "run-b", key).inserted).toBe(0);
    expect(db.rows).toHaveLength(1);
  });
});
