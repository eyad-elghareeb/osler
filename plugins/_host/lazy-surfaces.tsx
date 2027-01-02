"use client";

/**
 * Lazy wrappers for off-by-default official plugin surfaces.
 *
 * Each surface is rendered only after the host checked the plugin is
 * installed + enabled, so a device that keeps the plugin off never
 * downloads these chunks (and they are deliberately absent from
 * warmLazySurfaces). The wrappers live with the plugin host, not in
 * core's lazy-tools, so core never names a plugin surface: core mounts
 * these through the universal chunk boundary only.
 */

import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";
import { resilientImport } from "@/lib/osler/dynamic-import";
import { withChunkBoundary } from "@/components/osler/lazy-tools";
import { hasCalculatorOfflineSnapshot } from "@plugins/calculator/src/widget-events";
import { hasUpsilonOfflineSnapshot } from "@plugins/upsilon/src/widget-events";

const nullFallback = () => null;
const spinnerFallback = () => (
  <div className="flex items-center justify-center py-8">
    <Loader2 className="size-5 animate-spin text-muted-foreground" />
  </div>
);

export const NotionLibraryPage = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@plugins/notion-library/src/library-section").then((m) => ({ default: m.NotionLibraryPage }))),
  { ssr: false, loading: nullFallback },
));

export const NotionReader = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@plugins/notion-library/src/library-section").then((m) => ({ default: m.NotionReader }))),
  { ssr: false, loading: nullFallback },
));

export const GoogleTranslatePanel = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@plugins/google-translate/src/panel").then((m) => ({ default: m.GoogleTranslatePanel }))),
  { ssr: false, loading: nullFallback },
));

export const DictationButton = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@plugins/voice-dictation/src/dictation-button").then((m) => ({ default: m.DictationButton }))),
  { ssr: false, loading: nullFallback },
));

export const SpotlightBar = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@plugins/spotlight/src/spotlight").then((m) => ({ default: m.SpotlightBar }))),
  { ssr: false, loading: nullFallback },
));

export const MyContentPage = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@plugins/my-content/src/page").then((m) => ({ default: m.MyContentPage }))),
  { ssr: false, loading: spinnerFallback },
));

export const CalculatorWidget = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@plugins/calculator/src/widget").then((m) => ({ default: m.CalculatorWidget }))),
  { ssr: false, loading: nullFallback },
));

export const UpsilonWidget = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@plugins/upsilon/src/widget").then((m) => ({ default: m.UpsilonWidget }))),
  { ssr: false, loading: nullFallback },
));

export const PomodoroWidget = withChunkBoundary(dynamic(
  () => resilientImport(() => import("@plugins/pomodoro/src/widget").then((m) => ({ default: m.PomodoroWidget }))),
  { ssr: false, loading: nullFallback },
));

/**
 * The floating widgets, mounted by the app shell only for students
 * who installed each plugin: everyone else never downloads these
 * chunks. The calculator/graphing widgets also mount on an offline
 * install snapshot, preserving their offline-open behaviour (the
 * widget still validates the snapshot before opening). Pomodoro has
 * no offline snapshot, so its gate is the install read alone.
 */
export function FloatingPluginWidgets({ enabledPluginIds }: { enabledPluginIds: string[] | null }) {
  const pomodoroOn = enabledPluginIds?.includes("osler.pomodoro") === true;
  const calculatorOn = enabledPluginIds?.includes("osler.calculator") === true
    || hasCalculatorOfflineSnapshot();
  const upsilonOn = enabledPluginIds?.includes("osler.upsilon") === true
    || hasUpsilonOfflineSnapshot();
  return (
    <>
      {pomodoroOn ? <PomodoroWidget /> : null}
      {calculatorOn ? <CalculatorWidget /> : null}
      {upsilonOn ? <UpsilonWidget /> : null}
    </>
  );
}
