"use client";

/**
 * Calculator button for the Notes toolbar, split from widget.tsx so
 * the Notes route never pulls the floating widget or its surface
 * into first-load JS: the button needs only the install gate, its
 * strings and the open event.
 */

import { Calculator as CalculatorIcon } from "lucide-react";
import { useCalculatorCopy } from "@plugins/calculator/src/strings";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import { useCalculatorInstall } from "@plugins/calculator/src/install";
import { openCalculatorWidget } from "@plugins/calculator/src/widget-events";

/**
 * Calculator button for the Notes toolbar: renders only when the plugin
 * is installed and enabled, opens the floating widget.
 */
export function CalculatorNotesButton({ iconOnly = false }: { iconOnly?: boolean }) {
  const t = useCalculatorCopy();
  const install = useCalculatorInstall();
  if (!install) return null;
  if (iconOnly) {
    return (
      <Button
        variant="ghost"
        size="icon"
        onClick={() => {
          haptic("light");
          openCalculatorWidget();
        }}
        title={t("sciCalc.open")}
        aria-label={t("sciCalc.open")}
      >
        <CalculatorIcon className="size-4" />
      </Button>
    );
  }
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => {
        haptic("light");
        openCalculatorWidget();
      }}
      title={t("sciCalc.open")}
    >
      <CalculatorIcon className="size-3.5" />
      {t("sciCalc.title")}
    </Button>
  );
}
