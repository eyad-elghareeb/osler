"use client";

/**
 * Firmware section of the `osler.calculator` plugin settings. Settings
 * fields are declarative (speed/haptic/copy format render generically);
 * a file upload is not a field type, so firmware load/replace/remove is
 * this hard-coded host section, like the Anki link card. The file is
 * validated by size + stamp and stored only in this browser's
 * IndexedDB — never uploaded.
 */

import * as React from "react";
import { Trash2, Upload } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import {
  calculatorEngine, clearStoredFirmware, inspectFirmware, loadStoredFirmware,
  type FirmwareInfo,
} from "@/lib/osler/plugins/calculator";
import { resetCalculatorPosition } from "@/components/osler/plugins/calculator-widget";

export function CalculatorSettingsSection() {
  const { t } = useI18n();
  const { toast } = useToast();
  const [firmware, setFirmware] = React.useState<FirmwareInfo | null>(null);
  const [busy, setBusy] = React.useState(false);
  const fileRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    let alive = true;
    void loadStoredFirmware().then((rom) => {
      if (!alive || !rom) return;
      const verdict = inspectFirmware(rom);
      if (verdict.ok) setFirmware(verdict.info);
    });
    return () => {
      alive = false;
    };
  }, []);

  const offer = async (file: File) => {
    setBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const verdict = await calculatorEngine().offerFirmware(bytes);
      if (!verdict.ok) {
        toast({
          title: t(
            verdict.reason === "size"
              ? "sciCalc.firmwareBadSize"
              : "sciCalc.firmwareBadStamp",
            { stamp: verdict.stamp || "—" },
          ),
          variant: "destructive",
        });
        return;
      }
      setFirmware(verdict.info);
      haptic("success");
      toast({ title: t("sciCalc.firmwareSaved") });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await clearStoredFirmware();
      setFirmware(null);
      haptic("light");
      toast({ title: t("sciCalc.firmwareRemoved") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="text-sm font-semibold">{t("sciCalc.firmware")}</div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("sciCalc.firmwareHelp")}
      </p>
      <p className="text-xs text-muted-foreground" dir="auto">
        {firmware
          ? t("sciCalc.firmwareLoaded", { model: firmware.model, build: firmware.build })
          : t("sciCalc.firmwareNone")}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
        >
          <Upload className="size-3.5" />
          {t(firmware ? "sciCalc.firmwareReplace" : "sciCalc.firmwareLoad")}
        </Button>
        {firmware ? (
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive"
            disabled={busy}
            onClick={() => void remove()}
          >
            <Trash2 className="size-3.5" />
            {t("sciCalc.firmwareRemove")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            haptic("light");
            resetCalculatorPosition();
            toast({ title: t("sciCalc.positionReset") });
          }}
        >
          {t("sciCalc.resetPosition")}
        </Button>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept=".bin,application/octet-stream"
        className="hidden"
        aria-label={t("sciCalc.firmwareLoad")}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void offer(file);
        }}
      />
    </div>
  );
}
