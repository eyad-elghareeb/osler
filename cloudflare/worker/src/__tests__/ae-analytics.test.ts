import { describe, it, expect, vi, afterEach } from "vitest";
import {
  aeAnalyticsEnabled, aeOverview, aeTimeseries, aeTopPages, aeApiPerformance,
  aeErrors, aeAiUsage, aeVisitorsNow, AE_DATASET_DEFAULT,
} from "../ae-analytics";

function env(opts: { cfg?: unknown; token?: string; account?: string } = {}): any {
  const cfg = opts.cfg ?? { worker: { analytics: { readFrom: "analytics-engine" } } };
  return {
    TELEMETRY_AE: { writeDataPoint: vi.fn() },
    CONTENT: { get: vi.fn(async () => ({ text: async () => JSON.stringify(cfg) })) },
    CF_ACCOUNT_ID: opts.account ?? "a".repeat(32),
    CF_ANALYTICS_TOKEN: opts.token ?? "token",
  };
}

const responder = (data: unknown[]) => vi.fn(async () => ({
  ok: true,
  json: async () => ({ data }),
}));

afterEach(() => vi.unstubAllGlobals());

describe("aeAnalyticsEnabled", () => {
  it("requires binding, token, account and explicit opt-in", async () => {
    expect(await aeAnalyticsEnabled({ ...env(), TELEMETRY_AE: undefined })).toBe(false);
    expect(await aeAnalyticsEnabled({ ...env(), CF_ANALYTICS_TOKEN: undefined })).toBe(false);
    expect(await aeAnalyticsEnabled(env({ cfg: {} }))).toBe(false);
    expect(await aeAnalyticsEnabled(env())).toBe(true);
  });
});

describe("AE queries", () => {
  it("builds sampling-weighted overview queries and maps rows to the D1 payload shape", async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [
        [{ total_events: 42, page_views: 10, js_errors: 1, web_vitals: 2, api_calls: 3, route_changes: 4, sessions: 7, last_event_at: 1000 }],
        [{ events_24h: 9, sessions_24h: 4, js_errors_24h: 1 }],
        [{ n: 420 }],
      ][call++] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const out = await aeOverview(env(), 1000, 2000);
    expect(out).toMatchObject({ totalEvents: 42, allTimeEvents: 420, pageViews: 10, totalSessions: 7, lastEventAt: 1000 });
    const sql = String(fetchMock.mock.calls[0][1]?.body ?? "");
    expect(sql).toContain("SUM(_sample_interval)");
    expect(sql).toContain(AE_DATASET_DEFAULT);
    expect(sql).toContain("count(DISTINCT index1)");
    // Regression pin: sumIf(SUM(...)) is a nested aggregate and AE rejects it.
    expect(sql).not.toMatch(/sumIf\(\s*SUM\(/i);
    expect(sql).toMatch(/FROM\s+"[A-Za-z0-9_-]+"/);
  });

  it("falls back to null when the API errors — callers then use D1", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
    expect(await aeOverview(env(), 1, 2)).toBeNull();
    expect(await aeTopPages(env(), 1, 10)).toBeNull();
  });

  it("maps timeseries buckets and keeps all five event kinds", async () => {
    const nowMs = Date.now();
    const b1 = Math.floor(nowMs / 1000) * 1000;
    const b0 = b1 - 1000;
    vi.stubGlobal("fetch", responder([
      { bucket: b0, kind: "page_view", n: 5, visitors: 3 },
      { bucket: b0, kind: "js_error", n: 2, visitors: 3 },
      { bucket: b1, kind: "api_call", n: 1, visitors: 1 },
    ]));
    const out = await aeTimeseries(env(), b0 - 500, 1000);
    // Missing buckets before/after the two returned ones are zero-filled.
    expect(out).toContainEqual({ ts: b0, page_view: 5, web_vital: 0, js_error: 2, api_call: 0, route_change: 0, visitors: 3 });
    expect(out).toContainEqual({ ts: b1, page_view: 0, web_vital: 0, js_error: 0, api_call: 1, route_change: 0, visitors: 1 });
    expect(out.at(-1)).toEqual({ ts: Math.floor(nowMs / 1000) * 1000, page_view: 0, web_vital: 0, js_error: 0, api_call: 1, route_change: 0, visitors: 1 });
  });

  it("maps top pages, api performance, errors and AI usage", async () => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      const rows = [
        [{ path: "/qbank", views: 9, unique_sessions: 4, last_seen: 99 }],
        [{ endpoint: "GET /v1/sync", n: 12, p50: 30, p95: 90, max: 200 }],
        [{ message: "boom", n: 3, first_seen: 1, last_seen: 9, paths: 2, sessions: 2 }],
        [{ n: 6, sessions: 5 }],
      ][n++];
      return { ok: true, json: async () => ({ data: rows }) };
    }));
    expect(await aeTopPages(env(), 1, 10)).toEqual([{ path: "/qbank", views: 9, uniqueSessions: 4, lastSeen: 99 }]);
    expect((await aeApiPerformance(env(), 1))?.[0]).toMatchObject({ endpoint: "GET /v1/sync", n: 12, p50: 30 });
    expect((await aeErrors(env(), 1, 10))?.[0]).toMatchObject({ message: "boom", n: 3 });
    expect(await aeAiUsage(env(), 1)).toEqual({ proxyCalls: 6, aiSessions: 5 });
  });

  it("visitors-now returns null (D1 fallback) when AE cannot answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
    expect(await aeVisitorsNow(env())).toBeNull();
  });
});
