"use client";

import * as React from "react";
import { useRouter, usePathname } from "next/navigation";
import { Loader2, RefreshCw } from "lucide-react";
import { OslerMark } from "@/components/osler/osler-mark";
import { Button } from "@/components/ui/button";
import { useOslerSession } from "@/lib/osler/session-context";
import { cloudEnabled } from "@/lib/osler/cloud";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "@/components/osler/i18n-provider";

/** How long the boot splash may spin before it admits it is stuck. */
const BOOT_ESCALATE_MS = 12000;

/**
 * Public paths that never require an Osler session.
 *
 * NOTE: This list must stay in sync with `isPublicPath` below. Anything not
 * listed here is treated as an app route and requires a valid session.
 *
 * In static-export mode there is no server-side middleware. Route gating is
 * enforced purely client-side by this component. The trade-off vs. the old
 * middleware is that a user can navigate directly to a protected URL and
 * briefly see the page render before the redirect fires — but the page's
 * data is gated by the Worker (no bearer token = no API access), so the
 * brief flash is just the chrome, not actual content.
 */
const PUBLIC_PATH_PREFIXES = [
  "/_next/",
  "/assets/",
  "/admin/",
  "/serwist/",
] as const;

const PUBLIC_EXACT_PATHS = new Set([
  "/sw.js",
  "/manifest.webmanifest",
  "/icon.svg",
  "/favicon.png",
  "/favicon.ico",
  "/robots.txt",
  "/site.webmanifest",
]);

function isPublicPath(pathname: string): boolean {
  // Strip trailing slash so "/login/" matches "/login".
  const p = pathname.endsWith("/") && pathname.length > 1 ? pathname.slice(0, -1) : pathname;
  if (PUBLIC_EXACT_PATHS.has(p)) return true;
  for (const prefix of PUBLIC_PATH_PREFIXES) {
    if (pathname.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Validate that a `next` redirect target is a same-origin relative path.
 * Blocks open-redirect via `?next=https://evil.com` or `?next=//evil.com`.
 * Also rejects `next=/login` to prevent infinite redirect loops.
 */
function isSafeLocalPath(input: string | null | undefined): input is string {
  if (!input || typeof input !== "string") return false;
  if (input.length === 0 || input.length > 1024) return false;
  if (!input.startsWith("/")) return false;
  if (input.startsWith("//")) return false;
  if (input.startsWith("/\\")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)) return false;
  if (input === "/login" || input.startsWith("/login?") || input.startsWith("/login/")) return false;
  return true;
}

function isLoginPath(input: string): boolean {
  if (input === "/login" || input === "/login/") return true;
  if (input.startsWith("/login?") || input.startsWith("/login/")) return true;
  return false;
}

/**
 * True when the URL carries a password-reset / email-verify bearer token.
 * Read during render (client-only file) so the /login fast path below can
 * decide without waiting for effects.
 */
function hasBearerLink(): boolean {
  try {
    if (typeof window === "undefined") return false;
    const params = new URLSearchParams(window.location.search || "");
    return params.get("reset") !== null || params.get("verify") !== null;
  } catch {
    return false;
  }
}

/**
 * Branded first-paint screen shown while the session is being restored.
 *
 * The static export has no server runtime, so the boot HTML can't know
 * whether a visitor is signed in. Rendering this splash (never app content)
 * until the session resolves means a guest goes splash → login and a
 * signed-in user goes splash → app — never content → login.
 *
 * The splash is also the surface a user is left staring at when hydration
 * ABORTS: a route chunk that fails to load (offline, evicted from cache,
 * deploy mid-load) throws before React attaches its boundaries, so the
 * error UI never paints and the server-rendered splash simply stays. That is
 * the "navigate to another page and get nothing" report. So the splash
 * escalates on its own after BOOT_ESCALATE_MS — a stuck boot tells the user
 * it is stuck and offers a reload, instead of spinning forever.
 */
function BootScreen() {
  const { t } = useI18n();
  const [stalled, setStalled] = React.useState(false);
  React.useEffect(() => {
    // No boot-flag check here on purpose: this surface is shown INSTEAD of the
    // route, so the route's ready marker can never fire while it is up. A
    // normal hydration holds it for about a second, so the timeout only
    // catches a genuinely stuck boot.
    const timer = window.setTimeout(() => setStalled(true), BOOT_ESCALATE_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className="min-h-dvh w-full flex flex-col items-center justify-center gap-4 bg-background px-6"
    >
      <OslerMark className="w-16 h-16 rounded-2xl shadow-e2" />
      <div className="text-center">
        {/* The name/tagline come from the loaded osler.config.json, which the
            client provider resolves AFTER the static prerender painted the
            config defaults — a textbook benign mismatch. Suppressing on these
            two text nodes (and only them) keeps hydration from discarding the
            prerendered tree; the discarded-tree path re-created the root's
            inline <head> scripts client-side, which is where React's dev-only
            "script tag while rendering" console error came from (#332). */}
        <div className="text-base font-semibold" suppressHydrationWarning>{t("app.name")}</div>
        <div className="text-xs text-muted-foreground mt-0.5" suppressHydrationWarning>{t("app.tagline")}</div>
      </div>
      {stalled ? (
        <div className="flex flex-col items-center gap-3 text-center">
          <p className="max-w-xs text-sm text-muted-foreground">{t("boot.stalled")}</p>
          <Button variant="outline" onClick={() => { haptic("light"); window.location.reload(); }}>
            <RefreshCw className="size-4" />
            {t("app.reload")}
          </Button>
        </div>
      ) : (
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      )}
    </div>
  );
}

/**
 * Wrap the app with this guard to enforce session-based route gating on the
 * client. Place it inside `<OslerSessionProvider>` and outside the AppShell.
 *
 * Behavior:
 *   - Public paths (`/admin/*`, `/_next/*`, …) always pass through — admin
 *     auth is enforced separately by the AdminShell.
 *   - While the session is restoring, render the branded `BootScreen` — never
 *     app content, so the static export can't flash protected UI to a guest.
 *   - On `/login`: if the user IS logged in, redirect to `next` (or `/`),
 *     keeping the boot screen up while the redirect happens. Otherwise render
 *     the login page.
 *   - On protected routes: if the user is NOT logged in, keep the boot screen
 *     up while the redirect to `/login?next=<current-path>` fires. App content
 *     only ever mounts once a session is confirmed.
 */
export function RouteGuard({ children }: { children: React.ReactNode }) {
  const { username, loading } = useOslerSession();
  const router = useRouter();
  const pathname = usePathname() || "/";
  const [isCloudEnabled, setIsCloudEnabled] = React.useState<boolean | null>(null);
  const hasSession = !!username;

  // Determine whether cloud is enabled (one-time).
  React.useEffect(() => {
    let cancelled = false;
    void cloudEnabled().then((enabled) => {
      if (!cancelled) setIsCloudEnabled(enabled);
    });
    return () => { cancelled = true; };
  }, []);

// Session-based redirects. These fire after the render below has already
  // chosen the safe surface (boot screen), so a redirect never reveals
  // protected UI to a guest.
  React.useEffect(() => {
    if (loading || isCloudEnabled === null) return;
    if (isPublicPath(pathname)) return;

    const search = window.location.search || "";
    const params = new URLSearchParams(search);
    // A password-reset link (/?reset=TOKEN) or email-verify link
    // (/?verify=TOKEN) is a bearer credential that must reach the form on
    // /login — never get dropped or buried.
    const resetToken = params.get("reset");
    const verifyToken = params.get("verify");
    const bearerToken = resetToken ?? verifyToken;

    // /login handling: redirect to `next` (or `/`) if already logged in —
    // unless a reset/verify link is pending, in which case the form must
    // render even for a signed-in user (the link is what authorizes it).
    if (isLoginPath(pathname)) {
      if (hasSession && !bearerToken) {
        const nextRaw = params.get("next") || "/";
        const safeNext = isSafeLocalPath(nextRaw) && !isLoginPath(nextRaw) ? nextRaw : "/";
        router.replace(safeNext);
      }
      return;
    }

    // A signed-in user arriving on a protected route with a reset/verify link
    // is redirected to the form, never left stranded on the dashboard.
    if (hasSession && bearerToken) {
      const loginUrl = new URL("/login", window.location.origin);
      if (resetToken) loginUrl.searchParams.set("reset", resetToken);
      if (verifyToken) loginUrl.searchParams.set("verify", verifyToken);
      loginUrl.searchParams.set("next", pathname);
      router.replace(`${loginUrl.pathname}${loginUrl.search}`);
      return;
    }

    // Protected route — require a session.
    if (!hasSession) {
      const loginUrl = new URL("/login", window.location.origin);
      if (pathname !== "/" || search !== "") {
        if (bearerToken) {
          // Surface the reset/verify token at the TOP level of the login URL.
          // Burying it inside `next` (/login?next=/?reset=TOKEN) would lose it
          // — the login screen reads these from the search string.
          if (resetToken) loginUrl.searchParams.set("reset", resetToken);
          if (verifyToken) loginUrl.searchParams.set("verify", verifyToken);
          const nextPath = `${pathname}${search.replace(/[?&](reset|verify|cloudAuthError)=[^&#]*/g, "")}`;
          loginUrl.searchParams.set("next", nextPath || "/");
        } else {
          const nextPath = `${pathname}${search}`.replace(/[?&]cloudAuthError=[^&#]*/g, "");
          loginUrl.searchParams.set("next", nextPath || "/");
        }
      }
      // A Google failure redirect (?cloudAuthError=) aimed at / lands here
      // before any session exists — hoist it to the top level so the login
      // form can display it instead of burying it inside `next`.
      const pendingAuthError = params.get("cloudAuthError");
      if (pendingAuthError === "google" || pendingAuthError === "email_claimed") {
        loginUrl.searchParams.set("cloudAuthError", pendingAuthError);
      }
      // A Google ticket fragment (#cloudAuth=) aimed at / must survive the
      // hop to /login — dropping it would burn the single-use ticket unseen
      // and strand the user on the form with no session and no error.
      const ticketHash = window.location.hash || "";
      router.replace(`${loginUrl.pathname}${loginUrl.search}${ticketHash.startsWith("#cloudAuth") ? ticketHash : ""}`);
    }
  }, [loading, isCloudEnabled, hasSession, pathname, router]);

  // Public paths (admin, assets, service worker, …) always pass through —
  // AdminShell gates its own auth.
  if (isPublicPath(pathname)) return <>{children}</>;

  // Guests on /login render immediately: the redirect effect is a no-op
  // there without a session, and a reset/verify bearer link must reach the
  // form — waiting for the cloud check first only adds a splash frame.
  // Signed-in users without a bearer link still see the splash while the
  // redirect to `next` fires.
  if (!loading && isLoginPath(pathname) && (!hasSession || hasBearerLink())) {
    return <>{children}</>;
  }

  // Session not restored yet — branded boot screen, never content.
  if (loading || isCloudEnabled === null) return <BootScreen />;

  // /login: signed-in users are redirected to `next`; guests get the login.
  if (isLoginPath(pathname)) {
    if (hasSession) return <BootScreen />;
    return <>{children}</>;
  }

  // Protected route with no session — keep the boot screen up while the
  // redirect to /login fires. Never mount app content for a guest.
  if (!hasSession) return <BootScreen />;

  return <>{children}</>;
}