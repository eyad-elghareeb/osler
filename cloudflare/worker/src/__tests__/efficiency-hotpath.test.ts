import { beforeEach, describe, expect, it } from "vitest";
import { dailyCounterCache, dailyWriteCountsOk } from "../shared/daily";
import { runPushCron } from "../push";

/**
 * Efficiency round (hot paths): statement counts at the D1 boundary.
 *
 * Two measured wastes, both on paths that run whether or not anyone is
 * studying:
 *
 * 1. The daily write-cap checks. Analytics ingest asked three counters
 *    (events / js_error / presence), guest presence three, qstats two —
 *    each a separate sequential point read on a cold isolate, three
 *    subrequests to learn three numbers that live in one table under one
 *    day key. `dailyWriteCountsOk` reads the cache misses in ONE query.
 *    Billed rows are unchanged (one row per counter either way); what
 *    drops is statements / subrequests / serial round-trips, and the
 *    cache still answers warm checks with zero statements.
 *
 * 2. The push cron cleanup. With PUSH_CRON_ENABLED off (the manual-test
 *    phase), the hourly cron still sent the 48h stale-drop UPDATE and
 *    the 30d DELETE every hour — 48 statements/day to maintain a queue
 *    nothing is draining. Cleanup now rides the 6h slow-sweep cadence
 *    while the gate is closed; the moment the gate is open it runs
 *    before every fan-out again, so a stale event can never be sent
 *    because its cleanup was not due.
 */

function counterDb(rows: Record<string, number>, fail = false) {
  const seen: { sql: string; binds: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      const stmt: any = {
        binds: [] as unknown[],
        bind(...binds: unknown[]) {
          stmt.binds = binds;
          return stmt;
        },
        async all() {
          seen.push({ sql, binds: stmt.binds });
          if (fail) throw new Error("d1 down");
          const names = stmt.binds.slice(1) as string[];
          return {
            results: names
              .filter((name) => name in rows)
              .map((name) => ({ name, n: rows[name] })),
          };
        },
        async first() {
          seen.push({ sql, binds: stmt.binds });
          if (fail) throw new Error("d1 down");
          const name = stmt.binds[0] as string;
          return name in rows ? { n: rows[name] } : null;
        },
      };
      return stmt;
    },
  };
  return { db, seen };
}

beforeEach(() => {
  for (const key of Object.keys(dailyCounterCache)) delete dailyCounterCache[key];
});

describe("dailyWriteCountsOk reads cap misses in one statement", () => {
  it("three cold counters cost one query, caps judged per counter", async () => {
    const { db, seen } = counterDb({ analytics: 10, analytics_js_error: 5 });
    const env = { DB: db } as any;
    const ok = await dailyWriteCountsOk(env, [
      ["analytics", 100],
      ["analytics_js_error", 5],
      ["analytics_presence", 100],
    ]);
    // Under cap, at cap, and absent-row-counts-as-zero.
    expect(ok).toEqual([true, false, true]);
    expect(seen).toHaveLength(1);
    expect(seen[0].sql).toMatch(/FROM daily_counters WHERE day = \? AND name IN \(\?, \?, \?\)/);
  });

  it("warm counters cost zero statements; only misses are read", async () => {
    const { db, seen } = counterDb({ analytics: 10, unauth: 3 });
    const env = { DB: db } as any;
    await dailyWriteCountsOk(env, [["analytics", 100]]);
    expect(seen).toHaveLength(1);
    const ok = await dailyWriteCountsOk(env, [
      ["analytics", 100],
      ["unauth", 100],
    ]);
    expect(ok).toEqual([true, true]);
    expect(seen).toHaveLength(2);
    // The second query asked only for the miss.
    expect(seen[1].binds.slice(1)).toEqual(["unauth"]);
    // Fully warm: no statement at all.
    await dailyWriteCountsOk(env, [
      ["analytics", 100],
      ["unauth", 100],
    ]);
    expect(seen).toHaveLength(2);
  });

  it("a DB failure fails open, exactly like the single-counter check", async () => {
    const { db } = counterDb({}, true);
    const env = { DB: db } as any;
    expect(
      await dailyWriteCountsOk(env, [
        ["analytics", 1],
        ["unauth", 1],
      ]),
    ).toEqual([true, true]);
  });
});

function pushDb() {
  const calls: string[] = [];
  const db = {
    prepare(sql: string) {
      const stmt: any = {
        bind() {
          return stmt;
        },
        async run() {
          calls.push(sql);
          return { success: true, meta: { changes: 0 } };
        },
        async all() {
          calls.push(sql);
          return { results: [] };
        },
        async first() {
          calls.push(sql);
          return null;
        },
      };
      return stmt;
    },
    async batch(statements: any[]) {
      const out = [];
      for (const stmt of statements) out.push(await stmt.run());
      return out;
    },
  };
  return { db, calls };
}

const configured = { VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv" };

describe("push cron cleanup cadence while the gate is closed", () => {
  it("gate closed + cleanup not due sends zero statements", async () => {
    const { db, calls } = pushDb();
    const env = { DB: db, ...configured, PUSH_CRON_ENABLED: "false" } as never;
    expect(await runPushCron(env, { cleanupDue: false })).toEqual({ events: 0, reminders: 0 });
    expect(calls).toHaveLength(0);
  });

  it("gate closed + cleanup due runs only the two cleanup statements", async () => {
    const { db, calls } = pushDb();
    const env = { DB: db, ...configured, PUSH_CRON_ENABLED: "false" } as never;
    expect(await runPushCron(env, { cleanupDue: true })).toEqual({ events: 0, reminders: 0 });
    // Folded 48h/6h-review stale drop, then the 30d sent-row delete.
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/^UPDATE push_events SET sent_at/);
    expect(calls[0]).toContain("kind = 'review'");
    expect(calls[1]).toMatch(/^DELETE FROM push_events/);
  });

  it("unconfigured instance also skips cleanup when not due", async () => {
    const { db, calls } = pushDb();
    expect(await runPushCron({ DB: db } as never, { cleanupDue: false })).toEqual({
      events: 0,
      reminders: 0,
    });
    expect(calls).toHaveLength(0);
  });

  it("gate open cleans before fan-out even when cleanup is not due", async () => {
    const { db, calls } = pushDb();
    const env = { DB: db, ...configured, PUSH_CRON_ENABLED: "true" } as never;
    await runPushCron(env, { cleanupDue: false });
    // The stale-drop must precede the pending select, or an event that
    // crossed 48h since the last slow sweep could be sent.
    const staleDrop = calls.findIndex((sql) => sql.startsWith("UPDATE push_events SET sent_at"));
    const pending = calls.findIndex((sql) => sql.includes("FROM push_events") && sql.includes("fanout_cursor"));
    expect(staleDrop).toBeGreaterThanOrEqual(0);
    expect(pending).toBeGreaterThan(staleDrop);
  });
});
