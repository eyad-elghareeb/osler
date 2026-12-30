"use client";

/**
 * Drawing-page editor — the host-rendered surface of the official
 * `osler.excalidraw` plugin (Eyad, 2026-12-30). NotesStudio mounts this
 * only when the plugin is installed+enabled for the student; the
 * Excalidraw package itself is a lazy dynamic import behind that gate,
 * so students who never install it download none of it.
 *
 * Locks, all of them load-bearing (upstream stored-XSS history):
 * images/embeds/library/collaboration/AI off in UIOptions + a custom
 * main menu with no Open/Library, validateEmbeddable off, paste/drop
 * of files intercepted, and every scene sanitized through the
 * allowlist in excalidraw-scene.ts on save AND load. Fonts are
 * self-hosted (public/excalidraw-assets, copied at build time);
 * EXCALIDRAW_ASSET_PATH is a same-origin constant set before import —
 * no CDN fallback.
 *
 * Autosave: onChange → sanitize → hash of elements only (selection,
 * scroll and zoom never write) → 1.2 s debounce → chunked plugin.data
 * save. Flush on Done/back (via the handle), Escape, tab hide and
 * unmount. The header save state is honest: a failed save stays
 * failed with retry, never green.
 */

import * as React from "react";
import { PenTool, RefreshCw } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useOslerTheme } from "@/components/osler/theme-provider";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { downloadBlob } from "@/lib/osler/download";
import { notes as notesStore } from "@/lib/osler/storage";
import {
  deleteScene as _deleteScene, // re-exported for NotesStudio delete paths
  isPluginGoneError,
  isQuotaError,
  loadScene,
  saveScene,
} from "@/lib/osler/plugins/excalidraw-data";
import {
  elementsHash,
  quotaState,
  sanitizeScene,
  sceneFileText,
  type SanitizedScene,
  type SceneMeta,
} from "@/lib/osler/plugins/excalidraw-scene";

export { _deleteScene as deleteDrawingScene };

export type DrawingSaveState = "loading" | "saved" | "saving" | "failed" | "quota" | "gone";

export interface DrawingSurfaceHandle {
  /** Persist any pending edit now; false = not saved, stay open. */
  flush: () => Promise<boolean>;
  /** Drop pending saves and wait out an in-flight one (before delete). */
  cancelPending: () => Promise<void>;
  retry: () => void;
  exportScene: (kind: "file" | "png" | "svg") => Promise<void>;
}

type LoadState =
  | { status: "loading" }
  | { status: "ready"; scene: SanitizedScene; missing: boolean }
  | { status: "corrupt" }
  | { status: "failed" };

/* The lazy package, typed loosely: its own types are deep and the
 * surface only needs the component + export utils + main menu. */
interface ExcalidrawModule {
  Excalidraw: React.ComponentType<Record<string, unknown>>;
  MainMenu: React.ComponentType<{ children?: React.ReactNode }> & {
    DefaultItems: Record<string, React.ComponentType<Record<string, unknown>>>;
    Separator: React.ComponentType;
  };
  exportToBlob: (opts: Record<string, unknown>) => Promise<Blob>;
  exportToSvg: (opts: Record<string, unknown>) => Promise<SVGSVGElement>;
}

const SAVE_DEBOUNCE_MS = 1200;
const EXPORT_MAX_DIMENSION = 4096;

function exportFileName(title: string, ext: string): string {
  const base = title.trim().replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, "-").slice(0, 80)
    .replace(/^-+|-+$/g, "");
  return `${base || "drawing"}.${ext}`;
}

export const ExcalidrawSurface = React.forwardRef<DrawingSurfaceHandle, {
  noteId: string;
  title: string;
  onSaveState: (state: DrawingSaveState) => void;
  onRequestClose: () => void;
  onDeletedElsewhere: () => void;
}>(function ExcalidrawSurface({ noteId, title, onSaveState, onRequestClose, onDeletedElsewhere }, ref) {
  const { t, lang } = useI18n();
  const { isDark } = useOslerTheme();
  const { toast } = useToast();
  const [load, setLoad] = React.useState<LoadState>({ status: "loading" });
  const [mod, setMod] = React.useState<ExcalidrawModule | null>(null);
  const [reloadTick, setReloadTick] = React.useState(0);

  const apiRef = React.useRef<{ getAppState: () => Record<string, unknown> } | null>(null);
  const metaRef = React.useRef<SceneMeta | null>(null);
  const savedHashRef = React.useRef<string>("");
  const pendingRef = React.useRef<SanitizedScene | null>(null);
  // Latest sanitized scene on screen, saved or not — export reads this,
  // not the initially loaded scene (stale after the first autosave).
  const currentSceneRef = React.useRef<SanitizedScene | null>(null);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = React.useRef<Promise<boolean> | null>(null);
  const generationRef = React.useRef(0);
  const failedRef = React.useRef(false);
  const quotaWarnedRef = React.useRef(false);
  const titleRef = React.useRef(title);
  titleRef.current = title;
  const onSaveStateRef = React.useRef(onSaveState);
  onSaveStateRef.current = onSaveState;

  const setSaveState = React.useCallback((state: DrawingSaveState) => {
    failedRef.current = state === "failed" || state === "quota" || state === "gone";
    onSaveStateRef.current(state);
  }, []);

  /* ── Load scene + lazy package ─────────────────────────────────── */
  React.useEffect(() => {
    let cancelled = false;
    setLoad({ status: "loading" });
    setSaveState("loading");
    (async () => {
      try {
        // Same-origin constant, set before the package loads so its
        // font loader never reaches for a CDN.
        (window as unknown as Record<string, unknown>).EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/";
        const [result, pkg] = await Promise.all([
          loadScene(noteId),
          (async () => {
            await import("@excalidraw/excalidraw/index.css");
            return import("@excalidraw/excalidraw") as Promise<unknown>;
          })(),
        ]);
        if (cancelled) return;
        setMod(pkg as ExcalidrawModule);
        if (result.status === "corrupt") {
          setLoad({ status: "corrupt" });
          setSaveState("failed");
          return;
        }
        if (result.status === "missing") {
          // A page created moments ago has no scene yet by design; the
          // missing-scene warning is for older pages (other account,
          // backup restore, uninstall/reinstall).
          const record = await notesStore.get(noteId).catch(() => null);
          const fresh = !!record && Date.now() - record.createdAt < 5 * 60_000;
          if (cancelled) return;
          // Excalidraw's dark theme inverts the canvas, so the stored
          // background is always the light-theme colour; seeding a dark
          // colour would render light-on-dark inverted to near-white.
          const scene = sanitizeScene([], "#ffffff");
          metaRef.current = null;
          currentSceneRef.current = scene;
          savedHashRef.current = elementsHash(scene.elements);
          setLoad({ status: "ready", scene, missing: !fresh });
          setSaveState("saved");
          return;
        }
        metaRef.current = result.meta;
        currentSceneRef.current = result.scene;
        savedHashRef.current = elementsHash(result.scene.elements);
        if (result.recovered) toast({ title: t("drawing.recovered") });
        setLoad({ status: "ready", scene: result.scene, missing: false });
        setSaveState("saved");
      } catch {
        if (cancelled) return;
        setLoad({ status: "failed" });
        setSaveState("failed");
      }
    })();
    return () => { cancelled = true; };
    // Theme switches while open go through the `theme` prop, not a
    // reload; the load effect must not re-run on theme change.
  }, [noteId, reloadTick]);

  /* ── Autosave ──────────────────────────────────────────────────── */
  const runSave = React.useCallback(async (): Promise<boolean> => {
    if (inFlightRef.current) {
      const ok = await inFlightRef.current;
      if (!pendingRef.current) return ok;
    }
    const scene = pendingRef.current;
    if (!scene) return !failedRef.current;
    const generation = generationRef.current;
    const holder: { run?: Promise<boolean> } = {};
    const run = (async (): Promise<boolean> => {
      try {
        // Deleted in another tab/device: never resurrect the page or
        // its scene by autosaving over the tombstone.
        const stillThere = await notesStore.get(noteId).catch(() => null);
        if (!stillThere) {
          pendingRef.current = null;
          onDeletedElsewhere();
          return false;
        }
        const result = await saveScene(noteId, scene, metaRef.current);
        if (generation !== generationRef.current) return true;
        metaRef.current = result.meta;
        currentSceneRef.current = scene;
        savedHashRef.current = elementsHash(scene.elements);
        if (pendingRef.current === scene) pendingRef.current = null;
        if (result.indexTotalBytes >= 0 && quotaState(result.indexTotalBytes) === "near"
            && !quotaWarnedRef.current) {
          quotaWarnedRef.current = true;
          toast({ title: t("drawing.quotaNear") });
        }
        setSaveState(pendingRef.current ? "saving" : "saved");
        return true;
      } catch (err) {
        if (generation !== generationRef.current) return false;
        // Keep pendingRef: the edit is on screen, retry must work.
        setSaveState(isQuotaError(err) ? "quota" : isPluginGoneError(err) ? "gone" : "failed");
        return false;
      } finally {
        if (inFlightRef.current === holder.run) inFlightRef.current = null;
      }
    })();
    holder.run = run;
    inFlightRef.current = run;
    return run;
  }, [noteId, onDeletedElsewhere, setSaveState, t, toast]);

  const scheduleSave = React.useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void runSave();
    }, SAVE_DEBOUNCE_MS);
  }, [runSave]);

  const flush = React.useCallback(async (): Promise<boolean> => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    if (!pendingRef.current && !failedRef.current) return true;
    return runSave();
  }, [runSave]);

  // Flush on tab hide / pagehide / unmount — best effort, the debounce
  // is short and Done/back flush deterministically.
  React.useEffect(() => {
    const onHide = () => { if (document.visibilityState === "hidden") void flush(); };
    const onPageHide = () => { void flush(); };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      void flush();
    };
  }, [flush]);

  const handleChange = React.useCallback((elements: unknown, appState: unknown) => {
    const bg = (appState as { viewBackgroundColor?: unknown } | null)?.viewBackgroundColor;
    const scene = sanitizeScene(elements, bg);
    currentSceneRef.current = scene;
    if (elementsHash(scene.elements) === savedHashRef.current && !pendingRef.current) return;
    pendingRef.current = scene;
    setSaveState("saving");
    scheduleSave();
  }, [scheduleSave, setSaveState]);

  /* ── Export ────────────────────────────────────────────────────── */
  const exportScene = React.useCallback(async (kind: "file" | "png" | "svg") => {
    const scene = currentSceneRef.current
      ?? pendingRef.current
      ?? (load.status === "ready" ? load.scene : null);
    if (!scene || !mod) return;
    try {
      if (kind === "file") {
        downloadBlob(
          new Blob([sceneFileText(scene)], { type: "application/json" }),
          exportFileName(titleRef.current, "excalidraw"),
        );
        return;
      }
      const opts = {
        elements: scene.elements,
        appState: { viewBackgroundColor: scene.viewBackgroundColor, exportBackground: true },
        files: {},
        maxWidthOrHeight: EXPORT_MAX_DIMENSION,
      };
      if (kind === "png") {
        const blob = await mod.exportToBlob({ ...opts, mimeType: "image/png" });
        downloadBlob(blob, exportFileName(titleRef.current, "png"));
      } else {
        // Serialized to a blob download only — never injected into the
        // page (no dangerouslySetInnerHTML sink for exported SVG).
        const svg = await mod.exportToSvg({ ...opts, skipInliningFonts: true });
        const text = new XMLSerializer().serializeToString(svg);
        downloadBlob(new Blob([text], { type: "image/svg+xml" }), exportFileName(titleRef.current, "svg"));
      }
      haptic("success");
    } catch {
      haptic("error");
      toast({ title: t("drawing.exportFailed"), variant: "destructive" });
    }
  }, [load, mod, t, toast]);

  React.useImperativeHandle(ref, () => ({
    flush,
    cancelPending: async () => {
      generationRef.current += 1;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      pendingRef.current = null;
      if (inFlightRef.current) await inFlightRef.current.catch(() => false);
    },
    retry: () => {
      if (load.status === "corrupt" || load.status === "failed") {
        setReloadTick((n) => n + 1);
      } else {
        void flush();
      }
    },
    exportScene,
  }), [flush, exportScene, load.status]);

  /* ── Paste/drop/Escape guards ──────────────────────────────────── */
  const refuseFiles = React.useCallback((hasFiles: boolean): boolean => {
    if (!hasFiles) return false;
    haptic("warning");
    toast({ title: t("drawing.imageRefused") });
    return true;
  }, [t, toast]);

  if (load.status === "loading" || !mod) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
        <PenTool className="size-4 animate-pulse" aria-hidden />
        {t("common.loading")}
      </div>
    );
  }
  if (load.status === "corrupt" || load.status === "failed") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <PenTool className="size-8 text-muted-foreground" aria-hidden />
        <p className="font-semibold">
          {load.status === "corrupt" ? t("drawing.corruptTitle") : t("drawing.loadFailed")}
        </p>
        {load.status === "corrupt" && (
          <p className="max-w-md text-sm text-muted-foreground">{t("drawing.corruptBody")}</p>
        )}
        <Button size="sm" variant="outline" onClick={() => { haptic("light"); setReloadTick((n) => n + 1); }}>
          <RefreshCw className="size-3.5 me-1" aria-hidden />
          {t("common.retry")}
        </Button>
      </div>
    );
  }

  const { Excalidraw, MainMenu } = mod;
  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      data-drawing-surface
      onPasteCapture={(e) => {
        if (refuseFiles((e.clipboardData?.files?.length ?? 0) > 0)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onDropCapture={(e) => {
        if (refuseFiles((e.dataTransfer?.files?.length ?? 0) > 0)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onKeyDownCapture={(e) => {
        if (e.key !== "Escape") return;
        // Escape first belongs to the canvas (deselect / cancel text
        // editing); only an idle canvas lets it close the page.
        const appState = apiRef.current?.getAppState() ?? {};
        const selected = appState.selectedElementIds as Record<string, unknown> | undefined;
        const busy = (selected && Object.keys(selected).length > 0)
          || !!appState.editingTextElement || !!appState.openDialog;
        if (busy) return;
        e.preventDefault();
        e.stopPropagation();
        onRequestClose();
      }}
    >
      {load.missing && (
        // Overlay, not an in-flow strip: the canvas is full-page and
        // a banner must not shift it (or the drawing under the pen).
        <p className="absolute start-1/2 top-16 z-20 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-xl border border-warning/40 bg-popover/90 px-4 py-2 text-center text-xs text-muted-foreground shadow-e2 backdrop-blur-md rtl:translate-x-1/2" role="status">
          <span className="font-semibold text-warning">{t("drawing.missingTitle")}</span>
          {" — "}{t("drawing.missingBody")}
        </p>
      )}
      <div className={cn("min-h-0 flex-1", "[&_.excalidraw]:h-full", "[&_.default-sidebar-trigger]:!hidden [&_.sidebar-triggers]:!hidden")}>
        <Excalidraw
          excalidrawAPI={(api: { getAppState: () => Record<string, unknown> }) => { apiRef.current = api; }}
          initialData={{
            elements: load.scene.elements,
            appState: { viewBackgroundColor: load.scene.viewBackgroundColor },
            files: {},
          }}
          onChange={handleChange}
          onPaste={(data: { files?: unknown; elements?: unknown }) => {
            if (data?.files && Object.keys(data.files as object).length > 0) {
              refuseFiles(true);
              return false;
            }
            return true;
          }}
          theme={isDark ? "dark" : "light"}
          langCode={lang === "ar" ? "ar" : "en"}
          aiEnabled={false}
          validateEmbeddable={false}
          renderEmbeddable={() => null}
          UIOptions={{
            canvasActions: {
              loadScene: false,
              saveToActiveFile: false,
              saveAsImage: false,
              export: false,
              toggleTheme: false,
              clearCanvas: true,
              changeViewBackgroundColor: true,
            },
            tools: { image: false },
          }}
        >
          <MainMenu>
            <MainMenu.DefaultItems.ChangeCanvasBackground />
            <MainMenu.DefaultItems.ClearCanvas />
            <MainMenu.Separator />
            <MainMenu.DefaultItems.Help />
          </MainMenu>
        </Excalidraw>
      </div>
    </div>
  );
});
