"use client";

import { useEscapeLayer } from "@/lib/osler/escape-stack";
import { isStaffRole } from "@/lib/osler/roles";
import * as React from "react";
import dynamic from "next/dynamic";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { m as Motion } from "framer-motion";
import {
  House,
  ListChecks,
  Sun,
  Moon,
  LogOut,
  User as UserIcon,
  Bell,
  ChevronDown,
  Search,
  Settings as SettingsIcon,
  GraduationCap,
  Blocks,
  Cloud,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { OslerMark } from "@/components/osler/osler-mark";
import { applyExperimentFromUrl } from "@/lib/osler/experimental";
import { usePaidProtection } from "@/lib/osler/paid-protection";

import { fetchAdminPanelAccess, getSyncStatus, readCloudSession, syncGeminiKeyFromCloud, type CloudSession, type CloudSyncStatus } from "@/lib/osler/cloud";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Sheet,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { useOslerTheme } from "./theme-provider";
import { useI18n } from "./i18n-provider";
import { MobileTabBar } from "./mobile-tab-bar";
import { CohortMenuSection } from "./cohort-switcher";
import { useImmersiveMode } from "./immersive-mode";
import { isRestrictedSession, useRestrictedSession } from "@/lib/osler/restricted-session";
import { useHideOnScroll } from "@/hooks/use-hide-on-scroll";
import { useScrollMemory } from "@/hooks/use-scroll-memory";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { PwaInstallButton } from "./pwa-install-button";
import { LightboxProvider } from "./lightbox-provider";
import { ContentContextMenu } from "./content-context-menu";
import { PomodoroWidget } from "@plugins/pomodoro/src/widget";
import { CalculatorWidget } from "@plugins/calculator/src/widget";
import { UpsilonWidget } from "@plugins/upsilon/src/widget";
import { localizedText, usePluginSurfaces } from "@plugins/_host/surfaces";
import { GoogleTranslatePanel, SpotlightBar } from "@plugins/_host/lazy-surfaces";
import { ShortcutCheatsheet } from "@/components/osler/shortcut-cheatsheet";
import { SwipeableSheetContent } from "./ui-primitives";
import type { SearchResult } from "@/lib/osler/search";
import { VIEW_PLACEHOLDER_KEY } from "@/lib/osler/search/placeholder-keys";
import type { StringKey } from "@/lib/osler/i18n";
import { clearShortcutSequence, isTextInput } from "@/lib/osler/shortcuts";
import { useShortcutListener, usePendingShortcutSequence } from "@/hooks/use-shortcuts";
import { useWindowControlsOverlay } from "@/hooks/use-native";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { toast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";
import { APP_UPDATE_EVENT } from "./serwist-provider";
import { MOTION_TRANSITION, MOTION_SPRING } from "@/lib/osler/motion";
import {
  haptic,
  initViewTransitionFlags,
  wantsFallbackTransition,
  type ViewTransitionDirection,
} from "@/lib/osler/native";

export type OslerView =
  | "dashboard"
  | "plan"
  | "learn"
  | "library"
  | "pdfs"
  | "qbank"
  | "flashcards"
  | "osce"
  | "videos"
  | "study-tracker"
  | "notes"
  | "profile"
  | "plugin-page"
  | "settings";

/**
 * Views that live under the "Learn" hub. The Learn tab in both the desktop
 * nav and the mobile bottom bar stays highlighted while the user is inside
 * any of these sub-views.
 */
export const LEARN_SUBVIEWS: ReadonlySet<OslerView> = new Set([
  "learn",
  "library",
  "pdfs",
  "flashcards",
  "osce",
  "videos",
  "study-tracker",
  "notes",
]);

/**
 * The document title per view. Only the six SEO sections carry static
 * metadata (section-metadata.ts); every other route shipped the generic
 * site title, so browser tabs, history and the screen reader's page
 * announcement could not tell Plan from Profile from Settings. The shell
 * names the screen in the student's own language instead.
 */
const VIEW_TITLE_KEY: Record<OslerView, StringKey> = {
  dashboard: "nav.dashboard",
  plan: "plan.title",
  learn: "learn.title",
  library: "nav.library",
  pdfs: "pdfs.title",
  qbank: "nav.qbank",
  flashcards: "nav.flashcards",
  osce: "nav.osce",
  videos: "nav.videos",
  "study-tracker": "studyTracker.title",
  notes: "qbank.notes.title",
  profile: "nav.profile",
  "plugin-page": "nav.plugins",
  settings: "nav.settings",
};

function viewIndex(v: OslerView): number {
  const i = VIEW_ORDER.indexOf(v);
  return i === -1 ? 99 : i;
}

/**
 * Decide the slide direction for a view transition. We compare the
 * "distance" between the two views in the canonical VIEW_ORDER list. A
 * jump of more than one step (e.g. dashboard → settings) still uses
 * "forward" because the user is moving deeper into the app. The only
 * "backward" case is when the new view has a strictly smaller index
 * AND the gap is at most 2 (so profile → dashboard reads as "back home"
 * but settings → dashboard also reads as "back home").
 */
function directionFor(from: OslerView, to: OslerView): ViewTransitionDirection {
  if (from === to) return "none";
  const fromIdx = viewIndex(from);
  const toIdx = viewIndex(to);
  if (toIdx < fromIdx) return "backward";
  return "forward";
}

import { useOslerSession } from "@/lib/osler/session-context";
import { useNotifications } from "@/hooks/use-notifications";
import { routeFor, useCurrentView, useOslerRouter, VIEW_ORDER } from "@/lib/osler/navigation";
import { useViewAvailable } from "./engine-gate";
import { linkToRoute } from "@/lib/osler/deep-link";
import { startContentVersionSync } from "@/lib/osler/content-version";
import { AutoResumeSessionDialog, warmLazySurfaces, withChunkBoundary } from "./lazy-tools";
import { AchievementToasts } from "./achievement-toasts";
import { ContentChangeDialog } from "./content-change-dialog";
import { CONTENT_EDIT_ALERT_EVENT } from "@/lib/osler/notifications";
import { OPEN_CONTENT_CHANGES_EVENT } from "@/lib/osler/content-edits";
import { isConstrainedDevice, isDataSaverConnection } from "@/lib/osler/performance";

const GlobalSearchPanel = withChunkBoundary(dynamic(
  () => resilientImport(() => import("./global-search-panel").then((module) => ({ default: module.GlobalSearchPanel }))),
  { ssr: false, loading: () => null },
));

const NotificationsPanel = withChunkBoundary(dynamic(
  () => resilientImport(() => import("./notifications-panel").then((module) => ({ default: module.NotificationsPanel }))),
  { ssr: false, loading: () => null },
));

interface AppShellProps {
  children: React.ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  const { theme, isDark, toggleTheme } = useOslerTheme();
  const { t, rtl, lang } = useI18n();
  const pluginSurfaces = usePluginSurfaces();
  const isMobile = useIsMobile();
  const immersive = useImmersiveMode();
  const { username, cloudSession: sessionContextCloudSession, logout } = useOslerSession();
  const view = useCurrentView();
  const { navigate, prefetch, prefetchAll } = useOslerRouter();
  // Name the screen in the tab/history (see VIEW_TITLE_KEY). `t` changes
  // identity when the language or its dictionary lands, so the title
  // follows a language switch without a reload.
  useDocumentTitle(`${t(VIEW_TITLE_KEY[view])} · ${t("app.name")}`);
  // Window Controls Overlay: publishes the data-wco flag on <html> so the
  // WCO-capable top bars can absorb the OS title area (see globals.css).
  useWindowControlsOverlay();
  // A paid pack carries its own copy policy on the response; this applies it for
  // as long as that pack is on screen. It stops copy, print, selection and the
  // context menu. It does not stop a screenshot, and nothing here claims to.
  usePaidProtection();
  // Keep each route's scroll position across tab switches and back/forward.
  useScrollMemory();

  // The experiment link: `?exp=annotations` turns the feature on for this
  // device and reloads, `?exp=` turns it off. A visit without the parameter
  // does nothing at all, so the flag stays exactly as it was.
  React.useEffect(() => {
    const { changed, search } = applyExperimentFromUrl(window.location.search);
    if (search === window.location.search) return;
    window.history.replaceState(null, "", `${window.location.pathname}${search}${window.location.hash}`);
    if (changed) window.location.reload();
  }, []);

  // Warm every top-level route (code + data) once at idle so the first visit
  // to each view commits from cache instead of paying a mid-transition
  // network round trip, and pin the lazy modal chunks (session start, quiz
  // settings, calculator…) so their first open works offline too.
  // requestIdleCallback keeps this off the critical path.
  React.useEffect(() => {
    const warm = () => {
      // A Galaxy Tab A-class device has little CPU/RAM headroom after the
      // initial render. Keep its first navigation intent-driven; capable
      // devices retain the complete route + overlay warm-up for instant opens.
      // Data Saver (or a 2g link) is named separately, matching the precache
      // chunk sweep: it is the user's explicit "bytes are expensive" signal,
      // so speculative route data and lazy chunks stay unfetched even if the
      // performance tier's own network rule ever changes.
      if (isConstrainedDevice() || isDataSaverConnection()) return;
      prefetchAll();
      // Deliberately NOT gated on navigator.onLine: that boolean lies on
      // iOS after sleep and network switches, and gating on it meant a whole
      // session could go without the lazy surfaces being pinned — so the
      // first offline open of the calculator, notes, EPUB reader or PDF
      // export had no chunk to load. warmLazySurfaces is allSettled, so an
      // offline attempt costs nothing beyond a failed request.
      warmLazySurfaces();
    };
    const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void };
    const schedule = () => {
      if (typeof w.requestIdleCallback === "function") w.requestIdleCallback(warm, { timeout: 4000 });
      else window.setTimeout(warm, 1500);
    };
    // Warmed chunks are retained only by the SW's CacheFirst static handler,
    // so warming before the worker controls this page (first visit after a
    // deploy) is silently lost for offline use — rerun once it takes control.
    if ("serviceWorker" in navigator && !navigator.serviceWorker.controller) {
      navigator.serviceWorker.addEventListener("controllerchange", schedule, { once: true });
    }
    schedule();
  }, []);

  const [searchOpen, setSearchOpen] = React.useState(false);
  // A running timed/exam attempt bans the library/notes/assistant
  // surfaces in the runner; global search indexes all of them (plus
  // plugin search actions), and the desktop popover is non-modal and
  // portals out of the hidden header — a search opened before the
  // attempt would otherwise stay usable over it. Close it when the
  // attempt starts and never render it while one runs.
  const restricted = useRestrictedSession();
  React.useEffect(() => {
    if (restricted) setSearchOpen(false);
  }, [restricted]);
  // Spotlight (official plugin, off by default) replaces the search
  // popover/sheet with a floating bar; its chunk loads only on open.
  const spotlightOn = pluginSurfaces.enabledPluginIds?.includes("osler.spotlight") === true;
  const googleTranslateOn = pluginSurfaces.enabledPluginIds?.includes("osler.google-translate") === true;
  // Keystrokes typed between opening search and the panel input taking
  // focus. The panel is a lazy chunk, so on a cold open that gap is real:
  // characters used to land on the page behind the popover — letters lost,
  // `?` opening the shortcut sheet, `g`+`d` navigating away. Buffer them
  // here and hand them to the panel as its seed query.
  const [searchSeed, setSearchSeed] = React.useState("");
  React.useEffect(() => {
    if (!searchOpen) {
      setSearchSeed("");
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      // The input owns typing once focused; chords and Escape stay global.
      if (isTextInput(e.target) || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      // Space still activates a focused button/link (browse chips, clear).
      if (e.key === " " && e.target instanceof HTMLElement
        && e.target.closest("button, a, [role='button']")) return;
      if (e.key === "Backspace") {
        e.preventDefault();
        e.stopPropagation();
        setSearchSeed((s) => s.slice(0, -1));
      } else if (e.key.length === 1) {
        e.preventDefault();
        e.stopPropagation();
        setSearchSeed((s) => s + e.key);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [searchOpen]);
  const [cloudSession, setCloudSession] = React.useState<CloudSession | null>(() => sessionContextCloudSession || readCloudSession());
  // Initialize from the module status cache — the sync loop lives in the
  // root session provider and keeps running across AppShell remounts (e.g.
  // an admin-route round trip), but it only emits on transitions, so a
  // hardcoded "off" here would lie until the next sync activity. The card
  // in settings already initializes this way.
  const [syncStatus, setSyncStatus] = React.useState<CloudSyncStatus>(() => getSyncStatus());

  React.useEffect(() => {
    // Always sync from the session context — including when it becomes
    // null (logout/expiry). The previous code only updated when truthy,
    // which left a stale cloudSession in local state after logout.
    setCloudSession(sessionContextCloudSession ?? readCloudSession());
  }, [sessionContextCloudSession]);

  React.useEffect(() => {
    if (cloudSession?.token) {
      void syncGeminiKeyFromCloud();
    }
  }, [cloudSession?.token]);

  React.useEffect(() => {
    const onSyncStatus = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.state) setSyncStatus(detail.state);
    };
    window.addEventListener("osler-cloud-sync-status", onSyncStatus);
    return () => window.removeEventListener("osler-cloud-sync-status", onSyncStatus);
  }, []);

  React.useEffect(() => {
    // The loop announces a real cause per cooldown — a status tag on the
    // event tells the shell which message is true. 413 is the storage
    // ceiling that only clears when the user frees space (toast once per
    // session; repeats stay quiet). 400 is a structural refusal ("document
    // too large", "invalid document") whose freed-space advice would mislead
    // — surface the server's own reason once per session instead. A status-
    // bare event (quarantine stall) only re-announces kinds the structural
    // path already covered, so it stays silent.
    let quotaAnnounced = false;
    let refusedAnnounced = false;
    const onSyncError = (e: Event) => {
      const detail = (e as CustomEvent<{ error?: string; status?: number; planLimit?: number; usedBytes?: number }>).detail;
      if (!detail?.status) return;
      if (detail.status === 400) {
        if (refusedAnnounced) return;
        refusedAnnounced = true;
        toast({
          title: t("settings.account.syncPushRefusedTitle"),
          description: t("settings.account.syncPushRefusedBody", { reason: detail.error ?? "" }),
          variant: "destructive",
          duration: 12000,
        });
        return;
      }
      if (quotaAnnounced) return;
      quotaAnnounced = true;
      // Both numbers when the Worker sent them: one figure alone reads as an
      // allowance rather than a ceiling.
      const mb = (bytes: number) => `${bytes >= 100_000_000 ? Math.round(bytes / 1_000_000) : (bytes / 1_000_000).toFixed(1)}MB`;
      const hasNumbers = typeof detail.planLimit === "number" && typeof detail.usedBytes === "number";
      toast({
        title: t("settings.account.syncStorageFullTitle"),
        description: hasNumbers
          ? t("settings.account.syncStorageFullBody", { plan: mb(detail.planLimit!), used: mb(detail.usedBytes!) })
          : t("settings.account.syncStorageFullBodyPlain"),
        variant: "destructive",
        duration: 12000,
      });
    };
    window.addEventListener("osler-cloud-sync-error", onSyncError);
    return () => window.removeEventListener("osler-cloud-sync-error", onSyncError);
  }, [t]);

  // Track remote content version changes so freshly published packs appear
  // without a hard refresh (see lib/osler/content-version.ts).
  React.useEffect(() => {
    startContentVersionSync();
  }, []);

  // Prompt for a reload when a newer app build takes control (a deploy
  // landed while the app was open) — otherwise this page keeps running
  // stale code and fresh fixes look like they never shipped.
  React.useEffect(() => {
    const onAppUpdate = () => {
      toast({
        title: t("app.updateAvailableTitle"),
        description: t("app.updateAvailableBody"),
        duration: 30000,
        action: (
          <ToastAction
            altText={t("app.reload")}
            onClick={() => { haptic("light"); window.location.reload(); }}
          >
            {t("app.reload")}
          </ToastAction>
        ),
      });
    };
    window.addEventListener(APP_UPDATE_EVENT, onAppUpdate);
    return () => window.removeEventListener(APP_UPDATE_EVENT, onAppUpdate);
  }, [t]);

  // A content fix landed for a question this student already answered —
  // surface it immediately with a transient action, without waiting for them
  // to open the notification centre.
  React.useEffect(() => {
    const onContentEdit = (event: Event) => {
      const detail = (event as CustomEvent<{ packTitle?: string; matchTotal?: number; alertCount?: number }>).detail;
      const packTitle = detail?.packTitle ?? "";
      // Their own affected answers — the pack may have had more edits than this
      // student needs to hear about.
      const count = detail?.matchTotal ?? 1;
      const alertCount = detail?.alertCount ?? 1;
      toast({
        title: t("contentChange.toastTitle"),
        description: alertCount > 1
          ? t("contentChange.toastBodyMulti", { pack: packTitle, count: alertCount - 1 })
          : t("contentChange.toastBody", { pack: packTitle, count }),
        duration: 30000,
        action: (
          <ToastAction
            altText={t("contentChange.viewChanges")}
            onClick={() => {
              haptic("light");
              window.dispatchEvent(new CustomEvent(OPEN_CONTENT_CHANGES_EVENT, { detail }));
            }}
          >
            {t("contentChange.viewChanges")}
          </ToastAction>
        ),
      });
    };
    window.addEventListener(CONTENT_EDIT_ALERT_EVENT, onContentEdit);
    return () => window.removeEventListener(CONTENT_EDIT_ALERT_EVENT, onContentEdit);
  }, [t]);


  const handleViewChange = React.useCallback(
    (next: OslerView) => {
      if (next === view) return;
      // Tab-bar / top-nav hub switches are lateral moves, not stack pushes —
      // run the subtle tab crossfade instead of the directional slide.
      navigate(next, undefined, { viaTab: true });
    },
    [view, navigate],
  );

  // Mark <html data-vt="off"> when the native snapshot transition won't run
  // (Firefox, no VT API, low-perf) so CSS can apply the fallback enter.
  React.useEffect(() => {
    initViewTransitionFlags();
  }, []);

  // Fallback enter for non-VT browsers: restart the subtle rise animation on
  // the content wrapper after each view change. Imperative class restart (no
  // keyed remount) so the mounted studio subtree is never torn down — the
  // animation is opacity/transform only and stays on the compositor. Gated
  // per navigation so mid-session toggles (animations off / reduced motion)
  // take effect immediately.
  const contentRef = React.useRef<HTMLDivElement>(null);
  const prevViewRef = React.useRef(view);
  React.useEffect(() => {
    if (prevViewRef.current === view) return;
    prevViewRef.current = view;
    if (!wantsFallbackTransition()) return;
    const el = contentRef.current;
    if (!el) return;
    el.classList.remove("osler-view-enter");
    void el.offsetWidth;
    el.classList.add("osler-view-enter");
  }, [view]);

  // A client-rendered route change moves nothing and says nothing: focus stays
  // on the nav button and the screen reader is silent. Move focus to the new
  // screen's main region (not the first paint, which is not a navigation).
  const mainRef = React.useRef<HTMLElement>(null);
  const announcedViewRef = React.useRef(view);
  React.useEffect(() => {
    if (announcedViewRef.current === view) return;
    announcedViewRef.current = view;
    mainRef.current?.focus({ preventScroll: true });
  }, [view]);

  // Desktop popover is non-modal: the stack closes it. Mobile sheet is a
  // Radix modal: the stack stands down and Radix closes its own surface.
  useEscapeLayer(searchOpen, () => { setSearchOpen(false); return true; });

  // Global shortcuts — resolved against the user's configured bindings so
  // Settings → Keyboard remaps actually work (the old hardcoded Ctrl+K
  // ignored them). Scoped to "global" so view keys are never swallowed here.
  useShortcutListener((actionId) => {
    switch (actionId) {
      case "global.search":
        if (isRestrictedSession()) return;
        haptic("selection");
        setSearchOpen((s) => !s);
        break;
      case "global.theme":
        haptic("selection");
        toggleTheme();
        break;
      case "global.dashboard": navigate("dashboard"); break;
      case "global.library": navigate("library"); break;
      case "global.pdfs": navigate("pdfs"); break;
      case "global.qbank": navigate("qbank"); break;
      case "global.flashcards": navigate("flashcards"); break;
      case "global.tracker": navigate("study-tracker"); break;
      case "global.notes": navigate("notes"); break;
      case "global.osce": navigate("osce"); break;
      case "global.settings": navigate("settings"); break;
      case "global.profile": navigate("profile"); break;
    }
  }, { scopes: "global", enabled: !immersive });

  // A stale `g` prefix must not survive navigation.
  React.useEffect(() => {
    clearShortcutSequence();
  }, [view]);

  const handleSearchSelect = React.useCallback(async (r: SearchResult) => {
    // Re-check at action time: a result queued before the attempt
    // started must not navigate (or fire a plugin action) inside it.
    if (isRestrictedSession()) { setSearchOpen(false); return; }
    setSearchOpen(false);
    // The panel owns its query and unmounts on close, so it resets itself.
    // Every content row resolves through the shared link→route mapping, so
    // a search result and a tracker link open the same thing.
    switch (r.payload.type) {
      case "question": {
        // A question hit opens its pack AND that question. The id is what the
        // runner matches on; the position is only a fallback for a pack that
        // changed since the index was built (see lib/osler/qbank/jump.ts).
        const route = linkToRoute({ kind: "qbank", uid: r.payload.packUid, title: "" });
        if (route) navigate(route.view, { ...route.params, question: r.payload.itemId ?? undefined });
        return;
      }
      case "article": {
        const route = linkToRoute({ kind: "library", uid: r.payload.file, title: "" });
        if (route) navigate(route.view, route.params);
        return;
      }
      case "pack": {
        try {
          const { loadContentByUid } = await import("@/lib/osler/content");
          const content = await loadContentByUid(r.payload.uid);
          const kind = content.type === "osce" ? "osce" : content.type === "flashcard" ? "flashcard" : "qbank";
          const route = linkToRoute({ kind, uid: r.payload.uid, title: "" });
          if (route) navigate(route.view, route.params);
        } catch (e) {
          console.error("Search: failed to open pack", e);
        }
        return;
      }
      case "video": {
        const route = linkToRoute({ kind: "video", uid: r.payload.id, title: "" });
        if (route) navigate(route.view, route.params);
        return;
      }
      case "note":
        navigate("notes", { note: r.payload.id });
        return;
      case "my-content":
        navigate("plugin-page", {
          plugin: "osler.my-content",
          pluginPage: "osler.my-content.page",
          pluginItem: r.payload.itemId,
        });
        return;
      case "setting":
        navigate("settings", { section: r.payload.section });
        return;
      case "ticket":
        // A ticket number opens the support section, where the student's own
        // tickets live; the number itself is on the row they clicked.
        navigate("settings", { section: "support" });
        return;
      case "nav":
        navigate(r.payload.view as OslerView);
        return;
      case "plugin": {
        try {
          const { runSurfaceAction, localizedText: pluginText } = await import("@plugins/_host/surfaces");
          const { pluginId, actionId } = r.payload;
          const result = await runSurfaceAction(pluginId, actionId, {
            surface: r.payload.surface ?? "search",
            // Link/webhook/destructive/progress search actions confirm
            // explicitly (runSurfaceAction decides), naming the plugin
            // and the destination host it resolved — never derived
            // from the manifest's own flags.
            confirmAction: async ({ action, host }) => {
              const plugin = pluginText(action?.pluginName, lang) || pluginId;
              const label = pluginText(action?.label, lang) || actionId;
              return window.confirm(host
                ? t("plugins.confirmRunActionHost", { plugin, action: label, host })
                : t("plugins.confirmRunAction", { plugin, action: label }));
            },
          });
          if (result.kind === "page") navigate("plugin-page", { plugin: result.pluginId, pluginPage: result.pageId });
          else if (result.kind === "link") window.open(result.href, "_blank", "noopener,noreferrer");
          else if (result.kind === "progress") toast({ title: t(result.written > 0 ? "plugins.progressDone" : "plugins.nothingQueued") });
          else if (result.kind === "webhook") toast({ title: t(result.queued > 0 ? "plugins.actionQueued" : "plugins.nothingQueued") });
        } catch {
          toast({ title: t("plugins.failed"), variant: "destructive" });
        }
        return;
      }
    }
  }, [navigate, t, lang]);

  const searchPlaceholder = t((VIEW_PLACEHOLDER_KEY[view] ?? "search.globalPlaceholder") as StringKey);

  const isDashboard = view === "dashboard";
  // The Exams route lives inside the QBank hub now (4th tab) — QBank stays
  // highlighted there so the nav reflects the new grouping.
  const isQbank = view === "qbank";
  // An instance can switch the QBank hub off entirely (quiz, bank, written and
  // exams all disabled); the tab goes with it.
  const qbankAvailable = useViewAvailable("qbank");
  // The admin entrance lives inside the profile menu (UserMenu), never in
  // the top bar, so a screenshot of the app shows no admin affordance. The
  // staff role comes from the local cloud session; scoped grant holders
  // are resolved lazily when the menu opens. Either way the admin APIs
  // re-verify access on every request — this only draws the entrance.
  // The Learn tab is highlighted while inside any Learn-hub sub-view
  // (learn hub itself, library, flashcards, osce, videos).
  const isLearnActive = LEARN_SUBVIEWS.has(view);

  // The search panel is rendered by GlobalSearchPanel — we just hand it
  // a select callback. The query lives inside the panel (not shell state)
  // so keystrokes never re-render the nav bars or the mounted view.

  return (
    <div
      className="osler-shell-height h-screen supports-[height:100dvh]:h-[100dvh] flex flex-col bg-background overflow-hidden relative"
      data-immersive={immersive ? "" : undefined}
    >
      {/* Keyboard users otherwise tab through the whole header (search,
          notifications, install, theme, avatar, nav) on every screen before
          reaching content. */}
      <a href="#main" className="osler-skip-link">
        {t("a11y.skipToContent")}
      </a>
      {/* Top bar — desktop only on mobile. The mobile layout uses the
          scroll-away two-row top bar (logo/avatar + search pill)
          plus the 4-tab
          bottom bar, so this header is hidden to reclaim screen space.
          The header stays mounted (just CSS-hidden) so the global search
          sheet + user dropdown state isn't reset on view changes. */}
      <header className={cn(
        // In-flow bar — nothing scrolls behind it; opaque background avoids
        // a pointless backdrop-filter pass every frame.
        // Height grows with the top inset (content row stays 48px — Eyad
        // asked for less dead space; nav 36px, search 32px so it clears the separator) so the
        // bar is not crushed on inset tablets; identical to h-12 on desktop.
        // Under the Window Controls Overlay --osler-top-inset collapses to 0:
        // Chromium ALIASES the overlay strip into env(safe-area-inset-top),
        // and absorbing it again makes the bar double-tall with dead space.
        // The caption strip overlays the bar's top-right corner — .osler-wco-bar
        // makes the whole strip draggable, .osler-titlebar-safe-x reserves the
        // controls column (JS-measured, env fallback) so tools never sit under
        // the native buttons.
        "osler-wco-bar osler-vt-header z-40 shrink-0 h-[calc(3rem+var(--osler-top-inset,0px))] border-b border-border bg-background osler-titlebar-pt",
        // Immersive sessions (quiz, video player, …) hide this bar on ALL
        // form factors. Note the `md:flex` is dropped — not overridden with
        // `hidden` — because the responsive variant wins over `hidden` in
        // the cascade at desktop widths, so `hidden md:flex hidden` would
        // still show. `isMobile` intentionally plays no role here.
        immersive ? "hidden" : "hidden md:flex",
      )}>
        {/* .osler-titlebar-safe-x lives HERE, not on the header above: its
            !important padding-right replaces this row's own right padding
            (split below), reserving the caption-controls column exactly
            once. On the header it would stack with the row's padding and
            push the tools a whole cluster-width from the buttons. */}
        <div className="osler-titlebar-safe-x h-full w-full ps-3 sm:ps-4 pe-3 sm:pe-4 flex items-center gap-2 sm:gap-3">
          {/* Left section: logo + desktop nav */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <button
              onClick={() => handleViewChange("dashboard")}
              onPointerEnter={() => prefetch("dashboard")}
              onTouchStart={() => prefetch("dashboard")}
              onFocus={() => prefetch("dashboard")}
              aria-label={t("app.name")}
              className="flex h-9 min-w-9 items-center justify-center gap-2.5 shrink-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring lg:justify-start"
            >
              <OslerMark variant="line" className="size-6 text-primary shrink-0" />
              <div className="hidden lg:block leading-tight text-start">
                <div className="text-sm font-semibold">{t("app.name")}</div>
                <div className="text-2xs text-muted-foreground">
                  {t("app.tagline")}
                </div>
              </div>
            </button>

            {/* Desktop tabs sit flat in the bar itself — no capsule, shadow
             * or blur around them; the active tab carries the outlined
             * tint from main (owner direction), and the phone bar keeps
             * its floating capsule. Placement note: it sits after the
             * logo rather than dead-centre, because the search pill owns the
             * centre of this row. */}
            <nav className="flex items-center gap-1">
              <NavButton
                active={isDashboard}
                href={routeFor("dashboard")}
                onClick={() => handleViewChange("dashboard")}
                onPrefetch={() => prefetch("dashboard")}
                icon={House}
                label={t("nav.dashboard")}
                layoutId="nav-active"
              />
              <NavButton
                active={isQbank}
                href={routeFor("qbank")}
                onClick={() => handleViewChange("qbank")}
                onPrefetch={() => prefetch("qbank")}
                icon={ListChecks}
                label={t("nav.qbank")}
                layoutId="nav-active"
                hidden={!qbankAvailable}
              />
              <NavButton
                active={isLearnActive}
                href={routeFor("learn")}
                onClick={() => handleViewChange("learn")}
                onPrefetch={() => prefetch("learn")}
                icon={GraduationCap}
                label={t("nav.learn")}
                layoutId="nav-active"
              />
              {pluginSurfaces.navigationPages.length ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      className="flex h-9 items-center gap-1.5 rounded-md px-2.5 text-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={t("nav.plugins")}
                    >
                      <Blocks className="size-4" />
                      <span className="hidden xl:inline">{t("nav.plugins")}</span>
                      <ChevronDown className="size-3.5" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuLabel>{t("nav.plugins")}</DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    {pluginSurfaces.navigationPages.map((page) => (
                      <DropdownMenuItem
                        key={`${page.pluginId}:${page.pageId}`}
                        onSelect={() => navigate("plugin-page", { plugin: page.pluginId, pluginPage: page.pageId })}
                      >
                        <span className="min-w-0">
                          <span className="block truncate">{localizedText(page.label, lang)}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {localizedText(page.pluginName, lang)}
                          </span>
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </nav>
          </div>

          {/* Center section: search pill (flex-1 centers it between left + right) */}
          <div className="flex-1 flex justify-center px-2 min-w-0">
            <Popover open={searchOpen && !restricted && !isMobile && !spotlightOn} onOpenChange={(o) => setSearchOpen(o)}>
              <PopoverTrigger asChild>
                <button className="flex items-center gap-2 h-8 px-3 w-full min-w-28 max-w-88 rounded-md border border-border bg-muted/40 hover:bg-muted/60 transition-colors text-sm text-muted-foreground">
                  <Search className="size-4 shrink-0" />
                  <span className="flex-1 text-start truncate min-w-0">
                    {searchPlaceholder}
                  </span>
                  <kbd className="hidden xl:inline-flex items-center gap-0.5 text-2xs px-1.5 py-0.5 rounded-xs border border-border bg-background/60 font-mono shrink-0">
                    Ctrl+K
                  </kbd>
                </button>
              </PopoverTrigger>
              <PopoverContent
                className="w-[min(640px,calc(100vw-2rem))] p-0"
                align="center"
                sideOffset={8}
              >
                <GlobalSearchPanel
                  onSelect={handleSearchSelect}
                  view={view}
                  seedQuery={searchSeed}
                />
              </PopoverContent>
            </Popover>
          </div>

          {/* Right section: cloud sync + PWA + user menu */}
          <div className="flex items-center gap-2 shrink-0">
            {cloudSession && (
              <button
                onClick={() => navigate("settings", { section: "account" })}
                aria-label={t("settings.account.syncTitle")}
                title={syncStatus === "synced" ? t("settings.account.syncSynced") : syncStatus === "syncing" ? t("settings.account.syncSyncing") : syncStatus === "error" ? t("settings.account.syncError") : syncStatus === "off" ? t("settings.account.syncOff") : t("settings.account.syncOffline")}
                className="flex items-center gap-1.5 h-8 px-2 rounded-md border border-border bg-muted/40 hover:bg-muted/60 transition-colors shrink-0"
              >
                <span className={cn("size-2 rounded-full shrink-0", syncStatus === "synced" ? "bg-success" : syncStatus === "syncing" ? "bg-warning animate-pulse" : syncStatus === "error" ? "bg-destructive" : "bg-muted")} />
                <Cloud className="size-3.5 text-muted-foreground" />
              </button>
            )}

            <PwaInstallButton />

            <UserMenu
              cloudSession={cloudSession}
              username={username}
              isDark={isDark}
              onToggleTheme={toggleTheme}
              onSignOut={logout}
            />
          </div>
        </div>
      </header>

      {/* Mobile search sheet — rendered outside the header so it doesn't
          interfere with the desktop flex layout. Slides up from the bottom
          so the keyboard has room and the result list is comfortably
          reachable with one thumb. */}
      <Sheet open={searchOpen && !restricted && isMobile && !spotlightOn} onOpenChange={setSearchOpen}>
        {/* Focus returns to the mobile search button on close. The sheet
            primitive's return-focus capture (ui/return-focus) covers a tap
            on that button, but a Ctrl+K open has no opener to capture —
            activeElement is <body> — so name the destination explicitly,
            the way the desktop popover returns to its trigger. */}
        <SwipeableSheetContent
          onClose={() => setSearchOpen(false)}
          onCloseAutoFocus={(event) => {
            const button = document.querySelector<HTMLElement>(
              "[data-osler-mobile-search]",
            );
            if (
              button &&
              !button.closest("[inert]") &&
              button.getClientRects().length > 0
            ) {
              event.preventDefault();
              button.focus();
            }
          }}
          className="h-[min(85dvh,calc(100dvh-var(--osler-keyboard-height,0px)))] p-0"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{t("common.search")}</SheetTitle>
            <SheetDescription>{t("search.globalPlaceholder")}</SheetDescription>
          </SheetHeader>
          <GlobalSearchPanel
            onSelect={handleSearchSelect}
            view={view}
            variant="sheet"
            seedQuery={searchSeed}
          />
        </SwipeableSheetContent>
      </Sheet>

      {/* Main content — viewport container for views.
          Individual views control their own single scroll container (.osler-page).
          The container is a static div with NO key and NO enter animation:
          cross-view motion comes solely from the View Transitions API slide
          (see globals.css + navigate()). The previous keyed Motion.div remounted
          the whole view subtree on every tab switch and started it at
          opacity 0 — on browsers without VT (or while a transition was
          in flight, or under reduced motion) every navigation blanked the
          page for ~200ms, and with VT active the extra fade stacked on top
          of the VT crossfade as a visible flicker. Without VT the swap is
          instant, which reads as faster than a fade-from-blank.
          Non-VT browsers instead get `.osler-view-enter` restarted on the
          inner wrapper (see the view effect above) — no remount, no blank. */}
      {/* Top-inset ownership: on phones the desktop header above is hidden,
          so main pads the notch for the scroll-away bar / MobileReader. On
          md+ the desktop header owns the inset itself — a second pad here
          left a dead notch-sized strip under the header on every view on
          inset tablets (iPad PWA). */}
      <main
        id="main"
        tabIndex={-1}
        ref={mainRef}
        className="flex-1 min-h-0 relative overflow-hidden flex flex-col pt-[var(--osler-top-inset,0px)] md:pt-0 outline-none"
      >
        {/* Mobile scroll-away top bar — two rows (logo/avatar over
            a full-width search pill) that hide when the user scrolls down
            and reappear on scroll up. Instagram-style collapse. Desktop
            uses the full top bar above. */}
        <MobileScrollAwayBar
          view={view}
          cloudSession={cloudSession}
          username={username}
          syncStatus={syncStatus}
          isDark={isDark}
          onSearchOpen={() => setSearchOpen(true)}
          onToggleTheme={toggleTheme}
          onSignOut={logout}
        />
        <LightboxProvider>
          {/* WEBKIT-FLEX-HEIGHT FIX: no `h-full` here — the height comes from
              the flex algorithm (flex-1 of <main>, which is itself flex-1 of
              the 100dvh shell). Older WebKit (Safari ≤ 17.x, i.e. MacBooks on
              older macOS than the paired iPad) treats a flex item's flexed
              height as INDEFINITE for percentage children, so a `height: 100%`
              chain here collapses to 0 and every absolute-inset-0 +
              overflow-hidden layer under it (NavigationStack folder surfaces:
              Videos, Flashcards, QBank Content, OSCE, Library mobile) renders
              invisible. Pure flex sizing (flex-1 min-h-0) is immune.

              CONTRACT: this box is `overflow: visible`, which per CSS Flexbox
              §9.9.4 makes it indefinite for resolving a DIRECT CHILD's
              percentage height — the same defect one level down. So every view
              root that mounts directly in here must size itself with
              `flex-1 min-h-0`, never `h-full` and never a bare `.osler-page`
              (whose `@apply h-full` is the very percentage in question;
              `flex-basis: 0%` wins over `height: 100%` for a flex item, so
              the two cannot disagree). A `h-full` further down IS fine when
              its parent is definite — an `absolute inset-0` NavigationStack
              layer, or a box that clips. Grep for `h-full` alone will not tell
              you which; `osler-pct-height-scan.mjs` classifies each one by its
              parent's overflow. */}
          <div ref={contentRef} className="osler-vt-content w-full flex-1 min-h-0 flex flex-col">
            {children}
          </div>
        </LightboxProvider>
        {/* Custom right-click menu for the content region (export PDF /
            share / copy link). Inputs and editors keep the native menu. */}
        <ContentContextMenu />
        {/* Floating Pomodoro: renders only if the student installed
            and enabled the official plugin (opt-in, separate). */}
        <PomodoroWidget />
        {/* Floating scientific calculator: self-gates on the official
            plugin install; opens from QBank/Notes/context menu only. */}
        <CalculatorWidget />
        {/* Floating graphing calculator: self-gates on the official
            plugin install; embed loads only when opened. */}
        <UpsilonWidget />
        {googleTranslateOn ? <GoogleTranslatePanel /> : null}
        {spotlightOn && searchOpen && !restricted ? (
          <SpotlightBar
            view={view}
            seedQuery={searchSeed}
            onSelect={handleSearchSelect}
            onClose={() => setSearchOpen(false)}
          />
        ) : null}
      </main>

      {/* Mobile tab bar — 4 tabs: Dashboard, Q-Bank, Learn, Profile.
          Search + user menu live in the scroll-away top bar. */}
      <MobileTabBar view={view} onViewChange={handleViewChange} />

      {/* Resume-session auto-pop — hidden on the dashboard (which has its
          own "Continue learning" card that opens the same dialog on click)
          AND on /qbank (where the user is either actively taking a quiz or
          can use the tracker's "In progress" panel). On all other pages
          (library, flashcards, osce, videos, profile, settings, learn) the
          auto-pop fires so the user is reminded of their unfinished session. */}
      {!isDashboard && !isQbank && <AutoResumeSessionDialog />}

      <ShortcutSequenceHint />
      <ShortcutCheatsheet />
      <AchievementToasts />
      <ContentChangeDialog />
    </div>
  );
}

/** Shows the half-typed multi-chord prefix (the `g` in "g then d") so a
 *  sequence key never looks like it did nothing. Fades itself out. */
function ShortcutSequenceHint() {
  const pending = usePendingShortcutSequence();
  if (!pending) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed osler-float-bottom mb-3 start-1/2 z-50 -translate-x-1/2 rtl:translate-x-1/2"
    >
      <kbd className="inline-flex items-center gap-1 rounded-lg border border-border bg-card/95 px-2.5 py-1.5 font-mono text-xs font-medium text-foreground shadow-e2 backdrop-blur-sm">
        {pending}
        <span className="text-muted-foreground">…</span>
      </kbd>
    </div>
  );
}

function NavButton({
  active,
  href,
  onClick,
  onPrefetch,
  icon: Icon,
  label,
  layoutId,
  hidden,
}: {
  active: boolean;
  href: string;
  onClick: () => void;
  onPrefetch?: () => void;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  layoutId: string;
  /** The surface behind this link is switched off for this instance. */
  hidden?: boolean;
}) {
  if (hidden) return null;
  return (
    // A real link, not a button: middle-click, copy-link and hover-to-see-URL
    // work, and the current page is announced. The click is intercepted so the
    // view still changes through navigate() and its view transition.
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      aria-label={label}
      title={label}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button === 1) return;
        e.preventDefault();
        onClick();
      }}
      onPointerEnter={onPrefetch}
      onTouchStart={onPrefetch}
      onFocus={onPrefetch}
      className={cn(
        "osler-touch-halo relative h-9 px-2.5 lg:px-3 rounded-md text-sm font-medium transition-colors flex items-center gap-2 active:scale-[0.97]",
        active
          ? "text-primary-bright"
          : "text-muted-foreground hover:text-foreground hover:bg-muted/60"
      )}
    >
      <Icon className="size-4" />
      <span className="hidden lg:inline">{label}</span>
      {active && (
        <Motion.div
          layoutId={layoutId}
          className="absolute inset-0 rounded-md border border-primary/30 bg-primary/10 -z-10"
          transition={MOTION_SPRING.push}
        />
      )}
    </Link>
  );
}

/**
 * UserMenu — the avatar dropdown (Profile, Settings, Theme toggle, Sign out)
 * shared by the desktop top bar and the mobile scroll-away bar. The admin
 * panel entrance lives here and nowhere else in the chrome: staff roles
 * (admin, content_admin) see it at once, a scoped staff-grant holder
 * (batch_admin / cohort content_admin, who may carry the student role)
 * sees it once the lazy capability probe answers, and students and guests
 * never see it. Keeping it behind the avatar means screenshots of the app
 * carry no admin affordance.
 */
function UserMenu({
  cloudSession,
  username,
  isDark,
  onToggleTheme,
  onSignOut,
  hideChevron = false,
  largeAvatar = false,
}: {
  cloudSession: CloudSession | null;
  username?: string | null;
  isDark: boolean;
  onToggleTheme: () => void;
  onSignOut: () => void;
  hideChevron?: boolean;
  /** Phone top bar only: the avatar carries the row's end at mockup size. */
  largeAvatar?: boolean;
}) {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const { unread } = useNotifications();
  const [notifOpen, setNotifOpen] = React.useState(false);
  const staffRole = isStaffRole(cloudSession?.user.role);
  // Keyed by user id, never a bare boolean: the shell stays mounted across
  // sign-out/sign-in, and one account's grant must not draw the entry for
  // the next account (or for a guest) on the same device.
  const [scopedAdminFor, setScopedAdminFor] = React.useState<string | null>(null);
  // A grant can be given or revoked while the app sits open, and the probe
  // memoizes for 30s, so re-ask on every open rather than once on mount —
  // and only on open, so students who never open the menu pay no request.
  const handleMenuOpenChange = React.useCallback((open: boolean) => {
    if (!open || staffRole || !cloudSession) return;
    const userId = cloudSession.user.id;
    void fetchAdminPanelAccess().then((allowed) => {
      setScopedAdminFor(allowed ? userId : null);
    });
  }, [staffRole, cloudSession]);
  const showAdminEntry = staffRole || (cloudSession != null && scopedAdminFor === cloudSession.user.id);
  // Avatar initials are visible text — fold them into the accessible name so
  // voice control ("click Profile P E") matches what sighted users see.
  const initials = (cloudSession?.user.displayName || username || "U").slice(0, 2).toUpperCase();
  return (
    <DropdownMenu onOpenChange={handleMenuOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          aria-label={`${t("nav.profile")} (${initials})${unread > 0 ? ` — ${unread} ${t("nav.notifications")}` : ""}`}
          className="relative flex items-center justify-center gap-1.5 h-9 min-w-9 px-2 rounded-md hover:bg-muted/60 transition-colors shrink-0"
        >
          <div aria-hidden="true" className={cn("rounded-full bg-gradient-to-br from-primary/80 to-primary/40 flex items-center justify-center font-semibold text-primary-foreground", largeAvatar ? "size-9 text-sm" : "size-7 text-xs")}>
            {initials}
          </div>
          {unread > 0 && (
            <span
              aria-hidden="true"
              className="absolute top-0 end-0 min-w-5 h-5 px-1 rounded-full bg-destructive text-destructive-foreground text-2xs font-semibold tabular-nums flex items-center justify-center"
            >
              {unread > 99 ? "99+" : unread}
            </span>
          )}
          {!hideChevron && <ChevronDown className="size-3.5 text-muted-foreground" />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72 max-w-[calc(100vw-1rem)]">
        <DropdownMenuLabel className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">{cloudSession?.user.displayName || username || "User"}</span>
          <span className="text-xs text-muted-foreground font-normal">
            {cloudSession ? `${cloudSession.user.email || `@${cloudSession.user.username}`} · ${cloudSession.user.role}` : t("nav.localSession")}
          </span>
        </DropdownMenuLabel>
        {cloudSession && <CohortMenuSection />}
        <DropdownMenuSeparator />
        {/* preventDefault keeps the menu from stealing focus back when the
            dialog opens in the same tick (Radix closes the menu on select). */}
        <DropdownMenuItem
          className="cursor-pointer"
          onSelect={(e) => { e.preventDefault(); haptic("light"); setNotifOpen(true); }}
        >
          <Bell className="size-4 me-2" />
          <span className="flex-1">{t("nav.notifications")}</span>
          {unread > 0 && (
            <span className="min-w-5 h-5 px-1 rounded-full bg-destructive text-destructive-foreground text-2xs font-semibold tabular-nums flex items-center justify-center">
              {unread > 99 ? "99+" : unread}
            </span>
          )}
        </DropdownMenuItem>
        <DropdownMenuItem
          className="cursor-pointer"
          onClick={() => navigate("profile")}
        >
          <UserIcon className="size-4 me-2" />
          {t("nav.profile")}
        </DropdownMenuItem>
        {showAdminEntry && (
          <DropdownMenuItem asChild className="cursor-pointer">
            {/* Default Link prefetching is OFF on purpose: with a static
                export the /admin prefetch payload doesn't exist, so the
                prefetch 404s (wasted request + console noise) and warms
                nothing — entering /admin cold-loads its chunks either way.
                asChild keeps the real link inside the menu item, so arrow
                keys, typeahead and Enter reach the panel exactly as they
                reach every other entry. */}
            <Link href="/admin" prefetch={false} onClick={() => haptic("selection")}>
              <ShieldCheck className="size-4 me-2" />
              {t("nav.adminPanel")}
            </Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className="cursor-pointer"
          onClick={() => navigate("settings")}
        >
          <SettingsIcon className="size-4 me-2" />
          {t("nav.settings")}
        </DropdownMenuItem>
        <DropdownMenuItem
          className="cursor-pointer"
          onClick={() => { haptic("selection"); onToggleTheme(); }}
        >
          {isDark ? <Sun className="size-4 me-2" /> : <Moon className="size-4 me-2" />}
          {isDark ? t("theme.toggleToLight") : t("theme.toggleToDark")}
        </DropdownMenuItem>
        <DropdownMenuItem
          className="cursor-pointer text-destructive focus:text-destructive"
          onClick={onSignOut}
        >
          <LogOut className="size-4 me-2" />
          {t("nav.signOut")}
        </DropdownMenuItem>
      </DropdownMenuContent>
      {notifOpen && <NotificationsPanel open={notifOpen} onOpenChange={setNotifOpen} />}
    </DropdownMenu>
  );
}

/**
 * MobileScrollAwayBar — two-row phone top bar (owner-chosen mockup,
 * option 3): row one is the logo + name with the avatar at the end, row
 * two is a full-width search pill. Cloud sync (sm+) and
 * the PWA install button keep their row-one places when they appear, so
 * no affordance is lost to the new shape. Hides when the user scrolls
 * down and reappears on scroll up (Instagram-style collapse).
 *
 * The bar is a normal flex child of <main> (not absolute) so content
 * flows below it naturally. When it collapses (height → 0, opacity → 0),
 * the content below moves up to fill the space.
 *
 * The scroll listener attaches to the .osler-page scroll container,
 * found via document.querySelector (the bar is a sibling of .osler-page
 * inside <main>, not a parent, so we search from the document root).
 */
function MobileScrollAwayBar({
  view,
  cloudSession,
  username,
  syncStatus,
  isDark,
  onSearchOpen,
  onToggleTheme,
  onSignOut,
}: {
  /** Active view — re-finds the scroll container whenever it changes. */
  view: OslerView;
  cloudSession: CloudSession | null;
  username?: string | null;
  syncStatus: CloudSyncStatus;
  isDark: boolean;
  onSearchOpen: () => void;
  onToggleTheme: () => void;
  onSignOut: () => void;
}) {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const immersive = useImmersiveMode();
  // Hysteresis hide-on-scroll — immune to short-scroll flapping, phantom
  // clamp deltas, and momentum jitter (see useHideOnScroll). reservePx is the
  // layout this bar gives back when it collapses, and it is 0 now: the bar
  // floats over the page, so hiding it reclaims nothing. Claiming 54 here
  // would let the controller think a page has 54px more room than it does and
  // collapse chrome on a page that cannot take it.
  const hidden = useHideOnScroll(view, { reservePx: 0 });

  // Scroll-edge divider. The bar floats over the page, so a hairline under it
  // is only honest once content has actually slid beneath it: at rest the bar
  // and the page are one surface, and the line fades in on the first scrolled
  // pixel, out again at the top (iOS scroll-edge behaviour). Written straight
  // to the DOM attribute, not React state — this runs on every scroll frame
  // and a re-render per frame would cost more than the border is worth.
  const barRef = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    let frame = 0;
    let scrolled: boolean | null = null;
    const read = () => {
      frame = 0;
      const el = document.querySelector(".osler-page") as HTMLElement | null;
      const next = !!el && el.scrollTop > 0;
      if (next !== scrolled) {
        scrolled = next;
        bar.dataset.scrolled = next ? "true" : "false";
      }
    };
    const onScroll = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (!target?.classList?.contains("osler-page")) return;
      if (frame) return;
      frame = requestAnimationFrame(read);
    };
    read();
    document.addEventListener("scroll", onScroll, {
      capture: true,
      passive: true,
    });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      document.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [view]);

  return (
    <Motion.div
      ref={barRef}
      // Remount per view so the bar is always freshly expanded on arrival.
      // Without this, navigating while hidden played the 200ms expand tween
      // mid-transition, shifting the incoming page's layout as it painted.
      key={view}
      initial={false}
      animate={{
        height: hidden || immersive ? 0 : "auto",
        opacity: hidden || immersive ? 0 : 1,
      }}
      transition={MOTION_TRANSITION.collapseBar}
      className={cn(
        // Floating, not in-flow: the page scrolls the full height of the screen
        // and its content passes UNDER this bar (the scroller's top padding
        // keeps the first row below it), which is what makes the top scroll
        // edge fade mean something. Absolute rather than fixed so it stays
        // inside the shell and cannot escape the view-transition snapshot.
        // Flat and full-width, not a capsule — .osler-mobile-topbar owns
        // the geometry (top offset folding --osler-top-inset, page-coloured
        // material); inset-x-0 here is the no-CSS floor. .osler-wco-bar
        // keeps the strip draggable and the caption controls clear in a
        // narrow Window Controls Overlay window, where this bar — not the
        // hidden desktop header — owns the top.
        "osler-vt-mobile-topbar osler-mobile-topbar osler-wco-bar osler-chrome-surface md:hidden absolute inset-x-0 z-40 overflow-hidden",
        // contain scopes the per-frame layout invalidation of the height
        // tween to this subtree; pointer-events-none keeps the collapsed
        // (invisible) content out of hit-testing.
        "[contain:layout_paint]",
        (hidden || immersive) && "pointer-events-none",
      )}
      inert={hidden || immersive ? true : undefined}
      aria-hidden={hidden || immersive || undefined}
    >
      {/* .osler-titlebar-safe-x reserves the WCO caption-controls column
          (physical padding-right, only under data-wco) so the user menu
          never sits under the native buttons. Two rows, 105px in total
          (8 + 36 + 8 + 40 + 12 + 1px hairline) — --osler-mobile-header-h
          in globals.css
          carries the same sum for the scroller reserve beneath the bar. */}
      <div className="osler-titlebar-safe-x flex flex-col gap-2 px-4 pt-2 pb-3">
        {/* Row one: logo + name at the start, avatar at the end. */}
        <div className="h-9 flex items-center gap-1">
          <button
            onClick={() => navigate("dashboard")}
            aria-label={t("app.name")}
            className="flex h-9 min-w-9 items-center gap-2 shrink-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <OslerMark variant="line" className="size-6 text-primary shrink-0" />
            <span className="text-base font-semibold leading-tight truncate">
              {t("app.name")}
            </span>
          </button>

          <div className="flex-1" />

          {/* Cloud sync indicator — sm+ only (hidden on phones, as before) */}
          {cloudSession && (
            <button
              onClick={() => navigate("settings", { section: "account" })}
              aria-label={t("settings.account.syncTitle")}
              title={syncStatus === "synced" ? t("settings.account.syncSynced") : syncStatus === "syncing" ? t("settings.account.syncSyncing") : syncStatus === "error" ? t("settings.account.syncError") : syncStatus === "off" ? t("settings.account.syncOff") : t("settings.account.syncOffline")}
              className="hidden sm:flex items-center gap-1.5 h-8 px-2 rounded-full border border-border bg-muted/40 hover:bg-muted/60 transition-colors shrink-0"
            >
              <span className={cn("size-2 rounded-full shrink-0", syncStatus === "synced" ? "bg-success" : syncStatus === "syncing" ? "bg-warning animate-pulse" : syncStatus === "error" ? "bg-destructive" : "bg-muted")} />
              <Cloud className="size-3.5 text-muted-foreground" />
            </button>
          )}

          {/* PWA install */}
          <PwaInstallButton />

          {/* User menu */}
          <UserMenu
            cloudSession={cloudSession}
            username={username}
            isDark={isDark}
            onToggleTheme={onToggleTheme}
            onSignOut={onSignOut}
            hideChevron
            largeAvatar
          />
        </div>

        {/* Row two: full-width search pill — opens the mobile search
            sheet. No aria-label: the visible placeholder text names the
            button (an aria-label here must contain that text, ellipsis
            included). */}
        <button
          data-osler-mobile-search=""
          onClick={onSearchOpen}
          className="flex items-center gap-2.5 h-10 w-full px-3.5 rounded-full border border-border bg-muted/40 hover:bg-muted/60 transition-colors text-sm text-muted-foreground"
        >
          <Search className="size-4 shrink-0" />
          <span className="flex-1 text-start truncate">
            {t("search.mobilePlaceholder")}
          </span>
        </button>
      </div>
    </Motion.div>
  );
}