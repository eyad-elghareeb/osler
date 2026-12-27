"use client";

import * as React from "react";

/**
 * Name the screen in the browser tab/history.
 *
 * The guard is load-bearing: on first paint Next's own metadata
 * <title> can land after the shell's effect and overwrite it with the
 * generic site title, and nothing re-runs the effect afterwards (the
 * admin shell only escaped this because its dictionary load changed
 * `t` and re-ran its effect). Re-applying on the next frame and once
 * at 300ms (the first version of this hook) still lost whenever the
 * metadata landed later than that — under CI load it routinely did,
 * leaving /plan and /notes titled with the generic site title for
 * good. So watch the head instead: any later overwrite that is not
 * this screen's title is put back, for as long as the shell that
 * named the screen is mounted. Setting the title re-triggers the
 * observer once, sees it already matches, and stops.
 */
export function useDocumentTitle(title: string) {
  React.useEffect(() => {
    document.title = title;
    const guard = new MutationObserver(() => {
      if (document.title !== title) document.title = title;
    });
    guard.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => guard.disconnect();
  }, [title]);
}
