"use client";

import * as React from "react";

/**
 * Marks this document as successfully mounted for the CURRENT route.
 *
 * The pre-hydration boot gate (see `src/app/layout.tsx`) can only be cleared by
 * something that proves the page the user asked for actually ran. The root
 * provider is not that proof: it lives in the shared layout bundle, so it
 * hydrates fine while the route's own chunk fails to load — hydration aborts,
 * the server-rendered markup stays, and the user gets an empty screen with no
 * explanation (the reported bug). The route page is the component whose chunk
 * carries the thing that failed, so each page renders this as its first child
 * and the gate waits for it.
 *
 * Rendered by every student route (`/` and the `(app)` group) plus `/login`.
 * It renders nothing.
 */
export function RouteReady() {
  React.useEffect(() => {
    const w = window as Window & { __OSLER_ROUTE_READY__?: boolean };
    w.__OSLER_ROUTE_READY__ = true;
    document.getElementById("osler-boot-gate")?.remove();
  }, []);
  return null;
}
