// The appeal half of the rate limiter: the shared counter is consulted ONLY
// after the in-memory map has already refused a request, its verdict is
// memoised so a hostile caller cannot turn the appeal into a request amplifier,
// and an unreachable counter degrades to the in-memory ceiling rather than to
// either an unlimited window or a hard lockout.
//
// The cost assertions are the point of this file: the free plan allows 100,000
// Durable Object requests a day across the whole account, so "how many calls
// does one hostile window cost" is a correctness property, not an optimisation.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RATE_LIMIT_APPEALS,
  RATE_LIMIT_APPEAL_ALLOW_TTL_MS,
  RATE_LIMIT_APPEAL_OUTAGE_TTL_MS,
  RATE_LIMIT_BUCKETS,
  RATE_LIMIT_OUTAGE_GRACE,
  RATE_LIMIT_WINDOW_MS,
  allowWithAppeal,
  appealRateLimit,
  bucketCap,
} from "../rate-limit";
import { windowStart } from "../rate-buckets";
import { RATE_WINDOW_TABLE_SQL, recordHitIn, type RateWindowSql } from "../rate-window";

/** A recording stand-in for `SqlStorage` that keeps the hit table in a Map, so
 *  the real SQL shape is exercised without a Durable Object runtime. */
function fakeSql() {
  const windows = new Map<number, number>();
  const statements: { query: string; bindings: unknown[] }[] = [];
  const sql: RateWindowSql = {
    exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      statements.push({ query, bindings });
      if (query.startsWith("INSERT")) {
        const start = bindings[0] as number;
        windows.set(start, (windows.get(start) ?? 0) + 1);
      }
      if (query.startsWith("DELETE")) {
        for (const k of [...windows.keys()]) if (k < (bindings[0] as number)) windows.delete(k);
      }
      const rows = (query.startsWith("SELECT") ? [{ n: windows.get(bindings[0] as number) ?? 0 }] : []) as T[];
      return { toArray: () => rows };
    },
  };
  return { sql, windows, statements };
}

function fakeNamespace(answer: (name: string) => number | Promise<number>) {
  const calls: string[] = [];
  return {
    calls,
    ns: {
      getByName(name: string) {
        calls.push(name);
        return { recordHit: async (_windowMs: number) => answer(name) };
      },
    },
  };
}

const BUCKET = "pdf:text" as const;
const CAP = bucketCap(BUCKET);
const T0 = 1_700_000_000_000;

beforeEach(() => {
  RATE_LIMIT_BUCKETS.clear();
  RATE_LIMIT_APPEALS.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("windowStart", () => {
  it("snaps to the fixed window boundary", () => {
    expect(windowStart(0, 60_000)).toBe(0);
    expect(windowStart(59_999, 60_000)).toBe(0);
    expect(windowStart(60_000, 60_000)).toBe(60_000);
    expect(windowStart(60_001, 60_000)).toBe(60_000);
  });
});

describe("recordHitIn", () => {
  it("counts within the window and prunes older ones", () => {
    const { sql, windows, statements } = fakeSql();
    expect(recordHitIn(sql, T0, RATE_LIMIT_WINDOW_MS)).toBe(1);
    expect(recordHitIn(sql, T0 + 5_000, RATE_LIMIT_WINDOW_MS)).toBe(2);
    // Same window: one row, incremented.
    expect(windows.size).toBe(1);
    // The next window is a fresh count and the prune keeps only the last two.
    expect(recordHitIn(sql, T0 + RATE_LIMIT_WINDOW_MS, RATE_LIMIT_WINDOW_MS)).toBe(1);
    expect(windows.size).toBe(2);
    expect(statements.some((s) => s.query.startsWith("DELETE"))).toBe(true);
    const prune = statements.filter((s) => s.query.startsWith("DELETE")).at(-1)!;
    // The last write landed in the second window; the prune keeps that one and
    // the one before it, and drops everything older.
    const lastWindow = windowStart(T0, RATE_LIMIT_WINDOW_MS) + RATE_LIMIT_WINDOW_MS;
    expect(prune.bindings[0]).toBe(lastWindow - RATE_LIMIT_WINDOW_MS * 2);
  });

  it("creates its table exactly once, from the constructor's DDL", () => {
    expect(RATE_WINDOW_TABLE_SQL).toMatch(/CREATE TABLE IF NOT EXISTS hits/);
    expect(RATE_WINDOW_TABLE_SQL).toMatch(/window_start INTEGER PRIMARY KEY/);
  });
});

describe("allowWithAppeal", () => {
  it("is exactly today's limiter when no binding is configured", async () => {
    const over = await allowWithAppeal({}, "1.2.3.4", BUCKET);
    expect(over).toBe(true); // first request, local budget intact
    for (let i = 0; i < CAP; i += 1) await allowWithAppeal({}, "1.2.3.4", BUCKET);
    // Local budget gone and there is nowhere to appeal: refused, as before.
    expect(await allowWithAppeal({}, "1.2.3.4", BUCKET)).toBe(false);
  });

  it("spends no shared-counter request on traffic that is under the ceiling", async () => {
    const { ns, calls } = fakeNamespace(() => 1);
    for (let i = 0; i < CAP; i += 1) {
      expect(await allowWithAppeal({ RATE_LIMIT_WINDOW: ns }, "9.9.9.9", BUCKET)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it("serves the request when the shared count is under the ceiling", async () => {
    const { ns, calls } = fakeNamespace(() => 5);
    for (let i = 0; i < CAP; i += 1) await allowWithAppeal({ RATE_LIMIT_WINDOW: ns }, "5.5.5.5", BUCKET);
    expect(await allowWithAppeal({ RATE_LIMIT_WINDOW: ns }, "5.5.5.5", BUCKET)).toBe(true);
    expect(calls).toEqual([`${BUCKET}:5.5.5.5`]);
  });

  it("refuses when the shared count is over the ceiling", async () => {
    const { ns } = fakeNamespace(() => CAP + 1);
    for (let i = 0; i < CAP; i += 1) await allowWithAppeal({ RATE_LIMIT_WINDOW: ns }, "6.6.6.6", BUCKET);
    expect(await allowWithAppeal({ RATE_LIMIT_WINDOW: ns }, "6.6.6.6", BUCKET)).toBe(false);
  });

  it("keys the object per bucket AND identity", async () => {
    const { ns, calls } = fakeNamespace(() => CAP + 1);
    for (const id of ["a", "b"]) {
      for (let i = 0; i < CAP; i += 1) await allowWithAppeal({ RATE_LIMIT_WINDOW: ns }, id, BUCKET);
      await allowWithAppeal({ RATE_LIMIT_WINDOW: ns }, id, BUCKET);
    }
    expect(calls).toEqual([`${BUCKET}:a`, `${BUCKET}:b`]);
  });
});

describe("appeal cost", () => {
  it("issues one RPC while a concurrent decision is pending", async () => {
    let settle!: (n: number) => void;
    const answer = new Promise<number>((resolve) => { settle = resolve; });
    const { ns, calls } = fakeNamespace(() => answer);
    const env = { RATE_LIMIT_WINDOW: ns };
    const first = appealRateLimit(env, "concurrent", BUCKET, CAP + 1, CAP, T0);
    const followers = await Promise.all(Array.from({ length: 30 }, () =>
      appealRateLimit(env, "concurrent", BUCKET, CAP + 2, CAP, T0),
    ));
    expect(followers.every((allowed) => !allowed)).toBe(true);
    expect(calls).toHaveLength(1);
    settle(1);
    expect(await first).toBe(true);
    expect(await appealRateLimit(env, "concurrent", BUCKET, CAP + 2, CAP, T0)).toBe(true);
  });

  it("never lets an allowed memo lift the local grace ceiling", async () => {
    const { ns, calls } = fakeNamespace(() => 1);
    const env = { RATE_LIMIT_WINDOW: ns };
    const ceiling = Math.floor(CAP * RATE_LIMIT_OUTAGE_GRACE);
    for (let i = 0; i < ceiling; i++) {
      expect(await allowWithAppeal(env, "within-grace", BUCKET, { at: T0 })).toBe(true);
    }
    expect(await allowWithAppeal(env, "within-grace", BUCKET, { at: T0 })).toBe(false);
    expect(calls).toHaveLength(1);
    expect(await allowWithAppeal(env, "within-grace", BUCKET, { at: T0 + 20_000 })).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("never appeals a refusal at the outer per-IP limit", async () => {
    const { ns, calls } = fakeNamespace(() => 1);
    const ip = "outer-limit";
    RATE_LIMIT_BUCKETS.set(`ip:global:${ip}`, { count: bucketCap("ip:global"), expiresAt: Date.now() + 60_000 });
    expect(await allowWithAppeal({ RATE_LIMIT_WINDOW: ns }, ip, BUCKET)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("costs one shared request per window for a caller being refused", async () => {
    const { ns, calls } = fakeNamespace(() => CAP + 1);
    const at = windowStart(T0, RATE_LIMIT_WINDOW_MS) + 1_000;
    // Hammer the window as a refused attacker would: every call is over the
    // local ceiling and the shared answer keeps saying so.
    for (let i = 0; i < 500; i += 1) {
      await appealRateLimit({ RATE_LIMIT_WINDOW: ns }, "7.7.7.7", BUCKET, CAP + i, CAP, at);
    }
    expect(calls).toHaveLength(1);
    // The memo dies with the window, so the next window asks again.
    const nextWindow = windowStart(T0, RATE_LIMIT_WINDOW_MS) + RATE_LIMIT_WINDOW_MS + 1;
    await appealRateLimit({ RATE_LIMIT_WINDOW: ns }, "7.7.7.7", BUCKET, CAP + 1, CAP, nextWindow);
    expect(calls).toHaveLength(2);
  });

  it("costs at most one shared request per allow-TTL while the caller is under the true ceiling", async () => {
    const { ns, calls } = fakeNamespace(() => 2);
    const start = windowStart(T0, RATE_LIMIT_WINDOW_MS);
    let n = 0;
    // A full minute of a caller that keeps tripping its local ceiling while the
    // shared count stays low: 60s / 2s = 30 calls, not one per request.
    for (let ms = 0; ms < RATE_LIMIT_WINDOW_MS; ms += 100) {
      await appealRateLimit({ RATE_LIMIT_WINDOW: ns }, "8.8.8.8", BUCKET, CAP + (n += 1), CAP, start + ms);
    }
    expect(calls.length).toBeLessThanOrEqual(Math.ceil(RATE_LIMIT_WINDOW_MS / RATE_LIMIT_APPEAL_ALLOW_TTL_MS));
    expect(calls.length).toBe(30);
  });
});

describe("shared counter unreachable", () => {
  it("warns, degrades to the grace ceiling, and re-tries soon", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ns, calls } = fakeNamespace(() => {
      throw new Error("DO unavailable");
    });
    const at = T0;
    // Within the grace band: served (a blip must not lock a student out).
    expect(await appealRateLimit({ RATE_LIMIT_WINDOW: ns }, "4.4.4.4", BUCKET, CAP + 1, CAP, at)).toBe(true);
    // Beyond it: refused (an outage must not become a free pass).
    expect(await appealRateLimit({ RATE_LIMIT_WINDOW: ns }, "4.4.4.4", BUCKET, Math.ceil(CAP * RATE_LIMIT_OUTAGE_GRACE) + 1, CAP, at)).toBe(false);
    // One call for the whole outage TTL, and the outage is visible.
    expect(calls).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(warn.mock.calls[0][0]));
    expect(logged.event).toBe("rate_limit_appeal_unavailable");
    expect(logged.bucket).toBe(BUCKET);
    expect(logged.reason).toContain("DO unavailable");
    // Recovery is noticed on the next attempt, not at the end of the window.
    await appealRateLimit({ RATE_LIMIT_WINDOW: ns }, "4.4.4.4", BUCKET, CAP + 1, CAP, at + RATE_LIMIT_APPEAL_OUTAGE_TTL_MS + 1);
    expect(calls).toHaveLength(2);
  });

  it("treats a slow call as an outage instead of holding the request open", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ns } = fakeNamespace(() => new Promise<number>(() => {}));
    const t0 = Date.now();
    const served = await appealRateLimit({ RATE_LIMIT_WINDOW: ns }, "3.3.3.3", BUCKET, CAP + 1, CAP, T0);
    expect(served).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});
