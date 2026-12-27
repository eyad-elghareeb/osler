"use client";

import * as React from "react";

/**
 * Name the screen in the browser tab/history.
 *
 * The re-apply is load-bearing: on first paint Next's own metadata
 * <title> can land after the shell's effect and overwrite it with the
 * generic site title, and nothing re-runs the effect afterwards (the
 * admin shell only escaped this because its dictionary load changed
 * `t` and re-ran its effect). Setting the title again on the next
 * frame and once shortly after wins that race without observing the
 * head forever.
 */
export function useDocumentTitle(title: string) {
  React.useEffect(() => {
    document.title = title;
    const frame = requestAnimationFrame(() => {
      document.title = title;
    });
    const timer = setTimeout(() => {
      document.title = title;
    }, 300);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [title]);
}
