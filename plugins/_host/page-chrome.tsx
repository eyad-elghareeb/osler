"use client";

/**
 * Universal chrome for host-rendered plugin pages that are a device
 * body fitted to the screen (the calculators): the immersive phone
 * treatment and the floating pill buttons in the margin. Plugin pages
 * own their shape; this is only the shared connection to the shell.
 */

import * as React from "react";
import { setImmersiveMode } from "@/components/osler/immersive-mode";

/**
 * Phone form factors (portrait phones and short landscape windows) get
 * the immersive treatment: the floating two-row header and the tab
 * capsule hide, so the body can take the whole screen between the safe
 * areas. Wider/taller windows keep the desktop header in flow.
 */
const IMMERSIVE_QUERY = "(max-width: 767.98px), (max-height: 499.98px)";

export function useImmersivePluginPage(): boolean {
  const [immersive, setImmersive] = React.useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia(IMMERSIVE_QUERY).matches,
  );
  React.useEffect(() => {
    const mql = window.matchMedia(IMMERSIVE_QUERY);
    // The query's own matches, never a fresh innerWidth read (the
    // useIsMobile rule: iOS can deliver the change before innerWidth
    // settles, and nothing would correct a stale answer).
    const onChange = () => setImmersive(mql.matches);
    mql.addEventListener("change", onChange);
    setImmersive(mql.matches);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  React.useEffect(() => {
    if (!immersive) return;
    setImmersiveMode(true);
    return () => setImmersiveMode(false);
  }, [immersive]);
  return immersive;
}

export const PLUGIN_PAGE_PILL_BUTTON =
  "osler-touch-halo flex size-9 items-center justify-center rounded-full border border-border bg-popover/90 text-popover-foreground shadow-e2 backdrop-blur-md transition-colors hover:bg-popover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60";
