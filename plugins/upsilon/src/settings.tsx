"use client";

/**
 * Simulator-package section of the `osler.upsilon` plugin settings.
 * Declarative fields (language/haptic) render generically; a file
 * upload is not a field type, so simulator load/replace/remove is this
 * hard-coded host section, like the calculator's firmware section.
 * Osler provides the shell/body; the student supplies only their
 * epsilon.js (a legacy simulator.zip is accepted too, only its
 * epsilon.js is kept). It is validated in this browser and stored only in its
 * IndexedDB — never uploaded (see PACKAGE.md for why Osler cannot
 * bundle it: CC BY-NC-SA).
 */

import * as React from "react";
import { ExternalLink, Trash2, Upload } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import {
  clearStoredSimulator, inspectSimulatorFile, loadSimulatorPackage,
  storeSimulatorPackage,
} from "@plugins/upsilon/src/upsilon";
import {
  openUpsilonWidget, resetUpsilonPosition,
} from "@plugins/upsilon/src/widget";

export function UpsilonSettingsSection({ hapticEnabled = true }: { hapticEnabled?: boolean }) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [fileName, setFileName] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const fileRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    let alive = true;
    void loadSimulatorPackage().then((pkg) => {
      if (alive && pkg) setFileName(pkg.fileName);
    });
    return () => {
      alive = false;
    };
  }, []);

  const offer = async (file: File) => {
    setBusy(true);
    try {
      const verdict = await inspectSimulatorFile(file);
      if (!verdict.ok) {
        toast({
          title: t(
            verdict.reason === "tooLarge"
              ? "graphCalc.packageTooLarge"
              : verdict.reason === "missing"
                ? "graphCalc.packageMissing"
                : verdict.reason === "extra"
                  ? "graphCalc.packageExtra"
                  : "graphCalc.packageInvalid",
          ),
          variant: "destructive",
        });
        return;
      }
      const stored = await storeSimulatorPackage(verdict.pkg);
      if (!stored) {
        toast({ title: t("graphCalc.packageStoreFailed"), variant: "destructive" });
        return;
      }
      setFileName(verdict.pkg.fileName);
      if (hapticEnabled) haptic("success");
      toast({ title: t("graphCalc.packageSaved") });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      const deleted = await clearStoredSimulator();
      if (deleted) setFileName(null);
      if (hapticEnabled) haptic("light");
      toast(deleted
        ? { title: t("graphCalc.packageRemoved") }
        : { title: t("graphCalc.packageRemoveFailed"), variant: "destructive" as const });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="text-sm font-semibold">{t("graphCalc.package")}</div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("graphCalc.packageHelp")}
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("graphCalc.codeWarn")}
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("graphCalc.attribution")}
      </p>
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
        <a
          href="https://github.com/UpsilonNumworks/Upsilon"
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => haptic("light")}
          className="inline-flex items-center gap-1 font-medium text-primary-bright underline underline-offset-2"
        >
          {t("graphCalc.officialRepo")}
          <ExternalLink className="size-3.5" aria-hidden />
        </a>
        <a
          href="https://creativecommons.org/licenses/by-nc-sa/4.0/"
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => haptic("light")}
          className="inline-flex items-center gap-1 font-medium text-primary-bright underline underline-offset-2"
        >
          {t("graphCalc.licence")}
          <ExternalLink className="size-3.5" aria-hidden />
        </a>
      </p>
      <p className="text-xs text-muted-foreground" dir="auto">
        {fileName
          ? t("graphCalc.packageLoaded", { name: fileName })
          : t("graphCalc.packageNone")}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
        >
          <Upload className="size-3.5" />
          {t(fileName ? "graphCalc.packageReplace" : "graphCalc.packageLoad")}
        </Button>
        {fileName ? (
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive"
            disabled={busy}
            onClick={() => void remove()}
          >
            <Trash2 className="size-3.5" />
            {t("graphCalc.packageRemove")}
          </Button>
        ) : null}
        {fileName ? (
          <Button
            size="sm"
            onClick={() => {
              if (hapticEnabled) haptic("light");
              openUpsilonWidget();
            }}
          >
            {t("graphCalc.open")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            if (hapticEnabled) haptic("light");
            resetUpsilonPosition();
            toast({ title: t("graphCalc.positionReset") });
          }}
        >
          {t("graphCalc.resetPosition")}
        </Button>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept=".js,.zip,text/javascript,application/zip"
        className="hidden"
        aria-label={t("graphCalc.packageLoad")}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void offer(file);
        }}
      />
    </div>
  );
}
