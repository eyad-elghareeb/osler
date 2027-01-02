"use client";

/**
 * Info section of the graphing-calculator plugin settings. There is
 * no file to load any more: the official NumWorks simulator embeds
 * from numworks.com (internet required, declared in the manifest),
 * so this section explains that plainly and offers open / reset
 * floating position.
 */

import { ExternalLink } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import { NUMWORKS_EMBED_DOCS_URL } from "@plugins/upsilon/src/upsilon";
import {
  openUpsilonWidget, resetUpsilonPosition,
} from "@plugins/upsilon/src/widget-events";

export function UpsilonSettingsSection() {
  const { t } = useI18n();
  const { toast } = useToast();
  return (
    <div className="space-y-2">
      <div className="text-sm font-semibold">{t("graphCalc.package")}</div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("graphCalc.packageHelp")}
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("graphCalc.attribution")}
      </p>
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
        <a
          href={NUMWORKS_EMBED_DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => haptic("light")}
          className="inline-flex items-center gap-1 font-medium text-primary-bright underline underline-offset-2"
        >
          {t("graphCalc.officialRepo")}
          <ExternalLink className="size-3.5" aria-hidden />
        </a>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={() => {
            haptic("light");
            openUpsilonWidget();
          }}
        >
          {t("graphCalc.open")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            haptic("light");
            resetUpsilonPosition();
            toast({ title: t("graphCalc.positionReset") });
          }}
        >
          {t("graphCalc.resetPosition")}
        </Button>
      </div>
    </div>
  );
}
