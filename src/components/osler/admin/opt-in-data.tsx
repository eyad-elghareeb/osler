"use client";

import { readSession, writeSession } from "@/lib/osler/local";
import * as React from "react";
import { Loader2 } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useAdminSettings } from "@/components/osler/admin/admin-settings-context";
import { useAdminIdentityOptional } from "@/components/osler/admin/admin-context";
import { shouldAutoPrime } from "@/components/osler/admin/opt-in-policy";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";

/**
 * OptInBlock — the "click to load" prompt used by every deferred admin
 * section. On a free instance admin pages fetch nothing on open; each
 * section renders one of these until an admin asks for its data, at which
 * point the section's own (unchanged) fetch + skeleton/error states take
 * over. On a paid instance (`worker.paidPlan`, projected staff-only onto
 * the admin identity) the gates open on arrival instead — see
 * opt-in-policy.ts for the full decision, including the explicit-off
 * override. A failed first load comes back as a retry prompt instead of
 * an empty list, because an empty table would claim a falsehood.
 */
export interface OptInBlockProps {
  icon: LucideIcon;
  /** What will load — usually the page's own title. */
  title: string;
  /** Optional per-surface line; defaults to the generic on-demand hint. */
  description?: string;
  busy?: boolean;
  failed?: boolean;
  onAction: () => void;
}

/* ── Session-scoped auto-load routes ──────────────────────────────────── */

const SESSION_ROUTES_KEY = "osler-admin-autoload-routes-v1";

/** The admin route auto-loads for the rest of this browser session. */
function currentRouteKey(): string {
  return typeof window === "undefined" ? "" : window.location.pathname;
}

function readSessionRoutes(): Set<string> {
  const raw = readSession(SESSION_ROUTES_KEY);
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((r): r is string => typeof r === "string") : []);
  } catch {
    return new Set();
  }
}

/** Record the current admin route as clicked: every deferred section on it
 *  auto-opens until the browser tab is closed. sessionStorage, so relaunching
 *  the browser returns to per-page confirmation — the persisted always-on
 *  choice stays with the Admin → Settings → Behavior toggle only. */
export function markSessionAutoLoad(): void {
  if (typeof window === "undefined") return;
  const routes = readSessionRoutes();
  routes.add(currentRouteKey());
  writeSession(SESSION_ROUTES_KEY, JSON.stringify([...routes]));
}

export function OptInBlock({ icon: Icon, title, description, busy = false, failed = false, onAction }: OptInBlockProps) {
  const { t } = useI18n();
  // Compact inline gate, not a full empty-state poster: on a free instance
  // several deferred sections stack on one page (analytics has five), and
  // py-16 posters pushed the actual work below the fold. One row — what
  // will load, why it is deferred, the button — keeps every section's
  // cost decision visible without eating the viewport.
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-border bg-card px-3.5 py-2.5">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1 basis-48">
        <div className="truncate text-sm font-medium">{title}</div>
        <div className="line-clamp-2 text-xs text-muted-foreground" title={failed ? t("admin.onDemand.failed") : description ?? t("admin.onDemand.hint")}>
          {failed ? t("admin.onDemand.failed") : description ?? t("admin.onDemand.hint")}
        </div>
      </div>
        <Button
          variant="outline"
          size="sm"
          className="min-h-11 shrink-0 sm:min-h-9"
          disabled={busy}
          onClick={() => {
            if (busy) return;
            haptic("light");
            // The click opens this route now and remembers it for the
            // browser session only — it never writes the persisted
            // auto-load preference (that is the explicit toggle in
            // Admin → Settings → Behavior).
            markSessionAutoLoad();
            onAction();
          }}
        >
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {failed ? t("admin.onDemand.retry") : t("admin.onDemand.load")}
        </Button>
    </div>
  );
}

/**
 * Auto-open hook for deferred gates. Each gated surface calls
 * `useAutoPrime(() => setPrimed(true))` right before its gate render; the
 * gate opens on arrival when the admin turned auto-load on in Admin →
 * Settings → Behavior (persisted), when they already clicked a "Load
 * data" prompt on this route earlier in the current browser session, or —
 * with no persisted choice made — when the instance is on a paid
 * Cloudflare plan. An explicit persisted "off" keeps the click-to-load
 * bar on any plan; a free instance with no choice keeps it too. The
 * decision itself is `shouldAutoPrime` in opt-in-policy.ts.
 *
 * The effect re-fires on re-renders (the inline `prime` callback gets a
 * fresh identity each render), and the provider boots at the built-in
 * default before hydrating, so a persisted "on" is caught as exactly one
 * off→on flip. That re-fire is only safe if no caller has yet primed, so a
 * ref guards the call: prime() runs at most once per mount. A caller whose
 * prime is non-idempotent (Content Studio re-arms its loading flag there)
 * would otherwise be re-armed by every render of its own — validation
 * badges streaming in was enough to flip the loading state back on after
 * the load had cleared it, pinning the tab's loading overlay for good.
 */
export function useAutoPrime(prime: () => void) {
  const { settings, hydrated } = useAdminSettings();
  const identity = useAdminIdentityOptional();
  const paidPlan = identity?.instance?.paidPlan;
  const firedRef = React.useRef(false);
  React.useEffect(() => {
    if (firedRef.current) return;
    if (
      shouldAutoPrime({
        autoLoadSections: settings.autoLoadSections,
        sessionRoute: readSessionRoutes().has(currentRouteKey()),
        paidPlan,
        settingsHydrated: hydrated,
      })
    ) {
      firedRef.current = true;
      prime();
    }
  }, [settings.autoLoadSections, hydrated, paidPlan, prime]);
}
