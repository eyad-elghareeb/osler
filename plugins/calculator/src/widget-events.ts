"use client";

/**
 * The calculator widget's event contract, split from widget.tsx so
 * callers that only open/toggle it (QBank, UrWorld, Notes, settings)
 * and the app shell's install gate never pull the widget, its surface
 * or the engine module into first-load JS. The widget chunk itself
 * loads only for students who installed the plugin (or hold an
 * offline install snapshot — see hasCalculatorOfflineSnapshot).
 *
 * An open/toggle that lands before the lazy widget chunk has mounted
 * is remembered for a few seconds in session storage and consumed by
 * the widget when its install read lands, so a fast tap on the QBank
 * calculator button right after page load is not lost.
 */

import { HOST_WIDGET_OPEN_EVENT } from "@plugins/_host/api";
import { readLocal, readSession, removeLocal, removeSession, writeSession } from "@/lib/osler/local";

export const CALCULATOR_PLUGIN_ID = "osler.calculator";
export const CALCULATOR_GEOMETRY_KEY = "osler-calculator-geometry-v1";
export const CALCULATOR_SNAPSHOT_KEY = "osler-calculator-install-v1";
export const CALCULATOR_RESET_POSITION_EVENT = "osler-calculator-reset-position";
export const CALCULATOR_TOGGLE_EVENT = "osler-calculator-toggle";
export const CALCULATOR_OPEN_STATE_EVENT = "osler-calculator-open-state";

const PENDING_OPEN_KEY = "osler-calculator-pending-open";
const PENDING_OPEN_MAX_AGE_MS = 15_000;

function rememberPendingOpen(): void {
  writeSession(PENDING_OPEN_KEY, String(Date.now()));
}

/** True (once) when an open/toggle arrived before the widget mounted. */
export function consumeCalculatorPendingOpen(): boolean {
  const raw = readSession(PENDING_OPEN_KEY);
  if (!raw) return false;
  removeSession(PENDING_OPEN_KEY);
  const at = Number(raw);
  return Number.isFinite(at) && Date.now() - at <= PENDING_OPEN_MAX_AGE_MS;
}

export function openCalculatorWidget(): void {
  rememberPendingOpen();
  window.dispatchEvent(new CustomEvent(HOST_WIDGET_OPEN_EVENT, { detail: "calculator" }));
}

/** QBank/Notes buttons toggle, like the built-in calculator they replace. */
export function toggleCalculatorWidget(): void {
  rememberPendingOpen();
  window.dispatchEvent(new CustomEvent(CALCULATOR_TOGGLE_EVENT));
}

export function resetCalculatorPosition(): void {
  removeLocal(CALCULATOR_GEOMETRY_KEY);
  window.dispatchEvent(new CustomEvent(CALCULATOR_RESET_POSITION_EVENT));
}

/**
 * Whether this device holds an offline install snapshot. The app
 * shell mounts the lazy widget when the plugin is effective-enabled
 * OR a snapshot exists, preserving the offline-open behaviour the
 * snapshot exists for; the widget itself still validates the
 * snapshot's account and age before opening.
 */
export function hasCalculatorOfflineSnapshot(): boolean {
  return readLocal(CALCULATOR_SNAPSHOT_KEY) !== null;
}
