"use client";

import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { LoginScreen } from "@/components/osler/login-screen";
import { OnboardingWizard, isOnboardingComplete } from "@/components/osler/onboarding/onboarding-wizard";
import { useOslerSession } from "@/lib/osler/session-context";
import { startBackgroundPrecaching } from "@/lib/osler/precache";
import { RouteReady } from "@/components/osler/route-ready";
import { FIRST_PAINT_CARD_ID } from "@/lib/osler/first-paint-card-id";

/**
 * Validate that a `next` redirect target is a same-origin relative path.
 * Blocks open-redirect via `?next=https://evil.com` or `?next=//evil.com`.
 * Also rejects `next=/login` to prevent infinite redirect loops.
 * Must match the RouteGuard's `isSafeLocalPath` exactly.
 */
function isSafeLocalPath(input: string | null | undefined): input is string {
  if (!input || typeof input !== "string") return false;
  if (input.length === 0 || input.length > 1024) return false;
  if (!input.startsWith("/")) return false;
  if (input.startsWith("//")) return false;
  if (input.startsWith("/\\")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)) return false;
  // Reject next=/login (or /login?...) to prevent redirect loops.
  if (input === "/login" || input.startsWith("/login?") || input.startsWith("/login/")) return false;
  return true;
}

function LoginContent() {
  // The pre-hydration first-run card (src/lib/osler/first-paint-card.ts) covers
  // this screen until the app can paint it. A layout effect removes it before the
  // first paint after hydration, so the real surface replaces it with no frame
  // where both are on screen. It is fixed-position, so removing it cannot move
  // anything.
  const useIsoLayoutEffect = typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;
  useIsoLayoutEffect(() => {
    document.getElementById(FIRST_PAINT_CARD_ID)?.remove();
  }, []);

  const router = useRouter();
  const searchParams = useSearchParams();
  const { login, username, loading, pendingConflict, conflictCheckPending, conflictResolving } = useOslerSession();

  React.useEffect(() => {
    void startBackgroundPrecaching();
  }, []);

  // Read & validate `next` once. The RouteGuard already validates this when
  // redirecting logged-in users away from /login, but we re-validate here so
  // a crafted link can't navigate the user off-site after a manual login.
  const nextRaw = searchParams.get("next") || "/";
  const next = isSafeLocalPath(nextRaw) ? nextRaw : "/";

  // Redirect to `next` when the session is established. The `login()`
  // function in session-context updates the React state synchronously
  // (no cookie roundtrip — the static export has no server), so by the
  // time this effect fires the RouteGuard already sees the session.
  //
  // Hold the redirect while:
  //  - an account-switch / guest-upgrade conflict is being resolved, so
  //    the dialog (mounted at the root layout) stays visible above the
  //    login page instead of being lost to the navigation.
  //  - the conflict check itself is still in flight, so a guest-upgrade
  //    prompt doesn't get skipped because the redirect fires first.
  //  - a resolution network call is in progress (push/pull/merge), so the
  //    device isn't left in a half-applied state when the redirect fires.
  React.useEffect(() => {
    if (loading) return;
    if (!username) return;
    if (pendingConflict) return;
    if (conflictCheckPending) return;
    if (conflictResolving) return;
    router.replace(next);
  }, [username, loading, router, next, pendingConflict, conflictCheckPending, conflictResolving]);

  const handleLogin = React.useCallback(
    (name: string) => {
      // Just call login — it sets the session in React state, which
      // triggers the effect above to navigate. No router.push here
      // to avoid racing the state update.
      login(name);
    },
    [login]
  );

  const cloudAuthError = searchParams.get("cloudAuthError");

  // First-run onboarding: device-level flag in localStorage (see
  // onboarding-wizard.tsx), so logging out and back in never retriggers it.
  // Bypassed when the visit carries a bearer credential (password reset,
  // email verify, Google auth ticket) — those must reach the form directly.
  const [showOnboarding, setShowOnboarding] = React.useState(() => {
    if (typeof window === "undefined") return false;
    const params = new URLSearchParams(window.location.search);
    if (params.get("reset") || params.get("verify")) return false;
    if (params.get("cloudAuthError")) return false;
    if (window.location.hash.startsWith("#cloudAuth")) return false;
    return !isOnboardingComplete();
  });

  return (
    <>
      <RouteReady />
      {showOnboarding ? (
        <OnboardingWizard onComplete={() => setShowOnboarding(false)} />
      ) : (
        <LoginScreen
          onLogin={handleLogin}
          cloudAuthError={
            cloudAuthError === "google" || cloudAuthError === "email_claimed" || cloudAuthError === "invite"
              ? cloudAuthError
              : undefined
          }
        />
      )}
    </>
  );
}

export default function LoginPage() {
  return (
    <React.Suspense fallback={null}>
      <LoginContent />
    </React.Suspense>
  );
}
