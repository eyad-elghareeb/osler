"use client";

/**
 * Study tracker — curriculum picker. Browses the admin-defined lecture plan
 * (config `curriculum.tree`) with the same folder drill the QBank hub uses:
 * root folder cards → expandable subfolders → lecture rows. Students import
 * a lecture as a card — title, subject, date, links and to-dos pre-attached
 * — or a whole folder at once. Detection runs through `sourceLectureId` so
 * nothing double-imports while the student keeps full freedom to add tasks.
 */

import * as React from "react";
import { ArrowLeft, CalendarDays, Check, ChevronDown, ChevronRight, FolderOpen, GraduationCap, Import, Plus } from "lucide-react";
import { AnimatePresence, m as Motion } from "framer-motion";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import {
  loadConfig,
  flattenCurriculum,
  coursesToTree,
  type CurriculumCourse,
  type CurriculumLecture,
  type CurriculumNode,
} from "@/lib/osler/config";
import { fadeUp } from "@/lib/osler/motion";
import {
  curriculumLinkToTracker,
  importLecture,
  importLectureEntries,
  importedLectureIds,
  lectureKey,
  parseDueDate,
  uiLocale,
  useTracker,
} from "@plugins/study-tracker/src/lib";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { LinkChip } from "./kanban-card";

export interface CurriculumPickerProps {
  boardId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** One importable lecture with the folder path it lives under. */
interface LectureEntry {
  lecture: CurriculumLecture;
  path: string[];
}

export function CurriculumPicker({ boardId, open, onOpenChange }: CurriculumPickerProps) {
  const { t } = useI18n();
  const { items } = useTracker();
  const [tree, setTree] = React.useState<CurriculumNode[] | null>(null);
  const [openRoot, setOpenRoot] = React.useState<string | null>(null);
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());

  React.useEffect(() => {
    if (!open || tree) return;
    let alive = true;
    void loadConfig().then((cfg) => {
      if (alive) {
        const cur = cfg.curriculum as { tree?: CurriculumNode[]; courses?: CurriculumCourse[] };
        setTree(Array.isArray(cur.tree) && cur.tree.length
          ? cur.tree
          : coursesToTree(Array.isArray(cur.courses) ? cur.courses : []));
      }
    });
    return () => {
      alive = false;
    };
  }, [open, tree]);

  const imported = React.useMemo(() => importedLectureIds(items), [items]);

  const importEntry = (lecture: CurriculumLecture) => {
    haptic("success");
    const entry = flattenCurriculum({ tree: tree ?? [] }).find((f) => f.lecture.id === lecture.id);
    void importLecture(boardId, entry ?? { lecture, path: [] }).then((item) => {
      if (item) toast({ description: t("studyTracker.curriculum.importedToast", { count: 1 }) });
    });
  };

  const importFolder = (nodes: CurriculumNode[], label: string) => {
    haptic("success");
    const entries = flattenCurriculum({ tree: nodes }).map((f) => ({ lecture: f.lecture, path: f.path.length ? [...label.split(" / "), ...f.path] : [label] }));
    void importLectureEntries(boardId, entries).then((count) => {
      if (count > 0) toast({ description: t("studyTracker.curriculum.importedToast", { count }) });
    });
  };

  const roots = React.useMemo(
    () => (tree ?? []).filter((n): n is Extract<CurriculumNode, { type: "folder" }> => n.type === "folder"),
    [tree],
  );
  const activeRoot = roots.find((r) => r.id === openRoot) ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl max-h-[86dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GraduationCap className="size-4 text-primary" />
            {t("studyTracker.curriculum.pickerTitle")}
          </DialogTitle>
          <DialogDescription>{t("studyTracker.curriculum.pickerDesc")}</DialogDescription>
        </DialogHeader>

        {tree === null && (
          <div className="py-8 text-center text-sm text-muted-foreground" aria-busy="true">
            {t("studyTracker.loading")}
          </div>
        )}

        {tree !== null && roots.length === 0 && (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {t("studyTracker.curriculum.empty")}
          </p>
        )}

        {tree !== null && activeRoot === null && roots.length > 0 && (
          <div className="grid gap-2">
            {roots.map((root) => {
              const count = flattenCurriculum({ tree: [root] }).length;
              return (
                <button
                  key={root.id}
                  type="button"
                  onClick={() => {
                    haptic("selection");
                    setOpenRoot(root.id);
                  }}
                  className={cn(
                    "flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-start transition-colors",
                    "hover:border-primary/40 hover:shadow-e1",
                  )}
                >
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary-soft text-primary">
                    <FolderOpen className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold">{root.name}</span>
                    <span className="text-2xs text-muted-foreground">
                      {t("studyTracker.curriculum.lectureCount", { count })}
                    </span>
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl-flip-x" />
                </button>
              );
            })}
          </div>
        )}

        {tree !== null && activeRoot !== null && (
          <div className="grid gap-3">
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="iconSm" aria-label={t("studyTracker.curriculum.back")} onClick={() => setOpenRoot(null)}>
                <ArrowLeft className="size-4 rtl-flip-x" />
              </Button>
              <h4 className="min-w-0 flex-1 truncate text-sm font-semibold">{activeRoot.name}</h4>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => importFolder([activeRoot], activeRoot.name)}
              >
                <Import className="size-3.5" />
                {t("studyTracker.curriculum.importAll")}
              </Button>
            </div>
            <AnimatePresence mode="wait" initial={false}>
              <Motion.div key={activeRoot.id} variants={fadeUp} initial="hidden" animate="show" exit="hidden" className="grid gap-1.5">
                <PickerRows
                  nodes={activeRoot.children}
                  depth={0}
                  expanded={expanded}
                  onToggle={toggleFolder}
                  imported={imported}
                  onPick={importEntry}
                  onImportFolder={importFolder}
                />
              </Motion.div>
            </AnimatePresence>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );

  function toggleFolder(id: string) {
    haptic("selection");
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
}

/** Recursive folder/leaf rows for one subtree: clicking a folder row expands
 *  it, a leaf row offers the import. Folder rows also surface "import all". */
function PickerRows(props: {
  nodes: CurriculumNode[];
  depth: number;
  expanded: Set<string>;
  onToggle: (id: string) => void;
  imported: Set<string>;
  onPick: (lecture: CurriculumLecture) => void;
  onImportFolder: (nodes: CurriculumNode[], label: string) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {props.nodes.map((node) => {
        if (node.type === "folder") {
          const open = props.expanded.has(node.id);
          const count = flattenCurriculum({ tree: [node] }).length;
          return (
            <div key={node.id} className="grid gap-1.5" style={{ paddingInlineStart: props.depth ? 12 : 0 }}>
              <div
                className={cn(
                  "flex items-center gap-2 rounded-lg bg-muted/40 px-2 py-1.5",
                )}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-start"
                  onClick={() => props.onToggle(node.id)}
                  aria-expanded={open}
                  aria-controls={open ? `tracker-curriculum-${node.id}` : undefined}
                >
                  {open ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground rtl-flip-x" />}
                  <span className="truncate text-[13px] font-medium">{node.name}</span>
                  <span className="ms-1 shrink-0 tabular-nums text-2xs text-muted-foreground">{count}</span>
                </button>
                <Button
                  variant="ghost"
                  size="iconSm"
                  className="shrink-0"
                  title={t("studyTracker.curriculum.importAll")}
                  onClick={() => props.onImportFolder([node], node.name)}
                >
                  <Import className="size-3.5" />
                </Button>
              </div>
              {open && (
                <div id={`tracker-curriculum-${node.id}`} className="grid gap-1.5">
                  <PickerRows {...props} nodes={node.children} depth={props.depth + 1} />
                </div>
              )}
            </div>
          );
        }
        return <LectureRow key={node.id} node={node} imported={props.imported.has(lectureKey(node.id))} onPick={props.onPick} />;
      })}
    </>
  );
}

function LectureRow(props: { node: Extract<CurriculumNode, { type: "lecture" }>; imported: boolean; onPick: (l: CurriculumLecture) => void }) {
  const { t } = useI18n();
  const links = (props.node.links ?? []).map(curriculumLinkToTracker);
  return (
    <div
      className={cn(
        "rounded-lg border p-2.5 transition-colors",
        props.imported ? "border-border opacity-70" : "border-border bg-card hover:border-primary/40",
      )}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-medium">{props.node.name}</p>
          {(props.node.date || links.length > 0) && (
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {props.node.date && (
                <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                  <CalendarDays className="size-3" aria-hidden />
                  <span className="tabular-nums">
                    {parseDueDate(props.node.date).toLocaleDateString(uiLocale(), { month: "short", day: "numeric" })}
                  </span>
                </span>
              )}
              {links.slice(0, 3).map((link, idx) => (
                <LinkChip key={`${props.node.id}-${link.kind}-${idx}`} link={link} />
              ))}
              {links.length > 3 && <span className="text-2xs text-muted-foreground">+{links.length - 3}</span>}
            </div>
          )}
        </div>
        {props.imported ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-2xs font-medium text-success">
            <Check className="size-3" strokeWidth={3} />
            {t("studyTracker.curriculum.imported")}
          </span>
        ) : (
          <Button variant="outline" size="sm" className="h-7 shrink-0 text-xs" onClick={() => props.onPick(props.node)}>
            <Plus className="size-3.5" />
            {t("studyTracker.curriculum.add")}
          </Button>
        )}
      </div>
    </div>
  );
}
