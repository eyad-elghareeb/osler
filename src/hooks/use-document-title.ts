"use client";

import * as React from "react";

/**
 * Name the screen in the browser tab/history.
 *
 * The observer is load-bearing: on first paint Next's own metadata
 * <title> can land after the shell's effect and overwrite it with the
 * generic site title, and nothing re-runs the effect afterwards (the
 * admin shell only escaped this because its dictionary load changed
 * `t` and re-ran its effect). Re-applying on a timer only wins when
 * the metadata lands inside that window — under CI load it landed
 * after 300ms and /plan, /notes and /settings each took a turn
 * staying generic for the full 30s the flow waited. Watching the
 * head instead wins whenever the overwrite happens: any change that
 * leaves a different title is put back, and the guard makes our own
 * write a no-op rather than a loop. The observer lives exactly as
 * long as the shell that names the screen.
 */
export function useDocumentTitle(title: string) {
  React.useEffect(() => {
    const apply = () => {
      if (document.title !== title) document.title = title;
    };
    apply();
    if (typeof MutationObserver === "undefined" || !document.head) return;
    const observer = new MutationObserver(apply);
    observer.observe(document.head, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    return () => observer.disconnect();
  }, [title]);
}
