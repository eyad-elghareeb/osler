"use client";

/**
 * Host-rendered plugin page (/plugins/?plugin=&page=). Declarative blocks
 * only — text, lists and declared-domain links rendered with Osler UI.
 * No plugin HTML/CSS/JS ever reaches this surface.
 */

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, Blocks, Calculator as CalculatorIcon } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { useOslerRouter } from "@/lib/osler/navigation";
import { getPluginsState } from "@plugins/_host/api";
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
import { setImmersiveMode } from "@/components/osler/immersive-mode";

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
 * the start corner, copy/insert at the end corner), clear of the LCD.
 */
function CalculatorPage({ settings }: { settings: CalculatorSettings }) {
  const { t, rtl } = useI18n();
  const { navigate } = useOslerRouter();
  const immersive = useCalculatorImmersive();
  return (
    <div
      className={cn(
        "relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-2 pt-14 [container-type:size]",
        // Chrome bands: the pill clusters (top) and the floating
        // button (bottom) live in reserved padding bands, and the
        // body fit uses the container content box, so the frame can
        // never slide under the chrome at any size or rotation —
        // width-constrained phones used to overlap the top corners.
        // Bottom safe area is this page's to own in every form factor
        // (the capsule is hidden while immersive, and no in-flow bar
        // sits under the body on desktop).
        "pb-[calc(4.75rem+var(--osler-bottom-inset,0px))]",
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
      <div className="osler-calculator-page-body drop-shadow-[0_24px_40px_rgba(0,0,0,.45)] [container-type:inline-size]">
        <CalculatorSurface settings={settings} autoFocus chrome="none" />
      </div>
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
        <CalculatorActionButtons
          settings={settings}
          buttonClassName={CALCULATOR_PILL_BUTTON}
        />
      </div>
      {/* Floating button: pop the same calculator out into the
          draggable floating widget without leaving the page. */}
      <button
        type="button"
        aria-label={t("sciCalc.float")}
        title={t("sciCalc.float")}
        onClick={() => {
          haptic("light");
          openCalculatorWidget();
        }}
        className="osler-touch-halo absolute end-4 bottom-[calc(1rem+var(--osler-bottom-inset,0px))] z-20 flex h-11 items-center gap-2 rounded-full bg-primary px-4 text-sm font-medium text-primary-foreground shadow-e2 transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
      >
        <CalculatorIcon className="size-4" />
        {t("sciCalc.float")}
      </button>
    </div>
  );
}

export function PluginPageView() {
  const calculatorInstall = useCalculatorInstall();
  const params = useSearchParams();
  const pluginId = params.get("plugin") ?? "";
  const pageId = params.get("page") ?? "";
  const { t, lang } = useI18n();
  const { navigate } = useOslerRouter();
  const [page, setPage] = React.useState<PluginPageData | null>(null);
  const [pluginName, setPluginName] = React.useState("");
  const [loaded, setLoaded] = React.useState(false);

  React.useEffect(() => {
    let alive = true;
    void getPluginsState()
      .then((state) => {
        if (!alive) return;
        const install = state.installs.find(
          (i) => i.pluginId === pluginId && i.effectiveEnabled,
        );
        const found = install?.manifest?.contributes.pages.find((pg) => pg.id === pageId);
        setPage(found ?? null);
        setPluginName(install?.manifest ? localizedText(install.manifest.name, lang) : "");
      })
      .catch(() => { if (alive) setPage(null); })
      .finally(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, [pluginId, pageId, lang]);

  // The scientific calculator's page is the calculator body itself,
  // not declarative blocks (host surface, like Excalidraw in Notes).
  if (pluginId === CALCULATOR_PLUGIN_ID && calculatorInstall) {
    return <CalculatorPage settings={calculatorInstall.settings} />;
  }

  return (
    <div className="osler-page flex-1 min-h-0">
      <div className="osler-page__inner flex flex-col gap-4 py-6">
        {page ? (
          <>
            <div>
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Blocks className="size-3.5" /> {pluginName}
              </p>
              <h1 className="mt-1 text-xl font-bold tracking-tight">
                {localizedText(page.label, lang)}
              </h1>
              {page.description ? (
                <p className="mt-1 text-sm text-muted-foreground">
                  {localizedText(page.description, lang)}
                </p>
              ) : null}
            </div>
            <Card className="space-y-4 p-4 sm:p-5">
              {page.blocks.map((block, index) => (
                <div key={index} className="space-y-1.5">
                  {block.title ? (
                    <div className="font-semibold">{localizedText(block.title, lang)}</div>
                  ) : null}
                  {block.body ? (
                    <p className="text-sm leading-relaxed text-muted-foreground">
                      {localizedText(block.body, lang)}
                    </p>
                  ) : null}
                  {block.type === "list" && block.items ? (
                    <ul className="list-disc space-y-1 ps-5 text-sm text-muted-foreground">
                      {block.items.map((item, i) => (
                        <li key={i}>{localizedText(item, lang)}</li>
                      ))}
                    </ul>
                  ) : null}
                  {block.type === "link" && block.href ? (
                    <a
                      className="text-sm text-primary-bright underline"
                      href={block.href}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {block.title ? localizedText(block.title, lang) : block.href}
                    </a>
                  ) : null}
                </div>
              ))}
            </Card>
          </>
        ) : loaded ? (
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
        ) : null}
      </div>
    </div>
  );
}
