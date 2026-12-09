"use client";

/**
 * `useDelayedShow` — show a loading surface only after a short delay, so a
 * fast response never flashes a spinner. Shared by LoadingState (in
 * ui-primitives.tsx) and HubSkeleton (in ui-primitives/skeletons.tsx); moved
 * out verbatim when the skeletons were split so neither has to import the
 * other.
 */

import * as React from "react";

export function useDelayedShow(delayMs: number): boolean {
  const [show, setShow] = React.useState(delayMs <= 0);
  React.useEffect(() => {
    if (delayMs <= 0) {
      setShow(true);
      return;
    }
    setShow(false);
    const t = setTimeout(() => setShow(true), delayMs);
    return () => clearTimeout(t);
  }, [delayMs]);
  return show;
}
