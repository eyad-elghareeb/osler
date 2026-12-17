"use client";

import { RouteReady } from "@/components/osler/route-ready";
import { CramView } from "@/components/osler/cram/cram-view";

/**
 * Cram — every question and its answer in one scrolling list.
 *
 * Static export friendly: no dynamic route, no params. It reads the packs the
 * client already loads, so nothing server-side is involved.
 */
export default function CramPage() {
  return (
    <>
      <RouteReady />
      <CramView />
    </>
  );
}
