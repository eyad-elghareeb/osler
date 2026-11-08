"use client";

import { Suspense } from "react";

import { readCloudSession } from "@/lib/osler/cloud";
import { LoadingState } from "@/components/osler/ui-primitives";
import { RouteReady } from "@/components/osler/route-ready";
import { McpAuthorizeView } from "@/components/osler/mcp-authorize";

/**
 * MCP consent page for students — the OAuth flow's web-UI authorization step
 * on the student face of the app (the worker's GET authorize redirects here).
 * Consent is student-scoped for these users; the shared component handles
 * both roles. `readCloudSession()` is a synchronous in-memory read — a null
 * session (signed out / local guest) surfaces the component's sign-in prompt.
 */
export default function McpAuthorizePage() {
  const session = readCloudSession();
  return (
    <Suspense fallback={<LoadingState />}>
      <RouteReady />
      <McpAuthorizeView
        role={session ? (session.user?.role ?? null) : null}
        userName={session?.user?.displayName || session?.user?.username || null}
      />
    </Suspense>
  );
}
