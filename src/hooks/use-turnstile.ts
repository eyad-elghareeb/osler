"use client";

// use-turnstile.ts — one reliable Cloudflare Turnstile mount for the whole app.
//
// Why this exists instead of a `script.onload` handler: the widget renders an
// iframe from a third-party origin, and that iframe is exactly what Apple
// devices delay or drop. Safari's ITP frequently lets the first fetch of
// challenges.cloudflare.com fail, iOS restores tabs from a warm cache where the
// script element is present but never finished initialising, and a slow mobile
// handshake can leave `window.turnstile` undefined for seconds. Keying off the
// load event alone turns any of those into a permanently blank box and a form
// whose button never enables — with nothing on screen to explain why.
//
// So: poll for readiness instead of trusting one event, wrap every render in a
// try/catch and retry, and surface a terminal failure as a button the user can
// press. Retry is bounded so a genuinely missing widget cannot spin forever.

import * as React from "react";

interface TurnstileApi {
  render: (container: HTMLElement, options: Record<string, unknown>) => string | undefined;
  remove: (widgetId: string) => void;
  reset: (widgetId: string) => void;
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const POLL_MS = 100;
const RENDER_DEADLINE_MS = 15_000;
const LOAD_DEADLINE_MS = 20_000;

// Module-level so every widget on the page shares one tag and one load, and a
// second mount cannot inject a duplicate script that re-initialises the API.
let scriptPromise: Promise<void> | null = null;

function loadTurnstileScript(): Promise<void> {
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<void>((resolve, reject) => {
    if (typeof window === "undefined") return reject(new Error("no window"));
    if (window.turnstile) return resolve();
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src^="https://challenges.cloudflare.com/turnstile/"]',
    );
    const settle = () => {
      // A present-but-never-fired tag is the stale-cache case: stop trusting
      // the event and let the readiness poll decide.
      resolve();
    };
    if (existing) {
      existing.addEventListener("load", settle, { once: true });
      existing.addEventListener("error", settle, { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.crossOrigin = "anonymous";
    script.addEventListener("load", settle, { once: true });
    script.addEventListener("error", () => reject(new Error("turnstile script blocked")), {
      once: true,
    });
    document.head.appendChild(script);
  }).catch((error) => {
    // Allow a later mount to retry rather than caching the rejection forever.
    scriptPromise = null;
    throw error;
  });
  return scriptPromise;
}

export interface UseTurnstileResult {
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** Re-arm a live widget after a token is consumed (single-use tokens). */
  reset: () => void;
  /** True when the widget gave up — render a manual retry affordance. */
  failed: boolean;
  retry: () => void;
}

export function useTurnstile(options: {
  sitekey: string | undefined;
  /** Mount only while true (dialog open, section expanded). */
  active: boolean;
  onToken: (token: string) => void;
  onExpired?: () => void;
  /** Bound into the token so the Worker can reject a solved-for-elsewhere
   *  challenge. Keep in sync with the server's expected action constants. */
  action?: string;
}): UseTurnstileResult {
  const { sitekey, active, onToken, onExpired, action } = options;
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const widgetIdRef = React.useRef("");
  const generationRef = React.useRef(0);
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    if (!active || !sitekey) return;
    // Bumped by cleanup so an in-flight retry loop cannot resurrect a widget
    // into a container that has already unmounted.
    const generation = ++generationRef.current;
    let retryTimer = 0;
    let deadline = 0;
    setFailed(false);

    const teardown = () => {
      window.clearTimeout(retryTimer);
      const widgetId = widgetIdRef.current;
      if (widgetId && window.turnstile) window.turnstile.remove(widgetId);
      widgetIdRef.current = "";
    };

    const tryRender = () => {
      if (generationRef.current !== generation) return;
      const container = containerRef.current;
      const api = window.turnstile as TurnstileApi | undefined;
      if (!container || !container.isConnected) return schedule();
      if (!api || typeof api.render !== "function") return schedule();
      if (widgetIdRef.current) return;
      try {
        container.replaceChildren();
        widgetIdRef.current =
          api.render(container, {
            sitekey,
            ...(action ? { action } : {}),
            callback: (token: string) => {
              if (generationRef.current !== generation) return;
              setFailed(false);
              onToken(token);
            },
            "expired-callback": () => onExpired?.(),
            // Without this a blocked challenge is silent: no token, no widget,
            // no explanation. Treat it as terminal so the manual retry appears.
            "error-callback": () => {
              if (generationRef.current !== generation) return;
              setFailed(true);
            },
          }) || "";
        // A render that returns no id means the API refused the container.
        if (!widgetIdRef.current) setFailed(true);
      } catch {
        // Throws when the API half-initialised — the common Apple case.
        setFailed(true);
        teardown();
        schedule();
      }
    };

    const schedule = () => {
      if (generationRef.current !== generation) return;
      if (Date.now() > deadline) {
        setFailed(true);
        return;
      }
      retryTimer = window.setTimeout(tryRender, POLL_MS);
    };

    deadline = Date.now() + RENDER_DEADLINE_MS;
    tryRender();
    if (!widgetIdRef.current) {
      loadTurnstileScript()
        .catch(() => {
          if (generationRef.current !== generation) return;
          // A blocked script is retried too: switching networks or dismissing
          // an in-app blocker usually unblocks it on the next attempt.
          deadline = Date.now() + LOAD_DEADLINE_MS;
          schedule();
        })
        .then(() => {
          if (generationRef.current !== generation) return;
          if (!widgetIdRef.current) tryRender();
        });
    }

    return () => {
      generationRef.current += 1;
      teardown();
    };
    // onToken/onExpired are intentionally omitted: both wrap setState, and
    // re-running a mount on every render would tear down a live widget
    // mid-verification.
  }, [sitekey, active, attempt, action]);

  const reset = React.useCallback(() => {
    const widgetId = widgetIdRef.current;
    if (widgetId && window.turnstile) window.turnstile.reset(widgetId);
  }, []);

  const retry = React.useCallback(() => {
    setFailed(false);
    setAttempt((n) => n + 1);
  }, []);

  return { containerRef, reset, failed, retry };
}
