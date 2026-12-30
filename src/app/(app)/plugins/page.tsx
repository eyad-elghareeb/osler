"use client";

import * as React from "react";
import { PluginPageView } from "@/components/osler/plugins/plugin-page";
import { RouteReady } from "@/components/osler/route-ready";

export default function PluginsPage() {
  return (
    <React.Suspense fallback={null}>
      <RouteReady />
      <PluginPageView />
    </React.Suspense>
  );
}
