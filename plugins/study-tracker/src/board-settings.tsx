"use client";

/**
 * Study tracker — board metadata editor: the color-coded subject list and
 * user-defined select fields that power custom kanban lanes. Mutations go
 * live (no save button); the dialog is chrome over the store actions.
 */

import * as React from "react";
import { Trash2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { rovingKeyDown } from "@/lib/osler/roving-focus";
import {
  TRACKER_COLORS,
  addField,
  addFieldOption,
  addSubject,
  type TrackerBoard,
  type TrackerColor,
  deleteField,
  deleteFieldOption,
  deleteSubject,
  updateFieldLabel,
  updateFieldOption,
  updateSubject as updateSubjectInStore,
} from "@plugins/study-tracker/src/lib";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { colorVar } from "./color-token";

function pickNextColor(options: Array<{ color: TrackerColor }>): TrackerColor {
  const used = new Set(options.map((o) => o.color));
  return TRACKER_COLORS.find((c) => !used.has(c)) ?? "primary";
}

function ColorPicker({ value, onChange, className, label }: { value: TrackerColor; onChange: (c: TrackerColor) => void; className?: string; label: string }) {
  const { t } = useI18n();
  return (
    <div className={cn("flex flex-wrap items-center gap-1", className)} role="radiogroup" aria-label={t("studyTracker.settings.color", { name: label })} onKeyDown={rovingKeyDown('[role="radio"]')}>
      {TRACKER_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={c === value}
          tabIndex={c === value ? 0 : -1}
          aria-label={t(`studyTracker.color.${c}` as "studyTracker.color.primary")}
          onClick={() => onChange(c)}
          className={cn(
            "size-6 shrink-0 rounded-full transition-transform",
            c === value ? "scale-110 ring-2 ring-ring ring-offset-2 ring-offset-card" : "hover:scale-105",
          )}
          style={{ backgroundColor: colorVar(c) }}
        />
      ))}
    </div>
  );
}

export function BoardSettings({ board, open, onOpenChange }: { board: TrackerBoard; open: boolean; onOpenChange: (v: boolean) => void }) {
  const { t } = useI18n();
  const [newSubject, setNewSubject] = React.useState("");
  const [newField, setNewField] = React.useState("");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("studyTracker.settings.title")}</DialogTitle>
          <DialogDescription>{t("studyTracker.settings.desc")}</DialogDescription>
        </DialogHeader>

        {/* Subjects */}
        <section aria-label={t("studyTracker.settings.subjects")} className="mb-6">
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("studyTracker.settings.subjects")}
          </h4>
          <ul className="grid gap-2">
            {board.subjects.map((s) => (
              <SubjectRow
                key={s.id}
                boardId={board.id}
                id={s.id}
                label={s.label}
                color={s.color}
              />
            ))}
          </ul>
          <form
            className="mt-2 flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!newSubject.trim()) return;
              haptic("light");
              void addSubject(board.id, newSubject, pickNextColor(board.subjects));
              setNewSubject("");
            }}
          >
            <Input
              value={newSubject}
              onChange={(e) => setNewSubject(e.target.value)}
              placeholder={t("studyTracker.settings.newSubject")}
              className="h-8 flex-1 text-xs"
              aria-label={t("studyTracker.settings.newSubject")}
            />
            <button type="submit" className="rounded-md border border-border px-2 py-1 text-xs font-medium transition-colors hover:border-primary/40" disabled={!newSubject.trim()}>
              {t("studyTracker.settings.add")}
            </button>
          </form>
        </section>

        {/* Custom fields */}
        <section aria-label={t("studyTracker.settings.fields")}>
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("studyTracker.settings.fields")}
          </h4>
          {board.fields.length === 0 && (
            <p className="mb-2 text-xs text-muted-foreground">{t("studyTracker.settings.noFields")}</p>
          )}
          <ul className="grid gap-3">
            {board.fields.map((f) => (
              <FieldRow key={f.id} boardId={board.id} fieldId={f.id} label={f.label} options={f.options} />
            ))}
          </ul>
          <form
            className="mt-3 flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!newField.trim()) return;
              haptic("light");
              void addField(board.id, newField, []);
              setNewField("");
            }}
          >
            <Input
              value={newField}
              onChange={(e) => setNewField(e.target.value)}
              placeholder={t("studyTracker.settings.newField")}
              className="h-8 flex-1 text-xs"
              aria-label={t("studyTracker.settings.newField")}
            />
            <button type="submit" className="rounded-md border border-border px-2 py-1 text-xs font-medium transition-colors hover:border-primary/40" disabled={!newField.trim()}>
              {t("studyTracker.settings.add")}
            </button>
          </form>
        </section>
      </DialogContent>
    </Dialog>
  );
}

function SubjectRow({ boardId, id, label, color }: { boardId: string; id: string; label: string; color: TrackerColor }) {
  const { t } = useI18n();
  return (
    <li className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-2">
      <span className="size-3 shrink-0 rounded-full" style={{ backgroundColor: colorVar(color) }} aria-hidden />
      <Input
        defaultValue={label}
        className="h-7 min-w-0 flex-1 border-0 bg-transparent p-0 text-xs focus-visible:ring-1"
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (v && v !== label) void updateSubjectInStore(boardId, id, { label: v });
        }}
        aria-label={t("studyTracker.settings.renameSubject", { name: label })}
      />
      {/* On a phone the ten swatches take their own row instead of
          disappearing: hiding them left the subject colour unchangeable
          below the sm breakpoint. */}
      <ColorPicker value={color} onChange={(c) => void updateSubjectInStore(boardId, id, { color: c })} label={label} className="order-last w-full sm:order-none sm:w-auto" />
      <button
        type="button"
        onClick={() => {
          haptic("warning");
          void deleteSubject(boardId, id);
        }}
        className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
        aria-label={t("studyTracker.settings.deleteSubject", { name: label })}
      >
        <Trash2 className="size-4" aria-hidden />
      </button>
    </li>
  );
}

function FieldRow({ boardId, fieldId, label, options }: { boardId: string; fieldId: string; label: string; options: TrackerBoard["fields"][number]["options"] }) {
  const { t } = useI18n();
  const [newOption, setNewOption] = React.useState("");

  return (
    <li className="rounded-lg border border-border bg-card p-2.5">
      <div className="flex items-center gap-2">
        <Input
          defaultValue={label}
          className="h-7 flex-1 border-0 bg-transparent p-0 text-xs font-semibold focus-visible:ring-1"
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (v && v !== label) void updateFieldLabel(boardId, fieldId, v);
          }}
          aria-label={t("studyTracker.settings.renameField", { name: label })}
        />
        <button
          type="button"
          onClick={() => {
            haptic("warning");
            void deleteField(boardId, fieldId);
          }}
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
          aria-label={t("studyTracker.settings.deleteField", { name: label })}
        >
          <Trash2 className="size-4" aria-hidden />
        </button>
      </div>
      <ul className="mt-2 grid gap-1.5">
        {options.map((o) => (
          <li key={o.id} className="flex items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: colorVar(o.color) }} aria-hidden />
            <Input
              defaultValue={o.label}
              className="h-6 flex-1 border-0 bg-transparent p-0 text-xs focus-visible:ring-1"
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v && v !== o.label) void updateFieldOption(boardId, fieldId, o.id, { label: v });
              }}
              aria-label={t("studyTracker.settings.renameOption", { name: `${label} — ${o.label}` })}
            />
            <button
              type="button"
              onClick={() => {
                haptic("warning");
                void deleteFieldOption(boardId, fieldId, o.id);
              }}
              className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
              aria-label={t("studyTracker.settings.deleteOption", { name: `${label} — ${o.label}` })}
            >
              <Trash2 className="size-4" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
      <form
        className="mt-2 flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!newOption.trim()) return;
          haptic("light");
          void addFieldOption(boardId, fieldId, newOption, pickNextColor(options));
          setNewOption("");
        }}
      >
        <Input
          value={newOption}
          onChange={(e) => setNewOption(e.target.value)}
          placeholder={t("studyTracker.settings.newOption")}
          className="h-7 flex-1 border-0 border-b border-border bg-transparent p-0 text-xs"
          aria-label={t("studyTracker.settings.newOption")}
        />
        <button type="submit" className="shrink-0 rounded-md px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground" disabled={!newOption.trim()}>
          {t("studyTracker.settings.add")}
        </button>
      </form>
    </li>
  );
}
