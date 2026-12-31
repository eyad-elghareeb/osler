"use client";

/**
 * ContentContextMenu — app-wide custom right-click / long-press menu for
 * the content area, giving users faster access to the actions that matter
 * while studying: Share, Copy link, Export PDF (when an article reader
 * that supports it is open), and offline Download — plus Copy for the
 * current text selection.
 *
 * Deep links: when the event originates inside an element carrying
 * `data-ctx-link` (see `@/lib/osler/deep-link`), "Share" / "Copy link"
 * target that specific content (e.g. `/qbank?uid=…`) instead of the
 * current page, so links open the content directly.
 *
 * Pack/folder actions: elements carrying `data-ctx-export="<uid>"` (pack
 * and folder cards) resolve the uid against the cached category trees.
 * "Export as PDF" opens the QBank pack export dialog for it; "Download"
 * precaches the pack — or every leaf pack under a folder — through the
 * service worker so the whole folder works offline.
 *
 * Implementation notes:
 *   • Listens for `contextmenu` on document (and synthesizes one from a
 *     500ms touch long-press, which iOS Safari never fires) but only claims
 *     events that originate inside <main>. Native inputs, textareas,
 *     editable surfaces (Milkdown editors) and elements marked
 *     [data-native-context-menu] keep the browser menu.
 *   • "Export PDF" delegates to the article-view registry — see
 *     `article-view-registry.ts` — so it appears only when a reader that
 *     supports it is open.
 *   • The menu renders at z-[110], above every app overlay (dialogs z-50,
 *     article modal z-[60], mermaid viewer z-[80]) and above the
 *     translation panel (z-[100], later in the DOM — at equal z it
 *     covered a menu opened over it).
 */

import { useEscapeLayer } from "@/lib/osler/escape-stack";
import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import { Copy, Link2, Share2, FileDown, Download, Languages, X, Loader2, Blocks } from "lucide-react";
import { useI18n } from "./i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { useContentCache } from "@/hooks/use-content-cache";
import { cn } from "@/lib/utils";
import { menuNavTarget } from "@/lib/osler/menu-nav";
import type { StringKey } from "@/lib/osler/i18n";
import { haptic } from "@/lib/osler/native";
import { getArticleViewContext } from "@/lib/osler/article-view-registry";
import { resolveContentLink, absoluteDeepLink, type ResolvedContentLink } from "@/lib/osler/deep-link";
import { enabledEngines } from "@/lib/osler/config";
import { findNodeByUid, flattenTree, getCachedCategoryTree, loadCategoryTree, nodeUrls } from "@/lib/osler/content";
import type { ContentTreeNode } from "@/lib/osler/types";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { getPaidState, usePaidProtection } from "@/lib/osler/paid-protection";
import { streamInstanceChat } from "@/lib/osler/ai-instance";
import { TRANSLATE_MAX_CHARS, translateMessages, translateTargetFor, type TranslateTarget } from "@/lib/osler/translate-selection";
import { localizedText, runSurfaceAction, usePluginSurfaces } from "@plugins/_host/surfaces";
import { useOslerRouter } from "@/lib/osler/navigation";

/** Keeps the native menu alive for editing surfaces and explicit opt-outs. */
function shouldKeepNativeMenu(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== "function") return true;
  return !!el.closest(
    "input, textarea, select, [contenteditable]:not([contenteditable='false']), [data-native-context-menu]",
  );
}

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/**
 * Resolve a pack/folder uid against every enabled engine's category tree —
 * synchronous cached trees first, then one live manifest load per engine.
 * Null when the uid isn't found anywhere (stale card, unloaded hub).
 */
async function resolveExportNode(uid: string): Promise<ContentTreeNode | null> {
  const engines = enabledEngines();
  for (const type of engines) {
    try {
      const cached = getCachedCategoryTree(type);
      if (cached) {
        const node = findNodeByUid(cached, uid);
        if (node) return node;
      }
    } catch {
      /* fall through to live loads */
    }
  }
  for (const type of engines) {
    try {
      const node = findNodeByUid(await loadCategoryTree(type), uid);
      if (node) return node;
    } catch {
      /* missing manifest — not this engine */
    }
  }
  return null;
}

export function ContentContextMenu() {
  const { t, rtl, lang } = useI18n();
  const { navigate } = useOslerRouter();
  const pluginSurfaces = usePluginSurfaces();
  // Selection preview: a webhook item that would receive the selected text
  // first turns into an explicit send/cancel row. Nothing is sent on the
  // first click, and the server drops the selection unless the student
  // consented to ui.contextSelection for that plugin.
  const [confirmSelection, setConfirmSelection] = React.useState<string | null>(null);
  const { toast } = useToast();
  const [open, setOpen] = React.useState(false);
  const [pos, setPos] = React.useState({ x: 0, y: 0 });
  const [hasSelection, setHasSelection] = React.useState(false);
  const [contentLink, setContentLink] = React.useState<ResolvedContentLink | null>(null);
  /** Pack/folder uid under the cursor (`data-ctx-export`) — "Export as PDF"
   *  opens the QBank pack export dialog for it via `osler-pack-export-request`. */
  const [exportUid, setExportUid] = React.useState<string | null>(null);
  /** Resolved pack/folder node for the offline "Download" item (branch nodes
   *  download every leaf pack underneath). Resolved async on open. */
  const [downloadNode, setDownloadNode] = React.useState<ContentTreeNode | null>(null);
  const resolveRef = React.useRef(0);
  /** Selection text captured at open: focusing the first menu item (and
   *  the click on Copy) can collapse the page selection before Copy runs. */
  const selectionTextRef = React.useRef("");
  const openRef = React.useRef(false);
  const { protection } = usePaidProtection();
  /** Translation result panel (selection -> Arabic/English via the
   *  instance AI `translate` feature). Null when closed. */
  const [translation, setTranslation] = React.useState<{
    target: TranslateTarget; text: string; loading: boolean; error: boolean;
  } | null>(null);
  const translateAbortRef = React.useRef<AbortController | null>(null);
  const closeTranslation = React.useCallback(() => {
    translateAbortRef.current?.abort();
    translateAbortRef.current = null;
    setTranslation(null);
  }, []);
  useEscapeLayer(!!translation, () => { closeTranslation(); return true; });
  const { precache, swReady } = useContentCache();
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  /** Focused element before the menu opened, so closing can hand focus back. */
  const returnFocusRef = React.useRef<HTMLElement | null>(null);

  const close = React.useCallback(() => {
    openRef.current = false;
    resolveRef.current += 1;
    setConfirmSelection(null);
    setOpen(false);
  }, []);

  // Paid menu protection arriving while the menu is open (the pack
  // finished loading under it) takes the menu down with it.
  React.useEffect(() => {
    if (protection.menu && openRef.current) close();
  }, [protection.menu, close]);

  // Copy protection arriving while a translation is open (or still
  // streaming) takes the panel down too: the selection it shows was
  // sent to the AI provider, and its copy button would hand the
  // protected text back out.
  React.useEffect(() => {
    if (protection.copy) closeTranslation();
    // A pending plugin-selection confirm shows the selection preview:
    // copy protection takes that down too.
    if (protection.copy) setConfirmSelection(null);
  }, [protection.copy, closeTranslation]);

  const openAt = React.useCallback((clientX: number, clientY: number, target: EventTarget | null) => {
    // Paid protection: the server asked for no context menu on this
    // content. The document blocker in paid-protection registers after
    // this menu's listener, so preventDefault there arrives too late —
    // and the touch long-press never fires contextmenu at all. Both
    // doors check here.
    if (getPaidState().protection.menu) return;
    const sel = window.getSelection();
    const selectionText = sel && !sel.isCollapsed ? sel.toString() : "";
    selectionTextRef.current = selectionText;

    haptic("selection");
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null;
    setHasSelection(!!selectionText.trim());
    setContentLink(resolveContentLink(target));
    const uid = (target as HTMLElement | null)?.closest?.("[data-ctx-export]")?.getAttribute("data-ctx-export") ?? null;
    setExportUid(uid);
    // Resolve the pack/folder node for the offline Download item — cached
    // trees first (the hub under the cursor already loaded its own), then a
    // live manifest load per engine. Stale resolutions are dropped so a fast
    // reopen can't arm the item for the wrong card.
    setDownloadNode(null);
    // Every open invalidates the previous resolution, uid or not: a
    // slow resolve from the last card must not arm Download in a menu
    // opened somewhere with no pack under the cursor.
    const req = (resolveRef.current += 1);
    if (uid) {
      void (async () => {
        const node = await resolveExportNode(uid);
        if (resolveRef.current === req) setDownloadNode(node);
      })();
    }
    // Clamp with an estimated menu size; the frame below refines it.
    const x = Math.min(clientX, window.innerWidth - 230);
    const y = Math.min(clientY, window.innerHeight - 210);
    setPos({ x: Math.max(8, x), y: Math.max(8, y) });
    openRef.current = true;
    setOpen(true);
  }, []);

  // Claim right-clicks inside the content region.
  React.useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.defaultPrevented || shouldKeepNativeMenu(target)) return;
      if (!target?.closest("main")) return;

      e.preventDefault();
      // Keyboard invocation (Shift+F10 / Menu key) reports 0,0 in some
      // browsers: anchor to the focused element instead of the corner.
      if (e.clientX === 0 && e.clientY === 0 && target) {
        const r = target.getBoundingClientRect();
        openAt(r.left, r.bottom, e.target);
      } else {
        openAt(e.clientX, e.clientY, e.target);
      }
    };

    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, [openAt]);

  // Touch long-press → same menu (iOS Safari never fires `contextmenu`).
  // The gesture is cancelled by movement (scroll / swipe) or lifting early,
  // and the synthetic click that follows the hold is swallowed so the card
  // underneath doesn't navigate. The swallow self-expires: on Android the
  // native long-press contextmenu means no click follows at all, so the
  // blocker must not eat the user's next deliberate tap.
  React.useEffect(() => {
    let timer: number | null = null;
    let startX = 0;
    let startY = 0;

    const swallowNextClick = () => {
      const block = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
      };
      document.addEventListener("click", block, { capture: true, once: true });
      window.setTimeout(() => document.removeEventListener("click", block, { capture: true }), 600);
    };

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        // A second finger is a pinch, not a hold: cancel the timer the
        // first finger started or the menu opens mid-zoom.
        clearTimer();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (shouldKeepNativeMenu(target) || !target?.closest("main")) return;
      // Quiz sessions own the long-press gesture (option strikethrough) —
      // a competing menu on the same hold would cover the choice and eat
      // the next tap via the click-swallow. Desktop right-click there still
      // reaches the choice's own onContextMenu (it preventDefaults, so this
      // menu stands down via defaultPrevented).
      if (target?.closest?.("[data-suppress-ctx-longpress]")) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      timer = window.setTimeout(() => {
        timer = null;
        // Android fires the native contextmenu for the same hold, which
        // already opened the menu: opening again would recapture the
        // menu item as the focus-return target and lose focus on close.
        if (openRef.current) return;
        openAt(startX, startY, e.target);
        swallowNextClick();
      }, LONG_PRESS_MS);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (timer === null) return;
      const touch = e.touches[0];
      if (Math.abs(touch.clientX - startX) > LONG_PRESS_SLOP_PX || Math.abs(touch.clientY - startY) > LONG_PRESS_SLOP_PX) {
        clearTimer();
      }
    };

    const onTouchEnd = () => clearTimer();

    document.addEventListener("touchstart", onTouchStart, { passive: true });
    document.addEventListener("touchmove", onTouchMove, { passive: true });
    document.addEventListener("touchend", onTouchEnd);
    document.addEventListener("touchcancel", onTouchEnd);
    return () => {
      clearTimer();
      document.removeEventListener("touchstart", onTouchStart);
      document.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("touchend", onTouchEnd);
      document.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [openAt]);

  // Keyboard contract of `role="menu"`: focus enters the menu, the arrow keys
  // and Home/End walk the items, and closing hands focus back where it was.
  React.useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(raf);
      const back = returnFocusRef.current;
      returnFocusRef.current = null;
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, [open]);

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Tab") {
      // Tab is not a menu key: let it move on, and take the menu with it.
      close();
      return;
    }
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = menuNavTarget(e.key, current, items.length);
    if (next === null) return;
    e.preventDefault();
    items[next]?.focus({ preventScroll: true });
  };

  useEscapeLayer(open, () => { close(); return true; });
  // Close on click-away, scroll, or resize (Escape via the shared stack).
  React.useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      close();
      // Dismissing by tapping away must not also activate the card
      // underneath (native menus swallow that click). Right-click is
      // exempt: its contextmenu reopens the menu at the new spot.
      if (e.button === 0) {
        const block = (ev: MouseEvent) => {
          ev.preventDefault();
          ev.stopPropagation();
        };
        document.addEventListener("click", block, { capture: true, once: true });
        window.setTimeout(() => document.removeEventListener("click", block, { capture: true }), 600);
      }
    };
    const onScrollOrResize = () => close();
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [open, close]);

  // Refine the clamped position once the real menu size is known. The
  // download item resolves async and grows the menu after it opens, so
  // re-clamp when the item count changes too - otherwise a menu opened at
  // the bottom edge gains a row that paints off-screen.
  React.useEffect(() => {
    if (!open || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    setPos((p) => {
      const x = Math.max(8, Math.min(p.x, window.innerWidth - rect.width - 8));
      const y = Math.max(8, Math.min(p.y, window.innerHeight - rect.height - 8));
      return x === p.x && y === p.y ? p : { x, y };
    });
  }, [open, downloadNode, hasSelection, pluginSurfaces.actions, confirmSelection]);

  const runAction = async (action: () => Promise<void> | void, successKey?: StringKey) => {
    close();
    try {
      await action();
      if (successKey) toast({ title: t(successKey) });
    } catch (err) {
      // Dismissing the native share sheet rejects with AbortError:
      // that is the user changing their mind, not a failure.
      if (err instanceof DOMException && err.name === "AbortError") return;
      console.error("[osler/context-menu] action failed:", err);
      toast({ title: t("contextMenu.actionFailed"), variant: "destructive" });
    }
  };

  const currentLink = () => {
    if (contentLink) return contentLink.href;
    const viewLink = getArticleViewContext()?.link;
    if (viewLink) return absoluteDeepLink(viewLink);
    // Normalize the current URL through absoluteDeepLink so copied links
    // always carry the canonical trailing slash (`/library/?article=…`).
    return absoluteDeepLink(window.location.pathname + window.location.search);
  };
  const currentTitle = () => contentLink?.title ?? getArticleViewContext()?.title ?? document.title;

  const copySelection = () => {
    // Re-check at action time: protection arriving while the menu is
    // open hides the item on re-render, but a click already in flight
    // must not copy protected text.
    if (getPaidState().protection.copy) { close(); return; }
    return runAction(async () => {
      await navigator.clipboard.writeText(selectionTextRef.current);
    }, "contextMenu.copied");
  };

  const translateSelection = () => {
    // Same re-check as Copy: translating sends the selection to the
    // AI provider, so protection arriving mid-menu stops it too.
    if (getPaidState().protection.copy) { close(); return; }
    const text = selectionTextRef.current.trim();
    close();
    if (!text) return;
    if (text.length > TRANSLATE_MAX_CHARS) {
      toast({ title: t("contextMenu.translationTooLong"), variant: "destructive" });
      return;
    }
    const target = translateTargetFor(text);
    // A second translation supersedes the first: abort it, and guard
    // every state write by controller identity so a late delta from
    // the old stream cannot append into the new panel.
    translateAbortRef.current?.abort();
    const controller = new AbortController();
    translateAbortRef.current = controller;
    const current = () => translateAbortRef.current === controller;
    setTranslation({ target, text: "", loading: true, error: false });
    void (async () => {
      try {
        await streamInstanceChat({
          feature: "translate",
          messages: translateMessages(text, target),
          signal: controller.signal,
          onDelta: (delta) => { if (current()) setTranslation((cur) => (cur ? { ...cur, text: cur.text + delta } : cur)); },
        });
        // An empty stream is a failure, not a spinner that never ends.
        if (current()) {
          setTranslation((cur) => (cur ? { ...cur, loading: false, error: !cur.text.trim() } : cur));
        }
      } catch (err) {
        if (controller.signal.aborted || !current()) return;
        console.error("[osler/context-menu] translation failed:", err);
        setTranslation((cur) => (cur ? { ...cur, loading: false, error: true } : cur));
      }
    })();
  };

  const copyLink = () =>
    runAction(async () => {
      await navigator.clipboard.writeText(currentLink());
    }, "contextMenu.linkCopied");

  const share = () =>
    runAction(async () => {
      const url = currentLink();
      const title = currentTitle();
      if (navigator.share) {
        await navigator.share({ title, url });
      } else {
        await navigator.clipboard.writeText(url);
        toast({ title: t("contextMenu.linkCopied") });
      }
    });

  const exportPdf = () =>
    runAction(() => {
      if (exportUid) {
        window.dispatchEvent(new CustomEvent("osler-pack-export-request", { detail: { uid: exportUid } }));
        return;
      }
      getArticleViewContext()?.requestExportPdf?.();
    });

  // Offline download — precaches the resolved pack, or every leaf pack under
  // a folder, through the service worker. Fire-and-forget per pack (the SW
  // reports progress/completion to the mounted cache buttons); the menu only
  // confirms the kickoff with a count. Toasts are manual here because the
  // message carries the pack count.
  const downloadOffline = () =>
    runAction(async () => {
      if (!downloadNode) throw new Error("unresolved node");
      const leaves = downloadNode.items.length > 0 ? flattenTree([downloadNode]) : [downloadNode];
      const jobs = leaves
        .map((leaf) => ({ packId: leaf.uid, urls: nodeUrls(leaf) }))
        .filter((job) => job.urls.length > 0);
      if (jobs.length === 0) {
        toast({ title: t("contextMenu.downloadEmpty") });
        return;
      }
      for (const job of jobs) precache(job.packId, job.urls);
      toast({ title: t("contextMenu.downloadStarted", { n: jobs.length }) });
    });

  const article = open ? getArticleViewContext() : null;
  const canShare = typeof navigator !== "undefined" && "share" in navigator;
  const canExportPdf = !!article?.requestExportPdf || !!exportUid;
  const isFolderDownload = !!downloadNode && downloadNode.items.length > 0;

  // Defense in depth (the server re-checks): only actions whose plugin
  // consented to ui.contextMenu and whose context-menu surface the
  // student left on. Fair cap: round-robin per plugin, 3 total, so one
  // plugin cannot crowd the others out. Under copy protection with a
  // selection, non-widget plugin items hide exactly like Copy/Translate
  // — they would receive the protected text.
  // Most host widgets only open a surface (calculator) and never see
  // the selection. The Google Translate widget SENDS the selection to
  // Google, so it is treated like every other selection-sending item:
  // hidden under copy protection, explicit confirm showing the host.
  const sendsSelection = (action: (typeof pluginSurfaces.actions)[number]) =>
    action.kind !== "widget" || action.target === "google-translate";
  const pluginItems = (() => {
    const eligible = pluginSurfaces.actions.filter((action) =>
      action.slot === "context.menu" && action.pluginId
      && action.kind !== "anki-export"
      && (action.pluginPermissions?.includes("ui.contextMenu") ?? false)
      && action.pluginSurfaces?.contextMenu !== false
      && !(protection.copy && hasSelection && sendsSelection(action))
      && !(action.target === "google-translate" && !hasSelection));
    const byPlugin = new Map<string, typeof eligible>();
    for (const action of eligible) {
      const list = byPlugin.get(action.pluginId!) ?? [];
      list.push(action);
      byPlugin.set(action.pluginId!, list);
    }
    const picked: typeof eligible = [];
    for (let round = 0; picked.length < 3; round += 1) {
      let added = false;
      for (const list of byPlugin.values()) {
        if (picked.length >= 3) break;
        if (list[round]) { picked.push(list[round]); added = true; }
      }
      if (!added) break;
    }
    return picked;
  })();
  const pluginActionHost = (action: (typeof pluginItems)[number]): string | null => {
    if (action.kind === "link" && action.target) {
      try { return new URL(action.target).host; } catch { return null; }
    }
    if (action.kind === "webhook" || action.target === "google-translate") {
      return action.networkDomains?.length ? action.networkDomains.join(", ") : null;
    }
    return null;
  };
  const runPluginItem = (action: (typeof pluginItems)[number], confirmed = false) => {
    const selection = selectionTextRef.current.trim();
    const key = `${action.pluginId}:${action.id}`;
    // Re-check at action time, like Copy: protection arriving while
    // the menu is open must not let the selection out.
    if (getPaidState().protection.copy && selection && sendsSelection(action)) {
      close();
      return;
    }
    // Anything that sends data out, writes progress, opens an external
    // link, or is destructive needs the explicit confirm row first —
    // confirm is never derived from action.destructive itself.
    const needsConfirm = sendsSelection(action) && action.kind !== "page";
    if (needsConfirm && !confirmed) {
      setConfirmSelection(key);
      return;
    }
    close();
    void (async () => {
      try {
        // Host-widget/page actions only open a surface: the selection
        // and pack context never leave the device for them. Selection
        // + packUid go out only after the explicit confirm above.
        const result = await runSurfaceAction(action.pluginId!, action.id, {
          surface: "contextMenu",
          selection: needsConfirm && selection ? selection : undefined,
          packUid: needsConfirm ? exportUid ?? undefined : undefined,
          confirm: confirmed,
        });
        if (result.kind === "page") navigate("plugin-page", { plugin: result.pluginId, pluginPage: result.pageId });
        else if (result.kind === "link") window.open(result.href, "_blank", "noopener,noreferrer");
        else if (result.kind === "widget") { /* opened by runSurfaceAction */ }
        else if (result.kind === "progress") {
          toast({ title: t(result.written > 0 ? "plugins.progressDone" : "plugins.nothingQueued") });
        } else {
          toast({ title: t(result.queued > 0 ? "plugins.actionQueued" : "plugins.nothingQueued") });
        }
      } catch {
        toast({ title: t("plugins.failed"), variant: "destructive" });
      }
    })();
  };

  const items: Array<{
    key: string;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    onSelect: () => void;
    show: boolean;
    disabled?: boolean;
  }> = [
    { key: "copy", label: t("contextMenu.copy"), icon: Copy, onSelect: copySelection, show: hasSelection && !protection.copy },
    {
      key: "translate",
      label: t(translateTargetFor(selectionTextRef.current) === "ar" ? "contextMenu.translateToArabic" : "contextMenu.translateToEnglish"),
      icon: Languages,
      onSelect: translateSelection,
      // Translating a protected selection sends it to the AI provider:
      // the copy switch governs it exactly like Copy itself.
      show: hasSelection && !protection.copy,
    },
    { key: "copyLink", label: t("contextMenu.copyLink"), icon: Link2, onSelect: copyLink, show: true },
    { key: "share", label: t("contextMenu.share"), icon: Share2, onSelect: share, show: canShare },
    { key: "exportPdf", label: t("contextMenu.exportPdf"), icon: FileDown, onSelect: exportPdf, show: canExportPdf && !protection.print },
    {
      key: "download",
      label: isFolderDownload ? t("contextMenu.downloadFolder") : t("cache.download"),
      icon: Download,
      onSelect: downloadOffline,
      // Service-worker caching only — no SW (dev/unsupported), no item.
      show: !!downloadNode && swReady,
    },
  ];
  const visibleItems = items.filter((item) => item.show);
  // Panel clamp: a fixed innerHeight-260 top with a viewport-tall
  // max-height painted the panel's lower half off-screen on short
  // viewports. Top and max-height now agree.
  const panelTop = typeof window === "undefined"
    ? 8
    : Math.max(8, Math.min(pos.y, window.innerHeight - 280));

  return (
    <>
    <AnimatePresence>
      {open && (visibleItems.length > 0 || pluginItems.length > 0) && (
        <Motion.div
          ref={menuRef}
          initial={{ opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.96 }}
          transition={MOTION_TRANSITION.fast}
          className="fixed z-[110] min-w-[210px] max-w-[calc(100vw-1rem)] rounded-xl border border-border bg-popover text-popover-foreground shadow-e4 p-1.5"
          style={{ left: pos.x, top: pos.y, transformOrigin: rtl ? "top right" : "top left" }}
          role="menu"
          aria-label={t("contextMenu.label")}
          onKeyDown={onMenuKeyDown}
          onContextMenu={(e) => e.preventDefault()}
        >
          {visibleItems.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              onClick={() => {
                haptic("light");
                void item.onSelect();
              }}
              className={cn(
                "w-full flex items-center gap-2.5 px-3 min-h-9 rounded-lg text-sm text-start transition-colors osler-touch-target",
                "text-foreground hover:bg-primary/10 hover:text-primary-bright focus-visible:bg-primary/10 focus-visible:text-primary-bright focus-visible:outline-none",
              )}
            >
              <item.icon className="size-4 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
            </button>
          ))}
          {pluginItems.length ? (
            <>
              <div role="separator" className="my-1 border-t border-border" />
              {pluginItems.map((action) => {
                const key = `${action.pluginId}:${action.id}`;
                const confirming = confirmSelection === key;
                const pluginName = localizedText(action.pluginName, lang) || action.pluginId!;
                const host = pluginActionHost(action);
                const selection = selectionTextRef.current.trim();
                if (confirming) {
                  return (
                    <div key={key} role="menuitem" className="max-w-[320px] space-y-2 rounded-lg px-3 py-2 text-sm">
                      <p dir="auto" className="break-words font-medium">
                        {selection && sendsSelection(action)
                          ? t("plugins.selectionConfirm", { name: pluginName })
                          : t("plugins.actionConfirm", { action: localizedText(action.label, lang), name: pluginName })}
                      </p>
                      {host ? (
                        <p dir="ltr" className="break-all text-xs text-muted-foreground">
                          {t("plugins.actionDestination", { host })}
                        </p>
                      ) : null}
                      {selection && sendsSelection(action) ? (
                        <p dir="auto" className="max-h-20 overflow-hidden break-words rounded-md bg-muted/60 p-2 text-xs text-muted-foreground">
                          {selection.length > 160 ? `${selection.slice(0, 160)}…` : selection}
                        </p>
                      ) : null}
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => { haptic("light"); runPluginItem(action, true); }}
                          className="min-h-9 flex-1 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground osler-touch-target"
                        >
                          {selection ? t("plugins.selectionSend") : t("plugins.confirmAction")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmSelection(null)}
                          className="min-h-9 rounded-lg border border-border px-3 text-sm osler-touch-target"
                        >
                          {t("plugins.cancel")}
                        </button>
                      </div>
                    </div>
                  );
                }
                return (
                  <button
                    key={key}
                    type="button"
                    role="menuitem"
                    onClick={() => { haptic("light"); runPluginItem(action); }}
                    className="flex min-h-9 w-full items-center gap-2.5 rounded-lg px-3 py-1 text-start text-sm text-foreground transition-colors osler-touch-target hover:bg-primary/10 hover:text-primary-bright focus-visible:bg-primary/10 focus-visible:text-primary-bright focus-visible:outline-none"
                  >
                    <Blocks className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span dir="auto" className="block truncate">{localizedText(action.label, lang)}</span>
                      <span dir="auto" className="block truncate text-xs text-muted-foreground">{pluginName}</span>
                    </span>
                  </button>
                );
              })}
            </>
          ) : null}
        </Motion.div>
      )}
    </AnimatePresence>
    <AnimatePresence>
      {translation && (
        <Motion.div
          initial={{ opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.96 }}
          transition={MOTION_TRANSITION.fast}
          className="fixed z-[100] w-[min(420px,calc(100vw-1rem))] overflow-y-auto rounded-xl border border-border bg-popover text-popover-foreground shadow-e4 p-3"
          style={{
            left: Math.max(8, Math.min(pos.x, window.innerWidth - 428)),
            top: panelTop,
            maxHeight: `calc(100dvh - ${panelTop + 8}px)`,
            transformOrigin: rtl ? "top right" : "top left",
          }}
          role="dialog"
          aria-modal="false"
          aria-label={t("contextMenu.translate")}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="mb-2 flex items-center gap-2">
            <Languages className="size-4 text-muted-foreground" />
            <span className="flex-1 text-sm font-medium">
              {t(translation.target === "ar" ? "contextMenu.translateToArabic" : "contextMenu.translateToEnglish")}
            </span>
            {translation.text && !translation.error && (
              <button
                type="button"
                aria-label={t("contextMenu.copyTranslation")}
                title={t("contextMenu.copyTranslation")}
                onClick={() => {
                  haptic("light");
                  void navigator.clipboard.writeText(translation.text)
                    .then(() => toast({ title: t("contextMenu.copied") }))
                    .catch(() => toast({ title: t("contextMenu.actionFailed"), variant: "destructive" }));
                }}
                className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
              >
                <Copy className="size-4" />
              </button>
            )}
            <button
              type="button"
              aria-label={t("common.close")}
              onClick={closeTranslation}
              className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target"
            >
              <X className="size-4" />
            </button>
          </div>
          {translation.error ? (
            <p className="text-sm text-destructive">{t("contextMenu.translationFailed")}</p>
          ) : translation.text ? (
            <p dir="auto" aria-live="polite" className="max-h-[40vh] overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed">
              {translation.text}
            </p>
          ) : (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> {t("contextMenu.translating")}
            </p>
          )}
        </Motion.div>
      )}
    </AnimatePresence>
    </>
  );
}
