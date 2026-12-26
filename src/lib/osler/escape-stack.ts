"use client";

import * as React from "react";

/**
 * One Escape arbitration stack for hand-rolled panels.
 *
 * Before this, every panel owned a window keydown listener with its own
 * stand-down query, and co-open panels all closed on one Escape (or none
 * did, once a panel itself became aria-modal and matched its own query).
 * Now panels register a layer while open; the topmost registered layer
 * alone answers Escape, peeling one visible surface at a time.
 *
 * A foreign aria-modal dialog (Radix confirm, sheet) stacked over the
 * panels owns Escape instead: the stack stands down untouched so Radix
 * closes its own surface. Registered layers' own elements, dialogs that
 * contain the top layer, and exiting (data-state="closed") dialogs are
 * not foreign.
 */

export type EscapeHandler = (event: KeyboardEvent) => boolean | void;

interface Layer {
  handler: EscapeHandler;
  element: () => HTMLElement | null;
  priority: number;
}

const layers: Layer[] = [];
/** Elements of layers that unregistered while still animating out. */
const exitedElements = new WeakSet<HTMLElement>();
let listening = false;

const MODAL_SELECTOR =
  '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]';

/** Pure decision: is `dialog` foreign to the registered layers? */
export function isForeignModal(
  dialog: { closed: boolean; isRegistered: boolean; containsTop: boolean },
): boolean {
  return !dialog.closed && !dialog.isRegistered && !dialog.containsTop;
}

export function hasForeignAriaModal(self?: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const registered = new Set<HTMLElement>();
  for (const layer of layers) {
    const el = layer.element();
    if (el) registered.add(el);
  }
  const top = layers.length ? layers[layers.length - 1].element() : self ?? null;
  return Array.from(document.querySelectorAll<HTMLElement>(MODAL_SELECTOR)).some((d) =>
    isForeignModal({
      closed: d.getAttribute("data-state") === "closed",
      isRegistered: registered.has(d) || exitedElements.has(d) || d === self,
      containsTop: !!top && d !== top && d.contains(top),
    }),
  );
}

/** Any aria-modal dialog other than `self` is above it for keyboard
 *  purposes — registered layers included. (hasForeignAriaModal is the
 *  Escape-arbitration question; this is the "may my shortcuts run" one.) */
export function hasModalAbove(self?: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  return Array.from(document.querySelectorAll<HTMLElement>(MODAL_SELECTOR)).some(
    (d) => d !== self && d.getAttribute("data-state") !== "closed" && !(self && d.contains(self)),
  );
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat) return;
  if (!layers.length) return;
  if (hasForeignAriaModal()) return;
  // Radix Select/Dropdown/Popover are non-modal poppers: Escape belongs
  // to the open popper, not the panel under it. Same for a native select.
  const target = event.target as HTMLElement | null;
  // Only the Radix popper wrapper: a custom role=menu/listbox (the content
  // context menu) registers its own layer and focuses its first item, so
  // standing down for the role itself made its Escape dead.
  if (target?.closest?.('[data-radix-popper-content-wrapper]')) return;
  if (target?.tagName === "SELECT") return;
  // Priority first (embedded notes must peel before their host window,
  // whose effect registers after the child's), then LIFO.
  const ordered = layers
    .map((layer, index) => ({ layer, index }))
    .sort((a, b) => b.layer.priority - a.layer.priority || b.index - a.index)
    .map(({ layer }) => layer);
  for (const layer of ordered) {
    let result: boolean | void;
    try { result = layer.handler(event); }
    catch { event.preventDefault(); return; }
    if (result !== false) {
      // Consumed: preventDefault only, never stopPropagation — target
      // handlers (folder rename cancel, Radix autofocus) still see it.
      event.preventDefault();
      return;
    }
  }
}

export function registerEscapeLayer(layer: Layer): () => void {
  layers.push(layer);
  if (!listening) {
    window.addEventListener("keydown", onKeyDown, true);
    listening = true;
  }
  return () => {
    const at = layers.indexOf(layer);
    if (at >= 0) layers.splice(at, 1);
    const el = layer.element();
    if (el) exitedElements.add(el);
    if (!layers.length && listening) {
      window.removeEventListener("keydown", onKeyDown, true);
      listening = false;
    }
  };
}

/**
 * Register while `active`. The handler rides a ref updated every render,
 * so registration deps stay [active] — no unregister gap when onClose
 * identity changes (the documented quiz-settings lesson).
 */
export function useEscapeLayer(
  active: boolean,
  handler: EscapeHandler,
  elementRef?: React.RefObject<HTMLElement | null>,
  priority = 0,
) {
  const handlerRef = React.useRef(handler);
  handlerRef.current = handler;
  React.useEffect(() => {
    if (!active) return;
    return registerEscapeLayer({
      handler: (event) => handlerRef.current(event),
      element: () => elementRef?.current ?? null,
      priority,
    });
  }, [active]);
}
