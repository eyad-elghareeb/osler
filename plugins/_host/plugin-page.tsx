"use client";

/**
 * Host-rendered plugin page (/plugins/?plugin=&page=). Declarative blocks
 * only — text, lists and declared-domain links rendered with Osler UI.
 * No plugin HTML/CSS/JS ever reaches this surface.
 */

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, Blocks, BookOpen, Calculator as CalculatorIcon, Loader2 } from "lucide-react";
import { AnimatePresence, m as Motion, useReducedMotion } from "framer-motion";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { useOslerRouter } from "@/lib/osler/navigation";
import { ACCOUNT_SCOPE_EVENT, getPluginsState } from "@plugins/_host/api";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import { localizedText } from "@plugins/_host/surfaces";
import type { PluginPage as PluginPageData } from "@plugins/_host/types";
import { haptic } from "@/lib/osler/native";
import {
  CALCULATOR_PLUGIN_ID, type CalculatorSettings,
} from "@plugins/calculator/src/calculator";
import {
  CalculatorActionButtons, CalculatorSurface,
} from "@plugins/calculator/src/surface";
import { useCalculatorInstall } from "@plugins/calculator/src/install";
import { openCalculatorWidget } from "@plugins/calculator/src/widget";
import { CalculatorCoverReference } from "@plugins/calculator/src/cover-reference";
import { setImmersiveMode } from "@/components/osler/immersive-mode";
import {
  UPSILON_PLUGIN_ID, type UpsilonSettings,
} from "@plugins/upsilon/src/upsilon";
import { UpsilonSurface } from "@plugins/upsilon/src/surface";
import { useUpsilonInstall } from "@plugins/upsilon/src/install";
import { openUpsilonWidget } from "@plugins/upsilon/src/widget";
import { MyContentPage } from "@/components/osler/lazy-tools";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import { MY_CONTENT_PAGE_ID, MY_CONTENT_PLUGIN_ID } from "@plugins/my-content/src/model";
import {
  myContentEnabledFlag, setMyContentEnabledFlag,
} from "@plugins/my-content/src/db";

/**
 * Phone form factors (portrait phones and short landscape windows) get
 * the immersive treatment: the floating two-row header and the tab
 * capsule hide, so the body can take the whole screen between the safe
 * areas. Wider/taller windows keep the desktop header in flow.
 */
const CALCULATOR_IMMERSIVE_QUERY =
  "(max-width: 767.98px), (max-height: 499.98px)";

function useCalculatorImmersive(): boolean {
  const [immersive, setImmersive] = React.useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia(CALCULATOR_IMMERSIVE_QUERY).matches,
  );
  React.useEffect(() => {
    const mql = window.matchMedia(CALCULATOR_IMMERSIVE_QUERY);
    // The query's own matches, never a fresh innerWidth read (the
    // useIsMobile rule: iOS can deliver the change before innerWidth
    // settles, and nothing would correct a stale answer).
    const onChange = () => setImmersive(mql.matches);
    mql.addEventListener("change", onChange);
    setImmersive(mql.matches);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  React.useEffect(() => {
    if (!immersive) return;
    setImmersiveMode(true);
    return () => setImmersiveMode(false);
  }, [immersive]);
  return immersive;
}

const CALCULATOR_PILL_BUTTON =
  "osler-touch-halo flex size-9 items-center justify-center rounded-full border border-border bg-popover/90 text-popover-foreground shadow-e2 backdrop-blur-md transition-colors hover:bg-popover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60";

/**
 * The calculator page: the body itself, fullscreen. It is fitted to
 * the flex container's own box (container-query units, never viewport
 * arithmetic — the container already excludes the in-flow desktop
 * header, and URL-bar resizes cannot make it jump), centered on both
 * axes with an 8px gutter, soft-capped at 640px wide so the 548px
 * artwork is never upscaled into mush on huge screens. No scrolling
 * ever: the whole body, LCD to equals key, is always on screen.
 * Chrome is two small floating pill clusters in the margin (back at
 * the start corner, copy/insert/float at the end corner), clear of
 * the LCD.
 */
function CalculatorPage({ settings }: { settings: CalculatorSettings }) {
  const { t, rtl } = useI18n();
  const { navigate } = useOslerRouter();
  const immersive = useCalculatorImmersive();
  const reduceMotion = useReducedMotion() ?? false;
  // The cover reference (constants / conversions / quick keys printed
  // inside the sliding cover) is a full-page extra: default closed so
  // the body keeps its fullscreen fit, a side panel beside the body
  // on wide screens, an overlay sheet on phone/tablet portrait. The
  // floating widget never gets it.
  const [coverOpen, setCoverOpen] = React.useState(false);
  const bodyWrapRef = React.useRef<HTMLDivElement>(null);
  const closeCover = React.useCallback(() => {
    setCoverOpen(false);
    // Hand keyboard focus back to the calculator body so physical-key
    // entry works again immediately after closing the reference.
    bodyWrapRef.current
      ?.querySelector<HTMLElement>('[role="application"]')
      ?.focus();
  }, []);
  return (
    <div
      className={cn(
        "relative flex min-h-0 flex-1 items-stretch justify-center gap-3 overflow-hidden px-2 pt-14",
        // Chrome band: the pill clusters (top) live in a reserved
        // padding band, and the body fit uses the container content
        // box, so the frame can never slide under the chrome at any
        // size or rotation — width-constrained phones used to overlap
        // the top corners. The bottom is just the safe area plus the
        // same 8px gutter as the sides: this page owns the bottom
        // inset in every form factor (the capsule is hidden while
        // immersive, and no in-flow bar sits under the body on
        // desktop).
        "pb-[calc(0.5rem+var(--osler-bottom-inset,0px))]",
        // Inline safe areas (landscape notch): the body centers in the
        // safe box, not the physical one. env() insets are physical,
        // so the logical sides swap under RTL.
        "ps-[calc(0.5rem+env(safe-area-inset-left,0px))] rtl:ps-[calc(0.5rem+env(safe-area-inset-right,0px))]",
        "pe-[calc(0.5rem+env(safe-area-inset-right,0px))] rtl:pe-[calc(0.5rem+env(safe-area-inset-left,0px))]",
        // Top inset ownership, exactly once: on phones <main> already
        // pads var(--osler-top-inset); on md+ the in-flow header owns
        // it — except a short immersive window, where the header is
        // hidden and this page must pad it itself.
        immersive && "md:pt-[calc(3.5rem+var(--osler-top-inset,0px))]",
      )}
    >
      {/* The fit container is the body's own flex cell, not the whole
          page: closed, it is the full content box (the fullscreen fit
          is unchanged); open on a wide screen, the reference panel
          takes its column and the body refits into what remains
          instead of sliding under the panel or the LCD. */}
      <div
        ref={bodyWrapRef}
        className="flex min-w-0 flex-1 items-center justify-center [container-type:size]"
      >
        <div className="osler-calculator-page-body drop-shadow-[0_24px_40px_rgba(0,0,0,.45)] [container-type:inline-size]">
          <CalculatorSurface settings={settings} autoFocus />
        </div>
      </div>
      <AnimatePresence>
        {coverOpen ? (
          <Motion.div
            key="calculator-cover-reference"
            initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 12 }}
            transition={{ duration: reduceMotion ? 0 : 0.22 }}
            className={cn(
              // Phone / tablet portrait: an overlay sheet below the
              // pill chrome band, inside the safe areas, scrolling
              // its own content — the body behind it never resizes.
              "absolute top-14 bottom-[calc(0.5rem+var(--osler-bottom-inset,0px))] z-30",
              "left-[calc(0.5rem+env(safe-area-inset-left,0px))]",
              "right-[calc(0.5rem+env(safe-area-inset-right,0px))]",
              immersive && "md:top-[calc(3.5rem+var(--osler-top-inset,0px))]",
              // Wide screens: a real side column beside the body
              // (reading-end side in both directions), capped so the
              // body keeps a usable width next to it.
              "min-[1024px]:static min-[1024px]:z-auto min-[1024px]:w-[min(400px,38vw)] min-[1024px]:shrink-0",
            )}
          >
            <CalculatorCoverReference
              onClose={closeCover}
              className="h-full w-full"
            />
          </Motion.div>
        ) : null}
      </AnimatePresence>
      <div
        className={cn(
          // Inline offset folds the landscape notch inset on the
          // physical side the start corner sits on; titlebar-safe-x
          // covers the WCO caption column when that corner is the
          // physical right (RTL).
          "osler-titlebar-safe-x absolute top-2 z-20",
          "start-[calc(0.5rem+env(safe-area-inset-left,0px))]",
          "rtl:start-[calc(0.5rem+env(safe-area-inset-right,0px))]",
          immersive && "md:top-[calc(0.5rem+var(--osler-top-inset,0px))]",
        )}
      >
        <button
          type="button"
          aria-label={t("common.back")}
          title={t("common.back")}
          onClick={() => {
            haptic("selection");
            navigate("dashboard");
          }}
          className={CALCULATOR_PILL_BUTTON}
        >
          <ArrowLeft className={cn("size-4", rtl && "rtl-flip-x")} />
        </button>
      </div>
      <div
        className={cn(
          // titlebar-safe-x reserves the Window Controls Overlay
          // caption column (physical right) so the pills never sit
          // under the native buttons in a short immersive window.
          "osler-titlebar-safe-x absolute top-2 z-20 flex gap-2",
          "end-[calc(0.5rem+env(safe-area-inset-right,0px))]",
          "rtl:end-[calc(0.5rem+env(safe-area-inset-left,0px))]",
          immersive && "md:top-[calc(0.5rem+var(--osler-top-inset,0px))]",
        )}
      >
        <button
          type="button"
          aria-label={t("sciCalc.cover")}
          title={t("sciCalc.cover")}
          aria-expanded={coverOpen}
          onClick={() => {
            haptic("light");
            if (coverOpen) closeCover();
            else setCoverOpen(true);
          }}
          className={cn(
            CALCULATOR_PILL_BUTTON,
            coverOpen && "bg-primary text-primary-foreground hover:bg-primary",
          )}
        >
          <BookOpen className="size-4" />
        </button>
        <CalculatorActionButtons
          settings={settings}
          buttonClassName={CALCULATOR_PILL_BUTTON}
        />
        {/* Pop the same calculator out into the draggable floating
            widget without leaving the page. It sits in this cluster,
            directly beside the copy button and in the same pill
            style, not as a separate labelled button at the bottom. */}
        <button
          type="button"
          aria-label={t("sciCalc.float")}
          title={t("sciCalc.float")}
          onClick={() => {
            haptic("light");
            openCalculatorWidget();
          }}
          className={CALCULATOR_PILL_BUTTON}
        >
          <CalculatorIcon className="size-4" />
        </button>
      </div>
    </div>
  );
}

/**
 * The graphing calculator page: the body itself, fitted like the
 * scientific calculator page (chrome band, safe areas, immersive on
 * phones), with back + float pills in the margin. The simulator
 * package inside the surface is student-supplied and sandboxed.
 */
function UpsilonPage({ settings }: { settings: UpsilonSettings }) {
  const { t, rtl } = useI18n();
  const { navigate } = useOslerRouter();
  const immersive = useCalculatorImmersive();
  return (
    <div
      className={cn(
        "relative flex min-h-0 flex-1 items-stretch justify-center overflow-hidden px-2 pt-14",
        "pb-[calc(0.5rem+var(--osler-bottom-inset,0px))]",
        "ps-[calc(0.5rem+env(safe-area-inset-left,0px))] rtl:ps-[calc(0.5rem+env(safe-area-inset-right,0px))]",
        "pe-[calc(0.5rem+env(safe-area-inset-right,0px))] rtl:pe-[calc(0.5rem+env(safe-area-inset-left,0px))]",
        immersive && "md:pt-[calc(3.5rem+var(--osler-top-inset,0px))]",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center justify-center [container-type:size]">
        <div className="osler-upsilon-page-body drop-shadow-[0_24px_40px_rgba(0,0,0,.45)]">
          <UpsilonSurface settings={settings} autoFocus />
        </div>
      </div>
      <div
        className={cn(
          "osler-titlebar-safe-x absolute top-2 z-20",
          "start-[calc(0.5rem+env(safe-area-inset-left,0px))]",
          "rtl:start-[calc(0.5rem+env(safe-area-inset-right,0px))]",
          immersive && "md:top-[calc(0.5rem+var(--osler-top-inset,0px))]",
        )}
      >
        <button
          type="button"
          aria-label={t("common.back")}
          title={t("common.back")}
          onClick={() => {
            haptic("selection");
            navigate("dashboard");
          }}
          className={CALCULATOR_PILL_BUTTON}
        >
          <ArrowLeft className={cn("size-4", rtl && "rtl-flip-x")} />
        </button>
      </div>
      <div
        className={cn(
          "osler-titlebar-safe-x absolute top-2 z-20",
          "end-[calc(0.5rem+env(safe-area-inset-right,0px))]",
          "rtl:end-[calc(0.5rem+env(safe-area-inset-left,0px))]",
          immersive && "md:top-[calc(0.5rem+var(--osler-top-inset,0px))]",
        )}
      >
        <button
          type="button"
          aria-label={t("graphCalc.float")}
          title={t("graphCalc.float")}
          onClick={() => {
            haptic("light");
            openUpsilonWidget();
          }}
          className={CALCULATOR_PILL_BUTTON}
        >
          <CalculatorIcon className="size-4" />
        </button>
      </div>
    </div>
  );
}

export function PluginPageView() {
  const surfaces = usePluginSurfaces();
  // A known server state rewrites the account-bound offline flag, so
  // a revoke/kill-switch learned here sticks offline (launch.ts does
  // the same for search/pool reads).
  React.useEffect(() => {
    if (surfaces.enabledPluginIds) {
      setMyContentEnabledFlag(
        surfaces.enabledPluginIds.includes(MY_CONTENT_PLUGIN_ID),
      );
    }
  }, [surfaces.enabledPluginIds]);
  const calculatorInstall = useCalculatorInstall();
  const upsilonInstall = useUpsilonInstall();
  const params = useSearchParams();
  const pluginId = params.get("plugin") ?? "";
  const pageId = params.get("page") ?? "";
  const { t, lang } = useI18n();
  const { navigate } = useOslerRouter();
  const [page, setPage] = React.useState<PluginPageData | null>(null);
  const [pluginName, setPluginName] = React.useState("");
  const [loaded, setLoaded] = React.useState(false);
  const [loadError, setLoadError] = React.useState(false);
  const [retrySeq, setRetrySeq] = React.useState(0);
  const [accountId, setAccountId] = React.useState<string | null>(() => currentCloudUserId());
  React.useEffect(() => {
    const onAccountScope = () => setAccountId(currentCloudUserId());
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
  }, []);

  React.useEffect(() => {
    let alive = true;
    // Reset on param change: never flash the previous plugin's page
    // (or its name) under the new route.
    setPage(null);
    setPluginName("");
    setLoaded(false);
    setLoadError(false);
    void getPluginsState()
      .then((state) => {
        if (!alive || currentCloudUserId() !== accountId) return;
        const install = state.installs.find(
          (i) => i.pluginId === pluginId && i.effectiveEnabled,
        );
        const found = install?.manifest?.contributes.pages.find((pg) => pg.id === pageId);
        setPage(found ?? null);
        setPluginName(install?.manifest ? localizedText(install.manifest.name, lang) : "");
      })
      .catch(() => { if (alive) { setPage(null); setLoadError(true); } })
      .finally(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, [pluginId, pageId, lang, retrySeq, accountId]);

  // The scientific calculator's page is the calculator body itself,
  // not declarative blocks (host surface, like Excalidraw in Notes) —
  // only for its declared page id, never any page of that plugin.
  if (pluginId === CALCULATOR_PLUGIN_ID && pageId === "osler.calculator.page" && calculatorInstall) {
    return <CalculatorPage settings={calculatorInstall.settings} />;
  }
  if (pluginId === UPSILON_PLUGIN_ID && pageId === "osler.upsilon.page" && upsilonInstall) {
    return <UpsilonPage settings={upsilonInstall.settings} />;
  }
  // My Content is host-rendered like the calculators. Its content is
  // local-only, so offline (install state unknown) the device flag from
  // the last known enabled state keeps the library reachable; a known
  // disabled/uninstalled state always wins and falls through to the
  // generic not-found page.
  if (pluginId === MY_CONTENT_PLUGIN_ID && pageId === MY_CONTENT_PAGE_ID) {
    const enabled = surfaces.enabledPluginIds
      ? surfaces.enabledPluginIds.includes(MY_CONTENT_PLUGIN_ID)
      : myContentEnabledFlag() === true;
    if (enabled) return <MyContentPage itemId={params.get("item")} />;
  }

  return (
    <div className="osler-page flex-1 min-h-0">
      <div className="osler-page__inner flex flex-col gap-4">
        {page ? (
          <>
            <div>
              <p dir="auto" className="flex items-center gap-1.5 break-words text-xs text-muted-foreground">
                <Blocks className="size-3.5" /> {pluginName}
              </p>
              <h1 dir="auto" className="mt-1 break-words text-xl font-bold tracking-tight">
                {localizedText(page.label, lang)}
              </h1>
              {page.description ? (
                <p dir="auto" className="mt-1 break-words text-sm text-muted-foreground">
                  {localizedText(page.description, lang)}
                </p>
              ) : null}
            </div>
            <Card className="space-y-4 p-4 sm:p-5">
              {page.blocks.map((block, index) => (
                <div key={index} className="space-y-1.5">
                  {block.title ? (
                    <div dir="auto" className="break-words font-semibold">{localizedText(block.title, lang)}</div>
                  ) : null}
                  {block.body ? (
                    <p dir="auto" className="break-words text-sm leading-relaxed text-muted-foreground">
                      {localizedText(block.body, lang)}
                    </p>
                  ) : null}
                  {block.type === "list" && block.items ? (
                    <ul className="list-disc space-y-1 ps-5 text-sm text-muted-foreground">
                      {block.items.map((item, i) => (
                        <li key={i} dir="auto" className="break-words">{localizedText(item, lang)}</li>
                      ))}
                    </ul>
                  ) : null}
                  {block.type === "link" && block.href ? (
                    <a
                      className="break-all text-sm text-primary-bright underline"
                      href={block.href}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span dir="auto">{block.title ? localizedText(block.title, lang) : block.href}</span>
                      {" "}
                      <span dir="ltr" className="text-xs text-muted-foreground">
                        ({(() => { try { return new URL(block.href).host; } catch { return block.href; } })()})
                      </span>
                    </a>
                  ) : null}
                </div>
              ))}
            </Card>
          </>
        ) : !loaded ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
            <Loader2 className="size-5 animate-spin" /> {t("common.loading")}
          </div>
        ) : loadError ? (
          <Card className="space-y-3 p-5">
            <p className="text-sm text-destructive">{t("plugins.pageLoadFailed")}</p>
            <Button size="sm" variant="outline"
              onClick={() => { haptic("light"); setRetrySeq((n) => n + 1); }}>
              {t("common.retry")}
            </Button>
          </Card>
        ) : (
          <Card className="space-y-3 p-5">
            <p className="text-sm text-muted-foreground">{t("plugins.pageNotFound")}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => { haptic("light"); navigate("settings", { section: "plugins" }); }}
            >
              {t("plugins.pageOpenSettings")}
            </Button>
          </Card>
        )}
      </div>
    </div>
  );
}
