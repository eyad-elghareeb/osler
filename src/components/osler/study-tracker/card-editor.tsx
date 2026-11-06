"use client";

/**
 * Study tracker — card editor. A Notion-style live editor: every mutation
 * writes through to the store immediately (no Save button), so a dropped
 * dialog loses nothing. Sections: title, status/subject/date, custom
 * fields, to-dos (each may carry an Osler/external link), quick links,
 * notes, manual progress (only when the card has no to-dos), move / delete.
 */

import * as React from "react";
import { CalendarDays, Check, Plus, Trash2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import {
  TRACKER_STATUSES,
  type TrackerBoard,
  type TrackerItem,
  type TrackerStatus,
  addDays,
  deleteItem,
  editTodo,
  moveItem,
  removeTodo,
  setItemFieldValue,
  setItemLinks,
  setItemManualProgress,
  setItemStatus,
  setItemTodos,
  toggleTodo,
  todayLocal,
  updateItem,
} from "@/lib/osler/tracker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SegmentedControl } from "@/components/osler/ui-primitives";
import { colorVar } from "./color-token";
import { LinkChip } from "./kanban-card";
import { LinkPicker, ExternalLinkRow } from "./link-picker";

export interface CardEditorProps {
  item: TrackerItem | null;
  boards: TrackerBoard[];
  boardId: string;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}

export function CardEditor({ item, boards, boardId, open, onOpenChange }: CardEditorProps) {
  const { t } = useI18n();
  const board = boards.find((b) => b.id === boardId) ?? boards[0];
  const [pickingLinkFor, setPickingLinkFor] = React.useState<"item" | string | null>(null);

  if (!item || !board) return null;

  const patch = (p: Partial<TrackerItem>) => void updateItem(item.id, p);
  const withTodos = (todos: TrackerItem["todos"]) => void setItemTodos(item.id, todos);
  const withLinks = (links: TrackerItem["links"]) => void setItemLinks(item.id, links);

  const subject = item.subjectId ? board.subjects.find((s) => s.id === item.subjectId) : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[88dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="sr-only">{t("studyTracker.editor.title")}</DialogTitle>
          <DialogDescription className="sr-only">{t("studyTracker.editor.desc")}</DialogDescription>
        </DialogHeader>

        {/* Title */}
        <Input
          value={item.title}
          onChange={(e) => patch({ title: e.target.value })}
          placeholder={t("studyTracker.editor.titlePlaceholder")}
          className="h-auto border-0 bg-transparent p-0 text-lg font-semibold shadow-none focus-visible:ring-0"
          aria-label={t("studyTracker.editor.title")}
        />

        {/* Status / subject / date row */}
        <div className="flex flex-wrap items-center gap-2.5">
          <SegmentedControl
            label={t("studyTracker.editor.status")}
            className="h-8"
            options={TRACKER_STATUSES.map((s) => ({ value: s, label: t(`studyTracker.status.${s}`) }))}
            value={item.status}
            onChange={(s: TrackerStatus) => {
              haptic("selection");
              void setItemStatus(item.id, s);
            }}
          />
          <Select
            value={item.subjectId ?? "none"}
            onValueChange={(v) => {
              haptic("selection");
              patch({ subjectId: v === "none" ? null : v });
            }}
          >
            <SelectTrigger className="h-8 w-auto min-w-36 gap-1.5 text-xs" aria-label={t("studyTracker.editor.subject")}>
              <SelectValue asChild>
                <span>
                  {subject ? (
                    <>
                      <span className="me-1.5 inline-block size-2 rounded-full align-middle" style={{ backgroundColor: colorVar(subject.color) }} />
                      {subject.label}
                    </>
                  ) : (
                    t("studyTracker.editor.noSubject")
                  )}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">{t("studyTracker.editor.noSubject")}</SelectItem>
              {board.subjects.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  <span className="me-1.5 inline-block size-2 rounded-full align-middle" style={{ backgroundColor: colorVar(s.color) }} />
                  {s.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <label className="relative inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs text-muted-foreground">
            <CalendarDays className="size-3.5 shrink-0" aria-hidden />
            <input
              type="date"
              value={item.dueDate ?? ""}
              onChange={(e) => {
                haptic("light");
                patch({ dueDate: e.target.value || null });
              }}
              className="w-28 bg-transparent text-xs tabular-nums outline-none"
              aria-label={t("studyTracker.editor.dueDate")}
            />
          </label>
        </div>

        {/* Quick date presets like the Notion property menu */}
        <div className="flex flex-wrap items-center gap-1.5">
          {QUICK_DATES.map((q) => (
            <button
              key={q.key}
              type="button"
              onClick={() => {
                haptic("light");
                patch({ dueDate: q.get(todayLocal()) });
              }}
              className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            >
              {t(`studyTracker.editor.quick.${q.key}`)}
            </button>
          ))}
          {item.dueDate && (
            <button
              type="button"
              onClick={() => patch({ dueDate: null })}
              className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive"
            >
              {t("studyTracker.editor.clearDate")}
            </button>
          )}
        </div>

        {/* Custom fields */}
        {board.fields.length > 0 && (
          <div className="grid gap-2 rounded-xl border border-border bg-muted/30 p-3 sm:grid-cols-2">
            {board.fields.map((field) => {
              const current = item.fieldValues[field.id];
              const cur = field.options.find((o) => o.id === current) ?? null;
              return (
                <div key={field.id} className="flex items-center gap-2 text-xs">
                  <span className="w-24 shrink-0 truncate text-muted-foreground">{field.label}</span>
                  <Select
                    value={current ?? "none"}
                    onValueChange={(v) => {
                      haptic("selection");
                      void setItemFieldValue(item.id, field.id, v === "none" ? null : v);
                    }}
                  >
                    <SelectTrigger className="h-7 flex-1 text-xs" aria-label={field.label}>
                      <SelectValue asChild>
                        <span className="inline-flex items-center gap-1.5 truncate">
                          {cur ? (
                            <>
                              <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: colorVar(cur.color) }} />
                              {cur.label}
                            </>
                          ) : t("studyTracker.editor.noField")}
                        </span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">{t("studyTracker.editor.noField")}</SelectItem>
                      {field.options.map((o) => (
                        <SelectItem key={o.id} value={o.id}>
                          <span className="me-1.5 inline-block size-2 rounded-full align-middle" style={{ backgroundColor: colorVar(o.color) }} />
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              );
            })}
          </div>
        )}

        {/* To-dos */}
        <section aria-label={t("studyTracker.editor.todos")}>
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("studyTracker.editor.todos")} {item.todos.length > 0 && <span className="tabular-nums opacity-70">({item.todos.filter((x) => x.done).length}/{item.todos.length})</span>}
          </h4>
          <ul className="grid gap-1">
            {item.todos.map((todo, idx) => (
              <li key={todo.id} className="group flex items-center gap-2 rounded-md px-1 py-0.5 hover:bg-accent/60">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={todo.done}
                  aria-label={t("studyTracker.card.doneToggleTodo")}
                  onClick={() => {
                    haptic("light");
                    void toggleTodo(item.id, todo.id);
                  }}
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors",
                    todo.done ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/60 text-transparent hover:border-primary",
                  )}
                >
                  <Check className="size-2.5" strokeWidth={3} />
                </button>
                <Input
                  defaultValue={todo.text}
                  className="h-7 flex-1 border-0 bg-transparent p-0 text-xs focus-visible:ring-1"
                  onBlur={(e) => {
                    const v = e.target.value.trim();
                    if (v && v !== todo.text) void editTodo(item.id, todo.id, { text: v });
                  }}
                  aria-label={t("studyTracker.editor.todoText")}
                />
                {todo.link && <LinkChip link={todo.link} small />}
                <button
                  type="button"
                  onClick={() => setPickingLinkFor(todo.id)}
                  className="shrink-0 rounded-md px-1 text-muted-foreground opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 hover:text-primary"
                  aria-label={t("studyTracker.editor.attachLink")}
                >
                  <Plus className="size-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    haptic("warning");
                    void removeTodo(item.id, todo.id);
                  }}
                  className="shrink-0 text-muted-foreground opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 hover:text-destructive"
                  aria-label={t("studyTracker.editor.deleteTodo")}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <TodoComposer
              placeholder={t("studyTracker.editor.addTodo")}
              onSubmitTodo={(text) => {
                haptic("success");
                withTodos([...item.todos, { id: `td-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, text, done: false }]);
              }}
            />
          </div>
        </section>

        {/* Quick links */}
        <section aria-label={t("studyTracker.editor.links")}>
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("studyTracker.editor.links")}
          </h4>
          <div className="flex flex-wrap items-center gap-1.5">
            {item.links.map((link, idx) => (
              <span key={`${link.kind}-${link.uid ?? idx}`} className="group relative">
                <LinkChip link={link} />
                <button
                  type="button"
                  onClick={() => {
                    haptic("warning");
                    withLinks(item.links.filter((_, i) => i !== idx));
                  }}
                  className="absolute -end-1.5 -top-1.5 hidden size-4 items-center justify-center rounded-full bg-destructive text-destructive-foreground group-hover:flex"
                  aria-label={t("studyTracker.editor.removeLink")}
                >
                  <Trash2 className="size-2.5" />
                </button>
              </span>
            ))}
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setPickingLinkFor("item")}>
              <Plus className="size-3.5" />
              {t("studyTracker.editor.addLink")}
            </Button>
          </div>
          <div className="mt-2">
            <ExternalLinkRow onAttach={(l) => withLinks([...item.links, l])} />
          </div>
        </section>

        {/* Manual progress — only when no to-dos drive it */}
        {item.todos.length === 0 && (
          <section aria-label={t("studyTracker.editor.manualProgress")} className="rounded-xl border border-border bg-muted/30 p-3">
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <span className="font-semibold uppercase tracking-wider text-muted-foreground">{t("studyTracker.editor.manualProgress")}</span>
              <span className="tabular-nums text-muted-foreground">{item.manualProgress ?? 0}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={item.manualProgress ?? 0}
              onChange={(e) => void setItemManualProgress(item.id, Number(e.target.value))}
              className="w-full accent-[var(--primary)]"
              aria-label={t("studyTracker.editor.manualProgress")}
            />
          </section>
        )}

        {/* Notes */}
        <Textarea
          value={item.notes ?? ""}
          onChange={(e) => patch({ notes: e.target.value })}
          placeholder={t("studyTracker.editor.notesPlaceholder")}
          rows={3}
          className="resize-none text-sm"
          aria-label={t("studyTracker.editor.notes")}
        />

        {/* Meta: board move + status line + delete */}
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          {boards.length > 1 ? (
            <Select value={boardId} onValueChange={(v) => {
              haptic("selection");
              void moveItem(item.id, v);
            }}>
              <SelectTrigger className="h-8 w-auto gap-1.5 text-xs" aria-label={t("studyTracker.editor.moveTo")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {boards.map((b) => (
                  <SelectItem key={b.id} value={b.id}>{b.title}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="text-xs text-muted-foreground">{t("studyTracker.editor.updatedAt")}</span>
          )}
          <Button
            variant="destructive"
            size="sm"
            className="text-xs"
            onClick={() => {
              haptic("warning");
              onOpenChange(false);
              void deleteItem(item.id);
            }}
          >
            <Trash2 className="size-3.5" />
            {t("studyTracker.editor.delete")}
          </Button>
        </div>
      </DialogContent>

      <LinkPicker
        open={pickingLinkFor !== null}
        onOpenChange={(v) => !v && setPickingLinkFor(null)}
        onAttach={(link) => {
          if (pickingLinkFor === "item") withLinks([...item.links, link]);
          else if (pickingLinkFor) {
            const todos = item.todos.map((td) => (td.id === pickingLinkFor ? { ...td, link } : td));
            withTodos(todos);
          }
        }}
      />
    </Dialog>
  );
}

/** A one-line input that turns into a to-do on Enter. */
function TodoComposer({ placeholder, onSubmitTodo }: { placeholder: string; onSubmitTodo: (text: string) => void }) {
  const [text, setText] = React.useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const v = text.trim();
        if (!v) return;
        onSubmitTodo(v);
        setText("");
      }}
      className="flex flex-1 items-center gap-2"
    >
      <Plus className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <Input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        className="h-8 flex-1 border-0 bg-transparent p-0 text-xs shadow-none focus-visible:ring-0"
        aria-label={placeholder}
      />
    </form>
  );
}

const QUICK_DATES: Array<{ key: "today" | "tomorrow" | "nextWeek"; get: (today: string) => string }> = [
  { key: "today", get: (t) => t },
  { key: "tomorrow", get: (t) => addDays(t, 1) },
  { key: "nextWeek", get: (t) => addDays(t, 7) },
];
