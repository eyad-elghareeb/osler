"use client";

/**
 * AnalyticsProvider — wires the osler analytics collector into the React app.
 *
 * Mounts once at the root layout and:
 *   • captures Core Web Vitals (LCP, INP, CLS, TTFB, FCP) via PerformanceObserver,
 *   • emits a `page_view` event on initial load and a `route_change` event
 *     on subsequent App-Router pathname changes (NOT both on every change —
 *     that was a redundant double-count bug in v1),
 *   • captures uncaught JS errors and unhandled promise rejections,
 *   • wraps `window.fetch` so any call to the cloud backend is automatically
 *     timed — EXCEPT the analytics ingest endpoint itself (otherwise every
 *     flush would generate an api_call event for POST /v1/analytics/events,
 *     creating an infinite self-referential noise loop).
 *
 * The provider is intentionally lightweight (no context, no children wiring) —
 * it just needs to be mounted so its effects run. All actual collection lives
 * in `src/lib/osler/analytics.ts`.
 *
 * Privacy: see the contract documented in `analytics.ts`. No PII is collected.
 * The provider respects Do-Not-Track and the user's localStorage opt-out flag.
 */

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { getConfig } from "@/lib/osler/config";
import {
  analytics,
  analyticsEnabled,
  startAnalytics,
  stopAnalytics,
  flush,
  subscribeAnalyticsState,
  __internal,
} from "@/lib/osler/analytics";

/** Pull the Worker's self-reported service time out of `Server-Timing`.
 *  The worker emits exactly one metric, `app;dur=<ms>`; anything else (or a
 *  header a proxy rewrote) yields null so the caller falls back to the client
 *  measurement rather than charting a wrong number. */
function readServerTiming(header: string | null): number | null {
  const match = header?.match(/app;dur=([\d.]+)/);
  if (!match) return null;
  const ms = Math.round(Number(match[1]));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Errors thrown by a BROWSER EXTENSION, not by Osler.
 *
 * Extensions inject their own scripts into the page, and their failures land
 * in `window.onerror` like any other: a wallet extension writing to
 * `window.ethereum`, a Firefox extension reaching for `window.__firefox__`.
 * They are not Osler defects, but they arrive on our route and land in the
 * client-error panel — on the live instance they were the majority of the
 * recorded errors, which is exactly what hides a real one.
 *
 * Matched on the extension's own global rather than on the message shape, so
 * a genuine Osler failure is never swallowed.
 */
const EXTENSION_ERROR_RE = /\b(__firefox__|ethereum)\b/;

function isExtensionError(message: string): boolean {
  return EXTENSION_ERROR_RE.test(message);
}

/**
 * Name the element that shifted, tightly enough to paste into a query and
 * short enough to fit the 512-byte telemetry detail cap.
 *
 * Structure only — never text content. A layout-shift source is a live DOM
 * node, and its text is exactly the kind of thing (a question stem, a patient's
 * name in an OSCE prompt) that must not reach the analytics table. Two classes
 * is usually enough to identify a component; the tag and id do the rest.
 */
function describeShiftSource(node: unknown): string | null {
  const el = node as Element | null;
  if (!el || typeof el.tagName !== "string") return null;
  const classes = typeof el.className === "string"
    ? el.className.split(/\s+/).filter((c) => c && !/^(osler-)?(dark|light)$/.test(c)).slice(0, 2)
    : [];
  const selector = [el.tagName.toLowerCase(), el.id ? `#${el.id}` : "", ...classes.map((c) => `.${c}`)].join("");
  // Telemetry detail is capped downstream, but one pathological element (an id
  // or class storm) must not eat the whole budget and evict sibling fields.
  return selector.length > 120 ? selector.slice(0, 120) : selector;
}

/** The route a web vital belongs to, for attribution.
 *
 * The tracked `clsWindowPath` ref is seeded from `usePathname()`, which is
 * `null` on a static export until the router hydrates — and on routes that
 * never resolve a pathname it stays that way, so every vitals sample from
 * those sessions was filed with a NULL path. Measured over 7 days, 122 of
 * 146 LCP samples (84%) had no path at all, which made the per-screen
 * breakdown useless precisely on the metric that needed work. The browser
 * always knows the current URL, so fall back to it and only give up when
 * there is genuinely no document (SSR/prerender). */
function resolveVitalPath(tracked: string | null): string | undefined {
  if (tracked) return tracked;
  if (typeof location !== "undefined" && location.pathname) return location.pathname;
  return undefined;
}

export function AnalyticsProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  // Track whether we've already emitted the initial page_view so subsequent
  // pathname changes emit route_change instead. Using a ref avoids re-running
  // the effect on every render.
  const firstViewEmitted = useRef(false);
  // The route the in-flight CLS window belongs to. Layout shift is only
  // meaningful per screen: the observer below has always accumulated from first
  // paint until the tab was hidden, so one number mixed every route a student
  // visited in the session and was filed against whichever route happened to be
  // live at hide time.
  // Seeded from the current pathname so the buffered FCP/TTFB entries — which
  // fire synchronously inside observe(), before the route-tracking effect below
  // runs — attribute to the landing screen instead of filing NULL paths.
  const clsWindowPath = useRef<string | null>(pathname);
  const flushCls = useRef<(() => void) | null>(null);

  // ── 0. Wait for cloud config to load, then mark "ready" ────────────────
  // analyticsEnabled() returns false until loadConfig() resolves (async,
  // happens in OslerI18nProvider). Because the setup effect below has []
  // deps, it would run only once on mount — and if config wasn't ready at
  // that instant, analytics would NEVER start. This poller re-checks every
  // 500ms for up to 10s, flips `ready` to true as soon as analyticsEnabled()
  // returns true, and stops. The downstream effects depend on `ready` so
  // they re-run exactly once when config arrives.
  const [ready, setReady] = useState(false);
  // A boot-time opt-out makes the poll below give up after 10s. When the user
  // later flips the toggle, setAnalyticsOptOut notifies us and `generation`
  // re-runs the poll AND every producer effect, so collection really resumes
  // in this session instead of only after a reload.
  const [generation, setGeneration] = useState(0);
  useEffect(() => subscribeAnalyticsState(() => {
    if (analyticsEnabled()) setGeneration((n) => n + 1);
  }), []);
  useEffect(() => {
    if (analyticsEnabled()) { setReady(true); return; }
    let elapsed = 0;
    const iv = setInterval(() => {
      elapsed += 500;
      if (analyticsEnabled() || elapsed >= 10_000) {
        clearInterval(iv);
        if (analyticsEnabled()) setReady(true);
      }
    }, 500);
    return () => clearInterval(iv);
  }, [generation]);

  // ── 1. Boot the collector + Core Web Vitals ─────────────────────────────
  // This single effect handles: starting the flush timer, binding lifecycle
  // listeners, and setting up ALL PerformanceObservers (LCP, CLS, INP, FCP,
  // TTFB). Depends on `ready` so it runs once config loads. The previous
  // version split this across two effects with a fragile
  // early-return-inside-try structure that leaked cleanup when the LCP
  // observer constructor threw.
  useEffect(() => {
    if (!ready) return;
    if (!analyticsEnabled()) return;

    startAnalytics();

    const browser = __internal.detectBrowser();
    const device = __internal.detectDevice();
    const connection = __internal.detectConnection();
    const env = { browser, device, connection };

    const observers: PerformanceObserver[] = [];
    const visibilityHandlers: Array<() => void> = [];

    // LCP — Largest Contentful Paint. Fires multiple times; we keep the
    // latest value and report it when the page becomes hidden (the
    // canonical reporting point per web.dev guidance).
    //
    // The element is recorded alongside the number. LCP averaged 3.2s over
    // 7 days while TTFB averaged 0.49s, so the document was arriving fast
    // and something painted late — but a bare millisecond figure can't say
    // whether that was a hero image, a text block or a skeleton, so the
    // optimisation target was guesswork. Structure only, never text: the
    // LCP element can be a question stem.
    let lcpValue: number | null = null;
    let lcpDetail: Record<string, unknown> | undefined;
    try {
      const lcpObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          lcpValue = entry.startTime;
          const e = entry as any;
          const selector = describeShiftSource(e.element);
          // The LCP resource URL is telemetry, not content — but an LCP
          // candidate can be backed by a data: URI or a long signed URL, and
          // storing it verbatim lets one bad page stuff megabytes into the
          // analytics buffer and evict everything else (jsError messages are
          // already sliced for the same reason).
          const url = typeof e.url === "string" ? e.url.slice(0, 300) : "";
          lcpDetail = { ...env, ...(selector ? { element: selector } : {}), ...(url ? { url } : {}) };
        }
      });
      lcpObs.observe({ type: "largest-contentful-paint", buffered: true });
      observers.push(lcpObs);
    } catch {
      // PerformanceObserver or the LCP type unsupported — skip silently.
    }

    // CLS — Cumulative Layout Shift, scoped to ONE route view.
    //
    // `entry.sources` names the elements that moved. Without it a CLS of 1.5
    // is a number with no owner; with it the panel can say "the QBank sticky
    // toolbar pushes the question list down on every answer". The single
    // largest source per entry is kept — a shift has one dominant cause, and
    // the detail cap is 512 bytes.
    let clsValue = 0;
    const clsSources: Array<{ selector: string; value: number }> = [];
    const flushClsWindow = () => {
      if (clsValue <= 0) return;
      analytics.webVital(
        "CLS",
        clsValue,
        // Largest sources, not the first ones. The opening shifts on any screen
        // are the font swap, which is already mitigated by next/font's
        // metric-adjusted fallback — keeping the first three would report the
        // noise and drop the cause. Sorting on flush (not per entry) keeps the
        // observer itself cheap.
        clsSources.length ? { sources: [...clsSources].sort((a, b) => b.value - a.value).slice(0, 3) } : undefined,
        resolveVitalPath(clsWindowPath.current),
      );
      clsValue = 0;
      clsSources.length = 0;
    };
    flushCls.current = flushClsWindow;
    try {
      const clsObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const e = entry as any;
          // hadRecentInput shifts are the user's own doing (tapping, typing) and
          // are excluded from CLS by spec — counting them inflates the number
          // with nothing to fix.
          if (e.hadRecentInput) continue;
          clsValue += e.value;
          let worst: { selector: string; value: number } | null = null;
          for (const source of e.sources ?? []) {
            const selector = describeShiftSource(source?.node);
            if (!selector) continue;
            if (!worst || source.value > worst.value) worst = { selector, value: source.value };
          }
          if (worst) clsSources.push(worst);
          // Bounded memory on a long-lived view that never navigates. Keeping
          // the largest few is all the payload can carry anyway.
          if (clsSources.length > 20) clsSources.sort((a, b) => b.value - a.value).length = 5;
        }
      });
      clsObs.observe({ type: "layout-shift", buffered: true });
      observers.push(clsObs);
    } catch {}

    // INP — Interaction to Next Paint. Report the worst interaction in the
    // session (the p98-ish value).
    //
    // The worst interaction is also ATTRIBUTED, for the same reason CLS is: a
    // bare "296ms median" cannot say whether students are waiting on a nav
    // transition, an answer tap in QBank, or a flashcard flip, so every fix
    // would be a guess. `event` entries expose `name` (the event type) and
    // `attribution` (the interaction target), which is enough to name the
    // component. Structure only — never text — so a question stem can never
    // reach the analytics table.
    let inpValue: number | null = null;
    let inpDetail: Record<string, unknown> | undefined;
    try {
      const inpObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const duration = (entry as any).duration ?? 0;
          if (inpValue != null && duration <= inpValue) continue;
          inpValue = duration;
          const e = entry as any;
          const target = Array.isArray(e.attribution)
            ? e.attribution.find((a: any) => a && typeof a === "object" && a.node)?.node
            : e.target;
          const selector = describeShiftSource(target);
          const name = typeof e.name === "string" ? e.name.slice(0, 24) : "";
          inpDetail = {
            ...env,
            ...(name ? { event: name } : {}),
            ...(selector ? { target: selector } : {}),
            processing: Math.round(Number(e.processingEnd ?? 0) - Number(e.processingStart ?? 0)),
            delay: Math.round(Number(e.startTime ?? 0)),
          };
        }
      });
      // `durationThreshold` is a valid W3C option but not yet in TS's
      // lib.dom.d.ts — cast to the loose type so the build passes.
      inpObs.observe({
        type: "event",
        buffered: true,
        durationThreshold: 16,
      } as PerformanceObserverInit);
      observers.push(inpObs);
    } catch {}

    // FCP — First Contentful Paint. Single entry, report immediately.
    try {
      const fcpObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name === "first-contentful-paint") {
            analytics.webVital("FCP", entry.startTime, env, resolveVitalPath(clsWindowPath.current));
          }
        }
      });
      fcpObs.observe({ type: "paint", buffered: true });
      observers.push(fcpObs);
    } catch {}

    // TTFB — Time to First Byte. Comes from the navigation entry.
    try {
      const navObs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.entryType === "navigation") {
            const ttfb = (entry as PerformanceNavigationTiming).responseStart;
            if (ttfb > 0) analytics.webVital("TTFB", ttfb, env, resolveVitalPath(clsWindowPath.current));
          }
        }
      });
      navObs.observe({ type: "navigation", buffered: true });
      observers.push(navObs);
    } catch {}

    // Single visibility handler that flushes LCP / CLS / INP on hide.
    // (Previous version had two separate handlers for the same event.)
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (lcpValue != null) {
          analytics.webVital("LCP", lcpValue, lcpDetail, resolveVitalPath(clsWindowPath.current));
          lcpValue = null;
        }
        flushClsWindow();
        if (inpValue != null) {
          analytics.webVital("INP", inpValue, inpDetail ?? env, resolveVitalPath(clsWindowPath.current));
          inpValue = null;
          inpDetail = undefined;
        }
        // Also flush the buffer on hide — startAnalytics() already binds
        // visibilitychange for this, but calling flush() here too is a
        // harmless no-op if the buffer is empty.
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    visibilityHandlers.push(onVisibility);

    return () => {
      observers.forEach((o) => o.disconnect());
      visibilityHandlers.forEach((h) => document.removeEventListener("visibilitychange", h));
      if (flushCls.current === flushClsWindow) flushCls.current = null;
      // stopAnalytics() is called by the teardown effect below — don't
      // double-stop here.
    };
  }, [ready]);

  // ── 2. Route tracking ───────────────────────────────────────────────────
  // Emit `page_view` on the FIRST mount (initial landing), then `route_change`
  // on every subsequent pathname change. The previous version emitted BOTH
  // on every change, which doubled the event count for no analytical value.
  //
  // A route change also CLOSES the CLS window: the shift total accumulated
  // while the old screen was up belongs to the old screen. Without this the
  // number only ever surfaced when the tab was hidden, so a student who read
  // for an hour and navigated ten times filed one CLS sample covering all ten
  // routes.
  useEffect(() => {
    if (!ready) return;
    if (!pathname) return;
    if (!firstViewEmitted.current) {
      analytics.pageView(pathname);
      firstViewEmitted.current = true;
    } else {
      flushCls.current?.();
      analytics.routeChange(pathname);
    }
    clsWindowPath.current = pathname;
  }, [pathname, ready]);

  // ── 3. Global error handlers ────────────────────────────────────────────
  useEffect(() => {
    if (!ready) return;

    const onError = (event: ErrorEvent) => {
      // Opaque cross-origin script errors (third-party embeds without CORS —
      // empty filename, line/col 0) carry zero diagnostic value and were the
      // bulk of js_error rows. Drop them client-side instead of storing noise.
      if (
        event.message === "Script error." &&
        !event.filename &&
        !event.lineno &&
        !event.colno
      ) {
        return;
      }
      // Benign framework/browser notices, not defects. React 19 surfaces
      // "Skipping view transition because skipTransition() was called" as an
      // ErrorEvent when a startViewTransition is superseded — expected during
      // fast navigation, and `view-transitions.ts` already treats every such
      // skip as a normal path. Keep it out of js_error so the panel keeps
      // meaning "something broke".
      if (event.message.includes("skipTransition() was called")) {
        return;
      }
      // A browser extension's own failure, not ours. See EXTENSION_ERROR_RE.
      if (isExtensionError(event.message)) {
        return;
      }
      analytics.jsError(event.message || "(unknown error)", {
        filename: event.filename?.split("/").slice(-2).join("/"),
        lineno: event.lineno,
        colno: event.colno,
        type: event.error?.name || "Error",
      });
    };
    const onUnhandled = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      let message = "(unhandled promise rejection)";
      if (typeof reason === "string") message = reason;
      else if (reason && typeof reason === "object" && "message" in reason) {
        message = String((reason as any).message);
      }
      // Same benign view-transition skip as onError — it can surface as a
      // rejection too when a superseded transition drops its `finished`.
      if (message.includes("skipTransition() was called")) return;
      // A browser extension's own failure, not ours. See EXTENSION_ERROR_RE.
      if (isExtensionError(message)) return;
      analytics.jsError(message, {
        type: reason?.name || "PromiseRejection",
      });
    };

    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onUnhandled);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandled);
    };
  }, [ready]);

  // ── 4. Fetch wrapper (times calls to the cloud backend) ─────────────────
  // Wraps window.fetch to time every call to our cloud backend. CRITICAL:
  // we MUST exclude the analytics ingest endpoint itself — otherwise every
  // flush POST generates an api_call event, which gets flushed in the next
  // batch, which generates another api_call event... infinite self-referential
  // noise that pollutes the API performance dashboard.
  useEffect(() => {
    if (!ready) return;
    if (typeof window === "undefined") return;
    // Idempotent — don't double-wrap if React Strict Mode mounts us twice.
    if ((window as any).__oslerAnalyticsFetchWrapped) return;
    (window as any).__oslerAnalyticsFetchWrapped = true;

    const origFetch = window.fetch.bind(window);

    // Resolve the API base URL dynamically on each call rather than capturing
    // it at mount time. The config may not be loaded yet when this effect
    // first runs, and the env var alone is insufficient in setups that rely
    // on osler.config.json. Reading it per-call is cheap (it's a sync cache
    // lookup) and avoids the stale-capture bug.
    const resolveApiBase = (): string => {
      try {
        if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_CLOUD_API_URL) {
          return process.env.NEXT_PUBLIC_CLOUD_API_URL.replace(/\/$/, "");
        }
        // getConfig() is a sync cache lookup — returns DEFAULT_CONFIG if
        // loadConfig() hasn't resolved yet, which means isOurs will be false
        // and we skip timing until config is ready. That's fine.
        const cfg = getConfig();
        if (cfg.cloud?.enabled && cfg.cloud.apiUrl) {
          return cfg.cloud.apiUrl.replace(/\/$/, "");
        }
      } catch {}
      return "";
    };

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

      const apiBase = resolveApiBase();
      // Only time calls that go to OUR cloud backend. If apiBase is empty
      // (config not loaded), skip — don't fall back to a loose /v1/ match
      // that would catch third-party APIs.
      const isOurs = apiBase.length > 0 && url.startsWith(apiBase);
      // CRITICAL: never time the analytics ingest endpoint itself.
      const isAnalyticsIngest = url.includes("/v1/analytics/events");
      if (!isOurs || isAnalyticsIngest) {
        return origFetch(input, init);
      }

      // The tab can be frozen mid-flight (backgrounded phone, screen off), and
      // a frozen tab's timers do not run — so `elapsed` on resume reports the
      // whole hibernation, not the request. That artifact is what made every
      // endpoint on the live dashboard read 10-100x its real p95. The worker
      // stamps its own service time in `Server-Timing`, which has no such
      // failure mode, so that is the sample — with one exception below.
      const start = performance.now();
      const report = (res: Response | null, err?: any) => {
        const clientMs = Math.round(performance.now() - start);
        const serverMs = res ? readServerTiming(res.headers.get("server-timing")) : null;
        const cache = res ? res.headers.get("x-osler-cache") : null;
        const u = new URL(url, window.location.origin);
        const method = (init?.method || "GET").toUpperCase();
        const endpoint = `${method} ${__internal.normalizePath(u.pathname)}`;
        // An edge cache HIT does no backend work, so its `dur` is ~0 and is a
        // true statement about the server but a useless one about the endpoint:
        // charting it would collapse the p50 of every cached asset to 0 ms and
        // hide the transport cost the student actually waited on. So a hit falls
        // back to the client clock (which is trustworthy here — the response
        // just arrived, so the tab was not hibernating), and every sample keeps
        // both numbers in its detail either way.
        const sampleMs = serverMs != null && cache !== "HIT" ? serverMs : clientMs;
        analytics.apiCall(endpoint, sampleMs, {
          status: res?.status ?? 0,
          ...(serverMs != null ? { serverMs, clientMs } : {}),
          // Cache state is recorded independently of Server-Timing, and must be.
          // An edge HIT is served without the worker running at all, so it
          // carries no Server-Timing header — folding `cache` into the serverMs
          // branch silently dropped exactly the responses that prove the edge
          // is absorbing traffic, which is the number that decides whether the
          // site survives exam load.
          ...(cache ? { cache } : {}),
          ...(err ? { error: err?.name || "NetworkError" } : {}),
        });
      };
      try {
        const res = await origFetch(input as any, init);
        report(res);
        return res;
      } catch (err: any) {
        report(null, err);
        throw err;
      }
    };

    return () => {
      // Restore on unmount (mostly for HMR / Strict Mode).
      window.fetch = origFetch;
      (window as any).__oslerAnalyticsFetchWrapped = false;
    };
  }, [ready]);

  // ── 5. Tear down on unmount ─────────────────────────────────────────────
  useEffect(() => {
    return () => {
      void flush();
      stopAnalytics();
    };
  }, []);

  return <>{children}</>;
}
