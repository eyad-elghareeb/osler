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
      {/* The shell is overflow-hidden and the phone header/tab bar float
          over content, so this view owns its scroller like every other
          view root: .osler-page reserves the floating-header top padding
          and the tab-bar bottom padding. Without it the consent card's
          title sat above the viewport and its buttons past the bottom
          edge on a phone, with nothing to scroll. The admin twin needs no
          wrapper — the admin shell's main already scrolls. */}
      <div className="osler-page osler-page--fade-top osler-page--fade-bottom flex-1 min-h-0 w-full">
        <McpAuthorizeView
          role={session ? (session.user?.role ?? null) : null}
          userName={session?.user?.displayName || session?.user?.username || null}
        />
      </div>
    </Suspense>
  );
}
