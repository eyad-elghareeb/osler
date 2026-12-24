import { describe, expect, it, beforeEach } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleAnalyticsIngest } from "../analytics";
import { dailyCounterCache } from "../shared/daily";

// D1 burn audit: write-per-request throttles measured at the D1 boundary
// (meta.rows_written summed over the batch), the same way PR #551's
// search-refresh test measures billed rows.

const db = () => (testEnv as any).DB as D1Database;
const log = { info: () => {}, warn: () => {}, error: () => {}, requestId: "test", startedAt: 0 };

function countingDb() {
  const real = db();
  let rowsWritten = 0;
  const fake = {
    prepare: (sql: string) => real.prepare(sql),
    batch: async (stmts: D1PreparedStatement[]) => {
      const results = await real.batch(stmts);
      for (const r of results) rowsWritten += Number(r.meta?.rows_written ?? 0);
      return results;
    },
  };
  return { fake: fake as unknown as D1Database, written: () => rowsWritten };
}

async function ping(env: any, sessionId: string): Promise<Response> {
  return handleAnalyticsIngest(
    new Request("https://app.example/v1/analytics/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, events: [{ type: "ping" }] }),
    }),
    env,
    "https://app.example",
    log as any,
  );
}

describe("analytics presence touch is throttled per tab", () => {
  beforeEach(async () => {
    for (const key of Object.keys(dailyCounterCache)) delete dailyCounterCache[key];
    await db().prepare("DELETE FROM analytics_presence").run().catch(() => undefined);
    await db().prepare("DELETE FROM daily_counters WHERE name = 'analytics_presence'").run().catch(() => undefined);
  });

  it("a second batch inside the interval writes zero rows and does not charge the counter", async () => {
    const { fake, written } = countingDb();
    const env = { DB: fake } as any;

    const first = await ping(env, "tab-1");
    expect(first.status).toBe(200);
    const afterFirst = written();
    expect(afterFirst).toBeGreaterThan(0);

    // The active-tab case: flushes a minute apart used to bill the
    // presence row + index + counter bump every time.
    const second = await ping(env, "tab-1");
    expect(second.status).toBe(200);
    expect(written()).toBe(afterFirst);

    const counter = await db()
      .prepare("SELECT n FROM daily_counters WHERE name = 'analytics_presence'")
      .first<{ n: number }>();
    expect(counter?.n).toBe(1);
  });

  it("a stale presence row is touched again past the interval", async () => {
    const env = { DB: db() } as any;
    await ping(env, "tab-2");
    await db()
      .prepare("UPDATE analytics_presence SET last_seen = ? WHERE session_id = 'tab-2'")
      .bind(Date.now() - 10 * 60 * 1000)
      .run();
    const before = await db()
      .prepare("SELECT last_seen FROM analytics_presence WHERE session_id = 'tab-2'")
      .first<{ last_seen: number }>();
    await ping(env, "tab-2");
    const after = await db()
      .prepare("SELECT last_seen FROM analytics_presence WHERE session_id = 'tab-2'")
      .first<{ last_seen: number }>();
    expect(after!.last_seen).toBeGreaterThan(before!.last_seen);
    const counter = await db()
      .prepare("SELECT n FROM daily_counters WHERE name = 'analytics_presence'")
      .first<{ n: number }>();
    expect(counter?.n).toBe(2);
  });
});
