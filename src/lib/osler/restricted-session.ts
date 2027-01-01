"use client";

import * as React from "react";

/**
 * Global signal for a running restricted attempt (a timed session or
 * an official exam, not review and not completed — the same shape
 * `sessionIsExamMode` names). The QBank studio publishes it; surfaces
 * mounted outside the runner (the content context menu, floating
 * host widgets) read it so a tool the runner bans in-session cannot
 * be opened around it, and one opened before the attempt started
 * closes when the attempt does. The scientific calculator is the
 * deliberate exception at its call sites: it stays available in
 * exams, like the built-in calculator.
 */
let restricted = false;
const listeners = new Set<() => void>();

export function setRestrictedSession(value: boolean): void {
  if (restricted === value) return;
  restricted = value;
  listeners.forEach((listener) => listener());
}

export function isRestrictedSession(): boolean {
  return restricted;
}

export function useRestrictedSession(): boolean {
  return React.useSyncExternalStore(
    (callback) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    () => restricted,
    () => false,
  );
}
