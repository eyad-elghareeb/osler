"use client";

/**
 * Study tracker — the shell. PageHeader + board switcher + toolbar (view
 * segmented control, group-by select, subject filter chips) + today strip
 * + the active view (kanban / calendar / table). Board & item mutations
 * are live through the tracker store; ?board=&view= keeps the shareable.
 */

import * as React from "react";
import { m as Motion } from "framer-motion";
import { GraduationCap, ListPlus, MoreHorizontal, Pencil, Plus, SquareKanban, Trash2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { toast } from "@/hooks/use-toast";
import { haptic, withViewTransition } from "@/lib/osler/native";
import { loadConfig } from "@/lib/osler/config";
import { MOTION_TRANSITION } from "@/lib/osler/motion";
import { cn } from "@/lib/utils";
import {
  dropItemToStatus,
  createBoard,
  createItem,
  deleteBoard,
  moveItemToLane,
  reorderLaneItem,
  updateBoard,
  updateItem,
  useTracker,
  groupLanes,
  type TrackerBoard,
  type TrackerGroupBy,
  type TrackerItem,
  type TrackerStatus,
  type TrackerColor,
} from "@plugins/study-tracker/src/lib";
import { EmptyState, PageHeader, SegmentedControl } from "@/components/osler/ui-primitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { KanbanView, type LaneDrop } from "./kanban-view";
import { CalendarView } from "./calendar-view";
import { TableView } from "./table-view";
import { TodayStrip } from "./today-strip";
import { CardEditor } from "./card-editor";
import { LinkPicker } from "./link-picker";
import { BoardSettings } from "./board-settings";
import { CurriculumPicker } from "./curriculum-picker";
import { colorVar } from "./color-token";

type ViewMode = "kanban" | "calendar" | "table";

/** Group-by readout for the select: kind + optional field id. */
type GroupChoice = TrackerGroupBy;

export function StudyTrackerPage() {
  const { t } = useI18n();
  const { toast } = useToast();
  const { boards, items, hydrated, readFailed, retryRead, rehomed, clearRehomed } = useTracker();
  // Cards that came back from a board deleted on another device: say it once
  // rather than have them quietly appear in a board the student did not choose.
  React.useEffect(() => {
    if (rehomed > 0) {
      toast({ title: t("studyTracker.rehomed", { n: rehomed }) });
      clearRehomed();
    }
  }, [rehomed, clearRehomed, t, toast]);

  const [activeBoardId, setActiveBoardId] = React.useState<string | null>(() =>
    typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("board"),
  );
  React.useEffect(() => {
    if (activeBoardId && !boards.some((b) => b.id === activeBoardId)) {
      setActiveBoardId(boards[0]?.id ?? null);
    }
  }, [boards, activeBoardId]);

  const board = boards.find((b) => b.id === activeBoardId) ?? boards[0] ?? null;
  const boardItems = board ? items.filter((i) => i.boardId === board.id) : [];

  /** True when the first paint came from a `?view=` deep link — the shared
   *  view wins for the landing board instead of the board's saved pref. */
  const urlHadView = React.useRef(false);
  const [view, setView] = React.useState<ViewMode>(() => {
    if (typeof window === "undefined") return "kanban";
    const v = new URLSearchParams(window.location.search).get("view") as ViewMode | null;
    urlHadView.current = v === "kanban" || v === "calendar" || v === "table";
    return v ?? "kanban";
  });
  /** null = follow the board's saved preference */
  const [groupByOverride, setGroupByOverride] = React.useState<GroupChoice | null>(null);
  const [subjectFilter, setSubjectFilter] = React.useState<string | null>(null);

  /** Switching boards adopts that board's saved view (prefs.view), so every
   *  board remembers how its owner likes to look at it. A `?view=` deep link
   *  keeps its view for the board it landed on. */
  const boardId = board?.id;
  const boardViewPref = board?.prefs.view;
  const prevBoardId = React.useRef<string | null>(null);
  React.useEffect(() => {
    const isSwitch = prevBoardId.current != null && prevBoardId.current !== boardId;
    prevBoardId.current = boardId;
    if (!isSwitch && urlHadView.current) return;
    if (boardViewPref) setView(boardViewPref);
  }, [boardId, boardViewPref]);

  /** Keep the shareable `?board=&view=` URL current without pushing history. */
  React.useEffect(() => {
    if (typeof window === "undefined" || !boardId) return;
    const sp = new URLSearchParams(window.location.search);
    sp.set("board", boardId);
    sp.set("view", view);
    window.history.replaceState(null, "", `/study-tracker/?${sp.toString()}`);
  }, [boardId, view]);

  const changeView = (v: ViewMode) => {
    haptic("selection");
    setView(v);
    // Persist per board — the plan's "view choice persists in board prefs".
    const b = boards.find((x) => x.id === boardId);
    if (b && b.prefs.view !== v) void updateBoard(b.id, { prefs: { ...b.prefs, view: v } });
  };
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [creatingIn, setCreatingIn] = React.useState<LaneDrop | null>(null);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [curriculumOpen, setCurriculumOpen] = React.useState(false);
  /** Lecture rows the admin defined — the Curriculum button only mounts when
   *  the instance actually ships a course plan. */
  const [curriculumCourses, setCurriculumCourses] = React.useState(0);

  React.useEffect(() => {
    let alive = true;
    void loadConfig().then((cfg) => {
      if (alive) setCurriculumCourses(cfg.curriculum.courses.length);
    });
    return () => {
      alive = false;
    };
  }, []);

  const groupBy = React.useMemo<TrackerGroupBy>(() => {
    if (!board) return "status" as const;
    if (groupByOverride?.startsWith("field:")) {
      const id = groupByOverride.slice(6);
      if (board.fields.some((f) => f.id === id)) return groupByOverride;
    }
    if (groupByOverride === "status" || groupByOverride === "subject" || groupByOverride === "due") return groupByOverride;
    return board.prefs.groupBy;
  }, [board, groupByOverride]);

  const visibleItems = React.useMemo(
    () => (subjectFilter ? boardItems.filter((i) => i.subjectId === subjectFilter) : boardItems),
    [subjectFilter, boardItems],
  );

  const lanes = React.useMemo(
    () => (board ? groupLanes(board, visibleItems, groupBy) : []),
    [board, visibleItems, groupBy],
  );

  const subjectById = React.useMemo(
    () => new Map((board?.subjects ?? []).map((s) => [s.id, s])),
    [board?.subjects],
  );

  const handleDrop = (itemId: string, laneKey: string, index: number | null) => {
    void (async () => {
      const item = items.find((i) => i.id === itemId);
      if (!item) return;
      if (laneKey.startsWith("status:")) {
        await dropItemToStatus(item.id, laneKey.slice(7) as TrackerStatus);
      } else {
        await moveItemToLane(item.id, groupBy, laneKey);
      }
      if (index != null && board) {
        await reorderLaneItem(board.id, groupBy, laneKey, itemId, index);
      }
    })();
  };

  const createInLane = (drop: LaneDrop) => {
    if (!board) return;
    haptic("light");
    setCreatingIn(drop);
  };

  const openEditorFor = (id: string) => {
    haptic("light");
    setEditingId(id);
  };

  return (
    <div className="osler-page">
      <div className="osler-page__inner--fluid">
        <PageHeader
          inline
          inlineIcon={SquareKanban}
          title={t("studyTracker.title")}
          subtitle={t("studyTracker.subtitle")}
          actions={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button size="sm" className="osler-touch-target" aria-label={t("studyTracker.newTask")} onClick={() => { haptic("light"); setCreatingIn({}); }}>
                <Plus className="size-3.5" />
                <span className="hidden sm:inline">{t("studyTracker.newTask")}</span>
              </Button>
              {curriculumCourses > 0 && (
                <Button variant="outline" size="sm" className="osler-touch-target" aria-label={t("studyTracker.curriculum.button")} onClick={() => { haptic("light"); setCurriculumOpen(true); }}>
                  <GraduationCap className="size-3.5" />
                  <span className="hidden sm:inline">{t("studyTracker.curriculum.button")}</span>
                </Button>
              )}
              <Button variant="outline" size="sm" className="osler-touch-target" aria-label={t("studyTracker.addFromOsler")} onClick={() => { haptic("light"); setPickerOpen(true); }}>
                <ListPlus className="size-3.5" />
                <span className="hidden sm:inline">{t("studyTracker.addFromOsler")}</span>
              </Button>
            </div>
          }
        />

      {!hydrated ? (
        <div className="grid place-items-center py-16 text-sm text-muted-foreground" aria-busy="true">
          {t("studyTracker.loading")}
        </div>
      ) : readFailed ? (
        <EmptyState
          icon={SquareKanban}
          title={t("studyTracker.readFailed.title")}
          description={t("studyTracker.readFailed.desc")}
          actions={<Button onClick={() => { haptic("light"); retryRead(); }}>{t("common.retry")}</Button>}
        />
      ) : boards.length === 0 ? (
        <EmptyState
          icon={SquareKanban}
          title={t("studyTracker.empty.title")}
          description={t("studyTracker.empty.desc")}
          actions={<Button onClick={() => { haptic("light");
            void createBoard(t("studyTracker.defaultBoardName"));
          }}>{t("studyTracker.empty.create")}</Button>}
        />
      ) : !board ? null : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={board.id}
              onValueChange={(v) => {
                haptic("selection");
                setGroupByOverride(null);
                setSubjectFilter(null);
                withViewTransition(() => setActiveBoardId(v));
              }}
            >
              <SelectTrigger className="h-8 w-auto max-w-[240px] gap-1.5" aria-label={t("studyTracker.board.switch")}>
                <SquareKanban className="size-3.5 text-primary" aria-hidden />
                <SelectValue asChild><span className="truncate font-semibold">{board.title}</span></SelectValue>
              </SelectTrigger>
              <SelectContent>
                {boards.map((b) => (
                  <SelectItem key={b.id} value={b.id}>{b.title}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* The board's own actions cluster (menu + its settings), while the
                wayfinding switcher keeps its distance on the left. */}
            <div className="flex items-center gap-1">
              <BoardMenu
                board={board}
                onRename={(name) => void updateBoard(board.id, { title: name })}
                onAddBoard={() => void createBoard(t("studyTracker.defaultBoardName")).then((b) => setActiveBoardId(b.id))}
                onDeleteBoard={() => {
                  haptic("warning");
                  void deleteBoard(board.id);
                  setActiveBoardId(null);
                }}
              />
              <Button variant="ghost" size="sm" className="text-xs" onClick={() => { haptic("selection"); setSettingsOpen(true); }}>
                {t("studyTracker.board.settings")}
              </Button>
            </div>
          </div>

          <TodayStrip items={boardItems} doneItems={boardItems.filter((i) => i.status === "done").length} />

          <div className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                label={t("studyTracker.view.label")}
                options={[
                  { value: "kanban", label: t("studyTracker.view.kanban") },
                  { value: "calendar", label: t("studyTracker.view.calendar") },
                  { value: "table", label: t("studyTracker.view.table") },
                ]}
                value={view}
                onChange={changeView}
              />
              {view === "kanban" && (
                <Select
                  value={groupBy}
                  onValueChange={(v) => {
                    haptic("selection");
                    setGroupByOverride(v as GroupChoice);
                    // Persist the grouping choice per board too, mirroring view.
                    const b = boards.find((x) => x.id === board?.id);
                    if (b && b.prefs.groupBy !== v) void updateBoard(b.id, { prefs: { ...b.prefs, groupBy: v as TrackerGroupBy } });
                  }}
                >
                  <SelectTrigger className="h-8 w-auto gap-1.5 text-xs sm:ms-auto" aria-label={t("studyTracker.groupBy")}>
                    <SelectValue asChild><span>{t("studyTracker.groupBy")}</span></SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="status">{t("studyTracker.group.status")}</SelectItem>
                    <SelectItem value="subject">{t("studyTracker.group.subject")}</SelectItem>
                    <SelectItem value="due">{t("studyTracker.group.due")}</SelectItem>
                    {board.fields.map((f) => (
                      <SelectItem key={f.id} value={`field:${f.id}`}>{f.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
            {board.subjects.length > 0 && (
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("studyTracker.filter.label")}>
                <FilterChip
                  active={subjectFilter === null}
                  onClick={() => { haptic("selection"); setSubjectFilter(null); }}
                  label={t("studyTracker.filter.all")}
                />
                {board.subjects.map((s) => (
                  <FilterChip
                    key={s.id}
                    active={subjectFilter === s.id}
                    color={s.color}
                    onClick={() => { haptic("selection"); setSubjectFilter(s.id); }}
                    label={s.label}
                  />
                ))}
              </div>
            )}
          </div>

          <Motion.div
            key={`${board.id}-${view}`}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={MOTION_TRANSITION.base}
            className="flex flex-col"
          >
            {view === "kanban" && (
              <KanbanView
                board={board}
                items={visibleItems}
                groupBy={groupBy}
                subjectById={subjectById}
                onOpenItem={openEditorFor}
                onCreateInLane={createInLane}
                onDrop={handleDrop}
              />
            )}
            {view === "calendar" && (
              <CalendarView
                board={board}
                items={visibleItems}
                subjectById={subjectById}
                onOpenItem={openEditorFor}
                onSchedule={(id, date) => void updateItem(id, { dueDate: date })}
              />
            )}
            {view === "table" && (
              <TableView
                board={board}
                items={visibleItems}
                subjectById={subjectById}
                onOpenItem={openEditorFor}
              />
            )}
          </Motion.div>
        </div>
      )}

      <CardEditor
        item={editingId ? items.find((i) => i.id === editingId) ?? null : null}
        boards={boards}
        boardId={board?.id ?? boards[0]?.id ?? ""}
        open={editingId !== null}
        onOpenChange={(v) => !v && setEditingId(null)}
      />
      <CreateDialog
        board={board}
        init={creatingIn}
        open={creatingIn !== null}
        onClose={() => setCreatingIn(null)}
        onCreated={(item) => setEditingId(item.id)}
      />
      {board && <BoardSettings board={board} open={settingsOpen} onOpenChange={setSettingsOpen} />}
      <CurriculumPicker
        boardId={board?.id ?? ""}
        open={curriculumOpen}
        onOpenChange={setCurriculumOpen}
      />
      <LinkPicker
        open={pickerOpen && editingId === null}
        onOpenChange={setPickerOpen}
        onAttach={(link) => {
          if (!board) return;
          setPickerOpen(false);
          void createItem(board.id, { links: [link], title: link.title }).then((item) => setEditingId(item.id));
        }}
      />
      </div>
    </div>
  );
}

/** Lane prefill + title + date → a patch without undefined-valued keys
 *  (a spread with `undefined` would clobber store defaults). */
function buildInit(drop: LaneDrop, title: string, dueDate: string | null): Partial<Omit<TrackerItem, "id" | "type" | "boardId">> {
  const init: Partial<Omit<TrackerItem, "id" | "type" | "boardId">> = { title };
  if (drop.status) init.status = drop.status;
  if (drop.subjectId !== undefined) init.subjectId = drop.subjectId;
  if (drop.dueDate) init.dueDate = drop.dueDate;
  else if (dueDate) init.dueDate = dueDate;
  if (drop.fieldId && drop.optionId) init.fieldValues = { [drop.fieldId]: drop.optionId };
  return init;
}

function FilterChip({ active, color, label, onClick }: { active: boolean; color?: TrackerColor; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors osler-touch-target",
        active ? "border-foreground bg-foreground text-background" : "border-border bg-card text-muted-foreground hover:text-foreground",
      )}
    >
      {color && <span className="size-2 rounded-full" style={{ backgroundColor: colorVar(color) }} aria-hidden />}
      {label}
    </button>
  );
}

function BoardMenu({
  board,
  onRename,
  onAddBoard,
  onDeleteBoard,
}: {
  board: TrackerBoard;
  onRename: (name: string) => void;
  onAddBoard: () => void;
  onDeleteBoard: () => void;
}) {
  const { t } = useI18n();
  const [renaming, setRenaming] = React.useState(false);
  const [name, setName] = React.useState(board.title);
  // Re-seed the draft on board switch and when renaming opens — NOT on every
  // remote title churn, which would clobber what the user is typing.
  React.useEffect(() => { setName(board.title); }, [board.id, renaming]);

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t("studyTracker.board.menu")}>
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel>{board.title}</DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => setRenaming(true)}>
            <Pencil className="me-2 size-3.5" />
            {t("studyTracker.board.rename")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onAddBoard}>
            <Plus className="me-2 size-3.5" />
            {t("studyTracker.board.add")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={onDeleteBoard}>
            <Trash2 className="me-2 size-3.5" />
            {t("studyTracker.board.delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={renaming} onOpenChange={setRenaming}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("studyTracker.board.renameTitle")}</DialogTitle>
            <DialogDescription>{t("studyTracker.board.renameDesc")}</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const v = name.trim();
              if (v) onRename(v);
              setRenaming(false);
            }}
            className="grid gap-3"
          >
            <Input value={name} onChange={(e) => setName(e.target.value)} aria-label={t("studyTracker.board.renameTitle")} autoFocus />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setRenaming(false)}>
                {t("studyTracker.continueCancel")}
              </Button>
              <Button type="submit" size="sm" disabled={!name.trim()}>
                {t("studyTracker.continueSave")}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

function CreateDialog({
  board,
  init,
  open,
  onClose,
  onCreated,
}: {
  board: TrackerBoard | null;
  init: LaneDrop | null;
  open: boolean;
  onClose: () => void;
  onCreated: (item: TrackerItem) => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = React.useState("");
  const [dueDate, setDueDate] = React.useState("");

  React.useEffect(() => {
    if (open) {
      setTitle("");
      setDueDate("");
    }
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("studyTracker.create.title")}</DialogTitle>
          <DialogDescription>{t("studyTracker.create.desc")}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!board || !title.trim()) return;
            haptic("success");
            void createItem(board.id, buildInit(init ?? {}, title.trim(), dueDate || null)).then(onCreated).then(onClose).catch(() => {
              toast({ description: t("studyTracker.create.failed"), variant: "destructive" });
            });
          }}
          className="grid gap-3"
        >
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("studyTracker.editor.titlePlaceholder")}
            aria-label={t("studyTracker.editor.titleLabel")}
            autoFocus
          />
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="w-20">{t("studyTracker.editor.dueDate")}</span>
            <input
              type="date"
              aria-label={t("studyTracker.editor.dueDate")}
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="flex-1 rounded-md border border-border bg-transparent px-2 py-1 text-xs tabular-nums"
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              {t("studyTracker.continueCancel")}
            </Button>
            <Button type="submit" size="sm" disabled={!title.trim()}>
              {t("studyTracker.create.submit")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
