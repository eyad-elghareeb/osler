"use client";

import * as React from "react";
import { AnimatePresence, m as Motion, useReducedMotion } from "framer-motion";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Flag,
  Folder,
  History,
  X,
} from "lucide-react";
import type { EngineType } from "@/lib/osler/types";
import { ENGINE_META } from "@/lib/osler/content";
import {
  MOTION_SPRING,
  MOTION_TRANSITION,
} from "@/lib/osler/motion";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "./i18n-provider";
import { cn } from "@/lib/utils";

/** A question row shown beneath a pack in the Wrong & Flagged tree. */
export interface TrackerQuestionRow {
  key: string;
  title: string;
  wrong: boolean;
  flagged: boolean;
  dismissed: boolean;
}

export interface TrackerTreeNode {
  uid: string;
  title: string;
  type: EngineType;
  isPack: boolean;
  wrong: number;
  flagged: number;
  children: TrackerTreeNode[];
  /** Sessions-mode: number of saved sessions under this node. */
  sessions?: number;
  /** Sessions-mode: last session start timestamp under this node (ms). */
  lastSessionAt?: number;
}



function RecordCountChips({ wrong, flagged, wrongLabel, flaggedLabel }: { wrong: number; flagged: number; wrongLabel: string; flaggedLabel: string }) {
  if (wrong <= 0 && flagged <= 0) return null;
  const parts: string[] = [];
  if (wrong > 0) parts.push(`${wrong} ${wrongLabel}`);
  if (flagged > 0) parts.push(`${flagged} ${flaggedLabel}`);
  const summary = parts.join(", ");
  return (
    <span
      className="flex shrink-0 items-center gap-1"
      role="status"
      aria-label={summary}
      title={summary}
    >
      {wrong > 0 && (
        <span className="flex items-center gap-1 whitespace-nowrap rounded-md bg-destructive-soft px-1.5 py-0.5 text-2xs font-medium tabular-nums text-destructive">
          <X className="size-3" aria-hidden="true" />
          {wrong}
        </span>
      )}
      {flagged > 0 && (
        <span className="flex items-center gap-1 whitespace-nowrap rounded-md bg-warning-soft px-1.5 py-0.5 text-2xs font-medium tabular-nums text-warning">
          <Flag className="size-3" aria-hidden="true" />
          {flagged}
        </span>
      )}
    </span>
  );
}

/** Sessions-mode chip: shows a session count badge with the History icon. */
function SessionsChip({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="flex items-center gap-1 whitespace-nowrap rounded-md bg-muted/60 px-1.5 py-0.5 text-2xs font-medium tabular-nums text-muted-foreground">
      <History className="size-3" aria-hidden="true" />
      {count}
    </span>
  );
}

const Caret = React.memo(function Caret({ open, rtl }: { open: boolean; rtl: boolean }) {
  const Icon = rtl ? ChevronLeft : ChevronRight;
  return (
    <Motion.div
      initial={false}
      animate={{ rotate: open ? (rtl ? -90 : 90) : 0 }}
      transition={MOTION_SPRING.snappy}
      className="size-3.5 shrink-0 text-muted-foreground/70"
      aria-hidden="true"
    >
      <Icon className="size-3.5" />
    </Motion.div>
  );
});

interface TrackerTreeProps {
  nodes: TrackerTreeNode[];
  label: string;
  defaultExpanded?: string[];
  selectedUid?: string | null;
  onOpenPack?: (node: TrackerTreeNode) => void;
  /**
   * "records" (default) renders wrong/flagged count chips.
   * "sessions" renders session-count chips with a History icon and
   * treats `onOpenPack` as "open the sessions list for this pack".
   */
  mode?: "records" | "sessions";
  /** Records-mode only: question rows revealed when a pack expands. */
  questionsByUid?: Map<string, TrackerQuestionRow[]>;
  selectedKeys?: Set<string>;
  onToggleQuestion?: (key: string) => void;
  /** Records-mode: called when a pack expands, so the caller can load its
   *  content and turn "Question n" placeholders into real stems. */
  onExpandPack?: (uid: string) => void;
}

interface Row {
  id: string;
  depth: number;
  question?: boolean;
}

const questionRowId = (key: string) => `q:${key}`;

export function TrackerTree({
  nodes,
  label,
  defaultExpanded,
  selectedUid,
  onOpenPack,
  mode = "records",
  questionsByUid,
  selectedKeys,
  onToggleQuestion,
  onExpandPack,
}: TrackerTreeProps) {
  const { rtl, t } = useI18n();
  const wrongLabel = t("qbank.tracker.wrongLabel");
  const flaggedLabel = t("qbank.tracker.flaggedLabel");
  const reduced = useReducedMotion() ?? false;
  const [openIds, setOpenIds] = React.useState<Set<string>>(
    () => new Set(defaultExpanded ?? []),
  );
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const refs = React.useRef(new Map<string, HTMLDivElement>());

  const nodeById = React.useMemo(() => {
    const map = new Map<string, TrackerTreeNode>();
    const walk = (list: TrackerTreeNode[]) => {
      for (const n of list) {
        map.set(n.uid, n);
        walk(n.children);
      }
    };
    walk(nodes);
    return map;
  }, [nodes]);

  const questionById = React.useMemo(() => {
    const map = new Map<string, TrackerQuestionRow>();
    if (mode === "records") {
      for (const rows of questionsByUid?.values() ?? []) {
        for (const row of rows) map.set(questionRowId(row.key), row);
      }
    }
    return map;
  }, [questionsByUid, mode]);

  const visibleRows = React.useMemo(() => {
    const out: Row[] = [];
    const walk = (list: TrackerTreeNode[], depth: number) => {
      for (const n of list) {
        out.push({ id: n.uid, depth });
        if (n.isPack && mode === "records" && openIds.has(n.uid)) {
          for (const q of questionsByUid?.get(n.uid) ?? []) {
            out.push({ id: questionRowId(q.key), depth: depth + 1, question: true });
          }
        }
        if (!n.isPack && openIds.has(n.uid)) walk(n.children, depth + 1);
      }
    };
    walk(nodes, 0);
    return out;
  }, [nodes, openIds, questionsByUid, mode]);

  const currentId = React.useMemo(() => {
    if (activeId && visibleRows.some((r) => r.id === activeId)) return activeId;
    return visibleRows[0]?.id ?? null;
  }, [activeId, visibleRows]);

  const register = React.useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) refs.current.set(id, el);
    else refs.current.delete(id);
  }, []);

  const toggleOpen = React.useCallback((id: string) => {
    haptic("selection");
    // Compute the transition outside the state updater — React expects the
    // updater to be pure, and a fetch inside it can fire twice under replay.
    const willOpen = !openIds.has(id);
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    if (willOpen && mode === "records" && nodeById.get(id)?.isPack) onExpandPack?.(id);
  }, [openIds, mode, nodeById, onExpandPack]);

  const handleRowClick = React.useCallback(
    (node: TrackerTreeNode) => {
      // In records mode a pack row is expandable — that is the whole point of
      // the content tree. The detail sheet stays reachable via its own button.
      if (node.isPack && mode === "records") toggleOpen(node.uid);
      else if (node.isPack) onOpenPack?.(node);
      else toggleOpen(node.uid);
    },
    [onOpenPack, toggleOpen, mode],
  );

  const toggleQuestion = React.useCallback((id: string) => {
    const key = questionById.get(id)?.key;
    if (!key) return;
    haptic("selection");
    onToggleQuestion?.(key);
  }, [questionById, onToggleQuestion]);

  const handleKey = React.useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>, id: string) => {
      const at = visibleRows.findIndex((r) => r.id === id);
      const node = nodeById.get(id);
      const isQuestion = questionById.has(id);
      const moveFocus = (newId?: string) => {
        if (!newId) return;
        setActiveId(newId);
        refs.current.get(newId)?.focus();
      };
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (isQuestion) { toggleQuestion(id); return; }
        if (!node) return;
        if (node.isPack && mode === "records") toggleOpen(id);
        else if (node.isPack) onOpenPack?.(node);
        else toggleOpen(id);
        return;
      }
      switch (e.key) {
        case "Home":
          e.preventDefault();
          moveFocus(visibleRows[0]?.id);
          break;
        case "End":
          e.preventDefault();
          moveFocus(visibleRows[visibleRows.length - 1]?.id);
          break;
        case "ArrowDown": {
          e.preventDefault();
          const next = visibleRows[at + 1];
          if (next) moveFocus(next.id);
          break;
        }
        case "ArrowUp": {
          e.preventDefault();
          const prev = visibleRows[at - 1];
          if (prev) moveFocus(prev.id);
          break;
        }
        case "ArrowRight":
        case "ArrowLeft": {
          e.preventDefault();
          // Mirror horizontal navigation in RTL so the "forward" arrow
          // always expands and the "back" arrow always collapses.
          const isExpandKey = rtl ? e.key === "ArrowLeft" : e.key === "ArrowRight";
          if (isExpandKey) {
            if (node && (!node.isPack || mode === "records")) {
              if (!openIds.has(id)) toggleOpen(id);
              else {
                const next = visibleRows[at + 1];
                if (next) moveFocus(next.id);
              }
            }
            break;
          }
          if (node && (!node.isPack || mode === "records") && openIds.has(id)) {
            toggleOpen(id);
            break;
          }
          const depth = visibleRows[at]?.depth ?? 0;
          for (let i = at - 1; i >= 0; i--) {
            if (visibleRows[i].depth < depth) {
              moveFocus(visibleRows[i].id);
              break;
            }
          }
          break;
        }
        case "Escape":
          setActiveId(null);
          e.currentTarget.blur();
          break;
        default: {
          if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
            const letter = e.key.toLowerCase();
            if (letter === " ") return;
            for (let step = 1; step <= visibleRows.length; step++) {
              const candidate = visibleRows[(at + step) % visibleRows.length];
              const cnode = nodeById.get(candidate.id);
              const cquestion = questionById.get(candidate.id);
              if (cnode?.title.toLowerCase().startsWith(letter) || cquestion?.title.toLowerCase().startsWith(letter)) {
                moveFocus(candidate.id);
                break;
              }
            }
          }
        }
      }
    },
    [visibleRows, nodeById, questionById, openIds, toggleOpen, onOpenPack, rtl, mode, toggleQuestion],
  );

  const renderNodes = (list: TrackerTreeNode[], depth: number): React.ReactNode =>
    list.map((node) => {
      const isBranch = !node.isPack;
      const isOpen = openIds.has(node.uid);
      const isSelected = selectedUid === node.uid;
      const meta = ENGINE_META[node.type] ?? ENGINE_META.quiz;

      const row = (
        <div
          role="treeitem"
          aria-expanded={isBranch || (mode === "records" && node.isPack) ? isOpen : undefined}
          aria-level={depth + 1}
          aria-selected={isSelected}
          aria-label={node.title}
          tabIndex={currentId === node.uid ? 0 : -1}
          ref={(el) => register(node.uid, el)}
          onClick={() => handleRowClick(node)}
          onKeyDown={(e) => handleKey(e, node.uid)}
          onFocus={() => setActiveId(node.uid)}
          className={cn(
            "group flex w-full cursor-pointer select-none items-center gap-1.5 rounded-md px-2 text-[13px] leading-tight outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 active:bg-muted/60",
            "min-h-9 py-1",
            isSelected
              ? "bg-primary-soft font-medium text-foreground ring-1 ring-inset ring-primary/20"
              : "text-foreground hover:bg-muted/40",
            !isSelected && isBranch && "font-medium",
            !isSelected && !isBranch && "text-muted-foreground group-hover:text-foreground",
          )}
        >
          {isBranch ? (
            <>
              <Caret open={isOpen} rtl={rtl} />
              <Folder className={cn("size-4 shrink-0", isSelected ? "text-primary" : "text-muted-foreground/70")} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{node.title}</span>
              {!isOpen && node.children.length > 0 && (
                <span className="shrink-0 whitespace-nowrap rounded-xs bg-muted/40 px-1 text-2xs tabular-nums text-muted-foreground/70">
                  +{node.children.length}
                </span>
              )}
              <span className="flex shrink-0 items-center gap-1.5">
                {mode === "sessions" ? (
                  <SessionsChip count={node.sessions ?? 0} />
                ) : (
                  <RecordCountChips wrong={node.wrong} flagged={node.flagged} wrongLabel={wrongLabel} flaggedLabel={flaggedLabel} />
                )}
              </span>
            </>
          ) : (
            <>
              {mode === "records" ? <Caret open={isOpen} rtl={rtl} /> : <span className="w-3.5 shrink-0" aria-hidden="true" />}
              <span
                className="size-2 shrink-0 rounded-full ring-1 ring-inset ring-black/10"
                style={{ backgroundColor: meta.color }}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">{node.title}</span>
              <span className="flex shrink-0 items-center gap-1.5">
                {mode === "sessions" ? (
                  <SessionsChip count={node.sessions ?? 0} />
                ) : (
                  <RecordCountChips wrong={node.wrong} flagged={node.flagged} wrongLabel={wrongLabel} flaggedLabel={flaggedLabel} />
                )}
                {mode === "records" ? (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); haptic("selection"); onOpenPack?.(node); }}
                    aria-label={t("qbank.tracker.openDetails")}
                    title={t("qbank.tracker.openDetails")}
                    className="flex size-6 items-center justify-center rounded-md text-muted-foreground/60 outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <ChevronRight className="size-3.5 rtl-flip-x" aria-hidden="true" />
                  </button>
                ) : rtl ? (
                  <ChevronLeft className="size-3.5 text-muted-foreground/40 rtl-flip-x" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5 text-muted-foreground/40 rtl-flip-x" aria-hidden="true" />
                )}
              </span>
            </>
          )}
        </div>
      );

      if (!isBranch) {
        const questions = mode === "records" && isOpen ? (questionsByUid?.get(node.uid) ?? []) : [];
        return (
          <div key={node.uid}>
            {row}
            {questions.length > 0 && (
              <div className="ms-(--osler-indent-tree) border-s border-border ps-1">
                {questions.map((q) => {
                  const qid = questionRowId(q.key);
                  const chosen = selectedKeys?.has(q.key) ?? false;
                  const statuses = [
                    q.wrong && wrongLabel,
                    q.flagged && flaggedLabel,
                    q.dismissed && t("qbank.tracker.dismissed"),
                  ].filter(Boolean).join(" · ");
                  return (
                    <div
                      key={q.key}
                      role="treeitem"
                      aria-level={depth + 2}
                      aria-selected={chosen}
                      aria-label={`${q.title}${statuses ? ` — ${statuses}` : ""}`}
                      tabIndex={currentId === qid ? 0 : -1}
                      ref={(el) => register(qid, el)}
                      onClick={() => toggleQuestion(qid)}
                      onKeyDown={(e) => handleKey(e, qid)}
                      onFocus={() => setActiveId(qid)}
                      className={cn(
                        "flex min-h-11 cursor-pointer select-none items-center gap-2 rounded-md px-2 text-[13px] leading-tight outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 active:bg-muted/60",
                        chosen ? "bg-primary-soft text-foreground" : "text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                      )}
                    >
                      <span
                        className={cn(
                          "flex size-4 shrink-0 items-center justify-center rounded-xs border",
                          chosen ? "border-primary bg-primary text-primary-foreground" : "border-border-strong",
                        )}
                        aria-hidden="true"
                      >
                        {chosen && <Check className="size-3" />}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{q.title}</span>
                      {q.dismissed && (
                        <span className="shrink-0 rounded-xs bg-muted/60 px-1.5 py-0.5 text-2xs text-muted-foreground">
                          {t("qbank.tracker.dismissed")}
                        </span>
                      )}
                      <RecordCountChips
                        wrong={q.wrong ? 1 : 0}
                        flagged={q.flagged ? 1 : 0}
                        wrongLabel={wrongLabel}
                        flaggedLabel={flaggedLabel}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      }

      return (
        <div key={node.uid} className="relative">
          {row}
          <AnimatePresence initial={false}>
            {isOpen && (
              <Motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={
                  reduced
                    ? { duration: 0 }
                    : { height: MOTION_TRANSITION.quick, opacity: MOTION_TRANSITION.fast }
                }
                className="overflow-hidden"
              >
                <div
                  className={cn(
                    "relative flex py-0.5",
                    depth < 3 && "ms-(--osler-indent-tree-tight) border-s border-border",
                  )}
                >
                  <div className="flex w-full flex-col gap-0.5">
                    {renderNodes(node.children, depth + 1)}
                  </div>
                </div>
              </Motion.div>
            )}
          </AnimatePresence>
        </div>
      );
    });

  return (
    <div role="tree" aria-label={label} aria-multiselectable={mode === "records"} className="flex flex-col gap-0.5">
      {renderNodes(nodes, 0)}
    </div>
  );
}
