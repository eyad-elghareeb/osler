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
