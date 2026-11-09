"use client";

/**
 * React hooks wrapping the framework-agnostic native-feature libs.
 *
 * Keep all React-specific glue here so the underlying lib files stay
 * import-safe from non-component modules.
 */

import * as React from "react";
import {
  readNetworkInfo,
  subscribeNetworkInfo,
  type NetworkInfo,
  queryMediaPermission,
  requestMediaPermission,
  type MediaPermissionKind,
  type MediaPermissionState,
  subscribeWindowControlsOverlay,
  readWindowControlsOverlayVisible,
  syncTitlebarTheme,
  setActiveTitlebarThemeVar,
} from "@/lib/osler/native";

/* ── Network Information ──────────────────────────────────────────── */

export function useNetworkInfo(): NetworkInfo {
  const [info, setInfo] = React.useState<NetworkInfo>(() => readNetworkInfo());
  React.useEffect(() => {
    setInfo(readNetworkInfo());
    const unsub = subscribeNetworkInfo(() => setInfo(readNetworkInfo()));
    return unsub;
  }, []);
  return info;
}

/* ── Media permissions (microphone / camera) ─────────────────────── */

export function useMediaPermissions(kinds: MediaPermissionKind[]): {
  states: Record<MediaPermissionKind, MediaPermissionState | null>;
  request: (kind: MediaPermissionKind) => Promise<MediaPermissionState>;
} {
  const key = kinds.join(",");
  const [states, setStates] = React.useState<Record<MediaPermissionKind, MediaPermissionState | null>>(
    () => Object.fromEntries(kinds.map((k) => [k, null])) as Record<MediaPermissionKind, MediaPermissionState | null>,
  );
  const refresh = React.useCallback(() => {
    let cancelled = false;
    key.split(",").forEach((kind) => {
      queryMediaPermission(kind as MediaPermissionKind).then((state) => {
        if (!cancelled) setStates((prev) => ({ ...prev, [kind]: state }));
      });
    });
    return () => { cancelled = true; };
  }, [key]);
  React.useEffect(() => {
    const cancel = refresh();
    return cancel;
  }, [refresh]);
  const request = React.useCallback(async (kind: MediaPermissionKind) => {
    const state = await requestMediaPermission(kind);
    setStates((prev) => ({ ...prev, [kind]: state }));
    return state;
  }, []);
  return { states, request };
}

/* ── Document visibility (used by wake-lock + viewport helpers) ──── */

export function useDocumentVisibility(): "visible" | "hidden" {
  const [state, setState] = React.useState<"visible" | "hidden">(
    typeof document !== "undefined" ? (document.visibilityState as "visible" | "hidden") : "visible"
  );
  React.useEffect(() => {
    const handler = () => setState(document.visibilityState as "visible" | "hidden");
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  }, []);
  return state;
}

/* ── Window Controls Overlay ─────────────────────────────────────── */

/**
 * Whether the OS title bar is currently fused into the app viewport
 * (WCO active). Side effect: publishes html[data-wco="on|off"] for
 * globals.css — see native/window-controls.ts. Inert on unsupported
 * browsers (always false, flag never set).
 */
export function useWindowControlsOverlay(): boolean {
  const [visible, setVisible] = React.useState(() => readWindowControlsOverlayVisible());
  React.useEffect(() => subscribeWindowControlsOverlay(setVisible), []);
  return visible;
}

/**
 * Tint the window's title-bar strip to the tone of a named CSS color
 * variable while the calling surface owns the window's top edge (e.g.
 * the quiz session's primary bar), restoring --background on teardown.
 * Only the meta theme-color is rewritten — the same attribute-only
 * mutation the theme provider performs, so no meta boundary churn.
 */
export function useTitlebarTheme(cssVar: string): void {
  React.useEffect(() => {
    setActiveTitlebarThemeVar(cssVar);
    syncTitlebarTheme(cssVar);
    return () => {
      setActiveTitlebarThemeVar(null);
      syncTitlebarTheme("--background");
    };
  }, [cssVar]);
}

