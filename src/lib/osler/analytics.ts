/**
 * Osler analytics — privacy-preserving performance & usage telemetry.
 *
 * Design contract (read before changing):
 *
 *   1. NO personally identifiable information. We collect:
 *        - Event type (page_view | web_vital | js_error | api_call | route_change | ping)
 *        - Pathname only (NO query string, NO hash, NO referrer)
 *        - Numeric value (ms for timings, unitless for CLS)
 *        - Metric name (LCP | INP | CLS | TTFB | FCP)
 *        - Browser family (chrome | firefox | safari | edge | opera | samsung | other)
 *        - Device class (mobile | tablet | desktop | other)
 *        - Effective connection type (4g | 3g | 2g | slow-2g | unknown)
 *        - A per-tab sessionId that rotates every 30 min — NOT a user id.
 *      We do NOT collect: user id, username, email, IP, full user-agent
 *      string, query parameters, cookies, or referrer URLs.
 *      `ping` is a presence heartbeat (session id only — no path, metric,
 *      or value; the worker upserts it into a compact presence table
 *      instead of storing an event row). Volume dashboards exclude it; it
 *      exists solely so the "visitors now" count sees idle-but-open tabs.
 *
 *   2. Best-effort delivery. If the network is offline, the worker is
 *      unreachable, or the user has telemetry disabled in their browser,
 *      we silently drop events. Analytics MUST NEVER throw into the host
 *      app or block the UI thread.
 *
 *   3. Batched + throttled. Events accumulate in an in-memory ring buffer
 *      and are flushed:
 *        - on a periodic timer (every 60s),
 *        - when the buffer hits 40 events,
 *        - on `visibilitychange` to `hidden`,
 *        - on `beforeunload`.
 *      Each POST carries at most MAX_BATCH_PER_POST events — sized to the
 *      worker's per-batch cap so no request is ever rejected for size.
 *      api_call telemetry additionally samples successful requests (failures
 *      are always recorded) — the biggest event source by volume, and the
 *      trend dashboards don't need every datapoint.
 *      Presence heartbeat: the timer tick also enqueues a `ping` when the
 *      tab is visible and the buffer is otherwise empty (at most one per
 *      HEARTBEAT_MIN_INTERVAL_MS). Without it, a tab left open on an
 *      article emits nothing for minutes and wrongly drops out of the
 *      "visitors now" window even though the user is still there.
 *
 *   4. Respects Do-Not-Track. If `navigator.doNotTrack === "1"` we never
 *      start collection. The provider also reads a localStorage flag so
 *      the user can opt out from inside the app.
 *
 *   5. Skip in development. In `NODE_ENV !== "production"` we keep the
 *      buffer but do not POST, so dev sessions don't pollute the dashboard.
 *      (Override with `localStorage.osler_analytics_force = "1"`.)
 */

import { readLocal, writeLocal } from "@/lib/osler/local";
import { getConfig } from "@/lib/osler/config";
import { readCloudSession } from "@/lib/osler/cloud";
import { ensureGuestCredential, guestCredentialHeaders } from "@/lib/osler/guest-credential";
import { scopedPath } from "@/lib/osler/scope-path";
import { randomId } from "@/lib/osler/random";

// ─── Types ─────────────────────────────────────────────────────────────────

export type AnalyticsEventType =
  | "page_view"
  | "web_vital"
  | "js_error"
  | "api_call"
  | "route_change"
  | "ping";

export type AnalyticsMetricName = "LCP" | "INP" | "CLS" | "TTFB" | "FCP" | "FID";

export interface AnalyticsEvent {
  type: AnalyticsEventType;
  path?: string;
  /** Metric name. For `web_vital` events this MUST be one of the
   *  `AnalyticsMetricName` values; for `api_call` events it carries the
   *  endpoint label (e.g. "GET /v1/sync"). The worker enforces both cases. */
  metric?: string;
  value?: number;
  detail?: Record<string, unknown> | string;
  ts?: number;
  /**
   * Stable client-side id for this event. A batch whose POST fails is
   * re-queued and sent again — but the server may already have stored it
   * (a dropped response is indistinguishable from a dropped request), so the
   * same event can arrive twice. The worker keys the row on this id and
   * discards the repeat, which keeps the panels counting events, not
   * deliveries.
   */
  id?: string;
}

export interface AnalyticsBatch {
  sessionId: string;
  events: AnalyticsEvent[];
}

// ─── Internal state ────────────────────────────────────────────────────────

const BUFFER_LIMIT = 60;
const FLUSH_INTERVAL_MS = 60_000;
const FLUSH_THRESHOLD = 40;
/** Per-POST event cap — must stay ≤ the worker's ANALYTICS_MAX_BATCH. */
const MAX_BATCH_PER_POST = 50;
/** Fraction of SUCCESSFUL api_call events recorded (failures and slow calls
 *  are always kept). Cloud requests are the highest-volume event source by an
 *  order of magnitude — measured on the live instance, api_call was 93% of all
 *  event rows (8.3K of 9.0K/day), and every row costs ~4 billed D1 writes.
 *  A uniform 4% sample still gives the performance panel ~90 samples per
 *  endpoint per day (more over its default multi-day range) while cutting the
 *  dominant telemetry line ~25x. Percentiles stay unbiased: the kept tail is
 *  the only non-uniform part, and it can only matter where it matters. */
const API_CALL_SAMPLE_RATE = 0.04;
const SESSION_ROTATION_MS = 30 * 60 * 1000;
/** Minimum gap between presence heartbeats. 4 minutes keeps every visible
 *  tab inside the server's 5-minute "visitors now" window (the worker
 *  upserts a single presence row per ping - 1 billed D1 write, vs ~4 for a
 *  row in the events table) while costing ~15 writes per tab-hour. */
const HEARTBEAT_MIN_INTERVAL_MS = 4 * 60 * 1000;
/** Max consecutive network failures before we drop the buffer to avoid
 *  unbounded stale-event re-queueing (e.g. persistent 401 after logout). */
const MAX_CONSECUTIVE_FAILURES = 3;

let buffer: AnalyticsEvent[] = [];
let flushTimer: ReturnType<typeof setInterval> | null = null;
let flushing = false;
let listenersBound = false;
let sessionId: string = "";
let sessionIssuedAt: number = 0;
let consecutiveFailures = 0;
let lastPingAt = 0;
/**
 * Circuit-breaker for an unreachable endpoint (ad-blocker, offline, DNS).
 * Chrome logs every blocked fetch to the console even when the rejection is
 * caught, so retrying on a timer spams the console forever — back off
 * exponentially instead and let later events ride the next probe.
 */
let blockedUntil = 0;

// ─── Privacy / enabling ────────────────────────────────────────────────────
//
// The enable/disable decision is split into two categories:
//
//   (a) PERSISTENT reasons — Do-Not-Track, user opt-out, dev-mode. Once
//       decided, the answer never changes for the lifetime of the page.
//       We cache these in `persistentEnabled` so we don't re-check
//       localStorage / navigator on every track() call.
//
//   (b) TRANSIENT reasons — cloud config not yet loaded. `getConfig()`
//       returns DEFAULT_CONFIG (with cloud.enabled = false) until the
//       async `loadConfig()` resolves. If we cached `false` for this
//       reason on the first call, analytics would NEVER start even after
//       config loads — a critical bug in the previous implementation.
//       We do NOT cache the transient result; we re-evaluate it every
//       call until config loads.

let persistentEnabled: boolean | null = null; // null = not yet probed

function localStorageFlag(): "0" | "1" | null {
  if (typeof window === "undefined") return null;
  try {
    const v = readLocal("osler_analytics_opt_out");
    if (v === "1" || v === "0") return v;
  } catch {
    // localStorage can throw in private mode / sandboxed iframes
  }
  return null;
}

function isDoNotTrack(): boolean {
  if (typeof navigator === "undefined") return false;
  const dnt = (navigator as any).doNotTrack;
  const gpc = (navigator as any).globalPrivacyControl;
  return dnt === "1" || dnt === "yes" || gpc === true;
}

/** Check ONLY the persistent reasons (DNT, opt-out, dev-mode). Cached. */
function persistentCheck(): boolean {
  if (persistentEnabled !== null) return persistentEnabled;
  if (typeof window === "undefined") return (persistentEnabled = false);
  // Dev preview: do not POST unless explicitly forced on.
  if (process.env.NODE_ENV !== "production") {
    let forced = false;
    try { forced = readLocal("osler_analytics_force") === "1"; } catch {}
    if (!forced) return (persistentEnabled = false);
  }
  if (isDoNotTrack()) return (persistentEnabled = false);
  if (localStorageFlag() === "1") return (persistentEnabled = false);
  return (persistentEnabled = true);
}

/** Full enable check: persistent reasons AND cloud config must be ready.
 *  NOT cached — the config half is transient. Safe to call on every track(). */
export function analyticsEnabled(): boolean {
  if (!persistentCheck()) return false;
  // Cloud backend must be configured — otherwise we have nowhere to send.
  // This half is NOT cached because getConfig() returns DEFAULT_CONFIG
  // (cloud.enabled = false) until loadConfig() resolves.
  try {
    const cfg = getConfig();
    if (!cfg.cloud?.enabled || !cfg.cloud?.apiUrl) return false;
  } catch {
    return false;
  }
  return true;
}

export function analyticsDisabledReason(): string | null {
  if (typeof window === "undefined") return "ssr";
  if (process.env.NODE_ENV !== "production") {
    let forced = false;
    try { forced = readLocal("osler_analytics_force") === "1"; } catch {}
    if (!forced) return "dev-mode";
  }
  if (isDoNotTrack()) return "do-not-track";
  if (localStorageFlag() === "1") return "user-opt-out";
  try {
    const cfg = getConfig();
    if (!cfg.cloud?.enabled || !cfg.cloud?.apiUrl) return "no-cloud-backend";
  } catch {
    return "no-config";
  }
  return null;
}

// Subscribers (the analytics provider) re-arm their event producers when the
// opt-out flips. Starting only the flush timer is not enough: a boot-time
// opt-out makes the provider's one-shot readiness poll give up, so without a
// notification no page_view / web-vitals / route_change would ever be emitted
// until a full reload.
type AnalyticsStateListener = () => void;
const stateListeners = new Set<AnalyticsStateListener>();

export function subscribeAnalyticsState(listener: AnalyticsStateListener): () => void {
  stateListeners.add(listener);
  return () => { stateListeners.delete(listener); };
}

/** Allow the user to opt out from the Settings panel. Persists across sessions. */
export function setAnalyticsOptOut(optOut: boolean): void {
  if (typeof window === "undefined") return;
  try {
    writeLocal("osler_analytics_opt_out", optOut ? "1" : "0");
  } catch {}
  persistentEnabled = null;
  if (optOut) {
    stopAnalytics();
  } else {
    // Re-enabling from the Settings control must resume the flush timer and
    // lifecycle listeners immediately — otherwise a reload was required
    // before batched events would leave the device again.
    startAnalytics();
  }
  for (const listener of stateListeners) {
    try { listener(); } catch { /* one bad subscriber must not break the toggle */ }
  }
}

// ─── Session id ────────────────────────────────────────────────────────────

function ensureSessionId(): string {
  if (sessionId && Date.now() - sessionIssuedAt < SESSION_ROTATION_MS) return sessionId;
  sessionId = randomId();
  sessionIssuedAt = Date.now();
  return sessionId;
}

// ─── Environment detection ─────────────────────────────────────────────────

function detectBrowser(): string {
  if (typeof navigator === "undefined" || !navigator.userAgent) return "other";
  const ua = navigator.userAgent;
  // Order matters — Edge contains "Chrome", Samsung contains "Chrome".
  if (/edg\//i.test(ua)) return "edge";
  if (/samsungbrowser/i.test(ua)) return "samsung";
  if (/opr\/|opera/i.test(ua)) return "opera";
  if (/firefox/i.test(ua)) return "firefox";
  if (/chrome/i.test(ua) && !/chromium/i.test(ua)) return "chrome";
  if (/safari/i.test(ua) && !/chrome/i.test(ua)) return "safari";
  if (/chromium/i.test(ua)) return "chrome";
  return "other";
}

function detectDevice(): string {
  if (typeof navigator === "undefined") return "other";
  const ua = navigator.userAgent;
  if (/ipad|tablet|playbook|silk/i.test(ua)) return "tablet";
  if (/mobi|iphone|ipod|android.*mobile|windows phone/i.test(ua)) return "mobile";
  // iPadOS 13+ reports as desktop Mac but has touchscreen.
  if (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return "tablet";
  if (/android|linux|windows|macintosh/i.test(ua)) return "desktop";
  return "other";
}

function detectConnection(): string {
  if (typeof navigator === "undefined") return "unknown";
  const c = (navigator as any).connection;
  const t = c?.effectiveType;
  if (t === "4g" || t === "3g" || t === "2g" || t === "slow-2g") return t;
  return "unknown";
}

// ─── Path normalisation ────────────────────────────────────────────────────

/** Collapse UUIDs, numeric ids, emails, and token-like strings into
 *  placeholders so grouping stays tidy AND no PII leaks through the path.
 *  Query strings and hashes are stripped first, so `?token=secret` and
 *  `#access_token=secret` are never stored. */
export function normalizePath(path: string): string {
  if (!path) return "/";
  let p = path.split("?", 1)[0].split("#", 1)[0];
  // Strip control characters (newline, tab, null byte) to prevent log
  // injection and display corruption.
  p = p.replace(/[\x00-\x1f\x7f]/g, "");
  if (!p.startsWith("/")) p = "/" + p;
  p = p.replace(/\/{2,}/g, "/");
  // UUID / 20+ hex-char id
  p = p.replace(/\/[a-f0-9-]{20,}/gi, "/:id");
  // Pure-numeric segment
  p = p.replace(/\/\d+(?=\/|$)/g, "/:n");
  // Email-like segment (e.g. /users/john@example.com → /users/:email)
  p = p.replace(/\/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "/:email");
  // JWT-like segment (eyJ...)
  p = p.replace(/\/eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, "/:token");
  // Long base64-like segment (40+ chars, could be an encoded token or
  // credential). `/` is deliberately NOT in the class: including it let the
  // match start at an earlier separator, so a token also swallowed the route
  // in front of it and every such path collapsed to "/:token".
  p = p.replace(/\/[A-Za-z0-9+]{40,}={0,2}/g, "/:token");
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p || "/";
}

// ─── Benign js_error notices ───────────────────────────────────────────────
//
// Messages that reach `window.onerror` but are not Osler defects. Recording
// them makes the client-error panel cry wolf and hides a real failure, so
// the provider drops them before they enter the buffer:
//
//   • "ResizeObserver loop completed with undelivered notifications." (and
//     the older Chrome wording "ResizeObserver loop limit exceeded") — the
//     browser could not deliver every resize notification in one frame
//     because a callback resized something it observes (Recharts'
//     ResponsiveContainer on the admin analytics charts is the usual
//     source, especially when a scrollbar appears/disappears on iPad). The
//     remaining notifications are delivered on the next frame; nothing
//     throws, nothing is lost, and the chart still renders. Sentry ignores
//     this notice by default for the same reason.
//   • React 19's view-transition skip when a transition is superseded —
//     expected during fast navigation.
//   • A browser extension's own failure (matched on the extension's global,
//     e.g. a wallet's `window.ethereum`, never on message shape alone).
const BENIGN_JS_ERROR_RE =
  /ResizeObserver loop (completed with undelivered notifications|limit exceeded)|skipTransition\(\) was called|\b(__firefox__|ethereum)\b/;

export function isBenignJsError(message: string): boolean {
  return BENIGN_JS_ERROR_RE.test(message);
}

// ─── PII scrubbing (client-side, defense in depth) ─────────────────────────
//
// The worker also scrubs PII from detail before storing, but we scrub on the
// client too so PII never hits the network in the first place. This catches
// error messages that accidentally include emails, tokens, or credentials.

const CLIENT_PII_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, replacement: "[redacted:email]" },
  { re: /[a-zA-Z0-9._%+-]+(?:%40|%2540)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi, replacement: "[redacted:email]" },
  // JWT and Osler's two-segment session token: signature segment can
  // be short, so only require 5+ chars on the last segment.
  { re: /eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}(?:\.[a-zA-Z0-9_-]{5,})?/g, replacement: "[redacted:jwt]" },
  { re: /Bearer\s+[a-zA-Z0-9._-]{20,}/gi, replacement: "Bearer [redacted]" },
  { re: /\b[a-f0-9]{32,}\b/gi, replacement: "[redacted:token]" },
  { re: /\b(?=[A-Za-z0-9_-]{40,}\b)(?=[A-Za-z0-9_-]*[-_])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/g, replacement: "[redacted:b64]" },
  { re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, replacement: "[redacted:ip]" },
  { re: /\b(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}\b/g, replacement: "[redacted:ip]" },
  { re: /\b(?:[0-9a-fA-F]{1,4}:){1,7}:(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)?\b/g, replacement: "[redacted:ip]" },
  { re: /::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})+)\b/g, replacement: "[redacted:ip]" },
  { re: /\b(?:\d{4}[ -]){3}\d{4}\b/g, replacement: "[redacted:id]" },
  { re: /\b\d{14,16}\b/g, replacement: "[redacted:id]" },
  { re: /\+\d[\d\s-]{7,}\d/g, replacement: "[redacted:phone]" },
  { re: /\b01[0125](?:[ -]?\d){8}\b/g, replacement: "[redacted:phone]" },
];

function scrubPiiClient(text: string): string {
  let out = text;
  for (const { re, replacement } of CLIENT_PII_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

// ─── Track + flush ─────────────────────────────────────────────────────────

/** Enqueue one event. Silently dropped if analytics is disabled. */
export function track(event: AnalyticsEvent): void {
  if (!analyticsEnabled()) return;
  if (buffer.length >= BUFFER_LIMIT) {
    // Drop oldest — keep recent events.
    buffer.shift();
  }
  // The id is minted ONCE, here, so a re-queued batch carries the same id as
  // the batch the server may already hold — that is what lets the worker
  // recognise the repeat.
  buffer.push({ ...event, id: event.id ?? randomId(), ts: event.ts ?? Date.now() });
  if (buffer.length >= FLUSH_THRESHOLD) {
    void flush();
  }
}

/** Convenience wrappers — keeps call sites terse. */
export const analytics = {
  pageView: (path: string) => track({ type: "page_view", path: normalizePath(path) }),
  routeChange: (path: string) => track({ type: "route_change", path: normalizePath(path) }),
  /** `path` is what makes a vital actionable: a CLS of 0.4 tells you nothing,
   *  a CLS of 0.4 on /qbank/<uid> names the screen to go and fix. The web_vital
   *  event used to be stored with a NULL path, so every CLS row on the live
   *  instance was unattributable. */
  webVital: (metric: AnalyticsMetricName, value: number, detail?: Record<string, unknown>, path?: string) =>
    track({ type: "web_vital", metric, value, detail, path: path ? normalizePath(path) : undefined }),
  jsError: (message: string, detail?: Record<string, unknown>) =>
    track({
      type: "js_error",
      // Attach the current route so the admin errors panel can group by
      // affected path. Previously js_error events carried no path, so every
      // row stored NULL and the "affected paths" count was useless.
      path: typeof window !== "undefined" ? normalizePath(window.location.pathname) : undefined,
      // Scrub PII from the error message before it enters the buffer.
      // The worker also scrubs, but this prevents PII from hitting the wire.
      detail: { message: scrubPiiClient(message.slice(0, 500)), ...detail },
    }),
  apiCall: (endpoint: string, durationMs: number, detail?: Record<string, unknown>) => {
    // Drop frozen-tab artifacts: without a Server-Timing serverMs the sample
    // is the client clock, and a backgrounded tab freezes timers — resume
    // reports the whole hibernation (e.g. PUT 136s max on the live board).
    // The worker times out at 30s, so a client-only sample past that is not
    // a real request worth charting. Server-timed samples are always kept.
    const hasServerMs = typeof detail?.serverMs === "number";
    if (!hasServerMs && durationMs > 30_000) return;
    // Sample successful calls; failures and slow outliers always record.
    const status = typeof detail?.status === "number" ? detail.status : 0;
    const failed = status < 200 || status >= 400;
    // The "always keep the slow ones" rule keys off what the STUDENT waited for,
    // not off the value being stored. `durationMs` is the worker's service time
    // whenever the worker reported one, so judging slowness by it would quietly
    // start discarding exactly the calls a student sat waiting through — a fast
    // server behind a slow mobile link. clientMs is the transport half and rides
    // along in the detail whenever it is known.
    const userWaitedMs = typeof detail?.clientMs === "number" ? detail.clientMs : durationMs;
    if (!failed && userWaitedMs < 1_000 && Math.random() >= API_CALL_SAMPLE_RATE) return;
    track({ type: "api_call", metric: endpoint.slice(0, 80), value: Math.round(durationMs), detail });
  },
};

function apiUrl(): string | null {
  try {
    if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_CLOUD_API_URL) {
      return process.env.NEXT_PUBLIC_CLOUD_API_URL.replace(/\/$/, "");
    }
    const cfg = getConfig();
    if (cfg.cloud?.enabled && cfg.cloud.apiUrl) return cfg.cloud.apiUrl.replace(/\/$/, "");
  } catch {}
  return null;
}

/** POST the buffered events to the worker, in per-POST chunks that always
 *  fit the worker's batch cap. Concurrent calls collapse; a failed chunk
 *  re-queues (up to the failure limit) and stops the drain. */
export async function flush(): Promise<void> {
  if (!analyticsEnabled()) return;
  if (flushing || buffer.length === 0) return;
  if (Date.now() < blockedUntil) return;
  const base = apiUrl();
  if (!base) return;
  flushing = true;

  const session = readCloudSession();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (session?.token) headers["authorization"] = `Bearer ${session.token}`;
  else {
    // Guests report with the credential the worker issued (the ingest route
    // takes nothing less). Best-effort: if the mint fails, this flush is
    // dropped like any other unreachable batch.
    if (!guestCredentialHeaders()["x-osler-guest"]) await ensureGuestCredential();
    Object.assign(headers, guestCredentialHeaders());
  }

  try {
    while (buffer.length > 0) {
      const events = buffer.splice(0, MAX_BATCH_PER_POST);
      const batch: AnalyticsBatch = {
        sessionId: ensureSessionId(),
        events,
      };

      try {
        const res = await fetch(`${base}${scopedPath("/v1/analytics/events")}`, {
          method: "POST",
          headers,
          body: JSON.stringify(batch),
          keepalive: true,
          credentials: "omit",
        });
        if (res.ok) {
          consecutiveFailures = 0;
          blockedUntil = 0;
          continue;
        }
        if (res.status === 429) {
          // Worker is rate-limiting / over its daily write cap — back off by
          // doubling the timer interval and re-queue what wasn't sent.
          if (flushTimer) {
            clearInterval(flushTimer);
            flushTimer = setInterval(() => void flush(), FLUSH_INTERVAL_MS * 2);
          }
          requeue(events);
          return;
        }
        if (res.status === 401 || res.status === 403) {
          // Auth failure — the session is dead. DON'T re-queue indefinitely;
          // the events were tied to a now-invalid session. Drop the backlog.
          consecutiveFailures = 0;
          buffer = [];
          return;
        }
        // Other server error — re-queue with a failure counter so we
        // eventually give up instead of retrying forever.
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          buffer = [];
          return;
        }
        requeue(events);
        return;
      } catch {
        // Network error (offline, DNS, ad-blocker) — same failure-counter
        // treatment, plus a cooldown so the next flush doesn't immediately
        // fire another console-logged blocked fetch. Backoff doubles per
        // consecutive failure up to 30 minutes; a success resets it.
        consecutiveFailures += 1;
        blockedUntil = Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(consecutiveFailures, 5));
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          buffer = [];
          return;
        }
        requeue(events);
        return;
      }
    }
  } finally {
    flushing = false;
  }
}

/** Put unsent events back at the head of the buffer (newest last). */
function requeue(events: AnalyticsEvent[]): void {
  buffer = [...events, ...buffer].slice(0, BUFFER_LIMIT);
}

function onVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    void flush();
  }
}
function onPageHide(): void { void flush(); }
function onBeforeUnload(): void { void flush(); }

/** Enqueue a presence heartbeat when the tab is visible but otherwise idle.
 *  Real events already prove liveness, so pings only fill the gaps — at most
 *  one per HEARTBEAT_MIN_INTERVAL_MS. Hidden tabs never ping (they age out
 *  of the live window instead of ghosting). Delivery, batching, and failure
 *  accounting ride the normal flush path; the worker consumes the ping by
 *  upserting analytics_presence (one billed write) rather than storing a
 *  row in the events table. */
function maybeHeartbeat(): void {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
  if (buffer.length > 0) return;
  if (Date.now() - lastPingAt < HEARTBEAT_MIN_INTERVAL_MS) return;
  lastPingAt = Date.now();
  track({ type: "ping" });
}

/** Start the periodic flush timer + lifecycle listeners. Safe to call
 *  multiple times — listeners are bound exactly once via the
 *  `listenersBound` flag (previous version leaked listeners on every call). */
export function startAnalytics(): void {
  if (!analyticsEnabled()) return;
  if (!flushTimer) {
    flushTimer = setInterval(() => {
      maybeHeartbeat();
      void flush();
    }, FLUSH_INTERVAL_MS);
  }
  if (!listenersBound && typeof window !== "undefined") {
    window.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", onBeforeUnload);
    listenersBound = true;
  }
}

/** Stop everything and drop pending events. Used by tests + opt-out flow. */
export function stopAnalytics(): void {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  if (listenersBound && typeof window !== "undefined") {
    window.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("beforeunload", onBeforeUnload);
    listenersBound = false;
  }
  buffer = [];
  consecutiveFailures = 0;
}

// Exported for the provider only:
export const __internal = {
  detectBrowser,
  detectDevice,
  detectConnection,
  ensureSessionId,
  normalizePath,
};
