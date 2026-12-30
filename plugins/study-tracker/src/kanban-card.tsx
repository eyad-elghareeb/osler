"use client";

/**
 * Study tracker — the kanban card. Mockup anatomy: done tick, title,
 * subject chip + date, quick to-dos, Osler/external link chips, progress
 * bar. Drag is owned by the parent view; here a pointerdown starts it.
 */

import * as React from "react";
import { Check, ExternalLink, GraduationCap } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { useOslerRouter } from "@/lib/osler/navigation";
import { contentHref, linkToRoute } from "@/lib/osler/deep-link";
import {
  type TrackerItem,
  type TrackerLink,
  type TrackerSelectOption,
  dateNum,
  todoBlocks,
  todoProgress,
  setItemStatus,
  toggleTodo,
  todayLocal,
} from "@plugins/study-tracker/src/lib";
import { colorSoft, colorVar } from "./color-token";

export interface KanbanCardProps {
  item: TrackerItem;
  subjectById: Map<string, TrackerSelectOption>;
  ghosted?: boolean;
  dragging?: boolean;
  onOpen: () => void;
  onPointerDown?: (e: React.PointerEvent) => void;
}

const QUICK_TODO_SHOW = 2;

export function KanbanCard({ item, subjectById, ghosted, dragging, onOpen, onPointerDown }: KanbanCardProps) {
  const { t } = useI18n();
  const done = item.status === "done";
  const progress = todoProgress(item);
  const subject = item.subjectId ? subjectById.get(item.subjectId) : null;
  /** Flat preview rows (top-level first, subtasks indented) capped at 2. */
  const quickRows = React.useMemo(() => {
    const rows: Array<{ todo: TrackerItem["todos"][number]; isSubtask: boolean }> = [];
    for (const block of todoBlocks(item.todos)) {
      rows.push({ todo: block.todo, isSubtask: false });
      for (const sub of block.subtasks) rows.push({ todo: sub, isSubtask: true });
    }
    return rows;
  }, [item.todos]);

  return (
    <article
      data-item-id={item.id}
      onPointerDown={onPointerDown}
      onClick={() => onOpen()}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      className={cn(
        // touch-pan-y: vertical swipes still scroll the page, but horizontal
        // drags stay ours — the browser can't claim them for side-scrolling.
        "cursor-pointer select-none touch-pan-y rounded-lg border bg-card p-3 transition-[box-shadow,transform] active:scale-[0.99]",
        dragging ? "border-primary shadow-e2" : "border-border hover:border-primary/40 hover:shadow-e1",
        ghosted && "opacity-40",
      )}
    >
      <div className="flex items-start gap-2.5">
        <button
          type="button"
          role="checkbox"
          aria-checked={done}
          aria-label={t("studyTracker.card.doneToggle")}
          onClick={(e) => {
            e.stopPropagation();
            haptic("selection");
            void setItemStatus(item.id, done ? "in_progress" : "done");
          }}
          className={cn(
            "mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-xs border transition-colors",
            done ? "border-success bg-success text-success-foreground" : "border-muted-foreground/50 bg-transparent text-transparent hover:border-primary",
          )}
        >
          <Check className="size-3" strokeWidth={3} />
        </button>
        <h4 className={cn("min-w-0 flex-1 text-sm font-semibold leading-snug break-words", done && "text-muted-foreground line-through")}>
          {item.title}
        </h4>
      </div>

      {(subject || item.dueDate || item.sourceLectureLabel) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {subject && (
            <span
              className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-px font-medium text-foreground"
              style={{ backgroundColor: colorSoft(subject.color) }}
            >
              <span className="size-1.5 rounded-full" style={{ backgroundColor: colorVar(subject.color) }} aria-hidden />
              {subject.label}
            </span>
          )}
          {item.dueDate && <DueChip due={item.dueDate} />}
          {item.sourceLectureLabel && (
            <span
              className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-1.5 py-px text-2xs font-medium text-muted-foreground"
              title={t("studyTracker.editor.fromCurriculum")}
            >
              <GraduationCap className="size-3 shrink-0 text-primary" aria-hidden />
              <span className="truncate">{item.sourceLectureLabel}</span>
            </span>
          )}
        </div>
      )}

      {progress && !dragging && (
        <ul className="mt-2 grid gap-1">
          {quickRows.slice(0, QUICK_TODO_SHOW).map(({ todo, isSubtask }) => (
            <li key={todo.id} className={cn("flex items-start gap-2 text-xs", isSubtask && "ps-4")}>
              <button
                type="button"
                role="checkbox"
                aria-checked={todo.done}
                aria-label={todo.text}
                onClick={(e) => {
                  e.stopPropagation();
                  haptic("light");
                  void toggleTodo(item.id, todo.id);
                }}
                className={cn(
                  "mt-px flex size-3.5 shrink-0 items-center justify-center rounded-xs border transition-colors",
                  todo.done ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/60 text-transparent hover:border-primary",
                )}
              >
                <Check className="size-2" strokeWidth={3} />
              </button>
              <span className={cn("min-w-0 flex-1", isSubtask && "text-muted-foreground", todo.done && "text-muted-foreground line-through")}>
                {todo.text}
                {todo.link && <LinkChip link={todo.link} small />}
              </span>
            </li>
          ))}
          {quickRows.length > QUICK_TODO_SHOW && (
            <li className="text-2xs text-muted-foreground">
              +{quickRows.length - QUICK_TODO_SHOW}
            </li>
          )}
        </ul>
      )}

      {item.links.length > 0 && !dragging && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {item.links
            /* legacy records can hold the same link twice; show it once */
            .filter((l, i, all) =>
              all.findIndex((x) => x.kind === l.kind && x.uid === l.uid && x.url === l.url) === i)
            .slice(0, 3)
            .map((link, idx) => (
              <LinkChip key={`${link.kind}-${link.uid ?? link.url ?? ""}-${idx}`} link={link} />
            ))}
          {item.links.length > 3 && (
            <span className="text-2xs text-muted-foreground">+{item.links.length - 3}</span>
          )}
        </div>
      )}

      {progress && !dragging && (
        <div className="mt-2.5 flex items-center gap-2">
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
            <div
              className={cn("h-full rounded-full transition-[width]", progress.done === progress.total ? "bg-success" : "bg-primary")}
              style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }}
            />
          </div>
          <span className="tabular-nums text-2xs text-muted-foreground">
            {progress.done}/{progress.total}
          </span>
        </div>
      )}
    </article>
  );
}

function DueChip({ due }: { due: string }) {
  const { t } = useI18n();
  const today = todayLocal();
  const date = dateNum(due, today);
  if (due < today) {
    return (
      <span className="tabular-nums font-medium text-destructive">
        {date} · {t("studyTracker.due.overdue")}
      </span>
    );
  }
  if (due === today) return <span className="font-medium text-warning">{t("studyTracker.due.today")}</span>;
  return <span className="tabular-nums">{date}</span>;
}

/** Osler quick-jump chip: SPA-navigates via the router; external opens a tab. */
export function LinkChip({ link, small }: { link: TrackerLink; small?: boolean }) {
  const { t } = useI18n();
  const { navigate } = useOslerRouter();
  const title = link.title || (link.kind === "external" ? t("studyTracker.link.external") : t(`studyTracker.link.${link.kind}`));
  // One mapping for every surface: the tracker chip, the curriculum editor
  // and the global search all resolve a (kind, uid) pair the same way, so a
  // link attached here opens exactly what it names.
  const route = linkToRoute(link);
  return (
    <a
      href={contentHref(link)}
      target={link.kind === "external" ? "_blank" : undefined}
      rel="noopener noreferrer"
      onClick={(e) => {
        if (link.kind === "external" || !route) return;
        e.preventDefault();
        haptic("selection");
        navigate(route.view, route.params);
      }}
      onPointerDown={(e) => e.stopPropagation()}
      className={cn(
        "inline-flex max-w-[190px] items-center gap-1 rounded-md px-1.5 py-px text-2xs font-medium text-muted-foreground no-underline transition-colors hover:text-foreground",
        small && "ms-1",
      )}
      style={{ backgroundColor: "var(--muted)" }}
    >
      <ExternalLink className="size-2.5 shrink-0 text-primary" />
      <span className="truncate">{title}</span>
    </a>
  );
}
