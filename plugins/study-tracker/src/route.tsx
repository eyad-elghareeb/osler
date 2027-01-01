"use client";

/**
 * The Study Tracker's route gate, owned by the plugin: the /study-tracker
 * route shell in src/app only mounts this. A known disabled/uninstalled
 * state shows the disabled notice instead of the board.
 */

import { StudyTrackerPage } from "@plugins/study-tracker/src/study-tracker-page";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import { useI18n } from "@/components/osler/i18n-provider";

export function StudyTrackerRoute() {
  const surfaces = usePluginSurfaces();
  const { t } = useI18n();
  const known = surfaces.enabledPluginIds;
  if (known !== null && !known.includes("osler.study-tracker")) {
    return (<div className="osler-page"><div className="osler-page__inner"><p className="text-sm text-muted-foreground">{t("plugins.trackerDisabled")}</p></div></div>);
  }
  return <StudyTrackerPage />;
}
