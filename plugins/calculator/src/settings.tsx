"use client";

/**
 * Clean-room section of the `osler.calculator` plugin settings. The
 * calculator is a clean-room reimplementation in Rust/WASM: no
 * firmware file is needed, loaded or stored.
 */

import * as React from "react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import {
  openCalculatorWidget, resetCalculatorPosition,
} from "@plugins/calculator/src/widget";

export function CalculatorSettingsSection({ hapticEnabled = true }: { hapticEnabled?: boolean }) {
  const { t } = useI18n();
  const { toast } = useToast();
  return (
    <div className="space-y-2">
      <div className="text-sm font-semibold">{t("sciCalc.cleanRoom")}</div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("sciCalc.cleanRoomHelp")}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={() => {
            if (hapticEnabled) haptic("light");
            openCalculatorWidget();
          }}
        >
          {t("sciCalc.open")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            if (hapticEnabled) haptic("light");
            resetCalculatorPosition();
            toast({ title: t("sciCalc.positionReset") });
          }}
        >
          {t("sciCalc.resetPosition")}
        </Button>
      </div>
    </div>
  );
}
