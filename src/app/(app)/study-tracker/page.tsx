"use client";

import { StudyTrackerPage } from "@plugins/study-tracker/src/study-tracker-page";
import { RouteReady } from "@/components/osler/route-ready";
import { usePluginSurfaces } from "@plugins/_host/surfaces";
import { useI18n } from "@/components/osler/i18n-provider";

export default function StudyTrackerPageRoute() {
  const surfaces = usePluginSurfaces();
  const { t } = useI18n();
  const known = surfaces.enabledPluginIds;
  if (known !== null && !known.includes("osler.study-tracker")) {
    return (<><RouteReady /><div className="osler-page"><div className="osler-page__inner"><p className="text-sm text-muted-foreground">{t("plugins.trackerDisabled")}</p></div></div></>);
  }
  return (<><RouteReady /><StudyTrackerPage /></>);
}
