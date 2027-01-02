"use client";

/**
 * The graphing widget's event contract, split from widget.tsx so
 * callers that only open it and the app shell's install gate never
 * pull the widget or its surface into first-load JS. The widget
 * chunk loads only for students who installed the plugin (or hold
 * an offline install snapshot).
 *
 * An open that lands before the lazy widget chunk has mounted is
 * remembered for a few seconds in session storage and consumed by
 * the widget when its install read lands.
 */

import { HOST_WIDGET_OPEN_EVENT } from "@plugins/_host/api";
import { readLocal, readSession, removeLocal, removeSession, writeSession } from "@/lib/osler/local";

export const UPSILON_GEOMETRY_KEY = "osler-upsilon-geometry-v1";
export const UPSILON_SNAPSHOT_KEY = "osler-upsilon-install-v1";
export const UPSILON_RESET_POSITION_EVENT = "osler-upsilon-reset-position";

const PENDING_OPEN_KEY = "osler-upsilon-pending-open";
const PENDING_OPEN_MAX_AGE_MS = 15_000;

/** True (once) when an open arrived before the widget mounted. */
export function consumeUpsilonPendingOpen(): boolean {
  const raw = readSession(PENDING_OPEN_KEY);
  if (!raw) return false;
  removeSession(PENDING_OPEN_KEY);
  const at = Number(raw);
  return Number.isFinite(at) && Date.now() - at <= PENDING_OPEN_MAX_AGE_MS;
}

export function openUpsilonWidget(): void {
  writeSession(PENDING_OPEN_KEY, String(Date.now()));
  window.dispatchEvent(new CustomEvent(HOST_WIDGET_OPEN_EVENT, { detail: "upsilon" }));
}

export function resetUpsilonPosition(): void {
  removeLocal(UPSILON_GEOMETRY_KEY);
  window.dispatchEvent(new CustomEvent(UPSILON_RESET_POSITION_EVENT));
}

/**
 * Whether this device holds an offline install snapshot. The app
 * shell mounts the lazy widget when the plugin is effective-enabled
 * OR a snapshot exists; the widget still validates the snapshot's
 * account and age before opening.
 */
export function hasUpsilonOfflineSnapshot(): boolean {
  return readLocal(UPSILON_SNAPSHOT_KEY) !== null;
}
