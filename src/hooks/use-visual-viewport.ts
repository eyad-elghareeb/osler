"use client";

import * as React from "react";

/**
 * Publish the iOS virtual-keyboard height as a CSS variable.
 *
 * iOS Safari (before `interactive-widget=resizes-content`) does not shrink
 * `dvh` when the keyboard opens, so bottom-pinned composers end up behind it.
 * `visualViewport` is the only signal that reflects the real visible area.
 * The variable is 0 on desktop and when the keyboard is closed.
 */
export function useVisualViewportHeight(): void {
  React.useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const height = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      document.documentElement.style.setProperty("--osler-keyboard-height", `${height}px`);
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      document.documentElement.style.removeProperty("--osler-keyboard-height");
    };
  }, []);
}
