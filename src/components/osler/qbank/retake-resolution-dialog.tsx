"use client";

/**
 * Retake resolution dialog — asks how a retake of a completed session
 * should treat the wrong/flagged pools:
 *  - Override: the retake's answers REPLACE prior state (a question answered
 *    correctly drops out of the wrong pool).
 *  - Accumulate: history only ever grows — every question that has ever been
 *    wrong (or ever flagged) stays in its pool even after a correct retake.
 * The choice can be remembered as the default (quiz settings).
 */
import * as React from "react";
import { CalendarCheck, History } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import type { ProgressResolution } from "@/lib/osler/types";
import type { StringKey } from "@/lib/osler/i18n";

interface RetakeResolutionDialogProps {
  open: boolean;
  title: string;
  resolution: ProgressResolution;
  onResolutionChange: (resolution: ProgressResolution) => void;
  rememberDefault: boolean;
  onRememberDefaultChange: (remember: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

const OPTIONS: { id: ProgressResolution; icon: React.ComponentType<{ className?: string }>; labelKey: StringKey; descKey: StringKey }[] = [
  { id: "override", icon: CalendarCheck, labelKey: "qbank.retake.override", descKey: "qbank.retake.overrideDesc" },
  { id: "accumulate", icon: History, labelKey: "qbank.retake.accumulate", descKey: "qbank.retake.accumulateDesc" },
];

export function RetakeResolutionDialog({
  open,
  title,
  resolution,
  onResolutionChange,
  rememberDefault,
  onRememberDefaultChange,
  onConfirm,
  onCancel,
}: RetakeResolutionDialogProps) {
  const { t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onCancel(); }}>
      <DialogContent className="max-w-xs sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("qbank.retake.title")}</DialogTitle>
          <DialogDescription className="max-w-md">
            {t("qbank.retake.description", { pack: title })}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          {OPTIONS.map((opt) => {
            const active = opt.id === resolution;
            const Icon = opt.icon;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => { haptic("selection"); onResolutionChange(opt.id); }}
                className={cn(
                  "flex items-start gap-3 rounded-xl border border-border p-3 text-start transition-colors",
                  active ? "bg-primary-soft border-primary/40" : "hover:bg-accent",
                )}
                aria-pressed={active}
              >
                <Icon className={cn("mt-0.5 size-4 shrink-0", active ? "text-primary-bright" : "text-muted-foreground")} />
                <span className="min-w-0">
                  <span className={cn("block text-sm font-semibold", active ? "text-foreground" : "text-muted-foreground")}>
                    {t(opt.labelKey)}
                  </span>
                  <span className="block text-xs text-muted-foreground mt-0.5">{t(opt.descKey)}</span>
                </span>
              </button>
            );
          })}
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
          <Checkbox aria-label={t("qbank.retake.remember")}
            checked={rememberDefault}
            onCheckedChange={(v) => onRememberDefaultChange(v === true)}
          />
          {t("qbank.retake.remember")}
        </label>
        <DialogFooter>
          <Button variant="outline" size="lg" onClick={() => { haptic("light"); onCancel(); }}>
            {t("common.cancel")}
          </Button>
          <Button size="lg" onClick={() => { haptic("light"); onConfirm(); }}>
            {t("qbank.retake.start")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
