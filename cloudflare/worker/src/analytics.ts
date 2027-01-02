/**
 * Analytics: the ingest endpoint, the admin panels' aggregates, question stats
 * and the question-quality rollup.
 *
 * The largest seam in index.ts, and the last one that needed layers beneath it:
 * it reads the daily ledger (`shared/daily`), content access (`shared/access`),
 * the session (`shared/session`), the edge-cache JSON pair (`shared/edge-json`)
 * and R2 text (`shared/r2`). With all of those below it, this block needs
 * nothing from the handler.
 *
 * Two orderings here are load-bearing and were carried over unchanged: content
 * access is checked before any cache lookup (a cache read in front of the gate
 * is a bypass), and the guest write budget is consulted before the global daily
 * cap so a guest flood cannot exhaust a student's allowance.
 */
import type { Env, Logger, Session, UserRow } from "./env";
import { now, parseIntParam } from "./core";
import { json, cors, SECURITY_HEADERS, stampServerTiming } from "./http";
import { cohortOf } from "./tenant";
import { requireUser } from "./shared/session";
import { contentAccessGranted, guestWriteCounter, unauthWriteDailyCapFor } from "./shared/access";
import { bumpCachedDailyCounter, bumpDailyCounter, bumpDailyCounters, dailyWriteCountOk, dailyWriteCountsOk, readDailyCounter, utcDateString } from "./shared/daily";
import { ADMIN_ANALYTICS_EDGE_TTL_S, ANALYTICS_SERIES_EDGE_TTL_S, CONTENT_ANALYTICS_EDGE_TTL_S, matchCachedAdminJson, putCachedAdminJson, serveCachedAdminJson } from "./shared/edge-json";
import { percentile } from "./shared/stats";
import { r2Get } from "./shared/r2";
import { aeActiveSessions, aeAiUsage, aeAnalyticsEnabled, aeApiPerformance, aeErrors, aeOverview, aeTimeseries, aeTopPages, aeVisitorsNow, aeWebVitals } from "./ae-analytics";
import { ShedCandidate, planShed } from "./analytics-shed";
import { coalesceScoped, notModifiedIfMatches, readConfigForRequest, weakEtagFor } from "./caching";
import { fetchCfLiveUsage, r2BucketBytes } from "./cloudflare-usage";
import { id } from "./core";
import { D1_FREE_TIER_DB_BYTES, allSyncDbs, d1ShardCount, ensureShardSchema, syncDbProgressTotals, telemetryDb } from "./d1";
import { GuestIdentity } from "./guest-credential";
import { BodyRefusalError, readJsonBody } from "./http";
import { FREE_LIMITS, PAID_LIMITS, PLAN_LIMIT_NAMES, planLimits, planName } from "./plan-limits";
import { ItemStatsRow, difficultyBand, discriminationBand, itemMetrics } from "./question-quality";
import { AE_SAMPLE_AT_RATIO, LearningPoint, aeAnswersSince, aeItemTiming, instanceTag, learningAeEnabled, samplePoints, writeLearningPoints } from "./question-quality-ae";
import { ItemStatsDeps, QUESTION_QUALITY_SESSIONS_PER_PACK_PER_DAY, QUESTION_QUALITY_SESSIONS_PER_USER_PER_DAY, backfillQuestionItemStats, ingestSessionItemStats, loadPackAnswerKey } from "./question-quality-ingest";
import { ChoiceCounts, groupChoiceRows, qstatsMinSample, readLiveChoiceRows, toPercentages } from "./question-stats-aggregate";
import { QBANK_STATS_MAX_BATCH, sanitizeStatsId, scopedStatsUid, writeQuestionStats } from "./question-stats-write";
import { base64ToBytes, gunzipBytes } from "./sync-docs";
import { baseKindOfRow, kindRowPredicate, kindRowsPredicate, splitSegmentKind } from "./sync-orchestrator";
import { AeEvent, telemetryAnalyticsEnabled, writeAeEvents } from "./telemetry-ae";
import { VitalRow, aggregateClsRoutes, aggregateMetrics, aggregateShiftSources } from "./web-vitals";
import { checkTutorQuestionFlags } from "./question-flags";
import { readAdminAiKeyStats, readAdminAiTelemetry, readAnalyticsLiveRow, readAnalyticsOverviewTelemetry, readAnalyticsTimeseries, readAnalyticsWebVitals, readCloudflareLimitsCore, readCloudflareLimitsTelemetry, readQuestionChoiceStatsTotals, type AnalyticsLiveRow } from "./admin-reads";

export const ANALYTICS_MAX_BATCH = 50;
export const ANALYTICS_MAX_PATH_LEN = 255;
export const ANALYTICS_MAX_DETAIL_BYTES = 512;
export const ANALYTICS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Minimum gap between analytics_presence writes for one tab. The client
 *  flushes every 60s while active, so touching presence on every batch
 *  billed 3 rows a minute per tab (presence row + its last_seen index +
 *  the daily-counter bump) to answer a 5-minute "visitors now" window.
 *  Two minutes keeps an active tab's last_seen at most ~3 minutes old
 *  (this gap plus one flush interval), still inside that window, and
 *  the idle ping (every 4 minutes) always lands past the gap. */
export const PRESENCE_TOUCH_MIN_INTERVAL_MS = 2 * 60 * 1000;


const ANALYTICS_VALID_EVENT_TYPES = new Set([
  "page_view", "web_vital", "js_error", "api_call", "route_change", "ping",
]);
/**
 * Shape of the client-minted event id. The client sends a stable uuid per
 * event so a re-queued batch (one whose POST failed after the server had
 * already stored it) is recognised as a repeat and dropped instead of
 * double-counting every panel. Strictly a uuid: a client must not be able to
 * name another session's row.
 */
const ANALYTICS_EVENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANALYTICS_VALID_METRICS = new Set([
  "LCP", "INP", "CLS", "TTFB", "FCP", "FID",
]);
const ANALYTICS_VALID_BROWSERS = new Set([
  "chrome", "firefox", "safari", "edge", "opera", "samsung", "other",
]);
const ANALYTICS_VALID_DEVICES = new Set([
  "mobile", "tablet", "desktop", "other",
]);
const ANALYTICS_VALID_CONNECTIONS = new Set([
  "4g", "3g", "2g", "slow-2g", "unknown",
]);

// ── Global daily write caps (DoS protection for D1 quota) ──
//
// The D1 free tier allows 100,000 rows written per day ACCOUNT-WIDE
// (shared by auth, sync, content, and analytics across every D1 database
// on the account — splitting into shards does not multiply it). Telemetry
// that ignored caps could exhaust this in minutes, taking down auth, sync,
// and content management with it. Two flows are capped per day:
//   analytics — the analytics daily cap (plan-limits.ts)
//   qstats    — the choice-stats daily cap (plan-limits.ts)
// Together with the uncapped-but-bounded sync/auth writes, a ~1000-MAU
// deployment stays inside the budget (see README "Free-tier capacity").
//
// Implementation: a per-day counter row in `daily_counters`, bumped in the
// SAME D1 batch that writes the telemetry rows (1 extra row write per
// ingest), so the guard check itself is a 1-row point read cached 60s per
// isolate — never a COUNT(*) scan over the events table, which at 30-day
// retention would read hundreds of thousands of rows per check and blow
// D1's 5M rows-read/day budget.


// ── PII scrubbing ──
//
// Even though we don't collect user ids, the `detail` field of js_error
// events can contain arbitrary text from `error.message`. If the app throws
// `new Error("Failed for user john@example.com with token eyJ...")`, that
// PII would be stored in D1. These regexes redact common PII patterns
// BEFORE the detail is persisted.

const PII_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  // Email addresses, including the percent-encoded spelling a path
  // segment carries (/users/john%40example.com/…).
  { re: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, replacement: "[redacted:email]" },
  { re: /[a-zA-Z0-9._%+-]+(?:%40|%2540)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi, replacement: "[redacted:email]" },
  // JWT tokens (three base64 segments separated by dots; header starts with
  // eyJ) and Osler's own two-segment session token (payload.signature,
  // whose payload also starts eyJ). The signature segment can be short,
  // so we only require 5+ chars on the last segment.
  { re: /eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}(?:\.[a-zA-Z0-9_-]{5,})?/g, replacement: "[redacted:jwt]" },
  // Bearer tokens (catches non-JWT bearer tokens like API keys)
  { re: /Bearer\s+[a-zA-Z0-9._-]{20,}/gi, replacement: "Bearer [redacted]" },
  // Long hex strings (API keys, session tokens — 32+ hex chars)
  { re: /\b[a-f0-9]{32,}\b/gi, replacement: "[redacted:token]" },
  // Long base64 strings (40+ chars, could be encoded credentials)
  { re: /\b[A-Za-z0-9+/]{40,}={0,2}\b/g, replacement: "[redacted:b64]" },
  // Long base64URL strings: the -/_ alphabet broke the pattern above
  // into sub-40 runs, so a bare token segment survived in fragments.
  // Require a -/_ plus mixed case and a digit so a long hyphenated
  // content slug (lowercase) still groups.
  { re: /\b(?=[A-Za-z0-9_-]{40,}\b)(?=[A-Za-z0-9_-]*[-_])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/g, replacement: "[redacted:b64]" },
  // Secret assignments (password=…, api_key: …) — the value shape varies,
  // so the label is the signal.
  { re: /\b(password|passwd|pwd|secret|token|api[_-]?key|authorization)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, replacement: "$1$2[redacted]" },
  // Known credential prefixes (OpenAI-style, GitHub, AWS, Slack, Google).
  { re: /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g, replacement: "[redacted:key]" },
  // Osler's own credentials: MCP API tokens and OAuth codes/clients.
  // The generic base64url pattern above needs mixed case and a digit,
  // so a token whose random part is lowercase+digits only survived it
  // whole — the prefix is the reliable signal, as with the vendors.
  { re: /\bosler_(?:mcp|ac|mc)_[A-Za-z0-9_-]{8,}\b/g, replacement: "[redacted:key]" },
  // UUIDs in paths/details are row ids (reset links, user ids) — grouping
  // by them is de-anonymisation, not analytics.
  { re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, replacement: "[redacted:id]" },
  // IPv4 addresses.
  { re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, replacement: "[redacted:ip]" },
  // IPv6 addresses, full and ::-compressed forms.
  { re: /\b(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}\b/g, replacement: "[redacted:ip]" },
  { re: /\b(?:[0-9a-fA-F]{1,4}:){1,7}:(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)?\b/g, replacement: "[redacted:ip]" },
  { re: /::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})+)\b/g, replacement: "[redacted:ip]" },
  // Card numbers in grouped spelling, and 14-16 digit identity/card
  // runs (an Egyptian national id is 14 digits).
  { re: /\b(?:\d{4}[ -]){3}\d{4}\b/g, replacement: "[redacted:id]" },
  { re: /\b\d{14,16}\b/g, replacement: "[redacted:id]" },
  // International phone numbers (+20 …).
  { re: /\+\d[\d\s-]{7,}\d/g, replacement: "[redacted:phone]" },
  // Local Egyptian mobile numbers, the spelling students actually
  // type (010…, 0111 234 5678) — no country code for the pattern
  // above to anchor on.
  { re: /\b01[0125](?:[ -]?\d){8}\b/g, replacement: "[redacted:phone]" },
];

function scrubPii(text: string): string {
  let out = text;
  for (const { re, replacement } of PII_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/** Strip query/hash, normalize trailing slash, cap length. Returns null if
 *  the resulting path is empty or obviously not a path. Also strips control
 *  characters (0x00-0x1F, 0x7F) that could cause log injection or display
 *  issues. */
function sanitizeAnalyticsPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let p = raw.split("?", 1)[0].split("#", 1)[0];
  // Strip control characters (newline, tab, null byte, etc.) to prevent
  // log injection and display corruption in the admin dashboard.
  p = p.replace(/[\x00-\x1f\x7f]/g, "");
  if (p.length > 512) p = p.slice(0, 512);
  if (!p.startsWith("/")) p = "/" + p;
  // Collapse // runs to keep D1 grouping tidy.
  p = p.replace(/\/{2,}/g, "/");
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  // A path segment can carry PII too (/users/<email>/reset/<uuid>) — the
  // query strip above does not help there.
  p = scrubPii(p);
  if (p.length === 0) return null;
  return p.slice(0, ANALYTICS_MAX_PATH_LEN);
}

function sanitizeAnalyticsString(raw: unknown, max: number, allowed?: Set<string>): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.slice(0, max);
  if (allowed && !allowed.has(v)) return null;
  return v || null;
}

function sanitizeAnalyticsValue(raw: unknown): number | null {
  if (typeof raw !== "number" || !isFinite(raw)) return null;
  // Clamp to a sane range — CLS is unitless and typically < 1, timings are
  // ms and shouldn't exceed ~5 minutes (a stuck tab). Negative values are
  // invalid.
  if (raw < 0 || raw > 5 * 60 * 1000) return null;
  return raw;
}

function sanitizeAnalyticsDetail(raw: unknown): string | null {
  if (raw == null) return null;
  let json: string;
  try {
    json = typeof raw === "string" ? raw : JSON.stringify(raw);
  } catch {
    return null;
  }
  // Scrub PII (emails, tokens, JWTs) from the detail BEFORE storing.
  // This catches cases where error.message contains user data.
  json = scrubPii(json);
  if (json.length > ANALYTICS_MAX_DETAIL_BYTES) {
    json = json.slice(0, ANALYTICS_MAX_DETAIL_BYTES);
  }
  return json;
}

/* ── Analytics ingest ──
 *
 * POST /v1/analytics/events
 *   Body: { events: AnalyticsEvent[] }
 *
 * Each event:
 *   { type, path?, metric?, value?, detail?, browser?, device?, connection?, ts? }
 *
 * Auth: a session or a worker-issued guest credential (the route gate
 * in index.ts) — guests and signed-in users both report, but the route
 * cannot be driven by anyone who merely knows the URL. We do NOT log
 * user id, IP, or full UA — only
 * the client-supplied session_id (which the client rotates every 30 min).
 * This is enough to count distinct sessions without identifying anyone.
 * Abuse is bounded by the per-IP rate limit and the global daily write cap.
 */
const TELEMETRY_BODY_MAX_BYTES = 100_000;
async function readTelemetryBody(request: Request): Promise<{ body: any; status: 200 | 400 | 413; error?: string }> {
  try {
    return { body: await readJsonBody(request, TELEMETRY_BODY_MAX_BYTES), status: 200 };
  } catch (error) {
    if (error instanceof BodyRefusalError) return { body: null, status: error.status as 400 | 413, error: error.message };
    return { body: null, status: 400 };
  }
}

export async function handleAnalyticsIngest(request: Request, env: Env, origin: string, log: Logger, ctx?: ExecutionContext): Promise<Response> {
  // Bound decoded bytes even when Content-Length is absent or describes gzip.
  const parsed = await readTelemetryBody(request);
  if (parsed.status !== 200) return json({ error: parsed.error ?? (parsed.status === 413 ? "Request body too large" : "Missing events array") }, parsed.status, origin, log);
  const body = parsed.body;
  const events = Array.isArray(body?.events) ? body.events : null;
  if (!events) return json({ error: "Missing events array" }, 400, origin, log);
  if (events.length > ANALYTICS_MAX_BATCH) {
    return json({ error: `Too many events (max ${ANALYTICS_MAX_BATCH} per batch)` }, 413, origin, log);
  }
  if (events.length === 0) return json({ ok: true, accepted: 0 }, 200, origin, log);
  await ensureShardSchema(env, "telemetry");

  // Privacy: NEVER fall back to session.sessionId (the D1 sessions.id row id).
  // That would let an admin JOIN analytics_events → sessions → users and
  // de-anonymize every event. If the client didn't send a sessionId, we
  // generate a fresh random one for THIS batch only — it can't be linked
  // back to a user. The client is expected to send a rotated per-tab id.
  // The client mints an opaque per-tab id; anything else (an email, a
  // token pasted into the field) is not stored — a fresh random id stands
  // in for this batch, exactly as when none was sent.
  const rawSessionId = sanitizeAnalyticsString(body?.sessionId, 64);
  const clientSessionId = rawSessionId && /^[A-Za-z0-9_-]+$/.test(rawSessionId) && scrubPii(rawSessionId) === rawSessionId
    ? rawSessionId
    : id();
  const t = now();
  // Candidates carry their bind values, not prepared statements: the
  // shed decision comes first, and only the survivors are built into
  // the per-class json_each INSERTs below. The AE mirror metadata rides
  // the same object, so only events D1 actually KEPT are mirrored — the
  // two stores must not
  // drift on shed decisions.
  const candidates: ShedCandidate<{ binds: unknown[]; ae: AeEvent } | null>[] = [];
  let latestPing: AeEvent | undefined;

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const eventType = sanitizeAnalyticsString((ev as any).type, 32, ANALYTICS_VALID_EVENT_TYPES);
    if (!eventType) continue;
    // All pings in this envelope refer to the same tab. The server-time touch
    // below already advances that row at least as far as any of their times.
    // Keep markers for shedding counts, but never build one D1 upsert per ping.
    if (eventType === "ping") {
      const clientTs = typeof (ev as any).ts === "number" && isFinite((ev as any).ts)
        ? Math.min(t, Math.max(t - 60 * 60 * 1000, (ev as any).ts as number))
        : t;
      if (!latestPing || latestPing.createdAt < clientTs) {
        latestPing = { eventType: "ping", path: "", metricName: "", value: 0,
          browser: "", device: "", connection: "", detail: "", createdAt: clientTs, sessionId: clientSessionId };
      }
      candidates.push({ item: null, cls: "ping" });
      continue;
    }
    const path = sanitizeAnalyticsPath((ev as any).path);
    // Metric name validation depends on event type:
    //   - web_vital: must be one of the known metrics (LCP, INP, CLS, TTFB, FCP, FID)
    //   - api_call:  free-form endpoint label (e.g. "GET /v1/sync"), up to 80 chars
    //   - others:    not used
    const metricName = eventType === "api_call"
      ? (() => { const m = sanitizeAnalyticsString((ev as any).metric, 80); return m ? scrubPii(m) : m; })()
      : sanitizeAnalyticsString((ev as any).metric, 16, ANALYTICS_VALID_METRICS);
    const value = sanitizeAnalyticsValue((ev as any).value);
    const detail = sanitizeAnalyticsDetail((ev as any).detail);
    const browser = sanitizeAnalyticsString((ev as any).browser, 16, ANALYTICS_VALID_BROWSERS);
    const device = sanitizeAnalyticsString((ev as any).device, 16, ANALYTICS_VALID_DEVICES);
    const connection = sanitizeAnalyticsString((ev as any).connection, 16, ANALYTICS_VALID_CONNECTIONS);
    // Client may send its own ts (epoch ms). We clamp it to the last hour to
    // prevent backfilling the table from a stale tab.
    const clientTs = typeof (ev as any).ts === "number" && isFinite((ev as any).ts)
      ? Math.min(t, Math.max(t - 60 * 60 * 1000, (ev as any).ts as number))
      : t;

    const aeEvent: AeEvent = {
      eventType, path, metricName, value,
      browser, device, connection, detail, createdAt: clientTs, sessionId: clientSessionId,
    };
    candidates.push({
      item: {
        binds: [
          // The client's own id when it sent one, so a re-delivered batch is
          // ignored instead of stored twice. Older clients send no id and fall
          // back to a server-generated one.
          ANALYTICS_EVENT_ID_RE.test(typeof (ev as any).id === "string" ? (ev as any).id : "")
            ? (ev as any).id
            : id(),
          clientSessionId,
          eventType,
          path,
          metricName,
          value,
          detail,
          browser,
          device,
          connection,
          clientTs,
        ],
        ae: aeEvent,
      },
      // Ping rows never reach this statement branch - they were routed to
      // analytics_presence above - so the only shed class left here is js_error.
      cls: eventType === "js_error" ? eventType : null,
    });
  }

  if (candidates.length === 0) return json({ ok: true, accepted: 0 }, 200, origin, log);

  // Shed cheapest-information-first so a scarce budget is spent on the panels
  // that actually diagnose regressions. See analytics-shed.ts for the ordering
  // and why arrival order made a positional splice wrong.
  // One statement for the three budgets this batch charges, not three
  // sequential point reads (dailyWriteCountsOk).
  const [analyticsOk, jsErrorOk, presenceOk] = await dailyWriteCountsOk(env, [
    ["analytics", planLimits().analyticsDailyWriteCap],
    ["analytics_js_error", planLimits().analyticsJsErrorDailyWriteCap],
    ["analytics_presence", planLimits().analyticsPresenceDailyWriteCap],
  ]);
  const analyticsAtCap = !analyticsOk;
  const jsErrorAtCap = !jsErrorOk;
  const presenceAtCap = !presenceOk;
  const { kept, droppedPings, droppedJsErrors, droppedEvents } = planShed(candidates, { analyticsAtCap, jsErrorAtCap, presenceAtCap });

  // Any accepted batch also refreshes this session's presence row, so an
  // ACTIVE tab stays in "visitors now" without spending a heartbeat ping -
  // the client only pings when it has nothing else to send. The upsert is
  // conditional on the row being older than PRESENCE_TOUCH_MIN_INTERVAL_MS:
  // an active tab flushing every 60s otherwise paid a presence row, its
  // index entry and a counter bump every minute for a 5-minute window.
  // Skipped entirely when the presence budget is spent.
  const touchPresence = !presenceAtCap;
  const keptEvents = kept.filter((row): row is { binds: unknown[]; ae: AeEvent } => row !== null);

  if (kept.length === 0 && !touchPresence) {
    // Nothing may be stored. Answer 200 with the shed counts rather than 429:
    // the counters have already proven the budget is gone, and a 429 would
    // make the client retry a batch that cannot ever be accepted today.
    return json({ ok: true, accepted: 0, droppedPings, droppedJsErrors, droppedEvents }, 200, origin, log);
  }

  // One INSERT OR IGNORE per counter class (js_error, everything else),
  // rows riding a single json_each bind instead of 11 binds a row under
  // D1's 100-bind ceiling. Each insert is followed immediately by its
  // counter bump, charged from changes() — the rows that statement
  // actually wrote — in the same atomic batch, the shape
  // question-stats-write.ts uses. Charging the kept count instead
  // billed the daily caps again for every replayed id INSERT OR IGNORE
  // dropped (the client re-queues a batch whose response was lost), so
  // retries alone could spend the cap and shed later real events, and
  // `accepted` reported rows D1 never stored. RETURNING id names the
  // landed rows for the reply, the cached counters and the AE mirror.
  // A mixed batch writes the analytics counter row twice (once per
  // class); a replay writes it zero times.
  const stmts: D1PreparedStatement[] = [];
  const insertStmtIndexes: number[] = [];
  const day = utcDateString(t);
  // The cap is decided inside the inserting statement, not by the shed
  // read above: that read only answers "already at cap", so a batch
  // straddling the cap stored every row past it, and concurrent batches
  // each read the same headroom and all landed. Row j.key may land only
  // while counter + j.key is still under the cap; the counter bump in
  // the same atomic batch makes the next class (and the next batch,
  // serialised by D1) see the charge. A replayed id consumes a j.key
  // slot without landing, which only ever under-accepts near the cap.
  const caps: Record<string, number> = {
    analytics: planLimits().analyticsDailyWriteCap,
    analytics_js_error: planLimits().analyticsJsErrorDailyWriteCap,
  };
  const pushEventClass = (rows: typeof keptEvents, counters: string[]) => {
    if (rows.length === 0) return;
    insertStmtIndexes.push(stmts.length);
    stmts.push(telemetryDb(env).prepare(
      `INSERT OR IGNORE INTO analytics_events (id, session_id, event_type, path, metric_name, value, detail, browser, device, connection, created_at)
       SELECT json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]'),
              json_extract(j.value, '$[3]'), json_extract(j.value, '$[4]'), json_extract(j.value, '$[5]'),
              json_extract(j.value, '$[6]'), json_extract(j.value, '$[7]'), json_extract(j.value, '$[8]'),
              json_extract(j.value, '$[9]'), json_extract(j.value, '$[10]')
         FROM json_each(?) j
        WHERE ${counters.map((name) => `COALESCE((SELECT n FROM daily_counters WHERE name = '${name}' AND day = ?), 0) + j.key < ?`).join(" AND ")}
        ORDER BY j.key
       RETURNING id`,
    ).bind(JSON.stringify(rows.map((row) => row.binds)), ...counters.flatMap((name) => [day, caps[name]])));
    stmts.push(telemetryDb(env).prepare(
      `INSERT INTO daily_counters (name, day, n)
       ${counters.map(() => "SELECT ?, ?, changes() WHERE changes() > 0").join(" UNION ALL ")}
       ON CONFLICT(name, day) DO UPDATE SET n = n + excluded.n`,
    ).bind(...counters.flatMap((name) => [name, day])));
  };
  pushEventClass(
    keptEvents.filter((row) => row.ae.eventType === "js_error"),
    ["analytics", "analytics_js_error"],
  );
  pushEventClass(
    keptEvents.filter((row) => row.ae.eventType !== "js_error"),
    ["analytics"],
  );
  const presenceStmtIndex = touchPresence ? stmts.length : -1;
  if (touchPresence) {
    // Same hard bound for presence: the WHERE on the SELECT gates the
    // insert path too (an ON CONFLICT … WHERE alone would not), so a
    // batch arriving as the cap is crossed cannot write past it.
    stmts.push(telemetryDb(env).prepare(
      `INSERT INTO analytics_presence (session_id, last_seen)
       SELECT ?, ?
        WHERE COALESCE((SELECT n FROM daily_counters WHERE name = 'analytics_presence' AND day = ?), 0) < ?
       ON CONFLICT(session_id) DO UPDATE SET last_seen = excluded.last_seen
       WHERE analytics_presence.last_seen < excluded.last_seen - ?`
    ).bind(clientSessionId, t, day, planLimits().analyticsPresenceDailyWriteCap, PRESENCE_TOUCH_MIN_INTERVAL_MS));
  }
  // Event rows and presence rows count against SEPARATE daily counters,
  // so shedding one class can never silently starve the other's budget.
  if (touchPresence) {
    // Charge the presence counter only when the conditional upsert above
    // actually wrote: last_seen equals this batch's timestamp exactly
    // then (a skipped touch leaves it at least the interval older). The
    // counter row is itself a billed write, so bumping it for a no-op
    // touch would keep half the cost this throttle exists to remove.
    stmts.push(telemetryDb(env).prepare(
      `INSERT INTO daily_counters (name, day, n)
       SELECT 'analytics_presence', ?, 1
       WHERE EXISTS (SELECT 1 FROM analytics_presence WHERE session_id = ? AND last_seen = ?)
       ON CONFLICT(name, day) DO UPDATE SET n = n + excluded.n`
    ).bind(utcDateString(t), clientSessionId, t));
  }
  // Every row this route writes draws on its own named counters (above). It is
  // off the shared unauthenticated-write budget on purpose: analytics is the
  // cheapest surface to flood and the one nobody reads mid-exam, so it must not
  // be able to spend the budget presence and qstats check.
  // The rows RETURNING named, consumed in kept order: an id returned
  // once lands its first occurrence in the batch and no later repeat.
  let landedEvents: typeof keptEvents = [];
  try {
    const results = await telemetryDb(env).batch(stmts);
    const landedIds = new Map<string, number>();
    for (const index of insertStmtIndexes) {
      for (const row of (results[index] as { results?: Array<{ id?: unknown }> })?.results ?? []) {
        const eventId = String(row?.id ?? "");
        landedIds.set(eventId, (landedIds.get(eventId) ?? 0) + 1);
      }
    }
    landedEvents = keptEvents.filter((row) => {
      const available = landedIds.get(String(row.binds[0])) ?? 0;
      if (available === 0) return false;
      landedIds.set(String(row.binds[0]), available - 1);
      return true;
    });
    if (landedEvents.length > 0) bumpCachedDailyCounter("analytics", landedEvents.length);
    const jsErrorWritten = landedEvents.filter((row) => row.ae.eventType === "js_error").length;
    if (jsErrorWritten > 0) bumpCachedDailyCounter("analytics_js_error", jsErrorWritten);
    if (presenceStmtIndex >= 0 && (results[presenceStmtIndex]?.meta?.changes ?? 0) > 0) {
      bumpCachedDailyCounter("analytics_presence", 1);
    }
  } catch (error: any) {
    log.error("analytics ingest failed", { error: error.message, count: stmts.length });
    return json({ error: "Failed to store analytics events" }, 500, origin, log);
  }
  // Optional parallel sink: every row D1 accepted (including pings, so AE can
  // answer visitorsNow). Fire-and-forget after the D1 commit; a failure here
  // cannot affect the response, and every AE read falls back to D1. Only
  // landed rows mirror — a replay must not double-count in AE either.
  const aeWork = telemetryAnalyticsEnabled(env).then((on) => {
    if (!on) return;
    const events = landedEvents.map((row) => row.ae);
    if (latestPing && kept.includes(null)) events.push(latestPing);
    writeAeEvents(env, events);
  }).catch(() => {});
  if (ctx) ctx.waitUntil(aeWork);
  return json({ ok: true, accepted: landedEvents.length, droppedPings, droppedJsErrors, droppedEvents }, 200, origin, log);
}

/* ── QBank choice stats ──
 * POST /v1/qbank/stats   — one aggregated report per finished session
 *   Body: { uid, aid?, answers: [[qid, choiceIndex, optionsCount?], ...] }
 * GET  /v1/qbank/stats?uid=… — peer choice percentages for review mode
 *
 * The client reports EVERY answered MCQ of the finished session; the worker
 * counts each contributor exactly once per question via
 * question_choice_respondents, so retakes, repeat sessions, cleared local
 * progress, and extra devices never inflate the aggregates. Signed-in users
 * are keyed by a server-side hash of their account id; guests by the id inside
 * the guest credential the worker issued (never one the client chose).
 *
 * The worker stores ONLY pre-aggregated counters — never who chose what
 * (the respondent table records THAT a question was answered, not the
 * choice). Guests are included because the deployed app runs most sessions
 * as local guests; abuse is bounded by the per-IP / per-user rate limits,
 * the shared unauth backstop and the choice-stats cap (see plan-limits.ts).
 */

export async function handleQuestionStatsReport(
  request: Request,
  env: Env,
  session: Session | null,
  guest: GuestIdentity | null,
  origin: string,
  log: Logger,
  /** The pack's paid verdict for the uid this report names, supplied by the
   *  route (which owns the reader/manifest machinery): a refusal Response, or
   *  null when the report may land. Asked once the uid is known and before
   *  anything is written, so a refused report moves no counter and spends no
   *  write budget. */
  authorizeUid?: (uid: string) => Promise<Response | null>,
): Promise<Response> {
  if (!session && !guest) return json({ error: "Guest credential required" }, 401, origin, log);
  const parsed = await readTelemetryBody(request);
  if (parsed.status !== 200) return json({ error: parsed.error ?? (parsed.status === 413 ? "Request body too large" : "Missing uid or answers") }, parsed.status, origin, log);
  const body = parsed.body;
  const uid = sanitizeStatsId(body?.uid);
  const answers = Array.isArray(body?.answers) ? body.answers : null;
  if (!uid || !answers) return json({ error: "Missing uid or answers" }, 400, origin, log);

  if (answers.length > QBANK_STATS_MAX_BATCH) {
    return json({ error: `Too many answers (max ${QBANK_STATS_MAX_BATCH} per report)` }, 413, origin, log);
  }
  // The same verdict the read door asks, for the same reason in reverse: the
  // counters are a paid pack's contents in miniature, so a writer who may not
  // open the pack may not move its percentages either — and a uid no manifest
  // publishes mints no counters on an instance that sells packs.
  const refusal = authorizeUid ? await authorizeUid(uid) : null;
  if (refusal) return refusal;
  if (answers.length === 0) return json({ ok: true, accepted: 0 }, 200, origin, log);
  await ensureShardSchema(env, "telemetry");
  const [qstatsOk, unauthOk] = await dailyWriteCountsOk(env, [
    ["qstats", planLimits().qbankStatsDailyWriteCap],
    ["unauth", unauthWriteDailyCapFor(!!session)],
  ]);
  if (!qstatsOk || !unauthOk) {
    return json({ error: "Choice stats daily write cap reached" }, 429, origin, log);
  }

  // Contributor id — the dedup key that makes each user count exactly once
  // per question regardless of retakes, cleared progress, or extra devices:
  //   * signed-in → HMAC-style SHA-256(user.id + server secret), computed
  //     server-side so the client never learns a linkable id.
  //   * guest → the random id inside the worker-issued credential. It links to
  //     no account and no device, and because the server issued it a caller
  //     cannot mint a fresh id per report to stuff a question's distribution.
  // Computed only after the payload checks above — rejected or empty reports
  // never pay for the digest.
  let aid: string;
  if (session) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${env.JWT_SECRET}:qstats:${session.user.id}`),
    );
    aid = [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
  } else {
    aid = guest!.aid;
  }

  const t = now();
  // Per-credential budget: a caller can only ever spend its own share, so one
  // credential can no longer exhaust the shared backstop and 429 every other
  // student for the rest of the day.
  const budgetCounter = guestWriteCounter(aid);
  if (!(await dailyWriteCountOk(env, budgetCounter, planLimits().guestWriteDailyCap))) {
    return json({ error: "Choice stats daily write cap reached for this device" }, 429, origin, log);
  }
  try {
    const accepted = await writeQuestionStats(telemetryDb(env), {
      uid: scopedStatsUid(cohortOf(env), env.SEMESTER ?? null, uid), aid, at: t, day: utcDateString(t), answers,
      budgets: [
        ["qstats", planLimits().qbankStatsDailyWriteCap],
        ["unauth", unauthWriteDailyCapFor(!!session)],
        [budgetCounter, planLimits().guestWriteDailyCap],
      ],
    });
    const dataRows = accepted * 2;
    if (dataRows > 0) {
      bumpCachedDailyCounter("qstats", dataRows);
      bumpCachedDailyCounter("unauth", dataRows);
      bumpCachedDailyCounter(budgetCounter, dataRows);
    }
    return json({ ok: true, accepted }, 200, origin, log);
  } catch (error: any) {
    log.error("choice stats report failed", { error: error.message, count: answers.length });
    return json({ error: "Failed to store choice stats" }, 500, origin, log);
  }
}

/**
 * The read gate for GET /v1/qbank/stats.
 *
 * The payload is derived from published content — which choice each student
 * picked, how many options a question has, how many answered it — so it is
 * content in miniature, and it used to be the one content-derived read that
 * needed no credential at all: a pack uid was enough. It now asks the same
 * question every other content read asks (contentAccessGranted: guest
 * credential, media token or session, cohort-checked), which keeps the rule
 * "content is for students only" from having an exception that depends on
 * which route you knock on.
 *
 * The min-sample rule stays where it is, inside the handler: this decides who
 * may ask, not how much they may see.
 */
export async function questionStatsReadAllowed(
  request: Request,
  env: Env,
  ctx: ExecutionContext | undefined,
  url: URL,
): Promise<boolean> {
  return contentAccessGranted(request, env, ctx, url);
}

/** How long one pack's aggregated choice stats may be served from isolate
 *  memory. The cron blob behind the preferred path refreshes twice a day;
 *  the live fallback is the same aggregate computed on the spot. Either
 *  way the answer is identical for every authorized reader and moves
 *  slowly, yet it cost one D1 read (plus a blob parse) per student per
 *  pack open. 60s of staleness in a peer percentage is invisible; the
 *  min-sample privacy gate is part of the key, so raising it can never
 *  be answered from a memo computed under the old gate. */
export const QSTATS_MEMO_TTL_MS = 60_000;
const qstatsMemo = new Map<string, { body: string; etag: string; expires: number }>();

/** Test seam: forget memoised choice stats. */
export function clearQuestionStatsMemo(): void {
  qstatsMemo.clear();
}

export async function handleQuestionStatsGet(
  url: URL,
  env: Env,
  origin: string,
  log: Logger,
  ifNoneMatch?: string | null,
): Promise<Response> {
  await ensureShardSchema(env, "telemetry");
  const rawUid = sanitizeStatsId(url.searchParams.get("uid"));
  if (!rawUid) return json({ error: "Missing uid" }, 400, origin, log);
  // Peer percentages are the resolved scope's own: another cohort's (or
  // semester's) answers to a same-uid pack are not this reader's peers.
  const uid = scopedStatsUid(cohortOf(env), env.SEMESTER ?? null, rawUid);
  const memoKey = `${uid}|${qstatsMinSample(env)}`;
  const respond = (entry: { body: string; etag: string }, cacheStatus: string): Response => {
    const headers = {
      "content-type": "application/json; charset=utf-8",
      // Authorized aggregate, but still content-derived: no shared or
      // browser cache may keep it past the gate. The ETag is for a
      // client that revalidates explicitly.
      "cache-control": "private, no-store",
      etag: entry.etag,
      ...cors(origin),
      ...SECURITY_HEADERS,
    };
    const notModified = notModifiedIfMatches(ifNoneMatch, new Response(null, { headers: headers as any }));
    return stampServerTiming(notModified ?? new Response(entry.body, { status: 200, headers: headers as any }), log.startedAt, cacheStatus, origin);
  };
  const hit = qstatsMemo.get(memoKey);
  if (hit && Date.now() < hit.expires) return respond(hit, "HIT");
  const entry = await coalesceScoped(env, `qstats|${memoKey}`, async () => {
    const filled = qstatsMemo.get(memoKey);
    if (filled && Date.now() < filled.expires) return filled;
    const payload = await computeQuestionStats(env, uid, log);
    if (!payload) return null;
    const body = JSON.stringify(payload);
    const made = { body, etag: weakEtagFor(body, `qstats:${uid}`), expires: Date.now() + QSTATS_MEMO_TTL_MS };
    if (qstatsMemo.size > 128) qstatsMemo.clear();
    qstatsMemo.set(memoKey, made);
    return made;
  });
  if (!entry) return json({ error: "Failed to read choice stats" }, 500, origin, log);
  return respond(entry, "MISS");
}

async function computeQuestionStats(env: Env, uid: string, log: Logger): Promise<unknown> {
  // Preferred path: one primary-key read of the cron-precomputed blob. The
  // payload already carries the privacy gate and the rendered percentages, so
  // no grouping or division happens on the student's request.
  try {
    const cached = await telemetryDb(env).prepare(
      "SELECT stats, percentages, computed_at, min_sample FROM question_choice_stats_cache WHERE uid = ?"
    ).bind(uid).first<{ stats: string; percentages: string; computed_at: number; min_sample: number }>();
    if (cached && (cached.min_sample ?? 0) <= qstatsMinSample(env)) {
      // Re-apply the CURRENT privacy gate. The cron wrote it at its own
      // config, but an operator can raise QBANK_STATS_MIN_SAMPLE and redeploy;
      // serving the older, smaller cohorts for 12h would violate the new rule.
      const minSample = qstatsMinSample(env);
      const allStats = JSON.parse(cached.stats) as Record<string, ChoiceCounts>;
      const allPcts = JSON.parse(cached.percentages) as Record<string, number[]>;
      const stats: Record<string, ChoiceCounts> = {};
      const percentages: Record<string, number[]> = {};
      for (const [qid, stat] of Object.entries(allStats)) {
        if (stat.t < minSample) continue;
        stats[qid] = stat;
        if (allPcts[qid]) percentages[qid] = allPcts[qid];
      }
      return { stats, percentages, computedAt: cached.computed_at, source: "cron" };
    }
  } catch (error) {
    log.warn("choice stats cache read failed — falling back to live", { error: String(error) });
  }

  // Fresh installs have no cron snapshot yet. This indexed read has a
  // fixed row budget, even though old aggregates are retained indefinitely.
  try {
    const { rows, truncated } = await readLiveChoiceRows(telemetryDb(env), uid);
    const stats = groupChoiceRows(rows, qstatsMinSample(env));
    return { stats, percentages: toPercentages(stats), source: "live", truncated };
  } catch (error: any) {
    log.error("choice stats read failed", { error: error.message });
    return null;
  }
}

/* ── Analytics read (admin only) ──
 *
 * Routes:
 *   GET /v1/admin/analytics/overview?range=24h|7d|30d
 *   GET /v1/admin/analytics/timeseries?range=24h|7d|30d[&live=1]
 *   GET /v1/admin/analytics/web-vitals?range=24h|7d|30d
 *   GET /v1/admin/analytics/top-pages?range=24h|7d|30d&limit=20
 *   GET /v1/admin/analytics/errors?range=24h|7d|30d&limit=20
  *   GET /v1/admin/analytics/api-performance?range=24h|7d|30d&limit=20
  *   GET /v1/admin/analytics/ai?range=24h|7d|30d
  *   GET /v1/admin/analytics/cloudflare-limits
 */
const ANALYTICS_RANGES: Record<string, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d":  7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};
const ANALYTICS_DEFAULT_RANGE = "24h";

/** The range a panel asked for: absent keeps the 24h default, a listed
 *  value is honoured, and every other present spelling is null — the
 *  handler refuses. Reading range=30 (or 90d, or garbage) as 24h showed
 *  a day of data under a window the admin did not ask for. */
export function parseAnalyticsRange(url: URL): string | null {
  const r = url.searchParams.get("range");
  if (r === null) return ANALYTICS_DEFAULT_RANGE;
  return Object.hasOwn(ANALYTICS_RANGES, r) ? r : null;
}

function analyticsRangeMs(url: URL): number {
  return ANALYTICS_RANGES[parseAnalyticsRange(url) ?? ANALYTICS_DEFAULT_RANGE];
}

/** Returns the normalized range label ("24h" | "7d" | "30d") actually used
 *  for the query — never the raw user input. Use this in the response body
 *  so the client never sees a echoed-back invalid value like "foo". */
function analyticsRangeLabel(url: URL): string {
  return parseAnalyticsRange(url) ?? ANALYTICS_DEFAULT_RANGE;
}

/** The limit a panel asked for, same contract as the range: absent
 *  keeps the panel default and a canonical in-range integer is
 *  honoured. A present-but-unusable limit is refused in
 *  handleAnalytics' preflight before any cache or scan, so the null
 *  arm here is unreachable through the route; clampInt used to read
 *  limit=garbage as the default and limit=9999 as the cap, answering
 *  ok with a different window than the one asked for. */
function analyticsLimit(url: URL, def: number, max: number): number {
  return parseIntParam(url.searchParams.get("limit"), 1, max) ?? def;
}

export type { AnalyticsLiveRow };

/** Every live-edge aggregate the overview needs, from ONE scan of the
 *  widest window (the last 24h in practice) with conditional aggregates
 *  for the narrower ones. This replaces three overlapping scans of the
 *  same rows — today/live, last-24h, and today-count-for-all-time —
 *  which read ~22K rows per overview load at ~7.3K events/day; the
 *  single scan reads the 24h window once (~7.3K). The SQL itself lives
 *  in admin-reads (efficiency 125), where the overview fold rides it
 *  as a CTE beside the rollup and closed-day sessions. */
export async function analyticsLiveRow(
  db: D1Database,
  liveStart: number,
  since24h: number,
  todayStart: number,
): Promise<AnalyticsLiveRow> {
  return readAnalyticsLiveRow(db, liveStart, since24h, todayStart);
}

/** Compute p50/p75/p95 from a sorted ascending array. */


/* ── Content analytics ─────────────────────────────────────────────────
 * "Who solved what, how many times": aggregates the per-user qbank +
 * flashcards progress documents the sync pipeline already stores, so no
 * new collection path is needed. It is an all-time snapshot — progress
 * docs are cumulative state, not time-bucketed events. The heavy scan is
 * cached in-process for 60s since the admin dashboard polls on a timer.
 */
const CONTENT_ANALYTICS_CACHE_TTL_MS = 60_000;
const contentAnalyticsCache = new Map<string, { at: number; data: unknown }>();

/** The logical kinds this rollup aggregates. Named once so the scan predicate
 *  and the row classification cannot drift apart. */
const ANALYTICS_PROGRESS_KINDS = ["qbank", "flashcards"] as const;

/** Exported for the regression test: the scan it builds is the thing that
 *  broke, and a rollup only reachable through an admin route is a rollup whose
 *  silence nobody notices. */
export async function contentAnalytics(env: Env, url: URL): Promise<unknown> {
  const limit = analyticsLimit(url, 20, 100);
  // Optional activity window for "top monthly learners" cards. 0 (default)
  // keeps the historical all-time panel unchanged.
  // clampInt floors at 1, which would silently turn the default window=0
  // (all-time) into a 1-day snapshot. Parse 0-allowing values ourselves.
  const rawWindow = url.searchParams.get("window");
  const parsedWindow = rawWindow == null ? 0 : Math.trunc(Number(rawWindow));
  const windowDays = Number.isFinite(parsedWindow) ? Math.min(365, Math.max(0, parsedWindow)) : 0;
  const windowFloor = windowDays > 0 ? now() - windowDays * 86_400_000 : 0;
  const cacheKey = `limit:${limit}:window:${windowDays}`;
  const cached = contentAnalyticsCache.get(cacheKey);
  if (cached && now() - cached.at < CONTENT_ANALYTICS_CACHE_TTL_MS) return cached.data;
  // Coalesced: this is the heaviest read in the worker (every shard's
  // progress payloads, gunzipped), and the cache only helps after the
  // first scan lands — a dashboard burst on a cold isolate ran the whole
  // scan once per poll. One scan fills the cache for the burst.
  return coalesceScoped(env, `content-analytics|${cacheKey}`, async () => {
    const filled = contentAnalyticsCache.get(cacheKey);
    if (filled && now() - filled.at < CONTENT_ANALYTICS_CACHE_TTL_MS) return filled.data;
    return computeContentAnalytics(env, limit, windowDays, windowFloor, cacheKey);
  });
}

async function computeContentAnalytics(
  env: Env,
  limit: number,
  windowDays: number,
  windowFloor: number,
  cacheKey: string,
): Promise<unknown> {
  // The doc scan fans out across every sync shard — user rows are
  // partitioned one shard each, so the pool scan is N parallel queries.
  const syncPool = allSyncDbs(env);
  await Promise.all(syncPool.map((_db, i) => ensureShardSchema(env, "sync", i + 1)));
  const [userRows, docRows] = await Promise.all([
    env.DB.prepare("SELECT id, username, display_name FROM users").all<{ id: string; username: string | null; display_name: string | null }>(),
    // Segmented kinds store their records across "qbank:N" rows — records
    // are disjoint across segments, so scanning every segment row covers the
    // whole logical kind. The predicate comes from kindRowsPredicate: written
    // by hand it was `kind = 'flashcards' OR kind = 'qbank' OR kind LIKE
    // 'qbank:%'`, which handled qbank's segments and silently missed every
    // `flashcards:N` row — so this rollup undercounted flashcards for as long
    // as flashcards has been segmented.
    Promise.all(syncPool.map((db) => {
      const scan = kindRowsPredicate(ANALYTICS_PROGRESS_KINDS);
      return db.prepare(`SELECT user_id, kind, payload, compressed FROM progress_documents WHERE ${scan.sql}`)
        .bind(...scan.binds)
        .all<{ user_id: string; kind: string; payload: string; compressed: number }>();
    }))
      .then((parts) => ({ results: parts.flatMap((part) => part.results || []) })),
  ]);

  const userNames = new Map<string, string>();
  for (const u of userRows.results || []) userNames.set(u.id, u.username || u.display_name || u.id.slice(0, 8));

  // Per pack uid: aggregate totals + per-user subtotals + quality signals.
  const packs = new Map<string, {
    uid: string; engine: string; attempts: number; correct: number; lastSolvedAt: number;
    questions: Set<string>; firstTryCorrect: number; firstTryTotal: number;
    flagged: number; timeSum: number; timeCount: number;
    perUser: Map<string, { attempts: number; correct: number; lastTs: number }>;
  }>();
  const globalUsers = new Map<string, { packs: Set<string>; attempts: number; correct: number }>();

  for (const row of docRows.results || []) {
    let records: Record<string, any>;
    try {
      const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
      records = JSON.parse(json);
    } catch { continue; }
    // The row is `flashcards` or `flashcards:N`; compare the LOGICAL kind.
    const isFlashcard = baseKindOfRow(row.kind) === "flashcards";
    for (const [key, rec] of Object.entries(records || {})) {
      if (!rec || typeof rec !== "object") continue;
      let packUid: string | null;
      let attempts: number;
      let correct: number;
      let ts: number;
      if (isFlashcard) {
        // Flashcard keys are `${deckUid}:${cardId}`; the record carries no uid.
        const sep = key.indexOf(":");
        if (sep < 0) continue;
        packUid = key.slice(0, sep);
        attempts = Number(rec.reviewCount) || 0;
        correct = Number(rec.correctCount) || 0;
        ts = Number(rec.lastReviewed) || 0;
      } else {
        // QBank records carry `uid`; fall back to the key prefix.
        packUid = typeof rec.uid === "string" && rec.uid ? rec.uid : key.slice(0, key.indexOf(":") >= 0 ? key.indexOf(":") : key.length);
        attempts = Number(rec.attempts) || 0;
        correct = Number(rec.correctCount) || 0;
        ts = Number(rec.timestamp) || 0;
      }
      if (!packUid || attempts <= 0) continue;
      if (windowFloor > 0 && ts < windowFloor) continue;
      const engine = isFlashcard ? "flashcard" : (typeof rec.engine === "string" ? rec.engine : "quiz");
      // The record key is `${packUid}:${itemId}` — the part after the first
      // colon is the distinct question/card id within the pack.
      const itemId = key.indexOf(":") >= 0 ? key.slice(key.indexOf(":") + 1) : key;
      let p = packs.get(packUid);
      if (!p) {
        p = {
          uid: packUid, engine, attempts: 0, correct: 0, lastSolvedAt: 0,
          questions: new Set(), firstTryCorrect: 0, firstTryTotal: 0,
          flagged: 0, timeSum: 0, timeCount: 0, perUser: new Map(),
        };
        packs.set(packUid, p);
      }
      p.attempts += attempts;
      p.correct += correct;
      if (ts > p.lastSolvedAt) p.lastSolvedAt = ts;
      p.questions.add(itemId);
      if (typeof rec.firstAttemptCorrect === "boolean") {
        p.firstTryTotal += 1;
        if (rec.firstAttemptCorrect) p.firstTryCorrect += 1;
      }
      if (rec.flagged === true) p.flagged += 1;
      const avgTime = Number(rec.avgTimeMs);
      if (Number.isFinite(avgTime) && avgTime > 0) { p.timeSum += avgTime; p.timeCount += 1; }
      const u = p.perUser.get(row.user_id);
      if (u) { u.attempts += attempts; u.correct += correct; if (ts > u.lastTs) u.lastTs = ts; }
      else p.perUser.set(row.user_id, { attempts, correct, lastTs: ts });
      const gu = globalUsers.get(row.user_id);
      if (gu) { gu.packs.add(packUid); gu.attempts += attempts; gu.correct += correct; }
      else globalUsers.set(row.user_id, { packs: new Set([packUid]), attempts, correct });
    }
  }

  const packList = Array.from(packs.values())
    .map((p) => {
      const topUsers = Array.from(p.perUser.entries())
        .map(([userId, s]) => ({
          username: userNames.get(userId) ?? userId.slice(0, 8),
          attempts: s.attempts,
          correct: s.correct,
          accuracy: s.attempts > 0 ? Math.round((s.correct / s.attempts) * 100) : null,
        }))
        .sort((a, b) => b.attempts - a.attempts)
        .slice(0, 5);
      return {
        uid: p.uid, engine: p.engine,
        users: p.perUser.size,
        attempts: p.attempts, correct: p.correct,
        accuracy: p.attempts > 0 ? Math.round((p.correct / p.attempts) * 100) : null,
        questions: p.questions.size,
        firstTryRate: p.firstTryTotal > 0 ? Math.round((p.firstTryCorrect / p.firstTryTotal) * 100) : null,
        avgTimeMs: p.timeCount > 0 ? Math.round(p.timeSum / p.timeCount) : null,
        flagged: p.flagged,
        lastSolvedAt: p.lastSolvedAt || null,
        topUsers,
      };
    })
    .sort((a, b) => b.attempts - a.attempts);

  const topUsers = Array.from(globalUsers.entries())
    .map(([userId, s]) => ({
      username: userNames.get(userId) ?? userId.slice(0, 8),
      packs: s.packs.size,
      attempts: s.attempts, correct: s.correct,
      accuracy: s.attempts > 0 ? Math.round((s.correct / s.attempts) * 100) : null,
    }))
    .sort((a, b) => b.attempts - a.attempts)
    .slice(0, limit);

  // Engine mix — how engagement splits across content types.
  const engineMap = new Map<string, { engine: string; packs: number; users: Set<string>; attempts: number; correct: number }>();
  for (const p of packs.values()) {
    let e = engineMap.get(p.engine);
    if (!e) { e = { engine: p.engine, packs: 0, users: new Set(), attempts: 0, correct: 0 }; engineMap.set(p.engine, e); }
    e.packs += 1;
    for (const userId of p.perUser.keys()) e.users.add(userId);
    e.attempts += p.attempts;
    e.correct += p.correct;
  }
  const byEngine = Array.from(engineMap.values())
    .map((e) => ({
      engine: e.engine,
      packs: e.packs,
      users: e.users.size,
      attempts: e.attempts,
      correct: e.correct,
      accuracy: e.attempts > 0 ? Math.round((e.correct / e.attempts) * 100) : null,
    }))
    .sort((a, b) => b.attempts - a.attempts);

  // Recency — how fresh the engagement is (per pack, from its last solve).
  const nowMs = now();
  const recency = { "24h": 0, "7d": 0, "30d": 0, older: 0 };
  for (const p of packs.values()) {
    const age = p.lastSolvedAt ? nowMs - p.lastSolvedAt : Infinity;
    if (age <= 24 * 60 * 60 * 1000) recency["24h"] += 1;
    else if (age <= 7 * 24 * 60 * 60 * 1000) recency["7d"] += 1;
    else if (age <= 30 * 24 * 60 * 60 * 1000) recency["30d"] += 1;
    else recency.older += 1;
  }
  const recencyBuckets = [
    { bucket: "24h", packs: recency["24h"] },
    { bucket: "7d", packs: recency["7d"] },
    { bucket: "30d", packs: recency["30d"] },
    { bucket: "older", packs: recency.older },
  ];

  // Adoption — how many packs each learner has touched.
  const tiers = { "1": 0, "2to5": 0, "6to10": 0, "11plus": 0 };
  for (const s of globalUsers.values()) {
    const n = s.packs.size;
    if (n <= 1) tiers["1"] += 1;
    else if (n <= 5) tiers["2to5"] += 1;
    else if (n <= 10) tiers["6to10"] += 1;
    else tiers["11plus"] += 1;
  }
  const userTiers = [
    { tier: "1", users: tiers["1"] },
    { tier: "2to5", users: tiers["2to5"] },
    { tier: "6to10", users: tiers["6to10"] },
    { tier: "11plus", users: tiers["11plus"] },
  ];

  // Accuracy bands — how packs distribute across quality zones.
  const bands = { good: 0, warn: 0, bad: 0 };
  for (const p of packList) {
    if (p.accuracy == null) continue;
    if (p.accuracy >= 80) bands.good += 1;
    else if (p.accuracy >= 50) bands.warn += 1;
    else bands.bad += 1;
  }
  const accuracyBands = [
    { bucket: "good", packs: bands.good },
    { bucket: "warn", packs: bands.warn },
    { bucket: "bad", packs: bands.bad },
  ];

  let totalAttempts = 0;
  let totalCorrect = 0;
  let totalQuestions = 0;
  let flaggedQuestions = 0;
  let firstTryCorrect = 0;
  let firstTryTotal = 0;
  let timeSum = 0;
  let timeCount = 0;
  for (const p of packs.values()) {
    totalAttempts += p.attempts;
    totalCorrect += p.correct;
    totalQuestions += p.questions.size;
    flaggedQuestions += p.flagged;
    firstTryCorrect += p.firstTryCorrect;
    firstTryTotal += p.firstTryTotal;
    timeSum += p.timeSum;
    timeCount += p.timeCount;
  }

  const data = {
    totalPacks: packs.size,
    totalUsers: globalUsers.size,
    totalAttempts,
    totalCorrect,
    avgAccuracy: totalAttempts > 0 ? Math.round((totalCorrect / totalAttempts) * 100) : null,
    totalQuestions,
    flaggedQuestions,
    firstTryRate: firstTryTotal > 0 ? Math.round((firstTryCorrect / firstTryTotal) * 100) : null,
    avgTimeMs: timeCount > 0 ? Math.round(timeSum / timeCount) : null,
    byEngine,
    recencyBuckets,
    userTiers,
    accuracyBands,
    packs: packList.slice(0, limit),
    topUsers,
    // Lets clients detect an older worker that ignored `?window=` and would
    // otherwise label all-time leaders as "this month".
    windowDays,
  };
  contentAnalyticsCache.set(cacheKey, { at: now(), data });
  return data;
}

/* ── Question quality (per-item aggregates from finished sessions) ─────── */

/** How long a (user, session) idempotency row is kept. Long enough that a
 *  device re-pushing an old session cannot double-count; the aggregates it
 *  protects are permanent. */
export const QUESTION_QUALITY_SOURCE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

/** Daily logical-row budget name for the aggregates. */
const QUESTION_QUALITY_COUNTER = "question_item_stats";

/** How many finished sessions ONE account may contribute to the question-
 *  quality aggregates per day, and per pack per day.
 *
 *  This is a bound on influence, not a security check: the session records
 *  come from the student's own device and describe their own studying, so
 *  there is nothing to authenticate — but nothing stops a student from
 *  fabricating sessions either, and enough fabricated weight can flag a sound
 *  question as broken (or a broken one as fine) for the teacher who reads these
 *  numbers. Caps make that cost real work over real days instead of one script
 *  in one afternoon.
 *
 *  Sized well above a heavy real student (a cram day of 20–30 short sessions,
 *  usually across two or three packs) and well below what it takes to dominate
 *  a pack's per-question stats, which start at min-sample cohorts of other
 *  students. The counters are advisory (per-isolate cache, best-effort bump),
 *  which is the right shape for a bound: a rare over-count costs a few extra
 *  accepted sessions, never a blocked student.
 *
 *  The numbers themselves live in question-quality-ingest.ts, next to the
 *  contract they bound (ItemStatsDeps.allowSession). */

/** Counter names for the contribution bound. Both carry the user id, so one
 *  account can only ever spend its own budget; the pack counter adds the pack
 *  so a single account cannot pour its whole day into one pack. */
function questionQualityUserCounter(userId: string): string {
  return `question_quality_user:${userId}`;
}
function questionQualityPackCounter(userId: string, packUid: string): string {
  return `question_quality_pack:${userId}:${packUid.slice(0, 96)}`;
}

/**
 * Check-and-spend one account's contribution budget for one session.
 *
 * Checked BEFORE the aggregate is written and spent immediately, so a failed
 * ingest still consumes the slot — the safe direction: the cap can only ever
 * under-count a student's real study history, never let a flood through. The
 * cron backfill does not go through here (see ItemStatsDeps.allowSession): it
 * re-reads sessions that are already stored and is bounded by its own page
 * size, and charging it against today's budget would starve real students.
 *
 * Exported for the regression test: the bound is the whole point of the fix,
 * and a bound that is only reachable through a live sync push is a bound
 * nobody will notice losing.
 */
export async function allowQuestionQualitySession(env: Env, userId: string, packUid: string): Promise<boolean> {
  const userCounter = questionQualityUserCounter(userId);
  const packCounter = packUid ? questionQualityPackCounter(userId, packUid) : "";
  const capsOk = await dailyWriteCountsOk(env, [
    [userCounter, QUESTION_QUALITY_SESSIONS_PER_USER_PER_DAY],
    ...(packCounter ? [[packCounter, QUESTION_QUALITY_SESSIONS_PER_PACK_PER_DAY] as const] : []),
  ]);
  if (capsOk.some((ok) => !ok)) return false;
  // One batch for both bumps: same billed rows, one subrequest.
  await bumpDailyCounters(env, [[userCounter, 1], ...(packCounter ? [[packCounter, 1] as const] : [])]);
  return true;
}

/** Analytics Engine point budget for learning events (Workers Free ceiling).
 *  Reads multiply by _sample_interval, so sampling changes resolution, not the
 *  totals. */
const LEARNING_POINTS_COUNTER = "learning_ae_points";
const AE_DAILY_POINT_BUDGET = 100_000;

/** Build the Analytics Engine sink for learning points, or undefined when the
 *  flag is off. The guard is HERE, before any point exists: an instance that
 *  never set `worker.analytics.learning = "ae"` cannot write one, whatever
 *  else the ingest path does. */
async function learningEmitter(env: Env): Promise<((points: LearningPoint[]) => void) | undefined> {
  if (!(await learningAeEnabled(env))) return undefined;
  const inst = instanceTag(env);
  let sampleInterval = 1;
  try {
    const row = await telemetryDb(env)
      .prepare("SELECT n FROM daily_counters WHERE name = ? AND day = ?")
      .bind(LEARNING_POINTS_COUNTER, utcDateString(now()))
      .first<{ n: number }>();
    const used = Number(row?.n) || 0;
    const ceiling = AE_DAILY_POINT_BUDGET * AE_SAMPLE_AT_RATIO;
    if (used >= ceiling) sampleInterval = Math.max(2, Math.ceil(used / ceiling));
  } catch {
    // Counter unreadable: write unsampled. The per-invocation cap still holds.
  }
  return (points: LearningPoint[]) => {
    try {
      const keep = samplePoints(points, sampleInterval);
      const result = writeLearningPoints(env, inst, keep, { sampleInterval });
      if (result.written > 0) void bumpDailyCounter(env, LEARNING_POINTS_COUNTER, result.written);
    } catch { /* telemetry never fails a sync */ }
  };
}

/** Opt-out switch in the admin config, alongside every other telemetry flag.
 *  Default ON: the numbers are derived from data the instance already stores,
 *  so an operator who never sets the key still gets the panels. Set
 *  `worker.analytics.questionQuality` to false to stop the writes entirely. */
async function questionQualityEnabled(env: Env): Promise<boolean> {
  try {
    const cfg = await readConfigForRequest<{ worker?: { analytics?: { questionQuality?: unknown } } }>(env);
    return cfg?.worker?.analytics?.questionQuality !== false;
  } catch {
    return true;
  }
}

/** Injected dependencies for the aggregation module — it never imports this
 *  file (same shape exams.ts uses to stay acyclic). */
function questionStatsDeps(env: Env): ItemStatsDeps {
  return {
    db: telemetryDb(env),
    resolvePackBase: async (packUid: string) => {
      // Exam packs never resolve here: their key lives in the draft slot
      // this ingest falls back to, and a fabricated sync session naming an
      // exam pack must not grade guesses against the official answer key
      // into the tutor aggregates. Exam items are counted from the exams
      // DB's own stats (question-flags checkExamQuestionFlags).
      const row = await env.DB.prepare("SELECT r2_key_base FROM content_objects WHERE id = ? AND content_type != 'exam'")
        .bind(packUid)
        .first<{ r2_key_base: string }>();
      return row?.r2_key_base ?? null;
    },
    readBody: (key: string) => r2Get(env, key),
    now,
    log: (message, ...args) => console.warn(message, ...args),
  };
}

/** Answer-key loader for the question-flag recompute (admin.ts): the
 *  same cached pack-key read the ingest and quality panel use. */
export function questionPackKeyLoader(env: Env): (packUid: string) => Promise<import("./question-quality").PackAnswerKey | null> {
  const deps = questionStatsDeps(env);
  return (packUid) => loadPackAnswerKey(deps, packUid);
}

/** Aggregate the sessions a sync push just committed, inside its daily row
 *  budget. Best-effort by contract: the caller wraps it in `waitUntil` and a
 *  failure only means those sessions are not counted (the backfill retries
 *  them from the stored document). */
export async function recordQuestionQuality(env: Env, userId: string, records: Record<string, any>): Promise<void> {
  if (!(await questionQualityEnabled(env))) return;
  if (!(await dailyWriteCountOk(env, QUESTION_QUALITY_COUNTER, planLimits().questionStatsDailyWriteCap))) return;
  const deps = questionStatsDeps(env);
  // Per-account bound on how much this push can move the cohort's per-question
  // numbers (see QUESTION_QUALITY_SESSIONS_PER_USER_PER_DAY).
  deps.allowSession = (packUid: string) => allowQuestionQualitySession(env, userId, packUid);
  const emitLearningPoints = await learningEmitter(env);
  if (emitLearningPoints) deps.emitLearningPoints = emitLearningPoints;
  const result = await ingestSessionItemStats(deps, userId, records);
  if (result.items <= 0) return;
  // Incremental suspicious-question check over exactly the items this
  // ingest touched (question-flags.ts). Inside the same fire-and-forget
  // waitUntil as the aggregation, best-effort, and a no-op read of the
  // settings row when the instance toggle is off. The cron backfill
  // deliberately does not come through here: historical sessions must
  // not buzz admins about questions that crossed the line months ago —
  // the admin Recompute button is how history gets flagged.
  if (result.touched.length) {
    await checkTutorQuestionFlags(
      env, result.touched, (packUid) => loadPackAnswerKey(deps, packUid), { now: now() },
    ).catch(() => null);
  }
  bumpCachedDailyCounter(QUESTION_QUALITY_COUNTER, result.items);
  await bumpDailyCounter(env, QUESTION_QUALITY_COUNTER, result.items);
}

/** One bounded page of stored `sessions` documents across every sync shard,
 *  ordered by user id after the cursor. Reads are the cheap side of D1's
 *  budget; a corrupt document is skipped and retried on the next sweep.
 *
 *  Paged by USER, not by row. `sessions` is segmented, so one user's document
 *  lives in `sessions:1`, `sessions:2`, … — a row page would split a user (and
 *  the cursor, being their id, would then skip the rest of their segments for
 *  good). Distinct ids first, then every segment of the users on the page,
 *  merged back into one document per user: segments hold disjoint records, so
 *  merging is a concat.
 *
 *  The kind predicate comes from kindRowPredicate, never a literal `kind =`:
 *  this query used to read `kind = 'sessions'` and had matched nothing since
 *  sessions was segmented. Exported for the regression test that pins it. */
export async function listStoredSessionDocuments(
  env: Env,
  cursor: string | null,
  limit: number,
): Promise<Array<{ user_id: string; payload: Record<string, any> }>> {
  const dbs = allSyncDbs(env);
  const predicate = kindRowPredicate("sessions");
  const pages = await Promise.all(dbs.map((db) =>
    db.prepare(`SELECT DISTINCT user_id FROM progress_documents WHERE ${predicate.sql} AND user_id > ? ORDER BY user_id LIMIT ?`)
      .bind(...predicate.binds, cursor ?? "", limit)
      .all<{ user_id: string }>()
      .catch(() => null),
  ));
  const userIds = [...new Set(pages.flatMap((page) => (page?.results ?? []).map((row) => row.user_id)))]
    .sort()
    .slice(0, limit);
  if (!userIds.length) return [];
  const placeholders = userIds.map(() => "?").join(",");
  const rows = await Promise.all(dbs.map((db) =>
    db.prepare(`SELECT user_id, kind, payload, compressed FROM progress_documents WHERE ${predicate.sql} AND user_id IN (${placeholders})`)
      .bind(...predicate.binds, ...userIds)
      .all<{ user_id: string; kind: string; payload: string; compressed: number }>()
      .catch(() => null),
  ));
  const byUser = new Map<string, Array<{ kind: string; payload: string; compressed: number }>>();
  for (const part of rows) {
    for (const row of part?.results ?? []) {
      const list = byUser.get(row.user_id) ?? [];
      list.push(row);
      byUser.set(row.user_id, list);
    }
  }
  const out: Array<{ user_id: string; payload: Record<string, any> }> = [];
  for (const userId of userIds) {
    // Segment order, so a record that moved between segments cannot be
    // overwritten by a stale copy from the earlier one.
    const userRows = (byUser.get(userId) ?? []).sort((a, b) =>
      (splitSegmentKind(a.kind)?.index ?? 0) - (splitSegmentKind(b.kind)?.index ?? 0),
    );
    const merged: Record<string, any> = {};
    let usable = false;
    for (const row of userRows) {
      try {
        const json = row.compressed ? await gunzipBytes(base64ToBytes(row.payload)) : row.payload;
        const parsed = JSON.parse(json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          Object.assign(merged, parsed);
          usable = true;
        }
      } catch { /* unreadable segment: leave it for the next sweep */ }
    }
    if (usable) out.push({ user_id: userId, payload: merged });
  }
  return out;
}

/** Daily bounded catch-up for question quality (see the scheduled handler). */
export async function backfillStoredSessionQuality(env: Env): Promise<void> {
  if (!(await questionQualityEnabled(env))) return;
  if (!(await dailyWriteCountOk(env, QUESTION_QUALITY_COUNTER, planLimits().questionStatsDailyWriteCap))) return;
  const result = await backfillQuestionItemStats({
    ...questionStatsDeps(env),
    listSessionDocuments: (cursor, limit) => listStoredSessionDocuments(env, cursor, limit),
  }, { limit: 20 });
  // Advisory bump: ~40 counter rows per session. The durable per-session
  // guard already makes a re-run free, so an over-count only sheds a little
  // headroom for the rest of the day.
  if (result.sessions > 0) await bumpDailyCounter(env, QUESTION_QUALITY_COUNTER, result.sessions * 40);
}

export async function handleAnalytics(request: Request, env: Env, url: URL, origin: string, log: Logger, ctx: ExecutionContext): Promise<Response | null> {
  // Lazy self-heal: each branch bootstraps only the shard it reads, after
  // its edge-cache check, so a cache hit or a telemetry-only panel never
  // pays for the sync pool. ensureShardSchema itself probes
  // sqlite_master first, so a migrated instance costs one small read per
  // shard per cold isolate instead of ~35 DDL statements. The content
  // branch bootstraps sync inside contentAnalytics; cloudflare-limits is
  // the one branch that reads both pools.
  const path = url.pathname;

  // Refuse a present-but-unknown range/live/window before any cache or
  // scan: each used to fall back (24h, the heavy bucket scan, the
  // all-time full-pool scan) answering ok with a different — and for
  // window, far more expensive — result than the one asked for.
  if (request.method === "GET") {
    const ranged = ["/v1/admin/analytics/overview", "/v1/admin/analytics/ai", "/v1/admin/analytics/timeseries", "/v1/admin/analytics/web-vitals", "/v1/admin/analytics/top-pages", "/v1/admin/analytics/errors", "/v1/admin/analytics/api-performance"];
    if (ranged.includes(path) && parseAnalyticsRange(url) === null) {
      return json({ error: "range must be 24h, 7d or 30d" }, 400, origin, log);
    }
    if (path === "/v1/admin/analytics/timeseries") {
      const live = url.searchParams.get("live");
      if (live !== null && live !== "0" && live !== "1") return json({ error: "live must be 0 or 1" }, 400, origin, log);
    }
    if (path === "/v1/admin/analytics/content") {
      const rawWindow = url.searchParams.get("window");
      if (rawWindow !== null && (!/^\d+$/.test(rawWindow) || Number(rawWindow) > 365)) {
        return json({ error: "window must be an integer from 0 to 365" }, 400, origin, log);
      }
    }
    // Same refusal for the list limit, before the edge cache: a
    // clamped limit still paid the panel scan (the content panel's
    // is the full-pool one) for a window nobody asked for.
    const limitMax = path === "/v1/admin/analytics/question-quality" ? 500
      : ["/v1/admin/analytics/top-pages", "/v1/admin/analytics/errors",
         "/v1/admin/analytics/api-performance", "/v1/admin/analytics/content"].includes(path) ? 100
      : null;
    if (limitMax !== null && parseIntParam(url.searchParams.get("limit"), 1, limitMax) === null) {
      return json({ error: `limit must be an integer from 1 to ${limitMax}` }, 400, origin, log);
    }
  }

  /* ── Overview ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/overview") {
    const overviewHit = await matchCachedAdminJson(request, origin, log);
    if (overviewHit) return overviewHit;
    await ensureShardSchema(env, "telemetry");
    // Optional AE read path: 90-day retention replaces the permanent D1 rollup
    // here (accepted trade-off). Any failure returns null → D1 fallback below.
    if (await aeAnalyticsEnabled(env)) {
      const ae = await aeOverview(env, now() - analyticsRangeMs(url), now() - 86_400_000);
      if (ae) return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), ...ae });
    }
    const since = now() - analyticsRangeMs(url);
    const since24h = now() - 24 * 60 * 60 * 1000;
    const todayIso = utcDateString(now());
    // Range totals read per-day rollups (events volume from analytics_daily,
    // per-day distinct tabs from analytics_day_stats) for every closed day in
    // range, plus one bounded live count over TODAY's raw rows - no overlap,
    // no double count. That keeps the response independent of the raw window
    // (30 days) even for a longer range, and replaces what used to be the
    // instance's most expensive read: a COUNT(DISTINCT session_id) scan of
    // every raw event in range, ~100K rows per call. Boundary days round to
    // whole UTC days: the first day of the range is included whole (a few
    // events before `since` may enter the sum; sessions across the boundary
    // count once per day they appear).
    // Rollup, closed-day sessions and the live edge in ONE statement
    // (efficiency 125; was three parallel telemetry reads). All-time:
    // analytics_daily keeps every rolled-up day forever and today's
    // raw events (row.today_events) sit on top, no overlap, no double
    // count. `ping` heartbeats are presence only: excluded from every
    // volume here (ping rows never reach analytics_events — they
    // upsert analytics_presence, which is what the live "visitors
    // now" tickers read instead). A missing rollup/day-stats table
    // degrades its own half to null/zero, as the separate catches did.
    const { rollup: rollupRow, closedSessions, live: row } =
      await readAnalyticsOverviewTelemetry(telemetryDb(env), {
        sinceDay: utcDateString(since),
        todayDay: todayIso,
        liveStart: Math.max(since, Date.parse(todayIso)),
        since24h,
        todayStart: Date.parse(todayIso),
        allTime: true,
      });
    const allTimeEvents = (Number(rollupRow?.all_time) || 0) + (Number(row.today_events) || 0);
    const payload = {
      range: analyticsRangeLabel(url),
      totalEvents:          (Number(rollupRow?.total_events) || 0) + (Number(row.total_events) || 0),
      allTimeEvents,
      totalSessions:        closedSessions + (Number(row.total_sessions) || 0),
      pageViews:            (Number(rollupRow?.page_views) || 0) + (Number(row.page_views) || 0),
      jsErrors:             (Number(rollupRow?.js_errors) || 0) + (Number(row.js_errors) || 0),
      webVitals:            (Number(rollupRow?.web_vitals) || 0) + (Number(row.web_vitals) || 0),
      apiCalls:             (Number(rollupRow?.api_calls) || 0) + (Number(row.api_calls) || 0),
      routeChanges:         (Number(rollupRow?.route_changes) || 0) + (Number(row.route_changes) || 0),
      lastEventAt:          row.last_event_at ?? null,
      events24h:            row.events_24h ?? 0,
      sessions24h:          row.sessions_24h ?? 0,
      jsErrors24h:          row.js_errors_24h ?? 0,
    };
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, payload);
  }

  /* ── AI adoption ──
   * No new trackers: key presence comes from the users table (the
   * users_gemini_key_present partial index keeps the count cheap — only
   * IS NOT NULL rows are scanned), model mix from the same rows, and usage
   * from the api_call events the fetch wrapper already emits for
   * POST /v1/account/gemini/proxy. Counts only — no key material or user
   * rows ever leave the database. */
  if (request.method === "GET" && path === "/v1/admin/analytics/ai") {
    const aiHit = await matchCachedAdminJson(request, origin, log);
    if (aiHit) return aiHit;
    await ensureShardSchema(env, "telemetry");
    const range = analyticsRangeLabel(url);
    const since = now() - analyticsRangeMs(url);
    // Optional AE read path for the event-derived half. Key/model presence
    // still comes from the D1 `users` table (BYOK state, not telemetry).
    const aeAi = await aeAnalyticsEnabled(env) ? await aeAiUsage(env, since) : null;
    if (aeAi) {
      // Key presence and model mix in one statement (efficiency 122).
      const { totalUsers, usersWithKey, models } = await readAdminAiKeyStats(env.DB);
      const activeSessions = (await aeActiveSessions(env, since)) ?? 0;
      return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, {
        range,
        keys: { totalUsers, usersWithKey, pct: totalUsers > 0 ? Math.round((usersWithKey / totalUsers) * 1000) / 10 : 0 },
        models,
        usage: {
          proxyCalls: aeAi.proxyCalls,
          aiSessions: aeAi.aiSessions,
          activeSessions,
          aiSessionPct: activeSessions > 0 ? Math.round((aeAi.aiSessions / activeSessions) * 1000) / 10 : 0,
        },
      });
    }
    const [{ totalUsers, usersWithKey, models }, telemetry] = await Promise.all([
      // Key presence and model mix in one statement (efficiency 122).
      readAdminAiKeyStats(env.DB),
      // Proxy usage, closed-day sessions and today's live distinct
      // sessions in one telemetry statement (efficiency 124); range
      // sessions stay per-day distinct tabs + today's live distinct,
      // no raw range scan, and a pre-bootstrap isolate without
      // analytics_day_stats still degrades that half to zero.
      readAdminAiTelemetry(telemetryDb(env), {
        since,
        sinceDay: utcDateString(since),
        todayDay: utcDateString(now()),
        todayStart: Math.max(since, Date.parse(utcDateString(now()))),
      }),
    ]);
    const activeSessions = telemetry.closedDaySessions + telemetry.todaySessions;
    const aiSessions = telemetry.sessions;
    const payload = {
      range,
      keys: {
        totalUsers,
        usersWithKey,
        pct: totalUsers > 0 ? Math.round((usersWithKey / totalUsers) * 1000) / 10 : 0,
      },
      models,
      usage: {
        proxyCalls: telemetry.calls,
        aiSessions,
        activeSessions,
        aiSessionPct: activeSessions > 0 ? Math.round((aiSessions / activeSessions) * 1000) / 10 : 0,
      },
    };
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, payload);
  }

  /* ── Timeseries (+ visitors) ──
   * Carries visitor tracking on the same scan the event-volume chart
   * already pays for — no extra endpoint, no extra full-range query:
   *   - `visitors` per bucket = distinct session ids in that bucket,
   *     computed as one more aggregate over the rows already read.
   *   - `visitorsNow` = rows in the presence table with a heartbeat in the
   *     last 5 minutes. The presence table holds one row per tab session
   *     (cron-pruned after 24h), so this is a tiny full-table count, never
   *     a scan of raw events. (With the optional AE read path, visitorsNow is
   *     instead a distinct-session count over all AE events in the last 5
   *     minutes; the D1 description here is the fallback.)
   *     The session id rotates per tab every 30
   *     minutes and carries no identity, so this counts active tabs -
   *     guests and signed-in alike, one id space, no double count.
   *     Idle-but-open tabs stay visible through `ping` heartbeats (the
   *     client sends at most one every 4 minutes while visible and
   *     otherwise idle; the worker upserts them into analytics_presence
   *     instead of storing event rows). Volume aggregates exclude pings;
   *     the live visitor count is presence-only. Sessions counts from raw
   *     events count tabs that emitted real events; a tab that truly never
   *     navigated shows up only here.
   * `?live=1` skips the heavy bucket scan and returns only
   * `{ range, visitorsNow, at }` - the cheap poll for "visitors now"
   * tickers. */
  if (request.method === "GET" && path === "/v1/admin/analytics/timeseries") {
    const range = analyticsRangeLabel(url);
    const t = now();
    // Live-only poll: no bucket scan, just the presence-table count. Idle
    // tabs prove liveness via pings upserting analytics_presence, so the
    // count reads a couple hundred tiny rows instead of a raw-events scan.
    if (url.searchParams.get("live") === "1") {
      await ensureShardSchema(env, "telemetry");
      if (await aeAnalyticsEnabled(env)) {
        const visitors = await aeVisitorsNow(env);
        if (visitors !== null) return json({ range, visitorsNow: visitors, at: t }, 200, origin, log);
      }
      const nowRow = await telemetryDb(env).prepare(
        "SELECT COUNT(*) AS n FROM analytics_presence WHERE last_seen >= ?"
      ).bind(t - 5 * 60 * 1000).first<any>();
      return json({ range, visitorsNow: Number(nowRow?.n) ?? 0, at: t }, 200, origin, log);
    }
      // The bucket scan below reads every row in range - share it per POP for
      // 300s. The ?live=1 ticker above stays uncached by design: it exists
      // precisely for freshness ("visitors now"), and it is one indexed
      // presence-table count over the 5-minute window.
    const timeseriesHit = await matchCachedAdminJson(request, origin, log);
    if (timeseriesHit) return timeseriesHit;
    await ensureShardSchema(env, "telemetry");
    if (await aeAnalyticsEnabled(env)) {
      const rangeMsAe = analyticsRangeMs(url);
      const bucketMsAe = range === "24h" ? 3_600_000 : range === "7d" ? 21_600_000 : 86_400_000;
      const seriesAe = await aeTimeseries(env, t - rangeMsAe, bucketMsAe);
      if (seriesAe) {
        const visitorsNowAe = await aeVisitorsNow(env);
        return putCachedAdminJson(request, ctx, origin, log, ANALYTICS_SERIES_EDGE_TTL_S, { range, bucketMs: bucketMsAe, visitorsNow: visitorsNowAe, series: seriesAe });
      }
    }
    const rangeMs = analyticsRangeMs(url);
    const since = t - rangeMs;
    // Bucket: 1h for 24h, 6h for 7d, 1d for 30d. Keeps the chart readable.
    const bucketMs = range === "24h" ? 60 * 60 * 1000 : range === "7d" ? 6 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    // Bucket scan and visitors-now in one statement (efficiency 125).
    const { rows: bucketRows, visitorsNow } = await readAnalyticsTimeseries(telemetryDb(env), {
      bucketMs, since, presenceSince: t - 5 * 60 * 1000,
    });
    const buckets = new Map<number, Record<string, number>>();
    // The distinct-session count repeats on every event_type row of a
    // bucket — keep the max so each bucket reports it exactly once.
    const bucketVisitors = new Map<number, number>();
    for (const r of bucketRows) {
      const b = Number(r.bucket);
      if (!buckets.has(b)) buckets.set(b, {});
      buckets.get(b)![r.event_type] = (buckets.get(b)![r.event_type] ?? 0) + Number(r.count);
      const v = Number(r.visitors);
      if (Number.isFinite(v)) bucketVisitors.set(b, Math.max(bucketVisitors.get(b) ?? 0, v));
    }
    // Fill in missing buckets so the chart has continuous x-axis.
    const series: Array<{ ts: number; page_view: number; web_vital: number; js_error: number; api_call: number; route_change: number; visitors: number }> = [];
    const startBucket = Math.floor(since / bucketMs) * bucketMs;
    const endBucket = Math.floor(t / bucketMs) * bucketMs;
    for (let b = startBucket; b <= endBucket; b += bucketMs) {
      const ev = buckets.get(b) ?? {};
      series.push({
        ts: b,
        page_view: ev["page_view"] ?? 0,
        web_vital: ev["web_vital"] ?? 0,
        js_error: ev["js_error"] ?? 0,
        api_call: ev["api_call"] ?? 0,
        route_change: ev["route_change"] ?? 0,
        visitors: bucketVisitors.get(b) ?? 0,
      });
    }
    return putCachedAdminJson(request, ctx, origin, log, ANALYTICS_SERIES_EDGE_TTL_S, { range, bucketMs, visitorsNow, series });
  }

  /* ── Web Vitals ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/web-vitals") {
    const vitalsHit = await matchCachedAdminJson(request, origin, log);
    if (vitalsHit) return vitalsHit;
    await ensureShardSchema(env, "telemetry");
    if (await aeAnalyticsEnabled(env)) {
      const rowsAe = await aeWebVitals(env, now() - analyticsRangeMs(url));
      if (rowsAe) {
        const vitals: VitalRow[] = rowsAe.map((r) => ({ metric_name: String(r.metric ?? ""), value: Number.isFinite(Number(r.value)) ? Number(r.value) : null, path: r.path == null ? null : String(r.path), detail: r.detail == null ? null : String(r.detail) }));
        return putCachedAdminJson(request, ctx, origin, log, ANALYTICS_SERIES_EDGE_TTL_S, {
          range: analyticsRangeLabel(url),
          metrics: aggregateMetrics(vitals),
          clsRoutes: aggregateClsRoutes(vitals),
          topShiftSources: aggregateShiftSources(vitals),
        });
      }
    }
    const since = now() - analyticsRangeMs(url);
    // Two samples, one statement (efficiency 125). The percentile pass
    // needs only metric+value, and pulling the (up to 512-byte)
    // `detail` column alongside it would drag megabytes of JSON across
    // D1 for every LCP/INP/TTFB row in the window just so the CLS
    // breakdown could use it, so the narrow half never selects it and
    // only the CLS half pays for `detail`.
    const { all, cls } = await readAnalyticsWebVitals(telemetryDb(env), since);
    const payload = {
      range: analyticsRangeLabel(url),
      metrics: aggregateMetrics(all as VitalRow[]),
      clsRoutes: aggregateClsRoutes(cls as VitalRow[]),
      topShiftSources: aggregateShiftSources(cls as VitalRow[]),
    };
    // Newest-N semantics: the 10k cap keeps this a fresh sample, so as volume
    // grows the window it covers shrinks — the panel shows recent behavior,
    // not the whole range. The 300s edge share above only multiplies that.
    return putCachedAdminJson(request, ctx, origin, log, ANALYTICS_SERIES_EDGE_TTL_S, payload);
  }

  /* ── Top pages ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/top-pages") {
    const pagesHit = await matchCachedAdminJson(request, origin, log);
    if (pagesHit) return pagesHit;
    await ensureShardSchema(env, "telemetry");
    if (await aeAnalyticsEnabled(env)) {
      const limitAe = analyticsLimit(url, 20, 100);
      const itemsAe = await aeTopPages(env, now() - analyticsRangeMs(url), limitAe);
      if (itemsAe) return putCachedAdminJson(request, ctx, origin, log, ANALYTICS_SERIES_EDGE_TTL_S, { range: analyticsRangeLabel(url), items: itemsAe });
    }
    const since = now() - analyticsRangeMs(url);
    const limit = analyticsLimit(url, 20, 100);
    const rows = await telemetryDb(env).prepare(
      `SELECT path, COUNT(*) AS views, COUNT(DISTINCT session_id) AS unique_sessions, MAX(created_at) AS last_seen
       FROM analytics_events
       WHERE event_type = 'page_view' AND path IS NOT NULL AND created_at >= ?
       GROUP BY path
       ORDER BY views DESC
       LIMIT ?`
    ).bind(since, limit).all<any>();
    const items = (rows.results || []).map((r: any) => ({
      path: r.path, views: Number(r.views), uniqueSessions: Number(r.unique_sessions), lastSeen: Number(r.last_seen),
    }));
    return putCachedAdminJson(request, ctx, origin, log, ANALYTICS_SERIES_EDGE_TTL_S, { range: analyticsRangeLabel(url), items });
  }

  /* ── Errors ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/errors") {
    const errorsHit = await matchCachedAdminJson(request, origin, log);
    if (errorsHit) return errorsHit;
    await ensureShardSchema(env, "telemetry");
    if (await aeAnalyticsEnabled(env)) {
      const limitAe = analyticsLimit(url, 20, 100);
      const rowsAe = await aeErrors(env, now() - analyticsRangeMs(url), limitAe);
      if (rowsAe) {
        const itemsAe = rowsAe.map((r) => {
          const raw = String(r.message ?? "");
          let message = raw || "(unknown)";
          try { const parsed = JSON.parse(raw); message = typeof parsed?.message === "string" ? parsed.message : raw; } catch { /* legacy plain-text detail */ }
          return { message: message.slice(0, 500), count: Number(r.n) || 0, firstSeen: Number(r.first_seen) || 0, lastSeen: Number(r.last_seen) || 0, affectedPaths: Number(r.paths) || 0, affectedSessions: Number(r.sessions) || 0 };
        });
        return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items: itemsAe });
      }
    }
    const since = now() - analyticsRangeMs(url);
    const limit = analyticsLimit(url, 20, 100);
    // Group by the error message (extracted from JSON detail). Falls back
    // to the raw detail text if json_extract returns null. json_extract
    // THROWS on malformed JSON (rather than returning null), so guard with
    // json_valid first — legacy details may be plain text, not JSON.
    const rows = await telemetryDb(env).prepare(
      `SELECT
         CASE WHEN json_valid(detail)
           THEN COALESCE(json_extract(detail, '$.message'), detail, '(unknown)')
           ELSE detail END AS message,
         COUNT(*) AS count,
         MIN(created_at) AS first_seen,
         MAX(created_at) AS last_seen,
         COUNT(DISTINCT path) AS affected_paths,
         COUNT(DISTINCT session_id) AS affected_sessions
       FROM analytics_events
       WHERE event_type = 'js_error' AND created_at >= ?
       GROUP BY message
       ORDER BY last_seen DESC
       LIMIT ?`
    ).bind(since, limit).all<any>();
    const items = (rows.results || []).map((r: any) => ({
      message: String(r.message).slice(0, 500),
      count: Number(r.count),
      firstSeen: Number(r.first_seen),
      lastSeen: Number(r.last_seen),
      affectedPaths: Number(r.affected_paths),
      affectedSessions: Number(r.affected_sessions),
    }));
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items });
  }

  /* ── API performance ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/api-performance") {
    const apiPerfHit = await matchCachedAdminJson(request, origin, log);
    if (apiPerfHit) return apiPerfHit;
    await ensureShardSchema(env, "telemetry");
    if (await aeAnalyticsEnabled(env)) {
      const rowsAe = await aeApiPerformance(env, now() - analyticsRangeMs(url));
      if (rowsAe) {
        const itemsAe = rowsAe.map((r) => ({ endpoint: String(r.endpoint ?? "(unknown)"), count: Number(r.n) || 0, p50: Number(r.p50) || null, p95: Number(r.p95) || null, max: Number(r.max) || null }))
          .sort((a, b) => b.count - a.count)
          .slice(0, analyticsLimit(url, 20, 100));
        return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items: itemsAe });
      }
    }
    const since = now() - analyticsRangeMs(url);
    const limit = analyticsLimit(url, 20, 100);
    // Fetch raw (endpoint, value) pairs and aggregate in JS so we can compute
    // p50/p95 without N+1 queries. ORDER BY keeps the 10k cap a fresh sample
    // (newest first) instead of an arbitrary storage-order prefix.
    const rows = await telemetryDb(env).prepare(
      "SELECT metric_name AS endpoint, value FROM analytics_events WHERE event_type = 'api_call' AND value IS NOT NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 10000"
    ).bind(since).all<any>();
    const byEndpoint: Record<string, number[]> = {};
    for (const r of (rows.results || [])) {
      const ep = r.endpoint || "(unknown)";
      if (!byEndpoint[ep]) byEndpoint[ep] = [];
      byEndpoint[ep].push(Number(r.value));
    }
    const items = Object.entries(byEndpoint)
      .map(([endpoint, vals]) => {
        const sorted = vals.sort((a, b) => a - b);
        return {
          endpoint,
          count: sorted.length,
          p50: percentile(sorted, 50),
          p95: percentile(sorted, 95),
          max: sorted.length ? sorted[sorted.length - 1] : null,
        };
      })
      .sort((a, b) => b.count - a.count)
      .slice(0, limit);
    // Same newest-N note as web-vitals above: the 10k cap is a fresh sample,
    // not the whole range.
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { range: analyticsRangeLabel(url), items });
  }

  /* ── Content (who solved what, how many times) ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/content") {
    // Full-pool scan (every user's docs on every shard) shared per POP for
    // 300s — one compute serves ~five dashboard polls instead of one.
    return serveCachedAdminJson(request, ctx, origin, log, CONTENT_ANALYTICS_EDGE_TTL_S, () => contentAnalytics(env, url));
  }

  /* ── Question choice stats (raw aggregates from question_choice_stats) ──
   * No uid → pack rollup. With uid → raw per-question breakdown WITHOUT the
   * student-facing minimum-sample gate (admins may inspect small cohorts). */
  if (request.method === "GET" && path === "/v1/admin/analytics/question-stats") {
    // Absent is the pack rollup; a present-but-blank/control/over-long
    // uid used to widen to that rollup (or clip to a different pack).
    const rawUidParam = url.searchParams.get("uid");
    const uid = sanitizeStatsId(rawUidParam);
    if (rawUidParam !== null && uid !== rawUidParam) return json({ error: "uid must name a pack or be omitted" }, 400, origin, log);
    const qstatsHit = await matchCachedAdminJson(request, origin, log);
    if (qstatsHit) return qstatsHit;
    await ensureShardSchema(env, "telemetry");
    if (!uid) {
      const packs = await telemetryDb(env).prepare(
        "SELECT uid, SUM(count) AS responses, COUNT(DISTINCT qid) AS questions FROM question_choice_stats GROUP BY uid ORDER BY responses DESC LIMIT 50"
      ).all<{ uid: string; responses: number; questions: number }>();
      return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, {
        packs: (packs.results || []).map((r) => ({
          uid: r.uid,
          responses: Number(r.responses) || 0,
          questions: Number(r.questions) || 0,
        })),
      });
    }
    interface StatsRow { qid: string; choice: number; options_count: number; count: number }
    const rows = await telemetryDb(env).prepare(
      "SELECT qid, choice, options_count, count FROM question_choice_stats WHERE uid = ?"
    ).bind(uid).all<StatsRow>();
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, { pack: uid, stats: groupChoiceRows(rows.results || [], 0) });
  }

  /* ── Question quality (per-item difficulty, discrimination, distractors) ──
   * Reads question_item_stats, which the sync path maintains from finished
   * sessions. Without ?pack= it lists the packs that have data; with ?pack=
   * it returns one row per item with every metric and the problem rule
   * already applied, so the panel never recomputes a threshold client-side. */
  if (request.method === "GET" && path === "/v1/admin/analytics/question-quality") {
    // Absent lists the packs; pack= (or a clipped/control spelling)
    // used to widen to that same list answering ok.
    const rawPackParam = url.searchParams.get("pack");
    const pack = sanitizeStatsId(rawPackParam);
    if (rawPackParam !== null && pack !== rawPackParam) return json({ error: "pack must name a pack or be omitted" }, 400, origin, log);
    const qqHit = await matchCachedAdminJson(request, origin, log);
    if (qqHit) return qqHit;
    await ensureShardSchema(env, "telemetry");
    if (!pack) {
      const rows = await telemetryDb(env).prepare(
        "SELECT pack_uid, COUNT(*) AS items, SUM(attempts) AS attempts, SUM(correct) AS correct, SUM(skipped) AS skipped, MAX(updated_at) AS updated_at FROM question_item_stats GROUP BY pack_uid ORDER BY attempts DESC LIMIT 50"
      ).all<{ pack_uid: string; items: number; attempts: number; correct: number; skipped: number; updated_at: number }>();
      return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, {
        packs: (rows.results || []).map((r) => ({
          uid: r.pack_uid,
          items: Number(r.items) || 0,
          attempts: Number(r.attempts) || 0,
          correct: Number(r.correct) || 0,
          skipped: Number(r.skipped) || 0,
          updatedAt: Number(r.updated_at) || 0,
        })),
      });
    }
    const limit = analyticsLimit(url, 200, 500);
    const rows = await telemetryDb(env).prepare(
      "SELECT * FROM question_item_stats WHERE pack_uid = ? ORDER BY attempts DESC LIMIT ?"
    ).bind(pack, limit).all<ItemStatsRow>();
    const key = await loadPackAnswerKey(questionStatsDeps(env), pack);
    // Analytics Engine adds what the rollup cannot: the real timing
    // distribution and a freshness count. Both return null when the flag is
    // off or AE is unreachable, and the row keeps its D1 values.
    const inst = instanceTag(env);
    const [timing, recent] = await Promise.all([
      aeItemTiming(env, { inst, pack, days: 30 }),
      aeAnswersSince(env, { inst, pack, hours: 24 }),
    ]);
    const items = (rows.results || []).map((row) => {
      const metrics = itemMetrics(row, key?.items.get(row.item_id) ?? null);
      const live = timing?.get(row.item_id);
      return {
        ...metrics,
        // AE's quantiles replace the histogram estimate only when present.
        p50Ms: live?.p50Ms ?? metrics.p50Ms,
        p90Ms: live?.p90Ms ?? metrics.p90Ms,
        timingSource: live ? ("ae" as const) : ("d1" as const),
        answers24h: recent?.get(row.item_id) ?? null,
        difficultyBand: difficultyBand(metrics.difficulty),
        discriminationBand: discriminationBand(metrics.discrimination),
      };
    });
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, {
      pack,
      timingSource: timing ? "ae" : "d1",
      items,
    });
  }

  /* ── Live Cloudflare usage (GraphQL Analytics API) ──
 *
 * The admin quota panel needs REAL account usage, not just D1-derived
 * guesses. When CF_ACCOUNT_ID + CF_ANALYTICS_TOKEN (secret) are configured,
 * fetchCfLiveUsage pulls the same datasets the Cloudflare dashboard uses:
 *   workersInvocationsAdaptive → requests today (+ CPU p50, best effort)
 *   r2OperationsAdaptiveGroups → this month's ops grouped by actionType
 *   r2StorageAdaptiveGroups    → stored bytes (point-in-time gauge)
 * Each query is isolated (own try/catch): a schema drift in one dataset
 * degrades that section to the estimate instead of failing the endpoint.
 * Results are cached in-isolate for 5 minutes; one panel load costs at most
 * 4 GraphQL subrequests + 1 REST GET (D1 file sizes) for the gauges, plus the
 * separate probes in ./cloudflare-live for D1 row metering, Worker errors,
 * Turnstile outcomes and deployments. D1 rows read/written come from
 * d1AnalyticsAdaptiveGroups (Cloudflare's own metered numbers); the per-table
 * estimates stay as the fallback when that query cannot answer.
 * Full setup: docs/cloudflare-analytics.md.
 */

/* ── Cloudflare Free Tier Analytics & Quota Limits ── */
  if (request.method === "GET" && path === "/v1/admin/analytics/cloudflare-limits") {
    // Folded COUNTs + a 5000-row scan + an R2 bucket walk per load, and
    // the admin dashboard polls on a timer — share one compute per POP for
    // 60s. "Today" counters stay fresh enough at that cadence.
    const limitsHit = await matchCachedAdminJson(request, origin, log);
    if (limitsHit) return limitsHit;
    await Promise.all([
      ...allSyncDbs(env).map((_db, i) => ensureShardSchema(env, "sync", i + 1)),
      ensureShardSchema(env, "telemetry"),
    ]);
    const t = now();
    const d = new Date(t);
    const startOfToday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const startOfTomorrow = startOfToday + 24 * 60 * 60 * 1000;
    const timeToResetMs = Math.max(0, startOfTomorrow - t);
    const startOfMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);

    // The nine core counts are one statement and the telemetry
    // rollup + today counter another (efficiency 124), beside the
    // qstats totals, the sync progress totals and the api-latency
    // sample on their own databases. Telemetry counters without the
    // old unbounded scan (COUNT(*) over the whole analytics_events
    // table read ~750k rows per dashboard load): all-time /
    // month-to-date / trailing-30d come from the tiny
    // analytics_daily rollup (cron-finalized closed days); today is
    // a 1-row point read of the ingest write-counter, which counts
    // exactly the events accepted today. Bounded drift,
    // self-correcting: the not-yet-finalized yesterday is missing
    // from the rollup only between 00:00 and ~01:00 UTC, and the
    // counter is keyed by ingest day rather than clamped-event day
    // (identical except for events ingested just past midnight with
    // a clamped-into-yesterday ts). All event types (incl. `ping`
    // heartbeats) are counted, matching the old semantics. `day` is
    // an ISO date string — bind ISO strings, not epoch ms.
    const [telemetryRow, qstatsRow, progressRow, core, apiPerfRows] = await Promise.all([
      readCloudflareLimitsTelemetry(telemetryDb(env), {
        monthStartDay: utcDateString(startOfMonth),
        last30Day: utcDateString(startOfToday - 30 * 86_400_000),
        todayDay: utcDateString(startOfToday),
      }),
      // All-time and today in one statement (efficiency 122); the
      // zero fallback answers for both halves, as the two catches did.
      readQuestionChoiceStatsTotals(telemetryDb(env), startOfToday).catch(() => ({ total: 0, total_responses: 0, today: 0 })),
      syncDbProgressTotals(env),
      readCloudflareLimitsCore(env.DB, startOfToday, t),
      telemetryDb(env).prepare("SELECT value FROM analytics_events WHERE event_type = 'api_call' AND value IS NOT NULL AND created_at >= ? ORDER BY value ASC LIMIT 5000").bind(startOfToday).all<{ value: number }>().catch(() => ({ results: [] })),
    ]);
    const dailyRollupRow = telemetryRow;
    const analyticsTodayRow = { n: telemetryRow.today };
    const contentRow = core.content;
    const auditRow = core.audit;
    const usersRow = core.users;
    const sessionsRow = core.sessions;
    const ticketsRow = core.tickets;
    const webhooksRow = core.webhooks;
    const identitiesRow = core.identities;
    const resetsRow = core.resets;
    const verifiesRow = core.verifies;

    const analyticsToday = Number(analyticsTodayRow?.n) || 0;
    const analyticsThisMonth = (Number(dailyRollupRow?.month_to_date) || 0) + analyticsToday;
    const auditToday = Number(auditRow?.today) || 0;
    const sessionsToday = Number(sessionsRow?.today) || 0;
    const qstatsToday = Number(qstatsRow?.today) || 0;

    // Live Cloudflare usage (all-null + connected:false when no API token is
    // configured) and real R2 bucket bytes via list() as the storage fallback
    // chain: GraphQL gauge → list() sum → size estimate.
    const { usage: live, diag: liveDiag } = await fetchCfLiveUsage(env, new Date(startOfToday).toISOString(), new Date(startOfMonth).toISOString(), new Date(t).toISOString());
    const listedR2Bytes = live.r2Bytes !== null ? null : await r2BucketBytes(env);
    // Real D1 storage from the REST API: per-database file sizes for the
    // panel's database table, summed for the storage gauge. Falls back to
    // the per-table estimates when no token is configured or it lacks the
    // D1 Read permission — the same per-section degradation as every other
    // live query.
    const measuredD1Bytes = live.d1Databases
      ? live.d1Databases.reduce((sum, db) => sum + db.bytes, 0)
      : null;

    // Estimate total D1 writes today across all features: the two measured
    // telemetry counters, audit/session activity, plus 15% headroom for
    // sync pushes and misc single-row writes.
    const estimatedD1WritesToday = analyticsToday + qstatsToday + auditToday + sessionsToday + Math.round(analyticsToday * 0.15);

    // Free Tier limits (verified against the pricing docs 2026-09: D1 is
    // 5M reads/day, 100k writes/day, 500 MB storage PER DATABASE; Workers
    // 100k reqs/day, 10ms CPU, 50 subrequests; R2 10 GB-mo, 1M Class A,
    // 10M Class B). Unlike reads/writes, the storage ceiling does NOT pool —
    // each bound D1 database gets its own 500 MB.
    const LIMITS = {
      workerDailyRequests: 100_000,
      d1DailyWrites: 100_000,
      d1DailyReads: 5_000_000,
      d1DatabaseStorageBytes: D1_FREE_TIER_DB_BYTES * d1ShardCount(env), // 500 MB × bound databases
      r2StorageBytes: 10 * 1024 * 1024 * 1024, // 10 GB
      r2MonthlyClassA: 1_000_000,
      r2MonthlyClassB: 10_000_000,
      workerCpuTimeMs: 10,
      workerSubrequests: 50,
      analyticsDailyWriteCap: planLimits().analyticsDailyWriteCap,
      qstatsDailyWriteCap: planLimits().qbankStatsDailyWriteCap,
    };

    // Table stats with estimated byte sizes. `shard` names the D1 database
    // that holds the table ("core" on single-database deployments too — the
    // shards fall back to DB there, so the label is about logical ownership).
    const d1Tables = [
      { table: "analytics_events", shard: "telemetry", rowCount: (Number(dailyRollupRow?.last30) || 0) + analyticsToday, estimatedBytes: ((Number(dailyRollupRow?.last30) || 0) + analyticsToday) * 220, retention: "30 days" },
      { table: "progress_documents", shard: "sync", rowCount: Number(progressRow?.total) || 0, estimatedBytes: Number(progressRow?.raw_bytes) || (Number(progressRow?.total) || 0) * 1024, retention: "Active" },
      { table: "question_choice_stats", shard: "telemetry", rowCount: Number(qstatsRow?.total) || 0, estimatedBytes: (Number(qstatsRow?.total) || 0) * 128, retention: "90 days" },
      { table: "admin_audit", shard: "core", rowCount: Number(auditRow?.total) || 0, estimatedBytes: (Number(auditRow?.total) || 0) * 280, retention: "365 days" },
      { table: "sessions", shard: "core", rowCount: Number(sessionsRow?.total) || 0, estimatedBytes: (Number(sessionsRow?.total) || 0) * 160, retention: "Active (max 12/user)" },
      { table: "users", shard: "core", rowCount: Number(usersRow?.total) || 0, estimatedBytes: (Number(usersRow?.total) || 0) * 256, retention: "Permanent" },
      { table: "content_objects", shard: "core", rowCount: Number(contentRow?.total) || 0, estimatedBytes: (Number(contentRow?.total) || 0) * 512, retention: "Managed" },
      { table: "support_tickets", shard: "core", rowCount: Number(ticketsRow?.total) || 0, estimatedBytes: (Number(ticketsRow?.total) || 0) * 350, retention: "Active" },
      { table: "auth_identities", shard: "core", rowCount: Number(identitiesRow?.total) || 0, estimatedBytes: (Number(identitiesRow?.total) || 0) * 120, retention: "Permanent" },
      { table: "webhooks", shard: "core", rowCount: Number(webhooksRow?.total) || 0, estimatedBytes: (Number(webhooksRow?.total) || 0) * 180, retention: "Config" },
      { table: "password_reset_tokens", shard: "core", rowCount: Number(resetsRow?.total) || 0, estimatedBytes: (Number(resetsRow?.total) || 0) * 120, retention: "1 hour" },
      { table: "email_verify_tokens", shard: "core", rowCount: Number(verifiesRow?.total) || 0, estimatedBytes: (Number(verifiesRow?.total) || 0) * 120, retention: "1 hour" },
    ];

    const totalD1Rows = d1Tables.reduce((acc, t) => acc + t.rowCount, 0);
    const totalD1EstimatedBytes = d1Tables.reduce((acc, t) => acc + t.estimatedBytes, 0);
    // Storage gauge value: real measured file size when every bound database
    // answered the pragma query, else the per-table row-count estimate.
    const d1StorageCurrent = measuredD1Bytes ?? totalD1EstimatedBytes;

    // Worker requests: live GraphQL sum when connected, else the D1-telemetry
    // heuristic (analytics batches ×2, sessions ×5 — public reads included).
    const estimatedWorkerRequestsToday = Math.max(analyticsToday * 2, sessionsToday * 5, 1);
    const workerRequestsToday = live.workersRequestsToday ?? estimatedWorkerRequestsToday;
    // D1 row reads/writes: Cloudflare's own metered numbers for today when the
    // d1AnalyticsAdaptiveGroups query answered, else the estimate. This is the
    // pair that hard-fails every query when it trips, so a live reading is
    // never blended with an estimate — one or the other, and `sources` says
    // which.
    const estimatedD1ReadsToday = Math.max(analyticsToday * 4, sessionsToday * 20, 10);
    const d1RowsLive = live.sections?.d1Rows?.state === "live";
    const d1WritesToday = d1RowsLive ? (live.sections.d1Rows.rowsWritten ?? 0) : estimatedD1WritesToday;
    const d1ReadsToday = d1RowsLive ? (live.sections.d1Rows.rowsRead ?? 0) : estimatedD1ReadsToday;

    // R2 storage: GraphQL gauge → real list() sum → content-object estimate.
    const totalContentObjects = Number(contentRow?.total) || 0;
    const estimatedR2Bytes = totalContentObjects * 120 * 1024 + (Number(progressRow?.total) || 0) * 16 * 1024;
    const r2Bytes = live.r2Bytes ?? listedR2Bytes ?? estimatedR2Bytes;
    const r2ClassA = live.r2ClassAOpsMonth ?? (totalContentObjects * 4 + auditToday + 10);
    const r2ClassB = live.r2ClassBOpsMonth ?? Math.max(analyticsThisMonth * 3, 50);

    // Latency metrics
    const apiLatencies = (apiPerfRows?.results || []).map((r) => Number(r.value)).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    const p50Latency = percentile(apiLatencies, 50) ?? 8;
    const p95Latency = percentile(apiLatencies, 95) ?? 24;
    const maxLatency = apiLatencies.length ? apiLatencies[apiLatencies.length - 1] : 35;

    // CPU time: live p50 when connected. Otherwise we only have CLIENT-measured
    // API latency — never compare that to the 10ms CPU limit (any real network
    // RTT would false-alarm), so the metric reports healthy/0 and the UI shows
    // the latency framing instead (see sources.workerCpuTime).
    const cpuLive = live.cpuP50Ms !== null;
    const cpuCurrent = live.cpuP50Ms ?? p50Latency;

    const calcStatus = (cur: number, lim: number): "healthy" | "warning" | "critical" | "exceeded" => {
      const pct = (cur / lim) * 100;
      if (pct >= 100) return "exceeded";
      if (pct >= 85) return "critical";
      if (pct >= 60) return "warning";
      return "healthy";
    };

    const metrics = {
      workerRequests: {
        current: workerRequestsToday,
        limit: LIMITS.workerDailyRequests,
        unit: "requests/day",
        percentage: Math.min(100, Math.round((workerRequestsToday / LIMITS.workerDailyRequests) * 1000) / 10),
        status: calcStatus(workerRequestsToday, LIMITS.workerDailyRequests),
        period: "daily" as const,
      },
      d1Writes: {
        current: d1WritesToday,
        limit: LIMITS.d1DailyWrites,
        unit: "writes/day",
        percentage: Math.min(100, Math.round((d1WritesToday / LIMITS.d1DailyWrites) * 1000) / 10),
        status: calcStatus(d1WritesToday, LIMITS.d1DailyWrites),
        period: "daily" as const,
      },
      d1Reads: {
        current: d1ReadsToday,
        limit: LIMITS.d1DailyReads,
        unit: "reads/day",
        percentage: Math.min(100, Math.round((d1ReadsToday / LIMITS.d1DailyReads) * 1000) / 10),
        status: calcStatus(d1ReadsToday, LIMITS.d1DailyReads),
        period: "daily" as const,
      },
      d1Storage: {
        current: d1StorageCurrent,
        limit: LIMITS.d1DatabaseStorageBytes,
        unit: "bytes",
        percentage: Math.min(100, Math.round((d1StorageCurrent / LIMITS.d1DatabaseStorageBytes) * 1000) / 10),
        status: calcStatus(d1StorageCurrent, LIMITS.d1DatabaseStorageBytes),
        period: "storage" as const,
      },
      r2Storage: {
        current: r2Bytes,
        limit: LIMITS.r2StorageBytes,
        unit: "bytes",
        percentage: Math.min(100, Math.round((r2Bytes / LIMITS.r2StorageBytes) * 1000) / 10),
        status: calcStatus(r2Bytes, LIMITS.r2StorageBytes),
        period: "storage" as const,
      },
      r2ClassAOps: {
        current: r2ClassA,
        limit: LIMITS.r2MonthlyClassA,
        unit: "ops/month",
        percentage: Math.min(100, Math.round((r2ClassA / LIMITS.r2MonthlyClassA) * 1000) / 10),
        status: calcStatus(r2ClassA, LIMITS.r2MonthlyClassA),
        period: "monthly" as const,
      },
      r2ClassBOps: {
        current: r2ClassB,
        limit: LIMITS.r2MonthlyClassB,
        unit: "ops/month",
        percentage: Math.min(100, Math.round((r2ClassB / LIMITS.r2MonthlyClassB) * 1000) / 10),
        status: calcStatus(r2ClassB, LIMITS.r2MonthlyClassB),
        period: "monthly" as const,
      },
      workerCpuTime: {
        current: cpuCurrent,
        limit: LIMITS.workerCpuTimeMs,
        unit: "ms (p50 / 10ms CPU limit)",
        percentage: cpuLive ? Math.min(100, Math.round((cpuCurrent / LIMITS.workerCpuTimeMs) * 1000) / 10) : 0,
        status: cpuLive ? calcStatus(cpuCurrent, LIMITS.workerCpuTimeMs) : ("healthy" as const),
        period: "per_request" as const,
      },
      workerSubrequests: {
        current: 1,
        limit: LIMITS.workerSubrequests,
        unit: "subrequests/invocation",
        percentage: Math.min(100, Math.round((1 / LIMITS.workerSubrequests) * 1000) / 10),
        status: "healthy" as const,
        period: "per_request" as const,
      },
    };

    const statusWeights: Record<string, number> = { healthy: 0, warning: 1, critical: 2, exceeded: 3 };
    const allStatuses = [
      metrics.workerRequests.status,
      metrics.d1Writes.status,
      metrics.d1Reads.status,
      metrics.d1Storage.status,
      metrics.r2Storage.status,
      metrics.r2ClassAOps.status,
      metrics.r2ClassBOps.status,
      // CPU only counts when it's real: the estimated placeholder is always
      // healthy and must never drive the banner.
      ...(cpuLive ? [metrics.workerCpuTime.status] : []),
    ];
    const highestStatusWeight = Math.max(...allStatuses.map((s) => statusWeights[s] ?? 0));
    const overallStatus = highestStatusWeight >= 3 ? "exceeded" : highestStatusWeight === 2 ? "critical" : highestStatusWeight === 1 ? "warning" : "healthy";

    // Per-section source map, computed ONCE. `connected` is then derived from
    // this same map rather than a second, hand-maintained predicate: the old
    // pair disagreed, because `r2Storage` counted a real R2 list() walk as
    // live while the boolean never checked `listedR2Bytes`. The endpoint could
    // therefore report `connected: false` next to two `"live"` sources, and
    // the client had to re-derive the truth to compensate. One expression
    // means the boolean cannot contradict the map.
    const sources = {
      workerRequests: live.workersRequestsToday !== null ? "live" : "estimated",
      d1Writes: d1RowsLive ? "live" : "estimated",
      d1Reads: d1RowsLive ? "live" : "estimated",
      d1Storage: live.d1Databases !== null ? "live" : "estimated",
      r2Storage: live.r2Bytes !== null || listedR2Bytes !== null ? "live" : "estimated",
      r2ClassAOps: live.r2ClassAOpsMonth !== null ? "live" : "estimated",
      r2ClassBOps: live.r2ClassBOpsMonth !== null ? "live" : "estimated",
      workerCpuTime: cpuLive ? "live" : "estimated",
    } as const;
    const isLiveConnected = Object.values(sources).some((s) => s === "live");

    const payload = {
      status: overallStatus,
      resetAt: startOfTomorrow,
      timeToResetMs,
      // Live wiring state: the panel shows a Live badge vs the connect-steps
      // banner off this. Older workers omit these fields — the UI treats a
      // missing `sources` as all-estimated.
      connected: isLiveConnected,
      liveAt: isLiveConnected ? (live.at ?? t) : null,
      sources,
      // Why live data is or isn't flowing. Without this every failure — an
      // unset var, a typo'd account id, a 401, a missing scope — rendered as
      // the same "connect API" badge with no way to tell them apart.
      diagnostics: liveDiag,
      // D1 row metering, Worker errors, Turnstile outcomes and deployments.
      // Each carries a state code (`live`, `forbidden`, `missing_token`,
      // `schema`, `not_configured`, ...) so the panel can say which failure
      // it is looking at instead of one grey "estimated" badge.
      sections: live.sections,
      metrics,
      caps: {
        analyticsWriteCap: {
          current: analyticsToday,
          cap: LIMITS.analyticsDailyWriteCap,
          percentage: Math.min(100, Math.round((analyticsToday / LIMITS.analyticsDailyWriteCap) * 1000) / 10),
        },
        qstatsWriteCap: {
          current: qstatsToday,
          cap: LIMITS.qstatsDailyWriteCap,
          percentage: Math.min(100, Math.round((qstatsToday / LIMITS.qstatsDailyWriteCap) * 1000) / 10),
        },
      },
      executionLatency: {
        p50: p50Latency,
        p95: p95Latency,
        max: maxLatency,
      },
      d1Tables,
      totalD1Rows,
      totalD1EstimatedBytes,
      d1MeasuredBytes: measuredD1Bytes,
      d1Databases: live.d1Databases ?? undefined,
      d1DatabaseLimitBytes: D1_FREE_TIER_DB_BYTES,
      d1Shards: d1ShardCount(env),
      // The quota these throttles protect depends on the plan the operator
      // declared, so the panel says which one it is protecting instead of
      // always naming the free tier.
      plan: planName(),
      planLimits: PLAN_LIMIT_NAMES.map(({ key, label }) => ({ name: label, free: FREE_LIMITS[key], paid: PAID_LIMITS[key], active: planLimits()[key] })),
      safetyThrottles: [
        { name: "Analytics Daily Write Cap", threshold: `${planLimits().analyticsDailyWriteCap.toLocaleString("en-US")} / day`, status: "active", protectedQuota: planName() === "paid" ? "D1 Database Writes (paid tier)" : "D1 Database Writes (100k/day)" },
        { name: "QBank Choice Stats Write Cap", threshold: `${planLimits().qbankStatsDailyWriteCap.toLocaleString("en-US")} / day`, status: "active", protectedQuota: planName() === "paid" ? "D1 Database Writes (paid tier)" : "D1 Database Writes (100k/day)" },
        { name: "Per-IP Analytics Ingest Rate Limit", threshold: "12 batches / min", status: "active", protectedQuota: "Worker Requests & D1 Writes" },
        { name: "Per-User Analytics Rate Limit", threshold: "12 batches / min", status: "active", protectedQuota: "D1 User Write Quota" },
        { name: "Subrequest Batch Chunking", threshold: `Bounded ≤${planLimits().opBudget} / run`, status: "active", protectedQuota: planName() === "paid" ? "Worker Subrequests (paid cap)" : "Worker Subrequests (50/req free cap)" },
        { name: "Automated Data Pruning Crons", threshold: "30-day analytics / 90-day qstats", status: "active", protectedQuota: "D1 Storage & Row Budgets" },
        { name: "Client PII & Token Redaction", threshold: "6 scrub regexes", status: "active", protectedQuota: "Telemetry Privacy" },
      ],
    };
    return putCachedAdminJson(request, ctx, origin, log, ADMIN_ANALYTICS_EDGE_TTL_S, payload);
  }

  return null;
}
