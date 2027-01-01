"use client";

/**
 * Connection registry for official plugins whose page is a real
 * component instead of declarative manifest blocks. Each plugin owns
 * its page shape and gate inside its own folder; this file only maps
 * (pluginId, pageId) to that component. The host page route
 * (plugin-page.tsx) stays generic: it renders whatever this returns,
 * or falls through to the declarative page when it returns null
 * (plugin disabled/uninstalled, or not an official component page).
 *
 * The calculator page is not registered here yet: its page component
 * still lives in plugin-page.tsx and moves with the calculator lane
 * (documented exception in scripts/audit-plugin-boundaries.mjs).
 */

import * as React from "react";
import { UPSILON_PLUGIN_ID } from "@plugins/upsilon/src/upsilon";
import { UpsilonPage } from "@plugins/upsilon/src/page";
import { useUpsilonInstall } from "@plugins/upsilon/src/install";
import { MY_CONTENT_PAGE_ID, MY_CONTENT_PLUGIN_ID } from "@plugins/my-content/src/model";
import { useMyContentPageEnabled } from "@plugins/my-content/src/page-route";
import { MyContentPage } from "@plugins/_host/lazy-surfaces";

export function useOfficialPluginPage(
  pluginId: string,
  pageId: string,
  itemId: string | null,
): React.ReactNode | null {
  const upsilonInstall = useUpsilonInstall();
  const myContentPageEnabled = useMyContentPageEnabled();
  if (pluginId === UPSILON_PLUGIN_ID && pageId === "osler.upsilon.page" && upsilonInstall) {
    return <UpsilonPage />;
  }
  if (pluginId === MY_CONTENT_PLUGIN_ID && pageId === MY_CONTENT_PAGE_ID && myContentPageEnabled) {
    return <MyContentPage itemId={itemId} />;
  }
  return null;
}
