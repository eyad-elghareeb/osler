"use client";

import * as React from "react";
import { CheckCircle2, Target } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { dailyGoal, DAILY_GOAL_MIN, DAILY_GOAL_MAX } from "@/lib/osler/storage";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";

const GOAL_PRESETS = [
  { value: 25, labelKey: "dash.goal.presetCasual" as const },
  { value: 50, labelKey: "dash.goal.presetStandard" as const },
  { value: 100, labelKey: "dash.goal.presetIntensive" as const },
  { value: 150, labelKey: "dash.goal.presetMastery" as const },
];

interface DailyGoalDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentTarget: number;
  /** The control that opened this dialog, so it can grow out of it. */
  anchorRef?: React.RefObject<HTMLElement | null>;
}

export function DailyGoalDialog({ open, onOpenChange, currentTarget, anchorRef }: DailyGoalDialogProps) {
  const { t } = useI18n();
  const [target, setTarget] = React.useState<number>(currentTarget);
  const [isCustom, setIsCustom] = React.useState<boolean>(() => !GOAL_PRESETS.some((p) => p.value === currentTarget));
  const [customValue, setCustomValue] = React.useState<string>(() => String(currentTarget));
  // A refused write must not close the dialog as if the goal had been set.
  const [saveFailed, setSaveFailed] = React.useState(false);
  // An empty or out-of-range custom value is the student's to fix, not a
  // reason to silently save 50 (the old `parseInt(...) || 50`).
  const [invalid, setInvalid] = React.useState(false);
  const customInputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (open) {
      setTarget(currentTarget);
      const isPreset = GOAL_PRESETS.some((p) => p.value === currentTarget);
      setIsCustom(!isPreset);
      setCustomValue(String(currentTarget));
      // The warning belongs to the last attempt, not to this opening.
      setSaveFailed(false);
      setInvalid(false);
    }
  }, [open, currentTarget]);

  const handleSelectPreset = (value: number) => {
    setTarget(value);
    setIsCustom(false);
    setCustomValue(String(value));
    setInvalid(false);
    haptic("selection");
  };

  const chooseCustom = () => {
    setIsCustom(true);
    haptic("selection");
    // The field mounts on this click; focus it so the next keystrokes land
    // in it instead of on the button that revealed it.
    requestAnimationFrame(() => customInputRef.current?.focus({ preventScroll: true }));
  };

  const handleSave = async () => {
    const parsed = parseInt(customValue, 10);
    if (isCustom && (!Number.isInteger(parsed) || parsed < DAILY_GOAL_MIN || parsed > DAILY_GOAL_MAX)) {
      setInvalid(true);
      customInputRef.current?.focus({ preventScroll: true });
      return;
    }
    const finalTarget = isCustom ? parsed : target;
    try {
      await dailyGoal.save({ target: finalTarget });
    } catch {
      setSaveFailed(true);
      return;
    }
    setSaveFailed(false);
    haptic("success");
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" anchorRef={anchorRef}>
        <DialogHeader>
          <div className="flex items-center gap-2.5 mb-1">
            <div className="size-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Target className="size-4" />
            </div>
            <DialogTitle>{t("dash.goal.dialogTitle")}</DialogTitle>
          </div>
          <DialogDescription className="text-xs">
            {t("dash.goal.dialogSubtitle")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="grid grid-cols-2 gap-2">
            {GOAL_PRESETS.map((preset) => {
              const active = !isCustom && target === preset.value;
              return (
                <button
                  key={preset.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleSelectPreset(preset.value)}
                  className={cn(
                    "p-3 rounded-xl border text-start transition-[border-color,box-shadow,background-color,transform,width] flex flex-col justify-between h-20",
                    active
                      ? "border-primary bg-primary/10 text-primary-bright shadow-e1"
                      : "border-border bg-card hover:border-border/80 text-foreground"
                  )}
                >
                  <div className="flex items-center justify-between w-full">
                    <span className="text-lg font-bold tabular-nums">{preset.value}</span>
                    {active && <CheckCircle2 className="size-3.5 text-primary shrink-0" />}
                  </div>
                  <span className="text-2xs font-medium text-muted-foreground leading-tight">
                    {t(preset.labelKey)}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Custom option */}
          <div className="rounded-xl border border-border bg-muted/20 p-3">
            <button
              type="button"
              aria-pressed={isCustom}
              aria-expanded={isCustom}
              aria-controls="daily-goal-custom"
              onClick={chooseCustom}
              className={cn(
                "text-xs font-semibold hover:text-foreground transition-colors",
                isCustom ? "text-primary" : "text-muted-foreground"
              )}
            >
              {t("dash.goal.customTarget")}
            </button>

            {/* The controlled region stays in the DOM while collapsed so
                aria-controls never points at a missing id (the onboarding
                goal step's pattern). */}
            <div id="daily-goal-custom">
            {isCustom && (
              <div className="mt-2.5 flex items-center gap-2">
                <input
                  ref={customInputRef}
                  type="number"
                  inputMode="numeric"
                  min={DAILY_GOAL_MIN}
                  max={DAILY_GOAL_MAX}
                  value={customValue}
                  onChange={(e) => {
                    setCustomValue(e.target.value);
                    setInvalid(false);
                    const val = parseInt(e.target.value, 10);
                    if (!isNaN(val) && val > 0) setTarget(val);
                  }}
                  onKeyDown={(e) => {
                    // Enter in the only field means save, as in every form;
                    // it used to do nothing at all.
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSave();
                    }
                  }}
                  className="w-28 h-9 px-3 text-sm bg-background border border-border rounded-lg outline-none focus:border-primary tabular-nums font-semibold"
                  aria-label={t("dash.goal.customTarget")}
                  aria-invalid={invalid || undefined}
                  aria-describedby={invalid ? "daily-goal-invalid" : undefined}
                  autoFocus
                />
                <span className="text-xs text-muted-foreground">{t("dash.goal.questionsLabel", { n: "" }).trim()} / {t("dash.streak.today").toLowerCase()}</span>
              </div>
            )}
            </div>
          </div>
        </div>

        {invalid && (
          <p id="daily-goal-invalid" role="alert" className="text-2xs font-medium text-destructive">
            {t("dash.goal.invalidRange", { min: DAILY_GOAL_MIN, max: DAILY_GOAL_MAX })}
          </p>
        )}
        {saveFailed && (
          <p className="text-2xs font-medium text-amber-600 dark:text-amber-400">
            {t("dash.goal.saveFailed")}
          </p>
        )}
        <div className="flex items-center justify-end gap-2 pt-2">
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button size="sm" onClick={handleSave}>
            {t("dash.goal.save")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

