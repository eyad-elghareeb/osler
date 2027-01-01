"use client";

/**
 * My Content's plugin-page gate, owned by the plugin: the host page
 * route only asks whether this plugin's page may render and mounts the
 * lazy page. Its content is local-only, so offline (install state
 * unknown) the device flag from the last known enabled state keeps the
 * library reachable; a known disabled/uninstalled state always wins
 * and the host falls through to the generic not-found page.
 */

import * as React from "react";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import { MY_CONTENT_PLUGIN_ID } from "@plugins/my-content/src/model";
import {
  myContentEnabledFlag, setMyContentEnabledFlag,
} from "@plugins/my-content/src/db";

export function useMyContentPageEnabled(): boolean {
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
  return surfaces.enabledPluginIds
    ? surfaces.enabledPluginIds.includes(MY_CONTENT_PLUGIN_ID)
    : myContentEnabledFlag() === true;
}
