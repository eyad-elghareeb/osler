"use client";

// ---------------------------------------------------------------------------
// What a paid page does about copying.
//
// The server decides, not the browser. A paid content response carries two
// headers — `x-osler-paid` and `x-osler-protect` — and this module remembers the
// most recent answer so the app can act on it. A student cannot ask for a
// different answer, because the answer is not a request parameter.
//
// What this can and cannot do is worth stating once, because it is easy to
// promise more than the platform allows:
//
//   * It CAN stop the copy, cut, print, select and context-menu paths in the
//     app. That makes casual copying a deliberate act instead of a reflex.
//   * It CANNOT stop a screenshot, a screen recording, or a camera pointed at
//     the screen. The web has no API for that: the DRM paths that black out
//     capture (FairPlay, Widevine) cover protected video and audio only, and
//     iOS Safari exposes nothing equivalent for text or a PDF. The design says
//     so plainly (docs/paid-access.md) rather than selling a lock that is not
//     there.
//
// The flags follow the last content response this tab fetched. That is the pack
// the student is looking at in every case that matters, and a later open pack
// clears them.
// ---------------------------------------------------------------------------

import * as React from "react";

export interface PaidProtection {
  copy: boolean;
  print: boolean;
  select: boolean;
  menu: boolean;
}

export interface PaidState {
  paid: boolean;
  protection: PaidProtection;
}

const OPEN: PaidState = { paid: false, protection: { copy: false, print: false, select: false, menu: false } };

let state: PaidState = OPEN;
const listeners = new Set<(next: PaidState) => void>();

function publish(next: PaidState): void {
  state = next;
  for (const listener of listeners) listener(next);
}

/** The current switches, synchronously — for event handlers that must
 *  decide before React re-renders (the app context menu checks the menu
 *  switch at open time; the document blocker below registers after that
 *  menu's own listener and cannot stop it by preventDefault alone). */
export function getPaidState(): PaidState {
  return state;
}

/** Parse the `x-osler-protect` value: a comma list of switches, or `none`. */
export function parseProtectionHeader(value: string | null): PaidProtection {
  const parts = (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  return { copy: parts.includes("copy"), print: parts.includes("print"), select: parts.includes("select"), menu: parts.includes("menu") };
}

/**
 * Record what a content response said about itself. Called from the one place
 * the app fetches content, so a paid pack turns the switches on and any open
 * pack turns them off again.
 */
export function notePaidResponse(response: Response): void {
  const paid = response.headers.get("x-osler-paid") === "1";
  if (!paid) {
    if (state.paid) publish(OPEN);
    return;
  }
  const protection = parseProtectionHeader(response.headers.get("x-osler-protect"));
  if (state.paid && state.protection.copy === protection.copy && state.protection.print === protection.print && state.protection.select === protection.select && state.protection.menu === protection.menu) return;
  publish({ paid: true, protection });
}

/**
 * Apply the switches for as long as a paid page is on screen.
 *
 * Listeners are installed on the document rather than on one component, because
 * a paid pack is read across the reader, the QBank and the library, and a
 * per-component listener would miss the surface nobody remembered.
 */
export function usePaidProtection(): PaidState {
  const [value, setValue] = React.useState<PaidState>(state);

  React.useEffect(() => {
    const listener = (next: PaidState) => setValue(next);
    listeners.add(listener);
    setValue(state);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const { paid, protection } = value;

  React.useEffect(() => {
    if (!paid) return;
    const root = document.documentElement;
    root.dataset.oslerPaid = "1";
    if (protection.select) root.dataset.oslerNoSelect = "1";

    const block = (event: Event) => {
      event.preventDefault();
    };
    const blockCopy = protection.copy ? block : null;
    const blockPrint = protection.print ? block : null;
    const blockSelect = protection.select ? block : null;
    const blockMenu = protection.menu ? block : null;

    if (blockCopy) {
      document.addEventListener("copy", blockCopy);
      document.addEventListener("cut", blockCopy);
    }
    if (blockPrint) document.addEventListener("beforeprint", blockPrint);
    if (blockSelect) document.addEventListener("selectstart", blockSelect);
    if (blockMenu) document.addEventListener("contextmenu", blockMenu);

    return () => {
      delete root.dataset.oslerPaid;
      delete root.dataset.oslerNoSelect;
      if (blockCopy) {
        document.removeEventListener("copy", blockCopy);
        document.removeEventListener("cut", blockCopy);
      }
      if (blockPrint) document.removeEventListener("beforeprint", blockPrint);
      if (blockSelect) document.removeEventListener("selectstart", blockSelect);
      if (blockMenu) document.removeEventListener("contextmenu", blockMenu);
    };
  }, [paid, protection.copy, protection.print, protection.select, protection.menu]);

  return value;
}
