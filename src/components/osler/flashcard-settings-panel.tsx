"use client";

/**
 * Flashcard study settings — the flashcard counterpart to `QuizSettingsPanel`.
 *
 * Docks INSIDE the study surface (which is a `fixed inset-0` flex column), so
 * it is positioned absolutely against that container rather than the viewport:
 * a phone gets a full-height sheet, a desktop a side sheet that starts below the
 * grown session header so the two never overlap on an inset display.
 *
 * The typography block is the shared `TypographyControls` from
 * `settings-controls.tsx`; only the alignment (logical, not physical), layout
 * and scheduler blocks are card-specific.
 */

import * as React from "react";
import { m as Motion, AnimatePresence } from "framer-motion";
import {
  X,
  Sliders,
  Type,
  LayoutTemplate,
  Eye,
  Repeat,
  Sun,
  Moon,
  RotateCcw,
  AlignLeft,
  AlignCenter,
  AlignJustify,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { haptic } from "@/lib/osler/native";
import { usePlatform } from "@/hooks/use-platform";
import { useFlashcardSettings } from "@/hooks/use-flashcard-settings";
import { useOslerTheme } from "./theme-provider";
import { useI18n } from "./i18n-provider";
import type { StringKey } from "@/lib/osler/i18n";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { MOTION_SPRING } from "@/lib/osler/motion";
import {
  FLASH_FONT_SIZE_MAX,
  FLASH_FONT_SIZE_MIN,
  FLASH_IMAGE_SCALE_MAX,
  FLASH_IMAGE_SCALE_MIN,
  FLASH_LINE_HEIGHT_MAX,
  FLASH_LINE_HEIGHT_MIN,
  SCHEDULER_BOUNDS,
  type CardFontFamily,
  type CardTextAlign,
  type CardWidth,
} from "@/lib/osler/storage";
import {
  SettingsSection,
  SettingsField,
  SettingsStepper,
  TypographyControls,
} from "./settings-controls";
import { formatPercent } from "@/lib/number-format";

const ALIGN_OPTIONS: Array<{
  id: CardTextAlign;
  key: StringKey;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "start", key: "flash.settings.align.start", icon: AlignLeft },
  { id: "center", key: "flash.settings.align.center", icon: AlignCenter },
  { id: "justify", key: "flash.settings.align.justify", icon: AlignJustify },
];

const WIDTHS: CardWidth[] = ["narrow", "medium", "wide"];

/** Tailwind max-width per card width. Kept as a lookup rather than a template so
 *  Tailwind's scanner sees all three classes literally. */
const WIDTH_CLASS: Record<CardWidth, string> = {
  narrow: "max-w-xl",
  medium: "max-w-3xl",
  wide: "max-w-4xl",
};

export function flashcardWidthClass(width: CardWidth): string {
  return WIDTH_CLASS[width];
}

/** Numeric scheduler knobs, with the label + unit pair each renders. */
const SCHEDULER_FIELDS: Array<{
  key: "startingEase" | "easyBonus" | "hardMultiplier" | "relearnMinutes"
    | "hardDays" | "graduatingDays" | "easyDays" | "maxIntervalDays" | "fuzzPercent";
  label: StringKey;
  hint?: StringKey;
  step: number;
  decimals: number;
}> = [
  { key: "startingEase", label: "flash.settings.sched.startingEase", step: 0.05, decimals: 2 },
  { key: "hardMultiplier", label: "flash.settings.sched.hardMultiplier", step: 0.05, decimals: 2 },
  { key: "easyBonus", label: "flash.settings.sched.easyBonus", step: 0.05, decimals: 2 },
  { key: "relearnMinutes", label: "flash.settings.sched.relearnMinutes", hint: "flash.settings.sched.relearnMinutes.hint", step: 1, decimals: 0 },
  { key: "hardDays", label: "flash.settings.sched.hardDays", hint: "flash.settings.sched.daysHint", step: 1, decimals: 0 },
  { key: "graduatingDays", label: "flash.settings.sched.graduatingDays", hint: "flash.settings.sched.daysHint", step: 1, decimals: 0 },
  { key: "easyDays", label: "flash.settings.sched.easyDays", hint: "flash.settings.sched.daysHint", step: 1, decimals: 0 },
  { key: "maxIntervalDays", label: "flash.settings.sched.maxIntervalDays", hint: "flash.settings.sched.daysHint", step: 30, decimals: 0 },
  { key: "fuzzPercent", label: "flash.settings.sched.fuzzPercent", step: 0.01, decimals: 0 },
];

export function FlashcardSettingsPanel({
  open,
  onClose,
  variant = "overlay",
}: {
  open: boolean;
  onClose: () => void;
  /**
   * "overlay" docks inside the study surface (a `fixed inset-0` flex column):
   * a full-height sheet on a phone, a side sheet below the session header on
   * desktop. "inline" is a normal flow child for the Settings page, where the
   * same controls are the page rather than a sheet.
   */
  variant?: "overlay" | "inline";
}) {
  const platform = usePlatform();
  const { t, rtl, lang } = useI18n();
  const { isDark, setVariant } = useOslerTheme();
  const { settings, update, reset } = useFlashcardSettings();
  const inline = variant === "inline";
  const isPhone = platform.isPhone;

  const dismissProps = useSwipeBackDismiss({
    onDismiss: () => onClose(),
    direction: isPhone ? "vertical" : "horizontal",
    rtl,
    disabled: inline,
  });

  // Escape closes the dock, like any dialog — the same contract, phase and
  // shape as the quiz settings dock (quiz-settings-panel.tsx), so the two
  // docks cannot drift apart again. Capture phase: a bubble listener on
  // window runs last, after every other handler on the page, and something
  // between document and window can consume the key before it arrives. A
  // modal stacked above the dock owns Escape while it is open, so the
  // handler stands down for one (the dock itself is role="dialog" without
  // aria-modal; a modal nested inside the dock is not stacked above it).
  // `onClose` is a fresh function at call sites, so the subscription depends
  // on `open` alone and reads the current callback through a ref — depending
  // on it detached and re-attached the listener on every render, and a key
  // arriving in that gap was lost.
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const onCloseRef = React.useRef(onClose);
  React.useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  React.useEffect(() => {
    if (!open || inline) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const modal = document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]');
      if (modal && !panelRef.current?.contains(modal)) return;
      e.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, inline]);

  const sched = settings.scheduler;

  return (
    <AnimatePresence>
      {open && (
        <Motion.div
          ref={panelRef}
          initial={inline ? false : isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
          animate={inline ? undefined : isPhone ? { y: 0, opacity: 1 } : { x: 0, opacity: 1 }}
          exit={inline ? undefined : isPhone ? { y: "100%", opacity: 0 } : { x: rtl ? -360 : 360, opacity: 0 }}
          transition={MOTION_SPRING.soft}
          {...(inline ? {} : dismissProps)}
          className={cn(
            "flex flex-col bg-card text-foreground",
            inline
              ? "rounded-xl border border-border overflow-hidden"
              : cn(
                  "absolute z-30",
                  isPhone
                    ? "inset-0 safe-pb safe-pt"
                    : cn(
                        // Below the grown study header (3rem + top inset) so the
                        // two never overlap on an inset display.
                        "top-[calc(3rem+var(--osler-top-inset,0px))] bottom-0 border-s border-border shadow-e4",
                        "end-0",
                      ),
                ),
          )}
          style={inline || isPhone ? undefined : { width: "24rem", maxWidth: "92vw" }}
          // modal-a11y-ok: a docked settings panel, not a modal — the card
          // behind it stays interactive on purpose.
          role="dialog"
          aria-label={t("flash.settings.title")}
        >
          <div className="flex items-center gap-3 px-4 py-3 border-b border-border shrink-0">
            <div className="size-9 rounded-full bg-primary/15 text-primary flex items-center justify-center shrink-0">
              <Sliders className="size-4" />
            </div>
            <div className="flex-1 min-w-0">
              <h3 className="text-sm font-semibold">{t("flash.settings.title")}</h3>
              <p className="text-2xs text-muted-foreground">
                {t("flash.settings.subtitle")}
              </p>
            </div>
            <button
              onClick={onClose}
              className="size-7 rounded-lg flex items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              aria-label={t("flash.settings.close")}
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto osler-scroll px-4 py-5 space-y-7">
            <SettingsSection icon={isDark ? Moon : Sun} title={t("settings.theme.title")}>
              <div className="grid grid-cols-2 gap-2">
                {(["light", "dark"] as const).map((variant) => {
                  const Icon = variant === "light" ? Sun : Moon;
                  const active = variant === "light" ? !isDark : isDark;
                  return (
                    <button
                      key={variant}
                      onClick={() => { haptic("selection"); setVariant(variant); }}
                      className={cn(
                        "flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border transition-colors",
                        active
                          ? "border-primary bg-primary/5 text-primary"
                          : "border-border hover:border-primary/40 text-muted-foreground",
                      )}
                    >
                      <Icon className="size-4" />
                      <span className="text-xs font-medium">
                        {t(variant === "light" ? "settings.theme.light" : "settings.theme.dark")}
                      </span>
                    </button>
                  );
                })}
              </div>
            </SettingsSection>

            <SettingsSection
              icon={Type}
              title={t("flash.settings.section.typography")}
              description={t("flash.settings.section.typography.desc")}
            >
              <TypographyControls
                fontFamily={settings.fontFamily}
                fontSize={settings.fontSize}
                fontWeight={settings.fontWeight}
                lineHeight={settings.lineHeight}
                fontSizeMin={FLASH_FONT_SIZE_MIN}
                fontSizeMax={FLASH_FONT_SIZE_MAX}
                fontSizeStep={1}
                lineHeightMin={FLASH_LINE_HEIGHT_MIN}
                lineHeightMax={FLASH_LINE_HEIGHT_MAX}
                lineHeightStep={0.1}
                labels={{
                  fontFamily: t("flash.settings.fontFamily"),
                  family: {
                    system: t("flash.settings.fontFamily.system"),
                    serif: t("flash.settings.fontFamily.serif"),
                    sans: t("flash.settings.fontFamily.sans"),
                    mono: t("flash.settings.fontFamily.mono"),
                  },
                  fontSize: t("flash.settings.fontSize"),
                  fontWeight: t("flash.settings.fontWeight"),
                  weight: {
                    400: t("flash.settings.weight.400"),
                    500: t("flash.settings.weight.500"),
                    600: t("flash.settings.weight.600"),
                    700: t("flash.settings.weight.700"),
                  },
                  lineHeight: t("flash.settings.lineHeight"),
                }}
                onFontFamily={(v: CardFontFamily) => update({ fontFamily: v })}
                onFontSize={(v) => update({ fontSize: v })}
                onFontWeight={(v) => update({ fontWeight: v })}
                onLineHeight={(v) => update({ lineHeight: v })}
              />
            </SettingsSection>

            <SettingsSection
              icon={LayoutTemplate}
              title={t("flash.settings.section.layout")}
              description={t("flash.settings.section.layout.desc")}
            >
              <SettingsField label={t("flash.settings.align")}>
                <div className="grid grid-cols-3 gap-2">
                  {ALIGN_OPTIONS.map((opt) => {
                    const Icon = opt.icon;
                    const active = settings.textAlign === opt.id;
                    return (
                      <button
                        key={opt.id}
                        onClick={() => { haptic("selection"); update({ textAlign: opt.id }); }}
                        className={cn(
                          "flex flex-col items-center gap-1.5 px-2 py-3 rounded-lg border transition-colors",
                          active
                            ? "border-primary bg-primary/5 text-primary"
                            : "border-border hover:border-primary/40 text-muted-foreground",
                        )}
                      >
                        <Icon className="size-4" />
                        <span className="text-2xs font-medium">{t(opt.key)}</span>
                      </button>
                    );
                  })}
                </div>
              </SettingsField>

              <SettingsField label={t("flash.settings.width")}>
                <div className="grid grid-cols-3 gap-2">
                  {WIDTHS.map((w) => (
                    <button
                      key={w}
                      onClick={() => { haptic("selection"); update({ cardWidth: w }); }}
                      className={cn(
                        "py-2 px-2 rounded-lg border text-xs transition-colors",
                        settings.cardWidth === w
                          ? "border-primary bg-primary/5 text-primary"
                          : "border-border hover:border-primary/40 text-muted-foreground",
                      )}
                    >
                      {t(`flash.settings.width.${w}`)}
                    </button>
                  ))}
                </div>
              </SettingsField>

              <SettingsField
                label={t("flash.settings.imageScale")}
                hint={formatPercent(lang, Math.round(settings.imageScale * 100))}
              >
                <SettingsStepper
                  value={settings.imageScale}
                  min={FLASH_IMAGE_SCALE_MIN}
                  max={FLASH_IMAGE_SCALE_MAX}
                  step={0.1}
                  format={(v) => formatPercent(lang, Math.round(v * 100))}
                  onDec={() => update({ imageScale: Math.max(FLASH_IMAGE_SCALE_MIN, +(settings.imageScale - 0.1).toFixed(2)) })}
                  onInc={() => update({ imageScale: Math.min(FLASH_IMAGE_SCALE_MAX, +(settings.imageScale + 0.1).toFixed(2)) })}
                />
              </SettingsField>
            </SettingsSection>

            <SettingsSection
              icon={Eye}
              title={t("flash.settings.section.display")}
              description={t("flash.settings.section.display.desc")}
            >
              <SettingsField
                label={t("flash.settings.showIntervals")}
                description={t("flash.settings.showIntervals.desc")}
                row
              >
                <Switch
                  checked={settings.showIntervals}
                  onCheckedChange={(v) => update({ showIntervals: v })}
                />
              </SettingsField>
              <SettingsField
                label={t("flash.settings.showHints")}
                description={t("flash.settings.showHints.desc")}
                row
              >
                <Switch
                  checked={settings.showKeyboardHints}
                  onCheckedChange={(v) => update({ showKeyboardHints: v })}
                />
              </SettingsField>
            </SettingsSection>

            <SettingsSection
              icon={Repeat}
              title={t("flash.settings.section.scheduler")}
              description={t("flash.settings.section.scheduler.desc")}
            >
              {SCHEDULER_FIELDS.map((f) => {
                const [min, max] = SCHEDULER_BOUNDS[f.key];
                const value = sched[f.key];
                return (
                  <SettingsField
                    key={f.key}
                    label={t(f.label)}
                    hint={
                      f.key === "fuzzPercent"
                        ? formatPercent(lang, Math.round(value * 100))
                        : f.hint
                          ? t(f.hint)
                          : undefined
                    }
                  >
                    <SettingsStepper
                      value={value}
                      min={min}
                      max={max}
                      step={f.step}
                      format={(v) => v.toFixed(f.decimals)}
                      onDec={() =>
                        update({ scheduler: { ...sched, [f.key]: +(Math.max(min, value - f.step).toFixed(4)) } })
                      }
                      onInc={() =>
                        update({ scheduler: { ...sched, [f.key]: +(Math.min(max, value + f.step).toFixed(4)) } })
                      }
                    />
                  </SettingsField>
                );
              })}
            </SettingsSection>

            <div className="pt-2 border-t border-border">
              <Button
                variant="outline"
                size="sm"
                onClick={() => { haptic("light"); void reset(); }}
                className="w-full h-9 rounded-lg"
              >
                <RotateCcw className="size-3.5 me-1.5" />
                {t("flash.settings.sched.reset")}
              </Button>
            </div>
          </div>
        </Motion.div>
      )}
    </AnimatePresence>
  );
}
