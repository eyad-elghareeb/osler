"use client";

/**
 * The graphing calculator's plugin page: page shape and chrome live in
 * this plugin folder; the host only mounts it for the declared page id.
 * The body sizing rule is in page.css next to this file.
 */

import { ArrowLeft, Calculator as CalculatorIcon } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { useOslerRouter } from "@/lib/osler/navigation";
import { haptic } from "@/lib/osler/native";
import {
  PLUGIN_PAGE_PILL_BUTTON, useImmersivePluginPage,
} from "@plugins/_host/page-chrome";
import { UpsilonSurface } from "@plugins/upsilon/src/surface";
import { openUpsilonWidget } from "@plugins/upsilon/src/widget-events";
import "./page.css";

/**
 * The graphing calculator page: the official NumWorks embed,
 * fitted like the scientific calculator page (chrome band, safe
 * areas, immersive on phones), with back + float pills in the margin.
 */
export function UpsilonPage() {
  const { t, rtl } = useI18n();
  const { navigate } = useOslerRouter();
  const immersive = useImmersivePluginPage();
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
          <UpsilonSurface autoFocus />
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
          className={PLUGIN_PAGE_PILL_BUTTON}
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
          className={PLUGIN_PAGE_PILL_BUTTON}
        >
          <CalculatorIcon className="size-4" />
        </button>
      </div>
    </div>
  );
}
