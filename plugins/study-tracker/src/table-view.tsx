"use client";

/**
 * Study tracker — table view. A dense inline-editable list: status cycle
 * button, subject select, due-date field, custom fields, to-do progress.
 * Tapping any cell edits in place (Notion-style); the checkbox mirrors the
 * kanban card's done semantics.
 */

import * as React from "react";
import { CalendarDays, Check } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import {
  TRACKER_STATUSES,
  type TrackerBoard,
  type TrackerItem,
  type TrackerSelectOption,
  todoProgress,
  setItemFieldValue,
  setItemStatus,
  todayLocal,
  updateBoard,
  updateItem,
} from "@plugins/study-tracker/src/lib";
import { colorSoft, colorVar } from "./color-token";
import { formatPercent } from "@/lib/number-format";

export interface TableViewProps {
  board: TrackerBoard;
  items: TrackerItem[];
  subjectById: Map<string, TrackerSelectOption>;
  onOpenItem: (id: string) => void;
}

/** Column widths: user-resized px persisted in board prefs, keyed by column. */
type ColWidths = Record<string, number>;
const COL_DEFAULTS: ColWidths = { task: 260, status: 140, subject: 160, due: 140, field: 128, progress: 90 };
const COL_MIN = 72;

interface ColumnSpec {
  key: string;
  label: string;
  align?: "end";
  /** Resizable columns get a hard px width; anything else absorbs the
   *  remainder so drag gestures never shift the other grips. */
  resizable?: boolean;
  width: number;
}

export function TableView({ board, items, subjectById, onOpenItem }: TableViewProps) {
  const { t, rtl } = useI18n();
  const widths: ColWidths = { ...COL_DEFAULTS, ...board.prefs.colWidths };
  const columns: ColumnSpec[] = [
    { key: "task", label: t("studyTracker.table.task"), width: widths.task, resizable: true },
    { key: "status", label: t("studyTracker.editor.status"), width: widths.status, resizable: true },
    { key: "subject", label: t("studyTracker.editor.subject"), width: widths.subject, resizable: true },
    { key: "due", label: t("studyTracker.editor.dueDate"), width: widths.due, resizable: true },
    ...board.fields.map((f) => ({ key: f.id, label: f.label, width: widths[f.id] ?? widths.field, resizable: true })),
    { key: "progress", label: t("studyTracker.stats.progress"), align: "end" as const, width: widths.progress },
  ];
  const fixedSum = columns.filter((c) => c.resizable).reduce((s, c) => s + c.width, 0);

  /** Live drag: the table re-renders at the preview width; release persists. */
  const [resizing, setResizing] = React.useState<{ key: string; delta: number } | null>(null);
  const beginResize = (key: string, base: number) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    haptic("light");
    const startX = e.clientX;
    // The grip sits on the column's inline-end border: right edge in LTR,
    // left edge in RTL — mirror the physical dx so it always tracks the
    // hand dragging the same edge away from the column body.
    const sign = rtl ? -1 : 1;
    const grip = e.currentTarget as HTMLElement;
    grip.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => setResizing({ key, delta: Math.max(COL_MIN - base, sign * (ev.clientX - startX)) });
    const up = (ev: PointerEvent) => {
      const final = Math.max(COL_MIN, base + sign * (ev.clientX - startX));
      if (final !== base) void updateBoard(board.id, { prefs: { ...board.prefs, colWidths: { ...widths, [key]: final } } });
      setResizing(null);
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  };

  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-card" aria-label={t("studyTracker.table.title")}>
      <table
        className={cn("w-full border-collapse text-sm", resizing && "select-none")}
        style={{ tableLayout: "fixed", minWidth: `${fixedSum}px` }}
      >
        <colgroup>
          {columns.map((c) => (
            <col
              key={c.key}
              style={
                c.resizable
                  ? { width: c.key === resizing?.key ? Math.max(COL_MIN, c.width + resizing.delta) : c.width }
                  : undefined
              }
            />
          ))}
        </colgroup>
        <thead>
          <tr className="border-b border-border text-start text-2xs uppercase tracking-wider text-muted-foreground">
            {columns.map((c) => (
              <th
                key={c.key}
                scope="col"
                className={cn(
                  "group relative px-3 py-2 text-start font-semibold",
                  c.align === "end" && "text-end",
                )}
              >
                {c.label}
                {c.resizable && (
                  <span
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={t("studyTracker.table.resizeCol")}
                    onPointerDown={beginResize(c.key, c.width)}
                    className="absolute inset-y-0 end-0 z-10 w-1.5 cursor-col-resize touch-none after:absolute after:inset-y-2 after:end-0.5 after:w-0.5 after:rounded-full after:bg-transparent after:transition-colors hover:after:bg-primary/60 group-hover:after:bg-primary/40"
                  />
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id} className="border-b border-border/60 transition-colors last:border-0 hover:bg-accent/40">
              <td className="px-3 py-2">
                <div className="flex items-center gap-2 overflow-hidden">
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
              <td className="overflow-hidden px-2 py-2"><StatusSelect item={item} board={board} /></td>
              <td className="overflow-hidden px-2 py-2"><SubjectSelect item={item} board={board} /></td>
              <td className="overflow-hidden px-2 py-2"><DueCell item={item} /></td>
              {board.fields.map((f) => (
                <td key={f.id} className="overflow-hidden px-2 py-2">
                  <FieldSelect item={item} board={board} fieldId={f.id} />
                </td>
              ))}
              <td className="px-2 py-2 text-end"><ProgressCell item={item} /></td>
            </tr>
          ))}
          {items.length === 0 && (
            <tr>
              <td colSpan={columns.length} className="px-3 py-10 text-center text-sm text-muted-foreground">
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
        "flex size-4 shrink-0 items-center justify-center rounded-xs border transition-colors",
        done ? "border-success bg-success text-success-foreground" : "border-muted-foreground/60 text-transparent hover:border-primary",
      )}
    >
      <Check className="size-3" strokeWidth={3} />
    </button>
  );
}

const pillClasses = "flex items-center gap-1.5 rounded-full border border-transparent px-2 py-0.5 text-2xs font-medium transition-colors hover:border-border w-full max-w-full";

interface CellMenuOption {
  id: string | null;
  label: string;
  color?: string;
}

function StatusSelect({ item, board: _board }: { item: TrackerItem; board: TrackerBoard }) {
  const { t } = useI18n();
  const options: CellMenuOption[] = TRACKER_STATUSES.map((s) => ({
    id: s,
    label: t(`studyTracker.status.${s}`),
  }));
  const pillTint: React.CSSProperties =
    item.status === "done"
      ? { backgroundColor: "var(--success-soft)", color: "var(--success)" }
      : item.status === "in_progress"
        ? { backgroundColor: "var(--warning-soft)", color: "var(--warning)" }
        : { backgroundColor: "var(--muted)", color: "var(--muted-foreground)" };
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" onClick={() => haptic("selection")} className={cn(pillClasses, "w-fit justify-center")} style={pillTint} title={t("studyTracker.table.choose")}>
          {t(`studyTracker.status.${item.status}`)}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-36">
        {options.map((o) => (
          <DropdownMenuItem
            key={o.id}
            aria-checked={o.id === item.status}
            role="menuitemradio"
            onClick={() => {
              if (o.id !== item.status) {
                haptic("selection");
                void setItemStatus(item.id, o.id as TrackerItem["status"]);
              }
            }}
          >
            <Check className={cn("size-3.5", o.id !== item.status && "opacity-0")} />
            {t(`studyTracker.status.${o.id as TrackerItem["status"]}`)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SubjectSelect({ item, board }: { item: TrackerItem; board: TrackerBoard }) {
  const { t } = useI18n();
  const subject = item.subjectId ? board.subjects.find((s) => s.id === item.subjectId) : null;
  const options: CellMenuOption[] = [
    { id: null, label: t("studyTracker.editor.noSubject") },
    ...board.subjects.map((s) => ({ id: s.id, label: s.label, color: colorVar(s.color) })),
  ];
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          onClick={() => haptic("selection")}
          className={cn(pillClasses, options.length <= 1 && "pointer-events-none opacity-50", "w-fit")}
          style={subject ? { backgroundColor: colorSoft(subject.color) } : undefined}
          title={t("studyTracker.table.choose")}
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
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-36">
        {options.map((o) => (
          <DropdownMenuItem
            key={o.id ?? "__none"}
            role="menuitemradio"
            aria-checked={o.id === (subject?.id ?? null)}
            onClick={() => {
              if (o.id !== (subject?.id ?? null)) {
                haptic("selection");
                void updateItem(item.id, { subjectId: o.id });
              }
            }}
          >
            <Check className={cn("size-3.5", o.id !== (subject?.id ?? null) && "opacity-0")} />
            {o.color && <span className="size-2 rounded-full" style={{ backgroundColor: o.color }} aria-hidden />}
            {o.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DueCell({ item }: { item: TrackerItem }) {
  const { t } = useI18n();
  const today = todayLocal();
  const overdue = !!item.dueDate && item.dueDate < today && item.status !== "done";
  return (
    <label
      className={cn(
        "flex w-fit items-center gap-1.5 rounded-full border border-transparent px-2 py-0.5 text-2xs transition-colors hover:border-border",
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
        className="w-24 bg-transparent text-2xs tabular-nums outline-none"
        aria-label={t("studyTracker.editor.dueDate")}
      />
    </label>
  );
}

function FieldSelect({ item, board, fieldId }: { item: TrackerItem; board: TrackerBoard; fieldId: string }) {
  const { t } = useI18n();
  const field = board.fields.find((f) => f.id === fieldId);
  if (!field) return null;
  const current = item.fieldValues[fieldId] ?? null;
  const cur = field.options.find((o) => o.id === current) ?? null;
  const options: CellMenuOption[] = [
    { id: null, label: t("studyTracker.editor.noField") },
    ...field.options.map((o) => ({ id: o.id, label: o.label, color: colorVar(o.color) })),
  ];
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          onClick={() => haptic("selection")}
          className={cn(pillClasses, field.options.length === 0 && "pointer-events-none opacity-50", "w-fit")}
          style={cur ? { backgroundColor: colorSoft(cur.color) } : undefined}
          title={t("studyTracker.table.choose")}
        >
          {cur ? (
            <>
              <span className="size-1.5 rounded-full" style={{ backgroundColor: colorVar(cur.color) }} aria-hidden />
              {cur.label}
            </>
          ) : field.options.length > 0 ? (
            <span className="opacity-60">{t("studyTracker.editor.noField")}</span>
          ) : null}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-36">
        {options.map((o) => (
          <DropdownMenuItem
            key={o.id ?? "__none"}
            role="menuitemradio"
            aria-checked={o.id === current}
            onClick={() => {
              if (o.id !== current) {
                haptic("selection");
                void setItemFieldValue(item.id, fieldId, o.id);
              }
            }}
          >
            <Check className={cn("size-3.5", o.id !== current && "opacity-0")} />
            {o.color && <span className="size-2 rounded-full" style={{ backgroundColor: o.color }} aria-hidden />}
            {o.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ProgressCell({ item }: { item: TrackerItem }) {
  const { t, lang } = useI18n();
  const progress = todoProgress(item);
  if (progress) {
    const pct = Math.round((progress.done / progress.total) * 100);
    return (
      <span className="tabular-nums text-xs text-muted-foreground" title={t("studyTracker.stats.todos")}>
        {formatPercent(lang, pct)}
      </span>
    );
  }
  return <span className="text-xs text-muted-foreground">—</span>;
}
