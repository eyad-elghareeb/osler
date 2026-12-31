"use client";

/**
 * Engine section of the `osler.calculator` plugin settings. The
 * clean-room WASM engine is the default and needs no file. Loading a
 * ROM is optional: the student's own firmware file is validated by
 * size + stamp and stored only in this browser's IndexedDB, never
 * uploaded, and runs only when the student selects the ROM engine in
 * the plugin settings below. One Open button lives here; the host
 * modal must not repeat the widget actions beside it.
 */

import * as React from "react";
import { Trash2, Upload } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import {
  CALCULATOR_BODY_URL, CALCULATOR_ROM_WASM_URL, FIRMWARE_SIZE,
  calculatorEngine, clearStoredFirmware, inspectFirmware, loadStoredFirmware,
  type CalculatorEngineMode, type FirmwareInfo,
} from "@plugins/calculator/src/calculator";
import {
  openCalculatorWidget, resetCalculatorPosition,
} from "@plugins/calculator/src/widget";

export function CalculatorSettingsSection({
  hapticEnabled = true,
  engineMode = "wasm",
}: {
  hapticEnabled?: boolean;
  engineMode?: CalculatorEngineMode;
}) {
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
    if (file.size !== FIRMWARE_SIZE) {
      toast({ title: t("sciCalc.firmwareBadSize"), variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      calculatorEngine().setEngine(engineMode);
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
      void fetch(CALCULATOR_ROM_WASM_URL).catch(() => undefined);
      void fetch(CALCULATOR_BODY_URL).catch(() => undefined);
      if (hapticEnabled) haptic("success");
      toast({ title: t("sciCalc.firmwareSaved") });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      const deleted = await clearStoredFirmware();
      setFirmware(null);
      if (hapticEnabled) haptic("light");
      toast(deleted
        ? { title: t("sciCalc.firmwareRemoved") }
        : { title: t("sciCalc.firmwareRemoveFailed"), variant: "destructive" as const });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="text-sm font-semibold">{t("sciCalc.cleanRoom")}</div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("sciCalc.cleanRoomHelp")}
      </p>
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
          onClick={() => {
            if (hapticEnabled) haptic("light");
            openCalculatorWidget();
          }}
        >
          {t("sciCalc.open")}
        </Button>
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
            if (hapticEnabled) haptic("light");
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
