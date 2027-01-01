"use client";

/**
 * Route shell only: the NBME capture preview's page shape, items and
 * behaviour live in the UrWorld plugin (plugins/urworld/src/nbme-preview.tsx),
 * because NBME is that plugin's theme. This file exists because Next.js
 * routes must live under src/app; it sits outside the (app) route group
 * on purpose so the preview owns the whole window.
 */

import { RouteReady } from "@/components/osler/route-ready";
import { NbmePreviewPage } from "@plugins/urworld/src/nbme-preview";

export default function NbmePage() {
  return (
    <>
      <RouteReady />
      <NbmePreviewPage />
    </>
  );
}
