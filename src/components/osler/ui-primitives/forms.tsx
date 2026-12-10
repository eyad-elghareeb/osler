"use client";

/**
 * Form primitives — FormField and PopoverForm, split out of
 * ui-primitives.tsx (verbatim, no behaviour change).
 *
 * FormField is the grouped label + control + hint/error layout; PopoverForm
 * is the single/two-field inline form that never opens a full dialog. They
 * are the only primitives that build a form, and they are the ones that will
 * need the most care when the visual migrations resume, so they live in their
 * own file now. `ui-primitives.tsx` re-exports them, so every existing import
 * keeps working.
 */

import * as React from "react";
import { Loader2, type LucideIcon } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/* ─── FormField ───────────────────────────────────────────────────────
 * Origin UI grouped field pattern. Wraps a label + control + optional
 * description / error / hint with consistent vertical rhythm. The inner
 * control can be any input / select / textarea — FormField just provides
 * the layout and a `htmlFor` link.
 *
 * Pattern source: docs/design-library-roadmap.md § "Upgrade form ergonomics"
 */

interface FormFieldProps {
  /** `id` of the input control this label is for. Required for a11y. */
  htmlFor?: string;
  /** Visible label text. */
  label: React.ReactNode;
  /** Optional lucide icon rendered before the label. */
  icon?: LucideIcon;
  /** Optional muted description shown between label and control. */
  description?: React.ReactNode;
  /** When set, the field is marked invalid and the message is shown. */
  error?: React.ReactNode;
  /** Optional muted hint shown below the control (e.g. "12 characters minimum"). */
  hint?: React.ReactNode;
  /** Mark the label with a required asterisk. */
  required?: boolean;
  /** The control element. */
  children: React.ReactNode;
  className?: string;
}

export function FormField({
  htmlFor,
  label,
  icon: Icon,
  description,
  error,
  hint,
  required = false,
  children,
  className,
}: FormFieldProps) {
  return (
    <div className={cn("osler-form-field", className)}>
      <label htmlFor={htmlFor} className="osler-form-field__label">
        {Icon && <Icon className="size-3.5 text-muted-foreground" />}
        <span>{label}</span>
        {required && <span className="text-destructive">*</span>}
      </label>
      {description && <p className="osler-form-field__description">{description}</p>}
      {children}
      {error ? (
        <p
          id={htmlFor ? `${htmlFor}-error` : undefined}
          role="alert"
          className="osler-form-field__error"
        >
          {error}
        </p>
      ) : hint ? (
        <p id={htmlFor ? `${htmlFor}-hint` : undefined} className="osler-form-field__hint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/* ─── PopoverForm ─────────────────────────────────────────────────────
 * Cult UI's "Popover Form" pattern — a single/two-field create/edit form
 * that lives inside a Popover instead of a full modal Dialog. Reserved
 * for genuinely small forms (per the roadmap guardrail: 1–2 fields max;
 * escalate to a real Dialog past that, since a Popover has no true focus
 * trap or backdrop and shouldn't carry a large form's weight).
 *
 * Good fit: "New folder", "New file", quick single-field rename — actions
 * currently anchored to a stable toolbar button. Not a fit for anything
 * triggered from a context menu without a persistent anchor element, or
 * for multi-field forms — those stay as Dialogs.
 *
 * Pattern source: docs/design-library-roadmap.md § "Next-wave candidate
 * additions" (Cult UI). Built on Osler's existing Popover primitive, no
 * new dependency.
 */

interface PopoverFormProps {
  /** Trigger element — typically the existing toolbar button. Rendered with `asChild`. */
  trigger: React.ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  onSubmit: () => void;
  submitLabel: React.ReactNode;
  submitIcon?: LucideIcon;
  submitDisabled?: boolean;
  submitPending?: boolean;
  cancelLabel?: React.ReactNode;
  /** Form field(s) — keep to 1–2 for this pattern; use a Dialog beyond that. */
  children: React.ReactNode;
  align?: "start" | "center" | "end";
  className?: string;
}

export function PopoverForm({
  trigger,
  open,
  onOpenChange,
  title,
  description,
  onSubmit,
  submitLabel,
  submitIcon: SubmitIcon,
  submitDisabled = false,
  submitPending = false,
  cancelLabel = "Cancel",
  children,
  align = "start",
  className,
}: PopoverFormProps) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align={align} className={cn("w-80 p-4", className)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!submitDisabled && !submitPending) onSubmit();
          }}
          className="space-y-3"
        >
          <div>
            <h3 className="text-sm font-semibold">{title}</h3>
            {description && (
              <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
            )}
          </div>
          {children}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="h-8 px-3 rounded-md text-xs font-medium text-muted-foreground hover:bg-muted/60 transition-colors"
            >
              {cancelLabel}
            </button>
            <button
              type="submit"
              disabled={submitDisabled || submitPending}
              className={cn(
                "h-8 px-3 rounded-md text-xs font-medium inline-flex items-center gap-1.5",
                "bg-primary text-primary-foreground hover:bg-primary/90 transition-colors",
                "disabled:opacity-50 disabled:pointer-events-none",
              )}
            >
              {submitPending ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                SubmitIcon && <SubmitIcon className="size-3.5" />
              )}
              {submitLabel}
            </button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
