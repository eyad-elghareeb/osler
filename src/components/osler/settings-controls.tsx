"use client";

/**
 * Shared primitives for the in-session settings panels (QBank's quiz settings,
 * the flashcard study settings). Extracted so both surfaces render the same
 * typography controls from one table instead of maintaining two copies that
 * drift. Quiz-specific pieces — the physical left/center/right alignment grid,
 * the explanation-layout picker — stay in `quiz-settings-panel.tsx`, because
 * flashcards use a LOGICAL alignment that must follow the content's `dir`.
 */

import * as React from "react";
import { Minus, Plus, Type } from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { Switch } from "@/components/ui/switch";

export type SettingsFontFamily = "system" | "serif" | "sans" | "mono";

export interface FontFamilyOption {
  id: SettingsFontFamily;
  sample: string;
  cssFamily: string;
}

export const FONT_FAMILY_OPTIONS: FontFamilyOption[] = [
  { id: "system", sample: "Aa", cssFamily: "inherit" },
  { id: "serif", sample: "Aa", cssFamily: "Lora, Georgia, serif" },
  { id: "sans", sample: "Aa", cssFamily: "Inter, system-ui, sans-serif" },
  { id: "mono", sample: "Aa", cssFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },
];

export const FONT_WEIGHTS = [400, 500, 600, 700] as const;

/** Icon-chipped section header used by both panels. */
export function SettingsSection({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3">
      <div className="flex items-start gap-2.5">
        <div className="mt-0.5 size-6 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0">
          <Icon className="size-3.5" />
        </div>
        <div className="min-w-0">
          <h4 className="text-sm font-semibold">{title}</h4>
          {description && (
            <p className="text-2xs text-muted-foreground leading-relaxed mt-0.5">
              {description}
            </p>
          )}
        </div>
      </div>
      <div className="space-y-3 ms-8">{children}</div>
    </section>
  );
}

/**
 * The id of the label `SettingsField` just rendered, for the control inside it.
 *
 * A switch sits BESIDE its label, not inside it, so nothing ties the two
 * together and a screen reader announces every switch in these panels as
 * "switch" - auto-submit, retry and auto-advance all sound the same. The field
 * publishes its label's id here and `SettingsSwitch` reads it, so the accessible
 * name is the visible label itself and not a second copy of the words that can
 * drift away from what a sighted user sees.
 */
const FieldLabelId = React.createContext<string | undefined>(undefined);

/** A switch that takes its accessible name from the field's own label element. */
export function SettingsSwitch({
  className,
  ...props
}: React.ComponentProps<typeof Switch>) {
  const labelId = React.useContext(FieldLabelId);
  return <Switch aria-labelledby={labelId} className={className} {...props} />;
}

/** Labelled control slot. `row` lays the control out beside the label, for
 *  switches; the default stacks it under, for grids and steppers. */
export function SettingsField({
  label,
  description,
  hint,
  row,
  children,
}: {
  label: string;
  description?: string;
  hint?: string;
  row?: boolean;
  children: React.ReactNode;
}) {
  const labelId = React.useId();
  // Name the control from the visible label, the way SettingsSwitch already
  // does for switches that opt in: a plain Switch/Input/Select dropped into
  // a field must not be announced unnamed beside its own label.
  const control =
    React.isValidElement(children) &&
    !(children.props as Record<string, unknown>)["aria-label"] &&
    !(children.props as Record<string, unknown>)["aria-labelledby"]
      ? React.cloneElement(children as React.ReactElement<Record<string, unknown>>, {
          "aria-labelledby": labelId,
        })
      : children;
  if (row) {
    return (
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0 space-y-1">
          <label id={labelId} className="text-2xs font-semibold text-foreground block">
            {label}
          </label>
          {description && (
            <p className="text-2xs text-muted-foreground leading-relaxed">
              {description}
            </p>
          )}
        </div>
        <div className="shrink-0 pt-0.5">
          <FieldLabelId.Provider value={labelId}>{control}</FieldLabelId.Provider>
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label id={labelId} className="text-2xs font-semibold text-foreground">
          {label}
        </label>
        {hint && (
          <span className="text-2xs font-mono tabular-nums text-muted-foreground">
            {hint}
          </span>
        )}
      </div>
      {description && (
        <p className="text-2xs text-muted-foreground leading-relaxed -mt-0.5">
          {description}
        </p>
      )}
      <div>
        <FieldLabelId.Provider value={labelId}>{control}</FieldLabelId.Provider>
      </div>
    </div>
  );
}

/** Compact +/- stepper for numeric values. */
export function SettingsStepper({
  value,
  min,
  max,
  step = 1,
  format,
  onDec,
  onInc,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  format?: (v: number) => string;
  onDec: () => void;
  onInc: () => void;
}) {
  const { t } = useI18n();
  const display = format ? format(value) : String(value);
  return (
    <div className="flex items-center gap-2">
      <button
        onClick={onDec}
        disabled={value <= min}
        className="size-8 rounded-md border border-border bg-card flex items-center justify-center text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
        aria-label={t("common.decrease")}
      >
        <Minus className="size-3.5" />
      </button>
      <div className="flex-1 h-8 rounded-md border border-border bg-card flex items-center justify-center text-sm font-mono tabular-nums text-foreground">
        {display}
      </div>
      <button
        onClick={onInc}
        disabled={value >= max}
        className="size-8 rounded-md border border-border bg-card flex items-center justify-center text-muted-foreground hover:text-foreground hover:border-primary/40 transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
        aria-label={t("common.increase")}
      >
        <Plus className="size-3.5" />
      </button>
    </div>
  );
}

/** Shared chrome for the four font-family tiles. */
export function FontFamilyPicker({
  value,
  onChange,
  labels,
}: {
  value: SettingsFontFamily;
  onChange: (v: SettingsFontFamily) => void;
  /** Caller-owned so each surface keeps its own translation keys. */
  labels: Record<SettingsFontFamily, string>;
}) {
  return (
    <div className="grid grid-cols-4 gap-2">
      {FONT_FAMILY_OPTIONS.map((opt) => (
        <button
          key={opt.id}
          onClick={() => { haptic("selection"); onChange(opt.id); }}
          className={cn(
            "flex flex-col items-center gap-1 px-2 py-2.5 rounded-lg border transition-colors",
            value === opt.id
              ? "border-primary bg-primary/5"
              : "border-border hover:border-primary/40",
          )}
        >
          <span className="text-lg leading-none" style={{ fontFamily: opt.cssFamily }}>
            {opt.sample}
          </span>
          <span className="text-2xs text-muted-foreground">{labels[opt.id]}</span>
        </button>
      ))}
    </div>
  );
}

/** The whole typography block: family, size, weight, line height. */
export function TypographyControls({
  fontFamily,
  fontSize,
  fontWeight,
  lineHeight,
  fontSizeMin,
  fontSizeMax,
  fontSizeStep,
  lineHeightMin,
  lineHeightMax,
  lineHeightStep,
  labels,
  onFontFamily,
  onFontSize,
  onFontWeight,
  onLineHeight,
}: {
  fontFamily: SettingsFontFamily;
  fontSize: number;
  fontWeight: number;
  lineHeight: number;
  fontSizeMin: number;
  fontSizeMax: number;
  fontSizeStep: number;
  lineHeightMin: number;
  lineHeightMax: number;
  lineHeightStep: number;
  labels: {
    fontFamily: string;
    family: Record<SettingsFontFamily, string>;
    fontSize: string;
    fontWeight: string;
    weight: Record<number, string>;
    lineHeight: string;
  };
  onFontFamily: (v: SettingsFontFamily) => void;
  onFontSize: (v: number) => void;
  onFontWeight: (v: number) => void;
  onLineHeight: (v: number) => void;
}) {
  const round = (v: number) => Math.round(v * 10) / 10;
  return (
    <div className="space-y-3">
      <SettingsField label={labels.fontFamily}>
        <FontFamilyPicker value={fontFamily} onChange={onFontFamily} labels={labels.family} />
      </SettingsField>

      <SettingsField label={labels.fontSize} hint={`${fontSize}px`}>
        <SettingsStepper
          value={fontSize}
          min={fontSizeMin}
          max={fontSizeMax}
          step={fontSizeStep}
          onDec={() => onFontSize(Math.max(fontSizeMin, fontSize - fontSizeStep))}
          onInc={() => onFontSize(Math.min(fontSizeMax, fontSize + fontSizeStep))}
        />
      </SettingsField>

      <SettingsField label={labels.fontWeight}>
        <div className="grid grid-cols-4 gap-2">
          {FONT_WEIGHTS.map((w) => (
            <button
              key={w}
              onClick={() => { haptic("selection"); onFontWeight(w); }}
              style={{ fontWeight: w }}
              className={cn(
                "px-2 py-2 rounded-lg border text-xs transition-colors",
                fontWeight === w
                  ? "border-primary bg-primary/5"
                  : "border-border hover:border-primary/40",
              )}
            >
              {labels.weight[w]}
            </button>
          ))}
        </div>
      </SettingsField>

      <SettingsField label={labels.lineHeight} hint={lineHeight.toFixed(1)}>
        <SettingsStepper
          value={lineHeight}
          min={lineHeightMin}
          max={lineHeightMax}
          step={lineHeightStep}
          format={(v) => v.toFixed(1)}
          onDec={() => onLineHeight(round(Math.max(lineHeightMin, lineHeight - lineHeightStep)))}
          onInc={() => onLineHeight(round(Math.min(lineHeightMax, lineHeight + lineHeightStep)))}
        />
      </SettingsField>
    </div>
  );
}

/** Icon for a typography section header. */
export const TypographyIcon = Type;
