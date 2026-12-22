"use client";

/**
 * The dashboard under a scope prefix; see c/[batch]/page.tsx for why.
 * Each page renders its own <RouteReady /> — the boot gate is cleared by the
 * route page itself, not by a shared child (scripts/check-route-ready.mjs).
 */
import { Dashboard } from "@/components/osler/dashboard";
import { useOslerSession } from "@/lib/osler/session-context";

export function CohortHome() {
  const { username } = useOslerSession();

  return <Dashboard username={username || "User"} />;
}
