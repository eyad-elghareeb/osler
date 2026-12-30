"use client";

/**
 * Host surfaces for declarative plugins: one cached read of
 * `GET /v1/plugins` shared by global search, the context menu, the
 * dashboard, navigation and the quiz-theme picker, invalidated whenever
 * an install changes. With no plugin installed (or plugins disabled by
 * the super admin) every surface is empty and the main experience is
 * byte-for-byte what it was.
 */

import * as React from "react";
import { getPluginsState, PLUGINS_CHANGED_EVENT, runPluginAction } from "./api";
import type {
  PluginAction, PluginDashboardCard, PluginNavigationPage, PluginQuizTheme,
  PluginSearchItem, PluginsState,
} from "./types";

export interface PluginSurfaces {
  enabled: boolean;
  actions: PluginAction[];
  searchItems: PluginSearchItem[];
  dashboardCards: PluginDashboardCard[];
  navigationPages: PluginNavigationPage[];
  quizThemes: PluginQuizTheme[];
}

const EMPTY: PluginSurfaces = {
  enabled: false, actions: [], searchItems: [], dashboardCards: [],
  navigationPages: [], quizThemes: [],
};

let cache: PluginSurfaces | null = null;
let inflight: Promise<PluginSurfaces> | null = null;

function fromState(state: PluginsState): PluginSurfaces {
  if (!state.enabled) return EMPTY;
  return {
    enabled: true,
    actions: state.actions ?? [],
    searchItems: state.searchItems ?? [],
    dashboardCards: state.dashboardCards ?? [],
    navigationPages: state.navigationPages ?? [],
    quizThemes: state.quizThemes ?? [],
  };
}

export function loadPluginSurfaces(): Promise<PluginSurfaces> {
  if (cache) return Promise.resolve(cache);
  if (!inflight) {
    inflight = getPluginsState()
      .then((state) => {
        cache = fromState(state);
        return cache;
      })
      .catch(() => EMPTY)
      .finally(() => { inflight = null; });
  }
  return inflight;
}

export function invalidatePluginSurfaces(): void {
  cache = null;
}

if (typeof window !== "undefined") {
  window.addEventListener(PLUGINS_CHANGED_EVENT, invalidatePluginSurfaces);
}

/** Surfaces for a component; empty until the first read lands. */
export function usePluginSurfaces(): PluginSurfaces {
  const [surfaces, setSurfaces] = React.useState<PluginSurfaces>(cache ?? EMPTY);
  React.useEffect(() => {
    let alive = true;
    const load = () => {
      void loadPluginSurfaces().then((next) => { if (alive) setSurfaces(next); });
    };
    load();
    window.addEventListener(PLUGINS_CHANGED_EVENT, load);
    return () => {
      alive = false;
      window.removeEventListener(PLUGINS_CHANGED_EVENT, load);
    };
  }, []);
  return surfaces;
}

export function localizedText(
  value: { en: string; ar: string } | undefined, lang: string,
): string {
  if (!value) return "";
  return lang === "ar" ? value.ar : value.en;
}

/** Open a plugin's declarative page (host-rendered route). */
export function pluginPageHref(pluginId: string, pageId: string): string {
  return `/plugins/?plugin=${encodeURIComponent(pluginId)}&page=${encodeURIComponent(pageId)}`;
}

export type SurfaceRunResult =
  | { kind: "widget"; target: string }
  | { kind: "page"; href: string; pluginId: string; pageId: string }
  | { kind: "link"; href: string }
  | { kind: "webhook"; queued: number }
  | { kind: "progress"; written: number };

/**
 * Run one declarative action from a host surface. The server re-checks
 * the surface permission + toggle; page/link targets come back from the
 * server, never from the manifest copy the client happened to hold.
 */
export async function runSurfaceAction(
  pluginId: string,
  actionId: string,
  options: {
    surface: "search" | "dashboard" | "contextMenu";
    selection?: string;
    packUid?: string;
    questionRef?: string;
    confirm?: boolean;
  },
): Promise<SurfaceRunResult> {
  const result = await runPluginAction(pluginId, actionId, {
    surface: options.surface,
    ...(options.selection ? { selection: options.selection.slice(0, 1000) } : {}),
    ...(options.packUid ? { packUid: options.packUid } : {}),
    ...(options.questionRef ? { questionRef: options.questionRef } : {}),
  }, options.confirm === true);
  if (result?.kind === "widget" && typeof result.target === "string") {
    return { kind: "widget", target: result.target };
  }
  if (result?.kind === "page" && typeof result.target === "string") {
    return { kind: "page", href: pluginPageHref(pluginId, result.target), pluginId, pageId: result.target };
  }
  if (result?.kind === "link" && typeof result.target === "string") {
    return { kind: "link", href: result.target };
  }
  if (result?.kind === "progress") {
    return { kind: "progress", written: Number(result.written) || 0 };
  }
  return { kind: "webhook", queued: Number(result?.queued) || 0 };
}
