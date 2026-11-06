"use client";

/**
 * Study tracker — table view. A dense inline-editable list: status cycle
 * button, subject select, due-date field, custom fields, to-do progress.
 * Tapping any cell edits in place (Notion-style); the checkbox mirrors the
 * kanban card's done semantics.
 */

import * as React from "react";
import { CalendarDays, Check } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import {
  TRACKER_STATUSES,
  type TrackerBoard,
  type TrackerItem,
  type TrackerSelectOption,
  parseDueDate,
  todoProgress,
  setItemFieldValue,
  setItemStatus,
  todayLocal,
  updateItem,
} from "@/lib/osler/tracker";
import { colorSoft, colorVar } from "./color-token";

export interface TableViewProps {
  board: TrackerBoard;
  items: TrackerItem[];
  subjectById: Map<string, TrackerSelectOption>;
  onOpenItem: (id: string) => void;
}

export function TableView({ board, items, subjectById, onOpenItem }: TableViewProps) {
  const { t } = useI18n();

  return (
    <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-border bg-card" role="table" aria-label={t("studyTracker.table.title")}>
      <table className="w-full border-collapse text-sm" role="presentation">
        <thead>
          <tr className="border-b border-border text-start text-[11px] uppercase tracking-wider text-muted-foreground">
            <th scope="col" className="px-3 py-2 text-start font-semibold">{t("studyTracker.table.task")}</th>
            <th scope="col" className="w-36 px-2 py-2 text-start font-semibold">{t("studyTracker.editor.status")}</th>
            <th scope="col" className="w-40 px-2 py-2 text-start font-semibold">{t("studyTracker.editor.subject")}</th>
            <th scope="col" className="w-36 px-2 py-2 text-start font-semibold">{t("studyTracker.editor.dueDate")}</th>
            {board.fields.map((f) => (
              <th key={f.id} scope="col" className="w-32 px-2 py-2 text-start font-semibold">{f.label}</th>
            ))}
            <th scope="col" className="w-24 px-2 py-2 text-end font-semibold">{t("studyTracker.stats.progress")}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id} className="border-b border-border/60 transition-colors last:border-0 hover:bg-accent/40">
              <td className="max-w-[22rem] px-3 py-1.5">
                <div className="flex items-center gap-2">
                  <StatusCheck item={item} />
                  <button
                    type="button"
                    onClick={() => onOpenItem(item.id)}
                    className="truncate text-start text-[13px] font-medium transition-colors hover:text-primary-bright"
                  >
                    {item.title}
                  </button>
                </div>
              </td>
              <td className="px-2 py-1.5">
                <StatusSelect item={item} board={board} />
              </td>
              <td className="px-2 py-1.5">
                <SubjectSelect item={item} board={board} />
              </td>
              <td className="px-2 py-1.5">
                <DueCell item={item} />
              </td>
              {board.fields.map((f) => (
                <td key={f.id} className="px-2 py-1.5">
                  <FieldSelect item={item} board={board} fieldId={f.id} />
                </td>
              ))}
              <td className="px-2 py-1.5 text-end">
                <ProgressCell item={item} />
              </td>
            </tr>
          ))}
          {items.length === 0 && (
            <tr>
              <td colSpan={4 + board.fields.length} className="px-3 py-10 text-center text-sm text-muted-foreground">
                {t("studyTracker.table.empty")}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function StatusCheck({ item }: { item: TrackerItem }) {
  const { t } = useI18n();
  const done = item.status === "done";
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={done}
      aria-label={t("studyTracker.card.doneToggle")}
      onClick={() => {
        haptic("selection");
        void setItemStatus(item.id, done ? "in_progress" : "done");
      }}
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
        done ? "border-success bg-success text-success-foreground" : "border-muted-foreground/60 text-transparent hover:border-primary",
      )}
    >
      <Check className="size-3" strokeWidth={3} />
    </button>
  );
}

const pillClasses = "flex items-center gap-1.5 rounded-full border border-transparent px-2 py-0.5 text-[11px] font-medium transition-colors hover:border-border w-full max-w-full";

function StatusSelect({ item, board: _board }: { item: TrackerItem; board: TrackerBoard }) {
  const { t } = useI18n();
  const next = TRACKER_STATUSES[(TRACKER_STATUSES.indexOf(item.status) + 1) % TRACKER_STATUSES.length];
  return (
    <button
      type="button"
      onClick={() => {
        haptic("selection");
        void setItemStatus(item.id, next);
      }}
      className={cn(pillClasses, "w-fit justify-center")}
      style={
        item.status === "done"
          ? { backgroundColor: "var(--success-soft)", color: "var(--success)" }
          : item.status === "in_progress"
            ? { backgroundColor: "var(--warning-soft)", color: "var(--warning)" }
            : { backgroundColor: "var(--muted)", color: "var(--muted-foreground)" }
      }
      title={t("studyTracker.table.cycleStatus")}
    >
      {t(`studyTracker.status.${item.status}`)}
    </button>
  );
}

function SubjectSelect({ item, board }: { item: TrackerItem; board: TrackerBoard }) {
  const { t } = useI18n();
  const subject = item.subjectId ? board.subjects.find((s) => s.id === item.subjectId) : null;
  const nextId = () => {
    const list = board.subjects;
    if (list.length === 0) return null;
    if (!item.subjectId) return list[0].id;
    const at = list.findIndex((s) => s.id === item.subjectId);
    if (at === -1 || at === list.length - 1) return null;
    return list[at + 1].id;
  };
  return (
    <button
      type="button"
      onClick={() => {
        haptic("selection");
        void updateItem(item.id, { subjectId: nextId() });
      }}
      className={cn(pillClasses, "w-fit")}
      style={subject ? { backgroundColor: colorSoft(subject.color) } : undefined}
      title={t("studyTracker.table.cycleSubject")}
    >
      {subject ? (
        <>
          <span className="size-1.5 rounded-full" style={{ backgroundColor: colorVar(subject.color) }} aria-hidden />
          {subject.label}
        </>
      ) : (
        <span className="opacity-60">{t("studyTracker.editor.noSubject")}</span>
      )}
    </button>
  );
}

function DueCell({ item }: { item: TrackerItem }) {
  const { t } = useI18n();
  const today = todayLocal();
  const overdue = !!item.dueDate && item.dueDate < today && item.status !== "done";
  return (
    <label
      className={cn(
        "flex w-fit items-center gap-1.5 rounded-full border border-transparent px-2 py-0.5 text-[11px] transition-colors hover:border-border",
        overdue ? "font-medium text-destructive" : "text-muted-foreground",
      )}
    >
      <CalendarDays className="size-3 shrink-0" />
      <input
        type="date"
        value={item.dueDate ?? ""}
        onChange={(e) => {
          haptic("light");
          void updateItem(item.id, { dueDate: e.target.value || null });
        }}
        className="w-24 bg-transparent text-[11px] tabular-nums outline-none"
        aria-label={t("studyTracker.editor.dueDate")}
      />
    </label>
  );
}

function FieldSelect({ item, board, fieldId }: { item: TrackerItem; board: TrackerBoard; fieldId: string }) {
  const { t } = useI18n();
  const field = board.fields.find((f) => f.id === fieldId);
  if (!field) return null;
  const options = field.options;
  const current = item.fieldValues[fieldId];
  const at = options.findIndex((o) => o.id === current);
  const next = () => {
    if (options.length === 0) return null;
    if (at === -1) return options[0].id;
    if (at === options.length - 1) return null;
    return options[at + 1].id;
  };
  const cur = options.find((o) => o.id === current) ?? null;
  return (
    <button
      type="button"
      onClick={() => {
        haptic("selection");
        void setItemFieldValue(item.id, fieldId, next() ?? null);
      }}
      className={cn(pillClasses, "w-fit")}
      style={cur ? { backgroundColor: colorSoft(cur.color) } : undefined}
      title={t("studyTracker.table.cycleField")}
    >
      {cur ? (
        <>
          <span className="size-1.5 rounded-full" style={{ backgroundColor: colorVar(cur.color) }} aria-hidden />
          {cur.label}
        </>
      ) : options.length > 0 ? (
        <span className="opacity-60">{t("studyTracker.editor.noField")}</span>
      ) : null}
    </button>
  );
}

function ProgressCell({ item }: { item: TrackerItem }) {
  const { t } = useI18n();
  const progress = todoProgress(item);
  if (progress) {
    const pct = Math.round((progress.done / progress.total) * 100);
    return (
      <span className="tabular-nums text-xs text-muted-foreground" title={t("studyTracker.stats.todos")}>
        {pct}%
      </span>
    );
  }
  return (
    <span className="tabular-nums text-xs text-muted-foreground">
      {item.manualProgress ?? 0}%
    </span>
  );
}
