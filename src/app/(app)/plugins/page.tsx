"use client";

import * as React from "react";
import { PluginPageView } from "@plugins/_host/plugin-page";
import { RouteReady } from "@/components/osler/route-ready";

export default function PluginsPage() {
  return (
    <React.Suspense fallback={null}>
      <RouteReady />
      <PluginPageView />
    </React.Suspense>
  );
}
