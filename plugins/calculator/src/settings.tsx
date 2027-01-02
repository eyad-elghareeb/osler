"use client";

/**
 * Engine section of the `osler.calculator` plugin settings. The
 * clean-room WASM engine is the default and needs no file. Loading a
 * ROM is optional: the student's own firmware file is validated by
 * size + stamp and stored only in this browser's IndexedDB, never
 * uploaded. Loading one also selects (and saves) the ROM engine —
 * the generic settings form below only stages its select until its
 * Save button is pressed, so "load ROM, pick ROM engine" without
 * that extra press silently kept running the clean-room engine and
 * loading a ROM looked broken. Switching back to clean-room WASM
 * stays a deliberate choice in the select below. One Open button
 * lives here; the host modal must not repeat the widget actions
 * beside it.
 */

import * as React from "react";
import { Trash2, Upload } from "lucide-react";
import { useCalculatorCopy } from "@plugins/calculator/src/strings";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import { savePluginSettings } from "@plugins/_host/api";
import {
  CALCULATOR_BODY_URL, CALCULATOR_PLUGIN_ID, CALCULATOR_ROM_WASM_URL,
  FIRMWARE_SIZE, calculatorEngine, clearStoredFirmware, inspectFirmware,
  loadStoredFirmware, type FirmwareInfo,
} from "@plugins/calculator/src/calculator";
import {
  openCalculatorWidget, resetCalculatorPosition,
} from "@plugins/calculator/src/widget-events";

export function CalculatorSettingsSection({
  hapticEnabled = true,
  onEngineSelected,
}: {
  hapticEnabled?: boolean;
  /** Sync the host form's staged engine select after a ROM load /
   *  removal auto-selects an engine, so a later Save cannot undo it. */
  onEngineSelected?: (engine: "rom" | "wasm") => void;
}) {
  const t = useCalculatorCopy();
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
      // Loading a ROM is the opt-in: run it now and persist the
      // engine choice, instead of leaving the student to also find
      // the staged select + Save button below (see header comment).
      // If the engine was already ROM, offerFirmware restarted it
      // with the new file and setEngine early-returns.
      calculatorEngine().setEngine("rom");
      onEngineSelected?.("rom");
      let engineSaved = true;
      try {
        await savePluginSettings(CALCULATOR_PLUGIN_ID, { engine: "rom" });
      } catch {
        engineSaved = false;
      }
      void fetch(CALCULATOR_ROM_WASM_URL).catch(() => undefined);
      void fetch(CALCULATOR_BODY_URL).catch(() => undefined);
      if (hapticEnabled) haptic("success");
      toast({
        title: t(engineSaved
          ? "sciCalc.firmwareSaved"
          : "sciCalc.firmwareSavedSessionOnly"),
      });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      const deleted = await clearStoredFirmware();
      setFirmware(null);
      // Mirror of the load path: with no ROM left, fall back to the
      // clean-room engine (persisted) instead of leaving the engine
      // set to ROM and the calculator stuck on "no firmware".
      calculatorEngine().setEngine("wasm");
      onEngineSelected?.("wasm");
      try {
        await savePluginSettings(CALCULATOR_PLUGIN_ID, { engine: "wasm" });
      } catch {
        // Session already switched; the select below can re-save it.
      }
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
      {/* No accept filter: iOS Safari greys out .bin files in the
          Files picker when the extension/MIME pair is not a type it
          recognises, which made the firmware unselectable on iPad.
          Size + stamp validation above is the real gate. */}
      <input
        ref={fileRef}
        type="file"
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
