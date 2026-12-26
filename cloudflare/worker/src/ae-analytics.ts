// ---------------------------------------------------------------------------
// Optional Analytics Engine read path for EVENT-derived admin analytics.
//
// Enabled only with the AE binding, `worker.analytics.readFrom =
// "analytics-engine"` in the R2 admin config, and the existing
// CF_ACCOUNT_ID + CF_ANALYTICS_TOKEN (Account Analytics Read) pair. Every
// function returns null on ANY problem, and each caller falls back to the
// unchanged D1 query — an AE outage can never 500 an admin panel.
//
// Retention is 90 days (Cloudflare-managed). D1 remains authoritative for
// authoritative counters (rate limits, qstats), study progress/leaderboards,
// and permanent rollups; those endpoints are deliberately NOT ported here.
// ---------------------------------------------------------------------------

import { readConfigForRequest } from "./caching";

export interface AeEnv {
  TELEMETRY_AE?: AnalyticsEngineDataset;
  CONTENT?: R2Bucket;
  CONFIG_CACHE?: KVNamespace;
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
}

export const AE_DATASET_DEFAULT = "osler_telemetry";
const AE_SQL_URL = "https://api.cloudflare.com/client/v4/accounts/{account}/analytics_engine/sql";
const QUERY_TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 30_000;

type Row = Record<string, unknown>;
const queryCache = new Map<string, { at: number; rows: Row[] }>();

async function aeSettings(env: AeEnv): Promise<{ dataset: string } | null> {
  if (!env.TELEMETRY_AE || !env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN) return null;
  try {
    const cfg = await readConfigForRequest<{ worker?: { analytics?: { readFrom?: unknown; dataset?: unknown } } }>(env);
    const mode = cfg?.worker?.analytics?.readFrom;
    if (mode !== "analytics-engine") return null;
    const raw = cfg?.worker?.analytics?.dataset;
    return { dataset: typeof raw === "string" && raw.trim() ? raw.trim() : AE_DATASET_DEFAULT };
  } catch {
    return null;
  }
}

export async function aeAnalyticsEnabled(env: AeEnv): Promise<boolean> {
  return (await aeSettings(env)) !== null;
}

/** Sampling-aware count: each AE row represents `_sample_interval` originals. */
const CNT = "SUM(_sample_interval)";

export async function aeQuery(env: AeEnv, sql: string): Promise<Row[] | null> {
  const settings = await aeSettings(env);
  if (!settings) return null;
  const key = `${settings.dataset}:${sql}`;
  const hit = queryCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.rows;
  const safeDataset = settings.dataset.replace(/[^A-Za-z0-9_-]/g, "");
  // Quote the identifier: a dataset name with a hyphen is otherwise parsed
  // as subtraction and the query silently fails (→ D1 fallback).
  const finalSql = sql.replace(/\b__DATASET__\b/g, `"${safeDataset}"`);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), QUERY_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(AE_SQL_URL.replace("{account}", env.CF_ACCOUNT_ID!), {
        method: "POST",
        headers: { authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, "content-type": "text/plain" },
        body: finalSql,
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return null;
    const json = await res.json() as { data?: Row[] };
    const rows = Array.isArray(json?.data) ? json.data : null;
    if (!rows) return null;
    if (queryCache.size > 200) queryCache.clear();
    queryCache.set(key, { at: Date.now(), rows });
    return rows;
  } catch {
    return null;
  }
}

const num = (v: unknown): number => Number.isFinite(Number(v)) ? Number(v) : 0;

/** Overview: one range aggregate + one 24h aggregate. AE holds ≤90 days, so
 *  `allTimeEvents` is the 90-day total (accepted trade-off) rather than the
 *  D1 permanent rollup. */
export async function aeOverview(env: AeEnv, sinceMs: number, since24hMs: number): Promise<Record<string, unknown> | null> {
  const where = (from: number) => `timestamp >= toDateTime(${Math.floor(from / 1000)}) AND blob1 != 'ping'`;
  const rows = await aeQuery(env, `SELECT
      ${CNT} AS total_events,
      sumIf(_sample_interval, blob1 = 'page_view') AS page_views,
      sumIf(_sample_interval, blob1 = 'js_error') AS js_errors,
      sumIf(_sample_interval, blob1 = 'web_vital') AS web_vitals,
      sumIf(_sample_interval, blob1 = 'api_call') AS api_calls,
      sumIf(_sample_interval, blob1 = 'route_change') AS route_changes,
      count(DISTINCT index1) AS sessions,
      max(double2) AS last_event_at
    FROM __DATASET__ WHERE ${where(sinceMs)}`);
  if (!rows?.[0]) return null;
  const day = await aeQuery(env, `SELECT
      ${CNT} AS events_24h,
      count(DISTINCT index1) AS sessions_24h,
      sumIf(_sample_interval, blob1 = 'js_error') AS js_errors_24h
    FROM __DATASET__ WHERE ${where(since24hMs)}`);
  // "All time" in AE = its full 90-day retention, not the selected chart
  // range. A separate unbounded aggregate keeps the KPI honest.
  const lifetime = await aeQuery(env, `SELECT ${CNT} AS n FROM __DATASET__ WHERE blob1 != 'ping'`);
  const r = rows[0];
  const d = day?.[0] ?? {};
  return {
    totalEvents: num(r.total_events),
    allTimeEvents: lifetime?.[0] ? num(lifetime[0].n) : num(r.total_events),
    totalSessions: num(r.sessions),
    pageViews: num(r.page_views),
    jsErrors: num(r.js_errors),
    webVitals: num(r.web_vitals),
    apiCalls: num(r.api_calls),
    routeChanges: num(r.route_changes),
    lastEventAt: r.last_event_at == null ? null : num(r.last_event_at),
    events24h: num(d.events_24h),
    sessions24h: num(d.sessions_24h),
    jsErrors24h: num(d.js_errors_24h),
  };
}

/** Timeseries: one query, sampling-weighted counts per bucket + visitors. */
export async function aeTimeseries(env: AeEnv, sinceMs: number, bucketMs: number): Promise<Array<{ ts: number; page_view: number; web_vital: number; js_error: number; api_call: number; route_change: number; visitors: number }> | null> {
  const bucketSec = Math.max(1, Math.floor(bucketMs / 1000));
  const rows = await aeQuery(env, `SELECT
      toUnixTimestamp(toStartOfInterval(timestamp, INTERVAL '${bucketSec}' SECOND)) * 1000 AS bucket,
      blob1 AS kind,
      ${CNT} AS n,
      count(DISTINCT index1) AS visitors
    FROM __DATASET__
    WHERE timestamp >= toDateTime(${Math.floor(sinceMs / 1000)}) AND blob1 != 'ping'
    GROUP BY bucket, kind ORDER BY bucket ASC`);
  if (!rows) return null;
  const byTs = new Map<number, { ts: number; page_view: number; web_vital: number; js_error: number; api_call: number; route_change: number; visitors: number }>();
  for (const r of rows) {
    const ts = num(r.bucket);
    const kind = String(r.kind ?? "");
    if (!byTs.has(ts)) byTs.set(ts, { ts, page_view: 0, web_vital: 0, js_error: 0, api_call: 0, route_change: 0, visitors: 0 });
    const point = byTs.get(ts)!;
    if (kind in point && kind !== "visitors") (point as unknown as Record<string, number>)[kind] = num(r.n);
    point.visitors = Math.max(point.visitors, num(r.visitors));
  }
  // Zero-fill missing buckets, exactly like the D1 path: the chart uses a
  // category axis on ts, so gaps would compress time and distort the trend.
  const start = Math.floor(sinceMs / bucketMs) * bucketMs;
  const end = Math.floor(Date.now() / bucketMs) * bucketMs;
  const series: Array<{ ts: number; page_view: number; web_vital: number; js_error: number; api_call: number; route_change: number; visitors: number }> = [];
  for (let ts = start; ts <= end; ts += bucketMs) {
    series.push(byTs.get(ts) ?? { ts, page_view: 0, web_vital: 0, js_error: 0, api_call: 0, route_change: 0, visitors: 0 });
  }
  return series;
}

export async function aeTopPages(env: AeEnv, sinceMs: number, limit: number): Promise<Array<{ path: string; views: number; uniqueSessions: number; lastSeen: number }> | null> {
  const rows = await aeQuery(env, `SELECT blob2 AS path, ${CNT} AS views,
      count(DISTINCT index1) AS unique_sessions, max(double2) AS last_seen
    FROM __DATASET__
    WHERE timestamp >= toDateTime(${Math.floor(sinceMs / 1000)}) AND blob1 = 'page_view'
    GROUP BY blob2 ORDER BY views DESC LIMIT ${Math.min(100, Math.max(1, limit))}`);
  if (!rows) return null;
  return rows.map((r) => ({ path: String(r.path ?? ""), views: num(r.views), uniqueSessions: num(r.unique_sessions), lastSeen: num(r.last_seen) }));
}

export async function aeApiPerformance(env: AeEnv, sinceMs: number): Promise<Row[] | null> {
  return aeQuery(env, `SELECT blob3 AS endpoint, ${CNT} AS n,
      quantileExactWeighted(0.5)(double1, _sample_interval) AS p50,
      quantileExactWeighted(0.95)(double1, _sample_interval) AS p95,
      max(double1) AS max
    FROM __DATASET__
    WHERE timestamp >= toDateTime(${Math.floor(sinceMs / 1000)}) AND blob1 = 'api_call' AND double1 > 0
    GROUP BY blob3 ORDER BY n DESC LIMIT 10000`);
}

export async function aeWebVitals(env: AeEnv, sinceMs: number): Promise<Row[] | null> {
  return aeQuery(env, `SELECT blob3 AS metric, double1 AS value, blob2 AS path, blob7 AS detail,
      toUnixTimestamp(timestamp) * 1000 AS ts
    FROM __DATASET__
    WHERE timestamp >= toDateTime(${Math.floor(sinceMs / 1000)}) AND blob1 = 'web_vital'
    ORDER BY timestamp DESC LIMIT 10000`);
}

export async function aeErrors(env: AeEnv, sinceMs: number, limit: number): Promise<Row[] | null> {
  // Mirror the D1 endpoint: group by the EXTRACTED message, not the raw JSON
  // detail (otherwise one error appears as several split rows).
  return aeQuery(env, `SELECT
      if(length(JSONExtractString(blob7, 'message')) > 0, JSONExtractString(blob7, 'message'), blob7) AS message,
      ${CNT} AS n,
      min(double2) AS first_seen, max(double2) AS last_seen,
      count(DISTINCT blob2) AS paths, count(DISTINCT index1) AS sessions
    FROM __DATASET__
    WHERE timestamp >= toDateTime(${Math.floor(sinceMs / 1000)}) AND blob1 = 'js_error'
    GROUP BY message ORDER BY last_seen DESC LIMIT ${Math.min(100, Math.max(1, limit))}`);
}

export async function aeAiUsage(env: AeEnv, sinceMs: number): Promise<{ proxyCalls: number; aiSessions: number } | null> {
  const rows = await aeQuery(env, `SELECT ${CNT} AS n, count(DISTINCT index1) AS sessions
    FROM __DATASET__
    WHERE timestamp >= toDateTime(${Math.floor(sinceMs / 1000)})
      AND blob1 = 'api_call' AND blob3 = 'POST /v1/account/gemini/proxy'`);
  if (!rows?.[0]) return null;
  return { proxyCalls: num(rows[0].n), aiSessions: num(rows[0].sessions) };
}

/** Distinct active tabs in the range — replaces analytics_day_stats in AE mode. */
export async function aeActiveSessions(env: AeEnv, sinceMs: number): Promise<number | null> {
  const rows = await aeQuery(env, `SELECT count(DISTINCT index1) AS n FROM __DATASET__
    WHERE timestamp >= toDateTime(${Math.floor(sinceMs / 1000)}) AND blob1 != 'ping'`);
  return rows?.[0] ? num(rows[0].n) : null;
}

/** Visitors now — pings are also written to AE (blob1='ping'), so distinct
 *  sessions in the last 5 minutes is a direct replacement for the D1
 *  analytics_presence scan. */
export async function aeVisitorsNow(env: AeEnv): Promise<number | null> {
  const since = Date.now() - 5 * 60 * 1000;
  // D1 analytics_presence is touched on EVERY accepted batch, not only on
  // idle pings. Count active sessions across all events in the window.
  const rows = await aeQuery(env, `SELECT count(DISTINCT index1) AS n FROM __DATASET__
    WHERE timestamp >= toDateTime(${Math.floor(since / 1000)})`);
  return rows?.[0] ? num(rows[0].n) : null;
}
