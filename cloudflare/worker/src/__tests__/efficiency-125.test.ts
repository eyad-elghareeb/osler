/**
 * Efficiency round 125: three admin analytics panels paid one
 * statement per answer where one statement carries them all.
 *
 * 1. The analytics overview (HTTP panel and both MCP/assistant
 *    bindings in index.ts) read the daily rollup, the closed-day
 *    session sum and the live-edge row as three parallel telemetry
 *    statements. One statement answers all three, in both the
 *    all-time (HTTP) and range-only (MCP) rollup shapes. A missing
 *    rollup or day-stats table keeps the separate answers, each
 *    degrading exactly as its own catch did (rollup null, closed
 *    sessions zero), while a live-edge failure still throws.
 * 2. The timeseries panel read its bucket scan and the presence
 *    count as two statements; the presence count rides the bucket
 *    rows now, and an empty range still answers visitors-now.
 * 3. The web-vitals panel read the narrow percentile sample and
 *    the CLS-only detail sample as two statements; one tagged
 *    statement answers both, each half keeping its own newest-10k
 *    cap and the narrow half still never selecting `detail`.
 *
 * Counted at the D1 boundary against a real D1, with the same
 * answers throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  readAnalyticsOverviewTelemetry,
  readAnalyticsTimeseries,
  readAnalyticsWebVitals,
} from "../admin-reads";

const seen: string[] = [];
function countingDb() {
  return {
    prepare(sql: string) {
      seen.push(sql.replace(/\s+/g, " "));
      return (env.DB as any).prepare(sql);
    },
    batch: (statements: unknown[]) => (env.DB as any).batch(statements),
  } as any;
}

const START = Date.UTC(2026, 11, 28);
const H = 60 * 60 * 1000;
const T = START + 12 * H;

beforeAll(async () => {
  const db = env.DB as any;
  for (const t of ["analytics_daily", "analytics_day_stats", "analytics_events", "analytics_presence"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE analytics_daily (day TEXT, event_type TEXT, events INTEGER)").run();
  await db.prepare("CREATE TABLE analytics_day_stats (day TEXT PRIMARY KEY, sessions INTEGER)").run();
  await db.prepare(
    "CREATE TABLE analytics_events (id TEXT PRIMARY KEY, event_type TEXT, metric_name TEXT, session_id TEXT, created_at INTEGER, path TEXT, detail TEXT, value REAL)",
  ).run();
  await db.prepare("CREATE TABLE analytics_presence (session_id TEXT PRIMARY KEY, last_seen INTEGER)").run();

  await db.prepare(
    `INSERT INTO analytics_daily (day, event_type, events) VALUES
       ('2026-12-20', 'page_view', 100),
       ('2026-12-27', 'page_view', 50), ('2026-12-27', 'js_error', 5),
       ('2026-12-27', 'ping', 999), ('2026-12-28', 'page_view', 777)`,
  ).run();
  await db.prepare(
    "INSERT INTO analytics_day_stats (day, sessions) VALUES ('2026-12-20', 10), ('2026-12-27', 20), ('2026-12-28', 999)",
  ).run();
  await db.prepare(
    `INSERT INTO analytics_events (id, event_type, metric_name, session_id, created_at, path, detail, value) VALUES
       ('e1', 'page_view', NULL, 'tab1', ?, NULL, NULL, NULL),
       ('e2', 'page_view', NULL, 'tab1', ?, NULL, NULL, NULL),
       ('e3', 'js_error', NULL, 'tab2', ?, NULL, NULL, NULL),
       ('e4', 'api_call', NULL, 'tab3', ?, NULL, NULL, NULL),
       ('e5', 'ping', NULL, 'tab9', ?, NULL, NULL, NULL),
       ('e6', 'page_view', NULL, 'tab8', ?, NULL, NULL, NULL),
       ('v1', 'web_vital', 'LCP', 'tab1', ?, '/a', NULL, 100),
       ('v2', 'web_vital', 'CLS', 'tab1', ?, '/a', '{"x":1}', 0.1),
       ('v3', 'web_vital', 'CLS', 'tab2', ?, '/b', NULL, 0.2),
       ('v4', 'web_vital', 'INP', 'tab2', ?, '/b', NULL, 50),
       ('v5', 'web_vital', 'CLS', 'tab2', ?, '/b', NULL, NULL),
       ('v6', 'web_vital', 'LCP', 'tab1', ?, '/a', NULL, 200)`,
  ).bind(
    START + H, START + 2 * H, START + 3 * H, START - H, START + 4 * H, START - 30 * H,
    START - 20 * H, START - 19 * H, START - 18 * H, START - 17 * H, START - 16 * H, START - 30 * H,
  ).run();
  await db.prepare("INSERT INTO analytics_presence (session_id, last_seen) VALUES ('p1', ?), ('p2', ?), ('p3', ?)")
    .bind(T - 60_000, T - 10 * 60_000, T - 4 * 60_000).run();
});

const overviewOpts = {
  sinceDay: "2026-12-25",
  todayDay: "2026-12-28",
  liveStart: START,
  since24h: T - 24 * H,
  todayStart: START,
};

const expectedLive = {
  total_events: 3, total_sessions: 3, page_views: 2, js_errors: 1,
  web_vitals: 0, api_calls: 0, route_changes: 0, last_event_at: START + 4 * H,
  events_24h: 4, sessions_24h: 4, js_errors_24h: 1, today_events: 3,
};

describe("efficiency 125: analytics overview telemetry in one statement", () => {
  it("answers rollup, closed sessions and the live edge together (all-time shape)", async () => {
    seen.length = 0;
    const row = await readAnalyticsOverviewTelemetry(countingDb(), { ...overviewOpts, allTime: true });
    expect(row.rollup).toEqual({
      total_events: 55, page_views: 50, js_errors: 5, web_vitals: 0,
      api_calls: 0, route_changes: 0, all_time: 155,
    });
    expect(row.closedSessions).toBe(20);
    expect(row.live).toEqual(expectedLive);
    expect(seen).toHaveLength(1);
    expect(seen[0].match(/FROM analytics_daily/g)).toHaveLength(1);
    expect(seen[0].match(/FROM analytics_events/g)).toHaveLength(1);
  });

  it("answers the range-only shape the MCP bindings read", async () => {
    seen.length = 0;
    const row = await readAnalyticsOverviewTelemetry(countingDb(), { ...overviewOpts, allTime: false });
    expect(row.rollup).toEqual({
      total_events: 55, page_views: 50, js_errors: 5, web_vitals: 0,
      api_calls: 0, route_changes: 0, all_time: 55,
    });
    expect(row.closedSessions).toBe(20);
    expect(row.live).toEqual(expectedLive);
    expect(seen).toHaveLength(1);
  });
});

describe("efficiency 125: analytics timeseries in one statement", () => {
  it("answers buckets and visitors-now together", async () => {
    seen.length = 0;
    const row = await readAnalyticsTimeseries(countingDb(), {
      bucketMs: H, since: START, presenceSince: T - 5 * 60_000,
    });
    expect(row.visitorsNow).toBe(2);
    expect(row.rows).toEqual([
      { bucket: START + H, event_type: "page_view", count: 1, visitors: 1 },
      { bucket: START + 2 * H, event_type: "page_view", count: 1, visitors: 1 },
      { bucket: START + 3 * H, event_type: "js_error", count: 1, visitors: 1 },
      { bucket: START + 4 * H, event_type: "ping", count: 1, visitors: 1 },
    ]);
    expect(seen).toHaveLength(1);
  });

  it("an empty range still answers visitors-now", async () => {
    seen.length = 0;
    const row = await readAnalyticsTimeseries(countingDb(), {
      bucketMs: H, since: T + H, presenceSince: T - 5 * 60_000,
    });
    expect(row).toEqual({ rows: [], visitorsNow: 2 });
    expect(seen).toHaveLength(1);
  });
});

describe("efficiency 125: web-vitals samples in one statement", () => {
  it("answers the narrow sample and the CLS detail sample together", async () => {
    seen.length = 0;
    const row = await readAnalyticsWebVitals(countingDb(), START - 24 * H);
    expect(row.all).toEqual([
      { metric_name: "INP", value: 50 },
      { metric_name: "CLS", value: 0.2 },
      { metric_name: "CLS", value: 0.1 },
      { metric_name: "LCP", value: 100 },
    ]);
    expect(row.cls).toEqual([
      { metric_name: "CLS", value: 0.2, path: "/b", detail: null },
      { metric_name: "CLS", value: 0.1, path: "/a", detail: '{"x":1}' },
    ]);
    expect(seen).toHaveLength(1);
  });
});

describe("efficiency 125: missing-table fallbacks keep the old answers", () => {
  it("a missing rollup table answers rollup null, the rest standing", async () => {
    await (env.DB as any).prepare("DROP TABLE analytics_daily").run();
    const row = await readAnalyticsOverviewTelemetry(countingDb(), { ...overviewOpts, allTime: true });
    expect(row.rollup).toBeNull();
    expect(row.closedSessions).toBe(20);
    expect(row.live).toEqual(expectedLive);
  });

  it("a missing day-stats table zeroes only the closed-session half", async () => {
    await (env.DB as any).prepare("DROP TABLE analytics_day_stats").run();
    const row = await readAnalyticsOverviewTelemetry(countingDb(), { ...overviewOpts, allTime: false });
    expect(row.rollup).toBeNull();
    expect(row.closedSessions).toBe(0);
    expect(row.live).toEqual(expectedLive);
  });

  it("a missing events table still throws, as the live read did", async () => {
    await (env.DB as any).prepare("DROP TABLE analytics_events").run();
    await expect(
      readAnalyticsOverviewTelemetry(countingDb(), { ...overviewOpts, allTime: true }),
    ).rejects.toThrow();
    await expect(
      readAnalyticsTimeseries(countingDb(), { bucketMs: H, since: START, presenceSince: T }),
    ).rejects.toThrow();
    await expect(readAnalyticsWebVitals(countingDb(), START)).rejects.toThrow();
  });
});
