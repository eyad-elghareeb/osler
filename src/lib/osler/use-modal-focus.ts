"use client";

import * as React from "react";
import { FOCUSABLE_SELECTOR, nextTrapIndex } from "./focus-trap";

/**
 * Keep keyboard focus inside a hand-rolled modal while it is open.
 *
 * Returns the ref to put on the dialog element. On open it moves focus to the
 * first focusable child (or the dialog itself when it has none), traps Tab and
 * Shift+Tab inside, and on close it restores focus to whatever was focused
 * before — so closing a dialog returns the user to the button that opened it
 * instead of the top of the page.
 *
 * Pair it with `aria-modal="true"` on the same element: the trap keeps the
 * keyboard in, `aria-modal` tells assistive technology the rest of the page is
 * inert.
 */
export function useModalFocus<T extends HTMLElement>(active: boolean) {
  const ref = React.useRef<T | null>(null);

  React.useEffect(() => {
    if (!active) return;
    const node = ref.current;
    if (!node) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        // A dialog that is still animating in has zero-size children; skipping
        // them keeps the first Tab from landing on an invisible button.
        (el) => !el.hasAttribute("disabled") && el.getClientRects().length > 0,
      );

    const first = focusables()[0];
    (first ?? node).focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const list = focusables();
      event.preventDefault();
      if (list.length === 0) {
        node.focus({ preventScroll: true });
        return;
      }
      const activeIndex = list.indexOf(document.activeElement as HTMLElement);
      const nextIndex = nextTrapIndex(activeIndex, list.length, event.shiftKey);
      list[nextIndex]?.focus({ preventScroll: true });
    };

    // Document-level, capture phase: a node-local listener only traps Tab
    // while focus is already inside. A backdrop click or a stacked dialog
    // restoring focus to a now-inert opener strands focus on body, and Tab
    // then walks the page behind the aria-modal surface. Intercepting at
    // the document pulls it back in from anywhere.
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      // The opener may be gone (a route change closed the dialog) or inert
      // (a lock underneath re-engaged), so guard both — restoring into an
      // inert subtree strands focus on body with no trap to catch Tab.
      if (
        previouslyFocused &&
        document.contains(previouslyFocused) &&
        !previouslyFocused.closest("[inert]")
      ) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, [active]);

  return ref;
}
