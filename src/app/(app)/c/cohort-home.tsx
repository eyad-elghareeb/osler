"use client";

/** The dashboard under a scope prefix; see c/[batch]/page.tsx for why. */
import { Dashboard } from "@/components/osler/dashboard";
import { RouteReady } from "@/components/osler/route-ready";
import { useOslerSession } from "@/lib/osler/session-context";

export function CohortHome() {
  const { username } = useOslerSession();

  return (
    <>
      <RouteReady />
      <Dashboard username={username || "User"} />
    </>
  );
}
