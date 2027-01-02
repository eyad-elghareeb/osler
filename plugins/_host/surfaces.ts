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
import { ACCOUNT_SCOPE_EVENT, getPluginsState, HOST_WIDGET_OPEN_EVENT, PLUGINS_CHANGED_EVENT, runPluginAction } from "./api";
import type {
  PluginAction, PluginDashboardCard, PluginNavigationPage, PluginQuizTheme,
  PluginSearchItem, PluginsState,
} from "./types";

export interface PluginSurfaces {
  enabled: boolean;
  /** Effective-enabled plugin ids, or null while unknown (offline/first
   *  read): default-installed surfaces fail open offline, fail closed
   *  once the server state is known. */
  enabledPluginIds: string[] | null;
  actions: PluginAction[];
  searchItems: PluginSearchItem[];
  dashboardCards: PluginDashboardCard[];
  navigationPages: PluginNavigationPage[];
  quizThemes: PluginQuizTheme[];
}

const EMPTY: PluginSurfaces = {
  enabled: false, enabledPluginIds: null, actions: [], searchItems: [], dashboardCards: [],
  navigationPages: [], quizThemes: [],
};

let cache: PluginSurfaces | null = null;
let cacheAt = 0;
let inflight: Promise<PluginSurfaces> | null = null;
/** Bumped on every invalidation so a fetch that started before it
 *  (e.g. under the previous account) can never repopulate the cache. */
let generation = 0;
const SURFACES_TTL_MS = 60_000;

function fromState(state: PluginsState): PluginSurfaces {
  if (!state.enabled) return { ...EMPTY, enabledPluginIds: [] };
  // The server action list carries only pluginId; join the install
  // record so host UI can attribute the action to its plugin and
  // re-check consented permissions / surface toggles client-side.
  const installs = new Map((state.installs ?? []).map((i) => [i.pluginId, i]));
  const actions = (state.actions ?? []).map((action) => {
    const install = action.pluginId ? installs.get(action.pluginId) : undefined;
    if (!install) return action;
    return {
      ...action,
      pluginName: install.manifest?.name,
      pluginPermissions: install.permissions,
      pluginSurfaces: install.surfaces,
      networkDomains: install.manifest?.networkDomains ?? [],
    };
  });
  return {
    enabled: true,
    enabledPluginIds: (state.installs ?? []).filter((i) => i.effectiveEnabled).map((i) => i.pluginId),
    actions,
    searchItems: state.searchItems ?? [],
    dashboardCards: state.dashboardCards ?? [],
    navigationPages: state.navigationPages ?? [],
    quizThemes: state.quizThemes ?? [],
  };
}

export function loadPluginSurfaces(): Promise<PluginSurfaces> {
  if (cache && Date.now() - cacheAt < SURFACES_TTL_MS) return Promise.resolve(cache);
  if (!inflight) {
    const gen = generation;
    inflight = getPluginsState()
      .then((state) => {
        const next = fromState(state);
        if (gen === generation) {
          cache = next;
          cacheAt = Date.now();
        }
        return next;
      })
      .catch(() => EMPTY)
      .finally(() => { if (gen === generation) inflight = null; });
  }
  return inflight;
}

export function invalidatePluginSurfaces(): void {
  generation += 1;
  cache = null;
  cacheAt = 0;
  inflight = null;
}

if (typeof window !== "undefined") {
  window.addEventListener(PLUGINS_CHANGED_EVENT, invalidatePluginSurfaces);
  // Account switch: the previous student's plugins must never render
  // (or run) under the new account, even from an in-flight fetch.
  window.addEventListener(ACCOUNT_SCOPE_EVENT, invalidatePluginSurfaces);
}

/** Surfaces for a component; empty until the first read lands. */
export function usePluginSurfaces(): PluginSurfaces {
  const [surfaces, setSurfaces] = React.useState<PluginSurfaces>(cache ?? EMPTY);
  React.useEffect(() => {
    let alive = true;
    const load = () => {
      void loadPluginSurfaces().then((next) => { if (alive) setSurfaces(next); });
    };
    const onAccountScope = () => {
      // Drop the previous account's surfaces before re-reading.
      if (alive) setSurfaces(EMPTY);
      load();
    };
    load();
    window.addEventListener(PLUGINS_CHANGED_EVENT, load);
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => {
      alive = false;
      window.removeEventListener(PLUGINS_CHANGED_EVENT, load);
      window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    };
  }, []);
  return surfaces;
}

/**
 * The live contextual action surfaces, mirroring the Worker's
 * PLUGIN_ACTION_SURFACES registry: surface key -> manifest slot, the
 * consented permission, and the student's per-surface toggle. Host
 * mounts (question/flashcard/article/notes toolbars, command palette) read
 * this one table; the server re-checks all three on dispatch.
 */
export const ACTION_SURFACES = {
  question: { slot: "question.actions", permission: "ui.questionActions", toggle: "questionActions" },
  flashcard: { slot: "flashcard.actions", permission: "ui.flashcardActions", toggle: "flashcardActions" },
  lesson: { slot: "lesson.toolbar", permission: "ui.lessonToolbar", toggle: "lessonToolbar" },
  commandPalette: { slot: "command.palette", permission: "ui.commandPalette", toggle: "commandPalette" },
  notes: { slot: "notes.actions", permission: "ui.notesActions", toggle: "notesActions" },
  video: { slot: "video.toolbar", permission: "ui.videoToolbar", toggle: "videoToolbar" },
  plan: { slot: "plan.actions", permission: "ui.planActions", toggle: "planActions" },
} as const;
export type ActionSurface = keyof typeof ACTION_SURFACES;

/**
 * Actions eligible on one contextual surface, defense-in-depth over
 * the server's advertising filter: right slot, consented permission,
 * toggle left on, and a kind the generic host menu can run (the
 * export kind keeps its dedicated host door). Fair cap:
 * round-robin per plugin, 3 total, so one plugin cannot crowd the
 * others out of a study toolbar.
 */
export function eligibleSurfaceActions(
  actions: PluginAction[], surface: ActionSurface,
): PluginAction[] {
  const def = ACTION_SURFACES[surface];
  const eligible = actions.filter((action) =>
    action.slot === def.slot && action.pluginId
    && ["page", "link", "webhook", "progress", "widget"].includes(action.kind)
    && (action.pluginPermissions?.includes(def.permission) ?? false)
    && action.pluginSurfaces?.[def.toggle] !== false);
  const byPlugin = new Map<string, PluginAction[]>();
  for (const action of eligible) {
    const list = byPlugin.get(action.pluginId!) ?? [];
    list.push(action);
    byPlugin.set(action.pluginId!, list);
  }
  const picked: PluginAction[] = [];
  for (let round = 0; picked.length < 3; round += 1) {
    let added = false;
    for (const list of byPlugin.values()) {
      if (picked.length >= 3) break;
      if (list[round]) { picked.push(list[round]); added = true; }
    }
    if (!added) break;
  }
  return picked;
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

/** Thrown when an action needs the student's explicit confirmation
 *  (destructive, progress write, or carrying a selection) and the
 *  caller neither confirmed nor supplied a confirmation callback.
 *  Callers must show who/what/where and retry with confirm: true —
 *  never derive confirm from the action's own flags. */
export class PluginActionNeedsConfirmError extends Error {
  readonly code = "plugin_action_needs_confirm";
  constructor(
    readonly pluginId: string,
    readonly actionId: string,
    readonly action?: PluginAction,
  ) {
    super("plugin-action-needs-confirm");
    this.name = "PluginActionNeedsConfirmError";
  }
}

export interface SurfaceConfirmInfo {
  pluginId: string;
  actionId: string;
  action?: PluginAction;
  selection?: string;
  /** Destination host(s) the confirmation must name: the link target's
   *  host, or the declared domains a webhook action contacts. */
  host?: string;
}

/** The host a confirmation names for this action, or undefined. */
export function surfaceActionHost(action: PluginAction | undefined): string | undefined {
  if (!action) return undefined;
  if (action.kind === "link" && action.target) {
    try { return new URL(action.target).host; } catch { return undefined; }
  }
  if ((action.kind === "webhook" || action.target === "google-translate")
    && action.networkDomains?.length) {
    return action.networkDomains.join(", ");
  }
  return undefined;
}

/**
 * Run one declarative action from a host surface. The server re-checks
 * the surface permission + toggle; page/link targets come back from the
 * server, never from the manifest copy the client happened to hold.
 * A widget result opens the host widget here (once, for every surface)
 * instead of leaving callers to toast "queued" for it.
 */
export async function runSurfaceAction(
  pluginId: string,
  actionId: string,
  options: {
    surface: "search" | "dashboard" | "contextMenu" | ActionSurface;
    selection?: string;
    packUid?: string;
    questionRef?: string;
    cardId?: string;
    articleRef?: string;
    noteId?: string;
    videoRef?: string;
    confirm?: boolean;
    confirmAction?: (info: SurfaceConfirmInfo) => Promise<boolean>;
  },
): Promise<SurfaceRunResult> {
  // Resolve the action from a fresh-enough surfaces read first: the
  // confirm decision (and the host it names) must not depend on
  // whether this surface happened to populate the cache.
  let known = cache?.actions.find((a) => a.pluginId === pluginId && a.id === actionId);
  if (!known) {
    const surfaces = await loadPluginSurfaces();
    known = surfaces.actions.find((a) => a.pluginId === pluginId && a.id === actionId);
  }
  // Link and event actions always confirm, on every surface (search
  // included): they leave Osler or contact a third party. An action
  // the host cannot attribute confirms too — never run it blind.
  const needsConfirm = !!options.selection
    || !known
    || known.destructive === true
    || known.kind === "progress"
    || known.kind === "link"
    || known.kind === "webhook";
  let confirm = options.confirm === true;
  if (needsConfirm && !confirm) {
    if (!options.confirmAction) {
      throw new PluginActionNeedsConfirmError(pluginId, actionId, known);
    }
    confirm = await options.confirmAction({
      pluginId, actionId, action: known, selection: options.selection,
      host: surfaceActionHost(known),
    });
    if (!confirm) throw new PluginActionNeedsConfirmError(pluginId, actionId, known);
  }
  const result = await runPluginAction(pluginId, actionId, {
    surface: options.surface,
    // The cap can split a surrogate pair; a lone half breaks
    // encodeURIComponent downstream (the translate widget) and
    // stores as a replacement character everywhere else.
    ...(options.selection
      ? { selection: options.selection.slice(0, 1000).replace(/([\uD800-\uDBFF][\uDC00-\uDFFF])|[\uD800-\uDFFF]/g, "$1") }
      : {}),
    ...(options.packUid ? { packUid: options.packUid } : {}),
    ...(options.questionRef ? { questionRef: options.questionRef } : {}),
    ...(options.cardId ? { cardId: options.cardId } : {}),
    ...(options.articleRef ? { articleRef: options.articleRef } : {}),
    ...(options.noteId ? { noteId: options.noteId } : {}),
    ...(options.videoRef ? { videoRef: options.videoRef } : {}),
  }, confirm);
  if (result?.kind === "widget" && typeof result.target === "string") {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(HOST_WIDGET_OPEN_EVENT, {
        detail: options.selection
          ? { target: result.target, selection: options.selection }
          : result.target,
      }));
    }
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
