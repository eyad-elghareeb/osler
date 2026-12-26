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
/** Active traps, registration order. Only the topmost acts: a Radix dialog
 *  stacked over a pause lock (back-press exit confirm) has its own focus
 *  scope, and the lock's document-capture trap yanking Tab back made Tab
 *  completely inert inside the dialog. */
const trapStack: HTMLElement[] = [];

export function useModalFocus<T extends HTMLElement>(
  active: boolean,
  options?: { initialFocus?: "first" | "container"; restoreFocus?: boolean },
) {
  const ref = React.useRef<T | null>(null);
  const optionsRef = React.useRef(options);
  optionsRef.current = options;
  // Where focus should return if this component unmounts while the surface
  // is still open (route change): the trap cleanup below cannot tell that
  // apart from a modality flip, and consumers pass restoreFocus: !open, so
  // the last render before unmount says false. Kept until a normal restore
  // actually happens.
  const pendingRestoreRef = React.useRef<{ node: HTMLElement; target: HTMLElement } | null>(null);

  React.useEffect(() => () => {
    const pending = pendingRestoreRef.current;
    if (!pending) return;
    pendingRestoreRef.current = null;
    // Only when focus is still inside the dying surface; if the user has
    // already moved on, restoring would yank it back.
    if (
      pending.node.contains(document.activeElement) &&
      document.contains(pending.target) &&
      !pending.target.closest("[inert]")
    ) {
      pending.target.focus({ preventScroll: true });
    }
  }, []);

  React.useEffect(() => {
    if (!active) return;
    const node = ref.current;
    if (!node) return;

    const focusedBefore = document.activeElement as HTMLElement | null;
    // Focus already inside (breakpoint crossing turned a dock into a modal
    // while it was open) is not an opener: restoring to it after close
    // would focus a hidden element inside the closed surface.
    const previouslyFocused = focusedBefore && !node.contains(focusedBefore) ? focusedBefore : null;
    if (previouslyFocused) pendingRestoreRef.current = { node, target: previouslyFocused };
    const focusables = () =>
      Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        // A dialog that is still animating in has zero-size children; skipping
        // them keeps the first Tab from landing on an invisible button.
        (el) => !el.hasAttribute("disabled") && el.getClientRects().length > 0,
      );

    // Container focus for panels: first-focusable is the close button (SR
    // announces "Close" instead of the dialog name) or a search field
    // (opens the phone keyboard). Never steal focus already inside —
    // breakpoint crossing while open must not yank it.
    if (!node.contains(document.activeElement)) {
      if (optionsRef.current?.initialFocus === "container") node.focus({ preventScroll: true });
      else (focusables()[0] ?? node).focus({ preventScroll: true });
    }

    trapStack.push(node);
    // Dialogs already open when this trap activates are UNDER it (or
    // unrelated): only modals that appear later are stacked above.
    const preExisting = new Set(document.querySelectorAll(
      '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
    ));
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      // Only the topmost trap acts, and never against a different
      // aria-modal dialog that currently holds focus (Radix stacked above).
      if (trapStack[trapStack.length - 1] !== node) return;
      // A different aria-modal dialog stacked above (DOM-following portal)
      // owns Tab even when focus fell to body inside it. Radix wrappers
      // carry aria-modal="true" (Radix itself does not set it).
      const stacked = Array.from(document.querySelectorAll<HTMLElement>(
        '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
      )).some((d) => d !== node && !preExisting.has(d) && d.getAttribute("data-state") !== "closed" && !node.contains(d) &&
        (node.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
      if (stacked) return;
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
      const at = trapStack.indexOf(node);
      if (at >= 0) trapStack.splice(at, 1);
      document.removeEventListener("keydown", onKeyDown, true);
      // The opener may be gone (a route change closed the dialog) or inert
      // (a lock underneath re-engaged), so guard both — restoring into an
      // inert subtree strands focus on body with no trap to catch Tab.
      if (optionsRef.current?.restoreFocus !== false) {
        // A normal close consumes the pending restore whether or not the
        // focus actually landed: keeping it would let a later unmount
        // yank focus to an opener from a previous open.
        pendingRestoreRef.current = null;
        if (
          previouslyFocused &&
          document.contains(previouslyFocused) &&
          !previouslyFocused.closest("[inert]")
        ) {
          previouslyFocused.focus({ preventScroll: true });
        }
      }
    };
  }, [active]);

  return ref;
}
