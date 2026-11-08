"use client";

import { Suspense } from "react";
import { useAdminIdentity } from "@/components/osler/admin/admin-context";
import { LoadingState } from "@/components/osler/ui-primitives";
import { RouteReady } from "@/components/osler/route-ready";
import { McpAuthorizeView } from "@/components/osler/mcp-authorize";

/**
 * MCP consent page for staff — the component itself is shared with the
 * student face at /mcp-authorize (McpAuthorizeView). This wrapper just feeds
 * it the admin session's identity: the AdminProvider guarantees an identity
 * here, and React's suspense fallback covers the search-params read.
 */
export default function McpAuthorizePage() {
  const identity = useAdminIdentity();
  return (
    <Suspense fallback={<LoadingState />}>
      <RouteReady />
      <McpAuthorizeView
        role={identity.user.role}
        userName={identity.user.displayName || identity.user.username}
      />
    </Suspense>
  );
}
