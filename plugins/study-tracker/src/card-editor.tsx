"use client";

/**
 * Study tracker — card editor. A Notion-style live editor: every mutation
 * writes through to the store immediately (no Save button), so a dropped
 * dialog loses nothing. Sections: title, status/subject/date, custom
 * fields, to-dos (each may carry an Osler/external link), quick links,
 * notes, move / delete.
 */

import * as React from "react";
import { CalendarDays, Check, ChevronDown, ChevronUp, CornerDownRight, GraduationCap, Indent, Outdent, Plus, SquareKanban, Trash2, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import {
  TRACKER_STATUSES,
  type TrackerBoard,
  type TrackerItem,
  type TrackerStatus,
  type TrackerTodo,
  addDays,
  addSubtask,
  convertTodoToItem,
  deleteItem,
  editTodo,
  moveItem,
  moveTodo,
  removeTodo,
  setItemFieldValue,
  setItemLinks,
  setItemStatus,
  setItemTodos,
  setTodoParent,
  todoBlocks,
  toggleTodo,
  todayLocal,
  updateItem,
} from "@plugins/study-tracker/src/lib";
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
  /** Parent row with its inline subtask composer open. */
  const [subtaskFor, setSubtaskFor] = React.useState<string | null>(null);
  /** Armed by the first delete click; the second within the dialog does it. */
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  React.useEffect(() => {
    if (open) setConfirmDelete(false);
  }, [open, item?.id]);

  if (!item || !board) return null;

  const patch = (p: Partial<TrackerItem>) => void updateItem(item.id, p);
  const withTodos = (todos: TrackerItem["todos"]) => void setItemTodos(item.id, todos);
  const withLinks = (links: TrackerItem["links"]) => void setItemLinks(item.id, dedupeLinks(links));

  const subject = item.subjectId ? board.subjects.find((s) => s.id === item.subjectId) : null;
  const blocks = todoBlocks(item.todos);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[88dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="sr-only">{t("studyTracker.editor.title")}</DialogTitle>
          <DialogDescription className="sr-only">{t("studyTracker.editor.desc")}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3.5">
          {/* Title + provenance badge: one identity block */}
          <div className="flex flex-col gap-2">
            <Input
              value={item.title}
              onChange={(e) => patch({ title: e.target.value })}
              placeholder={t("studyTracker.editor.titlePlaceholder")}
              className="h-auto border-0 bg-transparent py-1 text-lg font-semibold shadow-none focus-visible:ring-0"
              aria-label={t("studyTracker.editor.title")}
            />
            {item.sourceLectureLabel && (
              <p className="inline-flex w-fit items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-2xs font-medium text-muted-foreground">
                <GraduationCap className="size-3.5 shrink-0 text-primary" aria-hidden />
                <span className="truncate">{t("studyTracker.editor.fromCurriculum")}: {item.sourceLectureLabel}</span>
              </p>
            )}
          </div>

          {/* Properties block: status / subject / date, quick presets attached */}
          <div className="flex flex-col gap-2.5">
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
                  className="w-32 bg-transparent text-xs tabular-nums outline-none"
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
              className="rounded-full border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:bg-accent hover:text-foreground"
            >
              {t(`studyTracker.editor.quick.${q.key}`)}
            </button>
          ))}
          {item.dueDate && (
            <button
              type="button"
              onClick={() => patch({ dueDate: null })}
              className="rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive-soft hover:text-destructive"
            >
              {t("studyTracker.editor.clearDate")}
            </button>
          )}
            </div>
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

        {/* To-dos — blocks of parent + subtasks, Notion-style */}
        <section aria-label={t("studyTracker.editor.todos")}>
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("studyTracker.editor.todos")} {item.todos.length > 0 && <span className="tabular-nums opacity-70">({item.todos.filter((x) => x.done).length}/{item.todos.length})</span>}
          </h4>
          <ul className="grid gap-1">
            {blocks.map((block, blockIdx) => (
              <li key={block.todo.id}>
                <TodoRow
                  item={item}
                  todo={block.todo}
                  actions={
                    <>
                      <RowAction icon={ChevronUp} label={t("studyTracker.editor.moveUp")} disabled={blockIdx === 0} onClick={() => { haptic("light"); void moveTodo(item.id, block.todo.id, -1); }} />
                      <RowAction icon={ChevronDown} label={t("studyTracker.editor.moveDown")} disabled={blockIdx === blocks.length - 1} onClick={() => { haptic("light"); void moveTodo(item.id, block.todo.id, 1); }} />
                      <RowAction icon={Indent} label={t("studyTracker.editor.indent")} disabled={blockIdx === 0 || block.subtasks.length > 0} onClick={() => { haptic("light"); void setTodoParent(item.id, block.todo.id, true); }} />
                      <RowAction icon={CornerDownRight} label={t("studyTracker.editor.addSubtask")} onClick={() => { haptic("light"); setSubtaskFor(block.todo.id); }} />
                      <RowAction icon={SquareKanban} label={t("studyTracker.editor.convert")} onClick={() => {
                        haptic("success");
                        void convertTodoToItem(item.id, block.todo.id).then((spawned) => {
                          if (spawned) toast({ description: t("studyTracker.editor.converted") });
                        });
                      }} />
                      <RowAction icon={Plus} label={t("studyTracker.editor.attachLink")} onClick={() => setPickingLinkFor(block.todo.id)} />
                      <RowAction icon={Trash2} label={t("studyTracker.editor.deleteTodo")} destructive onClick={() => { haptic("warning"); void removeTodo(item.id, block.todo.id); }} />
                    </>
                  }
                />
                {block.subtasks.map((sub, subIdx) => (
                  <TodoRow
                    key={sub.id}
                    item={item}
                    todo={sub}
                    isSubtask
                    actions={
                      <>
                        <RowAction icon={ChevronUp} label={t("studyTracker.editor.moveUp")} disabled={subIdx === 0} onClick={() => { haptic("light"); void moveTodo(item.id, sub.id, -1); }} />
                        <RowAction icon={ChevronDown} label={t("studyTracker.editor.moveDown")} disabled={subIdx === block.subtasks.length - 1} onClick={() => { haptic("light"); void moveTodo(item.id, sub.id, 1); }} />
                        <RowAction icon={Outdent} label={t("studyTracker.editor.outdent")} onClick={() => { haptic("light"); void setTodoParent(item.id, sub.id, false); }} />
                        <RowAction icon={Plus} label={t("studyTracker.editor.attachLink")} onClick={() => setPickingLinkFor(sub.id)} />
                        <RowAction icon={Trash2} label={t("studyTracker.editor.deleteTodo")} destructive onClick={() => { haptic("warning"); void removeTodo(item.id, sub.id); }} />
                      </>
                    }
                  />
                ))}
                {subtaskFor === block.todo.id && (
                  <TodoComposer
                    placeholder={t("studyTracker.editor.subtaskPlaceholder")}
                    onDone={() => setSubtaskFor(null)}
                    onSubmitTodo={(text) => {
                      haptic("success");
                      void addSubtask(item.id, block.todo.id, text);
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <TodoComposer
              placeholder={t("studyTracker.editor.addTodo")}
              onSubmitTodo={(text) => {
                haptic("success");
                withTodos([...item.todos, { id: freshTodoId(), text, done: false }]);
              }}
            />
          </div>
        </section>

        {/* Quick links */}
        <section aria-label={t("studyTracker.editor.links")}>
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("studyTracker.editor.links")}
          </h4>
          <div className="flex flex-wrap items-center gap-1.5">
            {item.links.map((link, idx) => (
              <span key={`${link.kind}-${link.uid ?? link.url ?? ""}-${idx}`} className="group relative">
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
              if (!confirmDelete) {
                haptic("warning");
                setConfirmDelete(true);
                return;
              }
              haptic("error");
              onOpenChange(false);
              void deleteItem(item.id);
            }}
          >
            <Trash2 className="size-3.5" />
            {t(confirmDelete ? "studyTracker.editor.deleteConfirm" : "studyTracker.editor.delete")}
          </Button>
        </div>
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
        onAttachMany={(links) => withLinks([...item.links, ...links])}
      />
    </Dialog>
  );
}

/** Row action button — hover-revealed on fine pointers (keyboard reachable
 *  via focus), faintly persistent on touch, where hover never happens. */
function RowAction({
  icon: Icon,
  label,
  destructive,
  disabled,
  onClick,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  destructive?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      title={label}
      aria-label={label}
      className={cn(
        "osler-hover-reveal--tap inline-flex shrink-0 items-center justify-center rounded-md p-0.5 text-muted-foreground transition-opacity hover:text-foreground focus-visible:opacity-100",
        destructive ? "hover:text-destructive" : "hover:text-primary",
        disabled ? "opacity-0 pointer-events-none" : "opacity-70 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100",
      )}
    >
      <Icon className="size-3.5" />
    </button>
  );
}

/** Collision-safe to-do id (Date.now alone repeats within a millisecond). */
const freshTodoId = () => `td-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

/** Collapse link entries that carry the same kind+uid (or kind+url) pair —
 *  repeated picks of one Osler leaf must stay one link, not N twins. */
export function dedupeLinks(links: TrackerItem["links"]): TrackerItem["links"] {
  const seen = new Set<string>();
  return links.filter((l) => {
    const k = `${l.kind}|${l.uid ?? l.url ?? ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** One editable checklist row — checkbox, text, link chip, hover actions. */
function TodoRow({
  item,
  todo,
  isSubtask,
  actions,
}: {
  item: TrackerItem;
  todo: TrackerTodo;
  isSubtask?: boolean;
  actions: React.ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "group flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-accent/60",
        isSubtask && "ms-5 rounded-s-none border-s-2 border-border/70 ps-2.5",
      )}
    >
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
          "flex size-4 shrink-0 items-center justify-center rounded-xs border transition-colors",
          todo.done ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/60 text-transparent hover:border-primary",
        )}
      >
        <Check className="size-2.5" strokeWidth={3} />
      </button>
      <Input
        defaultValue={todo.text}
        className="h-7 min-w-0 flex-1 border-0 bg-transparent p-0 text-xs focus-visible:ring-1"
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (v && v !== todo.text) void editTodo(item.id, todo.id, { text: v });
        }}
        aria-label={t("studyTracker.editor.todoText")}
      />
      {todo.link && (
        <>
          <LinkChip link={todo.link} small />
          <button
            type="button"
            onClick={() => {
              haptic("warning");
              void editTodo(item.id, todo.id, { link: undefined });
            }}
            aria-label={t("studyTracker.editor.removeLink")}
            className="shrink-0 rounded-xs p-0.5 text-muted-foreground transition-colors hover:text-destructive"
          >
            <X className="size-3" />
          </button>
        </>
      )}
      <div className="flex shrink-0 items-center gap-0.5">{actions}</div>
    </div>
  );
}

/** A one-line input that turns into a to-do on Enter. `onDone` fires on
 *  submit or blur-away so inline subtask composers close themselves. */
function TodoComposer({
  placeholder,
  onSubmitTodo,
  onDone,
}: {
  placeholder: string;
  onSubmitTodo: (text: string) => void;
  onDone?: () => void;
}) {
  const [text, setText] = React.useState("");
  const submit = () => {
    const v = text.trim();
    if (v) {
      onSubmitTodo(v);
      setText("");
    } else {
      onDone?.();
    }
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="flex flex-1 items-center gap-2"
    >
      <Plus className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <Input
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          const v = text.trim();
          if (v) submit();
          else onDone?.();
        }}
        placeholder={placeholder}
        className="h-8 flex-1 rounded-md border-0 bg-muted/40 px-3 text-xs shadow-none focus-visible:ring-2 focus-visible:ring-primary/20"
        aria-label={placeholder}
        autoFocus={!!onDone}
      />
    </form>
  );
}

const QUICK_DATES: Array<{ key: "today" | "tomorrow" | "nextWeek"; get: (today: string) => string }> = [
  { key: "today", get: (t) => t },
  { key: "tomorrow", get: (t) => addDays(t, 1) },
  { key: "nextWeek", get: (t) => addDays(t, 7) },
];
