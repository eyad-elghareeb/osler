"use client";

/**
 * NotesStudio — the standalone Notes page (the "/notes/" route, a Learn
 * sub-view). Same structure as the in-QBank NotesPanel, rehoused as a full
 * hub page:
 *
 *   • PageHeader + toolbar (create / folder / sort / tag filter / select / export).
 *   • Folder organization on the SAME swipe-back stack as the QBank Content
 *     tab — one NavigationStack layer per folder depth, drag-back pops one.
 *   • Tracker-style pointer drag (armed ghost + haptics, mirrors
 *     study-tracker/kanban-view.tsx): press a note or folder card, drag it
 *     onto any folder target visible on the page (folder card, a breadcrumb
 *     chip on folder pages, or a folder card) and release to file it.
 *     Dropping a folder onto "All notes"/an ancestor unfiles/moves it.
 *   • The editor opens fullscreen (view === "editor") using the shared
 *     editor surface from notes/shared.
 */

import * as React from "react";
import { useRouter } from "next/navigation";
import { m as Motion } from "framer-motion";
import {
  ArrowLeft,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Download,
  Folder,
  FolderPlus,
  MoreHorizontal,
  NotepadText,
  NotebookPen,
  PenTool,
  Pencil,
  Plus,
  RefreshCw,
  Tag,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PageHeader, SectionHeading, EmptyState, LoadingState } from "./ui-primitives";
import { AnnotationsFromReading } from "./annotations-dock";
import { NavigationStack } from "./navigation-stack";
import { setImmersiveMode } from "./immersive-mode";
import { useI18n } from "./i18n-provider";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/osler/native";
import { toast } from "@/hooks/use-toast";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import {
  notes as notesStore,
  noteFolders,
  type NoteRecord,
  type NoteFolderRecord,
} from "@/lib/osler/storage";
import {
  NoteCard,
  EditorView,
  SelectionBar,
  sortNotes,
  folderIndex,
  folderChain,
  descendantFolderIds,
  exportNotesZip,
  downloadNoteMarkdown,
  useNoteDraft,
  useDragPressGate,
  type SortMode,
} from "./notes/shared";
import { ACCOUNT_SCOPE_EVENT, getPluginsState, PLUGINS_CHANGED_EVENT } from "@plugins/_host/api";
import { currentCloudUserId } from "@/lib/osler/cloud/session-store";
import { EXCALIDRAW_PLUGIN_ID, quotaState } from "@plugins/excalidraw/src/scene";
import { sceneIndexTotalBytes } from "@plugins/excalidraw/src/data";
import { CalculatorNotesButton } from "@plugins/calculator/src/notes-button";
import { readLocal, writeLocal } from "@/lib/osler/local";
import {
  ExcalidrawSurface,
  deleteDrawingScene,
  type DrawingSaveState,
  type DrawingSurfaceHandle,
} from "@plugins/excalidraw/src/surface";

/** Drawing-plugin gate, by identity only: a community manifest can
 *  declare any label/path, so nothing here keys off action targets. */
type DrawingGate = "unknown" | "enabled" | "disabled" | "not-installed" | "admin-off";

/* ── Tracker-style pointer drag primitives ─────────────────────────── */

/** Pixel travel before a press becomes a drag (kanban-view's arm threshold).
 *  Mouse/pen only — touch arms on press-and-hold instead, because a moving
 *  finger on touch IS the swipe-back scroll gesture. */
const DRAG_ARM_PX = 6;
/** Slop a touch finger may wander while still counting as "held still". */
const DRAG_HOLD_SLOP_PX = 10;
/** Press-and-hold delay before a touch press arms into a drag. */
const DRAG_HOLD_MS = 380;
/** Interval during which a click right after a drag end is drag debris. */
const CLICK_GUARD_MS = 300;

interface DragInfo {
  kind: "note" | "folder";
  item: NoteRecord | NoteFolderRecord;
  /** Pointer offset inside the pressed card when the drag started. */
  grabX: number;
  grabY: number;
  grabW: number;
  x: number;
  y: number;
  /** Currently hovered drop target: a folder id or "root" (unfile). */
  overKey: string | null;
}

interface PressInfo {
  kind: "note" | "folder";
  id: string;
  startX: number;
  startY: number;
  grabX: number;
  grabY: number;
  grabW: number;
  armed: boolean;
  /** Touch presses hold still; the hold timer arms them (or movement cancels). */
  pointerType: string;
  /** The hold timer — cleared on movement, release, or end of press. */
  holdTimer: ReturnType<typeof setTimeout> | null;
  /** Last known pointer position while held (ghost anchor for hold-arm). */
  lastX: number;
  lastY: number;
}

/* ── Studio ────────────────────────────────────────────────────────── */

export interface NotesStudioProps {
  onNavigateBack?: () => void;
  /** Deep link: a note id to open in the editor on mount. */
  noteParam?: string | null;
  /** Deep link: a folder id whose chain opens on mount. */
  folderParam?: string | null;
}

export function NotesStudio({ onNavigateBack, noteParam, folderParam }: NotesStudioProps) {
  const { t, rtl } = useI18n();
  const nextRouter = useRouter();

  // ── Data ──────────────────────────────────────────────────────────
  const [allNotes, setAllNotes] = React.useState<NoteRecord[]>([]);
  const [folders, setFolders] = React.useState<NoteFolderRecord[]>([]);
  const [loaded, setLoaded] = React.useState(false);

  // A read that failed is not a slow read. Without this the studio sat on its
  // spinner forever, which told the student their notes were still coming.
  const [loadFailed, setLoadFailed] = React.useState(false);

  const refresh = React.useCallback(async () => {
    try {
      const [list, folderList] = await Promise.all([notesStore.list(), noteFolders.list()]);
      setAllNotes(list);
      setFolders(folderList);
      setLoadFailed(false);
      setLoaded(true);
    } catch {
      setLoadFailed(true);
      setLoaded(true);
    }
  }, []);

  React.useEffect(() => {
    void refresh();
    const unsubNotes = notesStore.subscribe(() => void refresh());
    const unsubFolders = noteFolders.subscribe(() => void refresh());
    return () => {
      unsubNotes();
      unsubFolders();
    };
  }, [refresh]);

  // Fresh lists for the window-level drag listeners (no stale captures).
  const allNotesRef = React.useRef(allNotes);
  allNotesRef.current = allNotes;
  const foldersRef = React.useRef(folders);
  foldersRef.current = folders;

  const { folderById, childFolders, folderNoteCounts } = React.useMemo(
    () => folderIndex(folders, allNotes),
    [folders, allNotes],
  );

  // ── Folder stack (root-first ids) with stale-path pruning ─────────
  const [folderPath, setFolderPath] = React.useState<string[]>([]);
  // The unfiled bucket opens as its own top-level layer (only from root).
  const [unfiledOpen, setUnfiledOpen] = React.useState(false);
  React.useEffect(() => {
    setFolderPath((cur) => {
      const next = cur.filter((id) => folders.some((f) => f.id === id));
      return next.length === cur.length ? cur : next;
    });
  }, [folders]);

  const currentFolderId = folderPath.length > 0 ? folderPath[folderPath.length - 1] : null;

  // ── List controls ─────────────────────────────────────────────────
  const [sortMode, setSortMode] = React.useState<SortMode>("recent");
  const [tagFilter, setTagFilter] = React.useState<string | null>(null);
  const [selectMode, setSelectMode] = React.useState(false);
  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
  const [confirmBulkDelete, setConfirmBulkDelete] = React.useState(false);

  // ── Inline folder create / rename / two-step deletes ──────────────
  const [creatingFolder, setCreatingFolder] = React.useState(false);
  const [newFolderName, setNewFolderName] = React.useState("");
  const [renamingId, setRenamingId] = React.useState<string | null>(null);
  const [renameValue, setRenameValue] = React.useState("");
  const [confirmDeleteFolderId, setConfirmDeleteFolderId] = React.useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null);
  const confirmTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => () => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
  }, []);

  // ── Editor draft (shared hook: debounced save + flush on exit) ────
  const { activeNote, setActiveNote, saving, saveFailed, retrySave, updateActive, flushSave, cancelPendingSave, externalChange, loadExternalChange, keepMineAsCopy } = useNoteDraft();
  const [view, setView] = React.useState<"grid" | "editor">("grid");
  // The note just created in this studio, so its editor autofocuses the
  // title; opening an existing note clears it (no focus steal/keyboard).
  const [createdNoteId, setCreatedNoteId] = React.useState<string | null>(null);
  // The editor is a fullscreen scene with its own Done header, but it is
  // not an .osler-page scroller, so the floating phone header (105px) and
  // tab bar painted straight over its header and title input — Done and
  // the title were visible in the DOM and unreachable under the search
  // pill (hit-tested 2026-12-28). Immersive mode, as flashcard study and
  // the library file view already use, hides the shell chrome instead.
  React.useEffect(() => {
    setImmersiveMode(view === "editor");
    return () => setImmersiveMode(false);
  }, [view]);
  const [tagInput, setTagInput] = React.useState("");
  const [confirmDeleteNote, setConfirmDeleteNote] = React.useState(false);

  // ── Drawing plugin gate (osler.excalidraw, official + first-party) ──
  // Not installed / guest / load failure = zero effect in Notes: no
  // split button, no teaser. Discovery is Settings → Plugins only.
  const [drawingGate, setDrawingGate] = React.useState<DrawingGate>("unknown");
  const [drawingSaveState, setDrawingSaveState] = React.useState<DrawingSaveState>("saved");
  const drawingSurfaceRef = React.useRef<DrawingSurfaceHandle | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    const refreshGate = () => {
      const accountId = currentCloudUserId();
      getPluginsState()
        .then((state) => {
          if (cancelled || currentCloudUserId() !== accountId) return;
          if (!state.enabled) { setDrawingGate("admin-off"); return; }
          const install = state.installs.find((i) =>
            i.pluginId === EXCALIDRAW_PLUGIN_ID
            && i.sourceId === "official"
            && i.manifest?.trust === "first-party");
          if (!install) { setDrawingGate("not-installed"); return; }
          setDrawingGate(install.effectiveEnabled ? "enabled" : "disabled");
        })
        .catch(() => { if (!cancelled) setDrawingGate("unknown"); });
    };
    const onAccountScope = () => {
      // Unknown until the new account's install state lands: the
      // previous student's drawing gate must not carry over.
      setDrawingGate("unknown");
      refreshGate();
    };
    refreshGate();
    window.addEventListener(PLUGINS_CHANGED_EVENT, refreshGate);
    window.addEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    return () => {
      cancelled = true;
      window.removeEventListener(PLUGINS_CHANGED_EVENT, refreshGate);
      window.removeEventListener(ACCOUNT_SCOPE_EVENT, onAccountScope);
    };
  }, []);
  const drawingEnabled = drawingGate === "enabled";
  const activeIsDrawing = activeNote?.kind === "drawing";

  // ── Drag-to-file state ────────────────────────────────────────────
  const [drag, setDrag] = React.useState<DragInfo | null>(null);
  const lastDragEndedAt = React.useRef(0);
  const pressRef = React.useRef<PressInfo | null>(null);

  /** A click right after a drag ends is drag debris — swallow it. */
  const clickGuardedRef = React.useRef<() => boolean>(() => false);
  clickGuardedRef.current = () => Date.now() - lastDragEndedAt.current < CLICK_GUARD_MS;

  // ── Derived page content ──────────────────────────────────────────
  const pageContent = React.useCallback(
    (parentId: string | null) => {
      const foldersHere = childFolders.get(parentId) ?? [];
      // File explorer semantics: the ROOT layers shows folders (plus the
      // unfiled bucket) — a page's notes are the ones THAT page owns, so
      // the root listing is the unfiled notes only.
      const scopeNotes =
        parentId == null ? allNotes.filter((n) => !n.folderId) : allNotes.filter((n) => n.folderId === parentId);
      let notesHere = scopeNotes;
      if (tagFilter) notesHere = notesHere.filter((n) => n.tags.includes(tagFilter));
      notesHere = sortNotes(notesHere, sortMode);
      const counts = new Map<string, number>();
      for (const n of scopeNotes) for (const tag of n.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      const tags = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([tag]) => tag);
      return { foldersHere, notesHere, tags };
    },
    [childFolders, allNotes, tagFilter, sortMode],
  );

  // ── Actions ───────────────────────────────────────────────────────
  const backToGrid = React.useCallback(async () => {
    if (externalChange) {
      haptic("warning");
      toast({ title: t("qbank.notes.editor.saveFailedRetry"), variant: "destructive" });
      return;
    }
    if (activeNote?.kind === "drawing" && drawingEnabled && drawingSurfaceRef.current) {
      if (!(await drawingSurfaceRef.current.flush())) {
        haptic("warning");
        toast({
          title: t(drawingSaveState === "quota" ? "drawing.quotaSaveFailed"
            : drawingSaveState === "gone" ? "drawing.pluginGone" : "drawing.saveFailed"),
          variant: "destructive",
        });
        return;
      }
    }
    if (!(await flushSave())) {
      haptic("warning");
      toast({ title: t("qbank.notes.editor.saveFailedRetry"), variant: "destructive" });
      return;
    }
    setView("grid");
    setActiveNote(null);
    setConfirmDeleteNote(false);
  }, [flushSave, setActiveNote, externalChange, t, activeNote?.kind, drawingEnabled, drawingSaveState]);

  const pushFolder = React.useCallback((id: string) => {
    if (clickGuardedRef.current()) return;
    haptic("selection");
    setUnfiledOpen(false);
    setFolderPath((p) => (p[p.length - 1] === id ? p : [...p, id]));
    setSelectedIds([]); setSelectMode(false); setTagFilter(null); setConfirmBulkDelete(false); setCreatingFolder(false);
  }, []);

  const pushUnfiled = React.useCallback(() => {
    if (clickGuardedRef.current()) return;
    haptic("selection");
    setCreatingFolder(false);
    setUnfiledOpen(true);
    setSelectedIds([]); setSelectMode(false); setTagFilter(null); setConfirmBulkDelete(false); setCreatingFolder(false);
  }, []);

  const popFolder = React.useCallback(() => {
    if (folderPath.length === 0) return;
    haptic("selection");
    setSelectedIds([]); setSelectMode(false); setTagFilter(null); setConfirmBulkDelete(false); setCreatingFolder(false);
    setFolderPath((p) => p.slice(0, -1));
  }, [folderPath.length]);

  /** Pop the topmost layer — the unfiled bucket or the deepest folder. */
  const popLayer = React.useCallback(() => {
    if (unfiledOpen) {
      haptic("selection");
      setSelectedIds([]); setSelectMode(false); setTagFilter(null); setConfirmBulkDelete(false);
      setUnfiledOpen(false);
      return;
    }
    popFolder();
  }, [unfiledOpen, popFolder]);

  const openNote = React.useCallback(
    (note: NoteRecord) => {
      if (clickGuardedRef.current()) return;
      haptic("selection");
      setCreatedNoteId(null);
      setActiveNote(note);
      setConfirmDeleteNote(false);
      setView("editor");
    },
    [setActiveNote],
  );

  const handleCreate = React.useCallback(async () => {
    haptic("light");
    setSelectMode(false);
    setSelectedIds([]);
    setConfirmBulkDelete(false);
    const note = await notesStore.create({ title: "", body: "", tags: [], folderId: currentFolderId });
    setCreatedNoteId(note.id);
    setActiveNote(note);
    setConfirmDeleteNote(false);
    setView("editor");
  }, [currentFolderId, setActiveNote]);

  const handleCreateDrawing = React.useCallback(async () => {
    haptic("light");
    // Quota guidance before creating a page that can never save: the
    // index total is advisory, the server SUM is the authority.
    const total = await sceneIndexTotalBytes().catch(() => null);
    if (total !== null && quotaState(total) === "full") {
      haptic("warning");
      toast({ title: t("drawing.quotaFull"), variant: "destructive" });
      return;
    }
    if (total !== null && quotaState(total) === "near") {
      toast({ title: t("drawing.quotaNear") });
    }
    setSelectMode(false);
    setSelectedIds([]);
    setConfirmBulkDelete(false);
    const note = await notesStore.create({
      kind: "drawing", title: "", body: "", tags: [], folderId: currentFolderId,
    });
    setActiveNote(note);
    setConfirmDeleteNote(false);
    setView("editor");
    if (!readLocal("osler-drawing-hint-seen")) {
      writeLocal("osler-drawing-hint-seen", "1");
      toast({ title: t("drawing.firstHint") });
    }
  }, [currentFolderId, setActiveNote, t]);

  /** Best-effort scene cleanup after a drawing page delete. Failure
   *  never blocks the delete and is never silent (orphan chunks still
   *  count toward the 1 MiB quota until uninstall clears them). */
  const cleanupDrawingScenes = React.useCallback(async (ids: string[]) => {
    if (!ids.length) return;
    const results = await Promise.all(ids.map((id) => deleteDrawingScene(id).catch(() => ({ failedKeys: ["scene"] }))));
    if (results.some((r) => r.failedKeys.length > 0)) {
      toast({ title: t("drawing.cleanupFailed"), variant: "destructive" });
    }
  }, [t]);

  const handleDeleteNote = React.useCallback(
    async (id: string) => {
      haptic("warning");
      const target = allNotesRef.current.find((n) => n.id === id)
        ?? (activeNote?.id === id ? activeNote : null);
      // Cancel pending saves first: an in-flight autosave landing after
      // the tombstone would resurrect the page/scene.
      if (target?.kind === "drawing" && activeNote?.id === id) {
        await drawingSurfaceRef.current?.cancelPending();
      }
      await cancelPendingSave();
      await notesStore.delete(id);
      if (activeNote?.id === id) {
        setView("grid");
        setActiveNote(null);
        setConfirmDeleteNote(false);
      }
      if (target?.kind === "drawing") void cleanupDrawingScenes([id]);
    },
    [activeNote, setActiveNote, cancelPendingSave, cleanupDrawingScenes],
  );

  /** Two-step delete on the note grid (click again within 2.5s). */
  const requestDeleteNote = (id: string) => {
    if (confirmDeleteId === id) {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      setConfirmDeleteId(null);
      void handleDeleteNote(id);
      return;
    }
    haptic("light");
    setConfirmDeleteId(id);
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    confirmTimerRef.current = setTimeout(
      () => setConfirmDeleteId((cur) => (cur === id ? null : cur)),
      2500,
    );
  };

  const handleCreateFolder = React.useCallback(async () => {
    if (!newFolderName.trim()) {
      setCreatingFolder(false);
      return;
    }
    haptic("success");
    await noteFolders.create({ name: newFolderName.trim(), parentId: currentFolderId });
    setNewFolderName("");
    setCreatingFolder(false);
  }, [newFolderName, currentFolderId]);

  const commitRename = React.useCallback(
    async (id: string) => {
      const name = renameValue.trim();
      if (name) {
        haptic("success");
        const existing = folderById.get(id);
        if (existing) await noteFolders.save({ ...existing, name });
      }
      setRenamingId(null);
    },
    [renameValue, folderById],
  );

  const deleteFolder = React.useCallback(async (id: string) => {
    haptic("warning");
    // Children + member notes re-home to the deleted folder's parent —
    // nothing is ever lost (noteFolders.delete contract).
    await noteFolders.delete(id);
  }, []);

  // ── Selection helpers ─────────────────────────────────────────────
  const toggleSelect = React.useCallback((id: string) => {
    haptic("selection");
    // The bulk-delete confirm was armed for the selection as it stood;
    // changing the set disarms it (notes-panel parity) — otherwise one
    // click deletes notes that were never part of the confirmed count.
    setConfirmBulkDelete(false);
    setSelectedIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  }, []);

  /** File a batch of notes into a folder (null = unfile). */
  const fileNotes = React.useCallback(
    async (ids: string[], dest: string | null) => {
      const byId = new Map(allNotes.map((n) => [n.id, n]));
      const moved = ids
        .map((id) => byId.get(id))
        .filter((n): n is NoteRecord => !!n && (n.folderId ?? null) !== dest)
        .map((n) => ({ ...n, folderId: dest }));
      await notesStore.saveMany(moved);
    },
    [allNotes],
  );

  const moveSelected = React.useCallback(
    async (dest: string | null) => {
      await fileNotes(selectedIds, dest);
      haptic("success");
      setSelectedIds([]);
      setSelectMode(false);
      // Moving spends the selection the confirm was armed for; leaving
      // it armed would make the next selection's first delete click
      // delete without ever asking.
      setConfirmBulkDelete(false);
    },
    [selectedIds, fileNotes],
  );

  const deleteSelected = React.useCallback(async () => {
    haptic("warning");
    const drawingIds = allNotesRef.current
      .filter((n) => selectedIds.includes(n.id) && n.kind === "drawing")
      .map((n) => n.id);
    await notesStore.deleteMany(selectedIds);
    setSelectedIds([]);
    setConfirmBulkDelete(false);
    void cleanupDrawingScenes(drawingIds);
  }, [selectedIds, cleanupDrawingScenes]);

  const exportSelected = React.useCallback(() => {
    const picked = allNotes.filter((n) => selectedIds.includes(n.id));
    if (picked.length > 0) void exportNotesZip(picked, folders);
  }, [allNotes, selectedIds, folders]);

  // ── Drag-to-file engine (tracker-kanban parity) ───────────────────

  /** File a note/folder away on drop: "root" unfiles, a folder id files. */
  const resolveDrop = React.useCallback(
    async (kind: "note" | "folder", id: string, target: string | null) => {
      if (!target) return; // dropped nowhere (empty space) — no-op
      const t = tRef.current;
      const dest = target === "root" ? null : target;
      if (kind === "note") {
        // Read the store at call time — the window listeners must not go stale.
        const list = await notesStore.list();
        const n = list.find((x) => x.id === id);
        if (!n) return;
        if ((n.folderId ?? null) === dest) return; // already there
        haptic("success");
        await notesStore.save({ ...n, folderId: dest });
        return;
      }
      if (dest === id) return;
      if (dest !== null && descendantFolderIds(foldersRef.current, id).has(dest)) {
        haptic("error");
        toast({ title: t("notes.drag.invalidTarget") });
        return;
      }
      haptic("success");
      await noteFolders.move(id, dest);
    },
    // Reads stores at call time via refs — the engine stays valid across renders.
    [],
  );

  const tRef = React.useRef(t);
  tRef.current = t;
  const resolveDropRef = React.useRef(resolveDrop);
  resolveDropRef.current = resolveDrop;

  const hitTarget = (x: number, y: number): string | null => {
    const el = document.elementFromPoint(x, y);
    return el?.closest("[data-fold-target]")?.getAttribute("data-fold-target") ?? null;
  };
  const hitTargetRef = React.useRef(hitTarget);
  hitTargetRef.current = hitTarget;

  /** Materialize the ghost for an armed press at the pointer position. */
  const armDrag = (press: PressInfo, x: number, y: number) => {
    const item =
      press.kind === "note"
        ? allNotesRef.current.find((n) => n.id === press.id)
        : foldersRef.current.find((f) => f.id === press.id);
    if (!item) {
      endPressRef.current();
      return;
    }
    setDrag({
      kind: press.kind,
      item,
      grabX: press.grabX,
      grabY: press.grabY,
      grabW: press.grabW,
      x,
      y,
      overKey: hitTargetRef.current(x, y),
    });
  };

  const beginPress = React.useCallback((e: React.PointerEvent, kind: "note" | "folder", id: string) => {
    if (selectModeRef.current || e.button === 2) return;
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    const isTouch = e.pointerType === "touch";
    pressRef.current = {
      kind,
      id,
      startX: e.clientX,
      startY: e.clientY,
      grabX: e.clientX - rect.left,
      grabY: e.clientY - rect.top,
      grabW: rect.width,
      armed: false,
      pointerType: e.pointerType,
      holdTimer: null,
      lastX: e.clientX,
      lastY: e.clientY,
    };
    // Touch arms via press-and-hold (the Files-app semantic): a moving
    // finger is scroll/swipe-back, a held finger is "lift this card". The
    // hold timer arms with the last-known position; movement past the slop
    // cancels the whole press so the swipe/scroll takes over untouched.
    if (isTouch) {
      pressRef.current.holdTimer = setTimeout(() => {
        const press = pressRef.current;
        if (!press || press.armed) return;
        press.armed = true;
        press.holdTimer = null;
        document.documentElement.style.userSelect = "none";
        haptic("light");
        armDrag(press, pressRef.current?.lastX ?? press.startX, pressRef.current?.lastY ?? press.startY);
      }, DRAG_HOLD_MS);
    }
    window.addEventListener("pointermove", onPressMoveRef.current, { passive: false });
    window.addEventListener("pointerup", onPressUpRef.current);
    window.addEventListener("pointercancel", onPressCancelRef.current);
  }, []);

  const onPressMoveRef = React.useRef<(e: PointerEvent) => void>(() => {});
  onPressMoveRef.current = (e: PointerEvent) => {
    const press = pressRef.current;
    if (!press) return endPressRef.current();
    press.lastX = e.clientX;
    press.lastY = e.clientY;
    if (!press.armed) {
      if (press.pointerType === "touch") {
        // A moving touch finger is scroll/swipe-back, not a drag. Past the
        // slop, cancel the hold so the native gesture takes over untouched.
        if (Math.hypot(e.clientX - press.startX, e.clientY - press.startY) > DRAG_HOLD_SLOP_PX) {
          endPressRef.current();
        }
        return;
      }
      const dist = Math.hypot(e.clientX - press.startX, e.clientY - press.startY);
      if (dist < DRAG_ARM_PX) return;
      // Arm: the press becomes ghost-filing, not a click.
      press.armed = true;
      e.preventDefault();
      document.documentElement.style.userSelect = "none";
      haptic("light");
      armDrag(press, e.clientX, e.clientY);
      return;
    }
    e.preventDefault();
    setDrag((cur) =>
      cur && cur.kind === press.kind && cur.item.id === press.id
        ? { ...cur, x: e.clientX, y: e.clientY, overKey: hitTargetRef.current(e.clientX, e.clientY) }
        : cur,
    );
  };

  const onPressUpRef = React.useRef<(e: PointerEvent) => void>(() => {});
  onPressUpRef.current = (e: PointerEvent) => {
    const press = pressRef.current;
    endPressRef.current();
    if (!press || !press.armed) return; // plain click — the card's onClick took it
    lastDragEndedAt.current = Date.now();
    document.documentElement.style.userSelect = "";
    setDrag(null);
    void resolveDropRef.current(press.kind, press.id, hitTargetRef.current(e.clientX, e.clientY));
  };

  const onPressCancelRef = React.useRef<() => void>(() => {});
  onPressCancelRef.current = () => {
    const armed = pressRef.current?.armed ?? false;
    endPressRef.current();
    if (armed) {
      document.documentElement.style.userSelect = "";
      setDrag(null);
    }
  };

  const endPressRef = React.useRef<() => void>(() => {});
  endPressRef.current = () => {
    window.removeEventListener("pointermove", onPressMoveRef.current);
    window.removeEventListener("pointerup", onPressUpRef.current);
    window.removeEventListener("pointercancel", onPressCancelRef.current);
    if (pressRef.current?.holdTimer) clearTimeout(pressRef.current.holdTimer);
    pressRef.current = null;
  };
  React.useEffect(() => () => {
    endPressRef.current();
    document.documentElement.style.userSelect = "";
  }, []);

  const selectModeRef = React.useRef(selectMode);
  selectModeRef.current = selectMode;

  // ── Keyboard: Escape closes the editor / cancels inline states ────
  const viewRef = React.useRef(view);
  viewRef.current = view;
  const renamingIdRef = React.useRef(renamingId);
  renamingIdRef.current = renamingId;
  const creatingFolderRef = React.useRef(creatingFolder);
  creatingFolderRef.current = creatingFolder;
  const backToGridRef = React.useRef(backToGrid);
  backToGridRef.current = backToGrid;

  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.("[data-folder-input]")) return;
      if (viewRef.current === "editor") {
        if (el?.closest?.("[data-drawing-surface]")) return;
        e.preventDefault();
        backToGridRef.current();
        return;
      }
      if (renamingIdRef.current != null) {
        e.preventDefault();
        setRenamingId(null);
        return;
      }
      if (creatingFolderRef.current) {
        e.preventDefault();
        setCreatingFolder(false);
        setNewFolderName("");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // Drawing page deleted in another tab/device while open here: cancel
  // pending saves (autosave must not resurrect it) and leave the editor.
  const seenActiveRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (view !== "editor" || !activeNote || activeNote.kind !== "drawing") {
      seenActiveRef.current = null;
      return;
    }
    if (allNotes.some((n) => n.id === activeNote.id)) {
      seenActiveRef.current = activeNote.id;
      return;
    }
    if (seenActiveRef.current !== activeNote.id || !loaded) return;
    seenActiveRef.current = null;
    void (async () => {
      await drawingSurfaceRef.current?.cancelPending();
      await cancelPendingSave();
      setView("grid");
      setActiveNote(null);
      toast({ title: t("drawing.deletedElsewhere") });
    })();
  }, [view, activeNote, allNotes, loaded, cancelPendingSave, setActiveNote, t]);

  // ── Deep links (?note= / ?folder=) — honoured once data lands ─────
  React.useEffect(() => {
    if (!loaded || (!noteParam && !folderParam)) return;
    void (async () => {
      if (noteParam) {
        const n = await notesStore.get(noteParam);
        if (n) {
          setActiveNote(n);
          setView("editor");
        }
      }
      if (folderParam) {
        const chain = folderChain(folders, folderParam);
        if (chain.length > 0) setFolderPath(chain.map((f) => f.id));
      }
      // Strip the params from the URL like the exams handoff does.
      nextRouter.replace("/notes/", { scroll: false });
    })();
  }, [loaded, noteParam, folderParam]);

  // ── Hub → Learn swipe-back (root layer only; the stack owns deeper) ─
  const outerDismiss = useSwipeBackDismiss({
    onDismiss: () => onNavigateBack?.(),
    direction: "horizontal",
    rtl,
    disabled: folderPath.length > 0 || view === "editor",
  });

  if (!loaded) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner">
          <LoadingState size="lg" />
        </div>
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div className="osler-page">
        <div className="osler-page__inner">
          <EmptyState
            icon={NotebookPen}
            title={t("notes.page.loadFailed.title")}
            description={t("notes.page.loadFailed.body")}
            actions={
              <Button size="sm" onClick={() => { setLoaded(false); void refresh(); }}>
                <RefreshCw className="size-3.5 me-1" />
                {t("common.retry")}
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  /* ── Editor scene ───────────────────────────────────────────────── */

  if (view === "editor" && activeNote) {
    const drawingSaveFailed = drawingSaveState === "failed" || drawingSaveState === "quota" || drawingSaveState === "gone";
    const deleteButton = (
      <Button
        variant="ghost"
        size="icon"
        onClick={() => {
          if (confirmDeleteNote) {
            void handleDeleteNote(activeNote.id);
            return;
          }
          haptic("light");
          setConfirmDeleteNote(true);
          if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
          confirmTimerRef.current = setTimeout(() => setConfirmDeleteNote(false), 2500);
        }}
        title={t("qbank.notes.editor.delete")}
        aria-label={t("qbank.notes.editor.delete")}
        className={cn(
          "min-h-11 min-w-11",
          confirmDeleteNote ? "text-destructive hover:text-destructive" : "text-muted-foreground",
        )}
      >
        <Trash2 className="size-4" />
      </Button>
    );

    if (activeIsDrawing) {
      // Full-bleed drawing page (Eyad, 2026-12-30): the canvas takes
      // the whole page — no page padding, no max-width card, no frame
      // leaving empty space around it. Chrome is one compact bar on
      // phones (Excalidraw's toolbar owns the full top row there) and
      // two floating pills on wider screens, offset around
      // Excalidraw's own hamburger (top-start in LTR; it sits at the
      // bottom in RTL) and centered toolbar, so pen/finger draws
      // everywhere except the pills themselves.
      const pill = "pointer-events-auto relative flex min-h-11 items-center gap-1 rounded-full border border-border bg-popover/90 px-1.5 py-1 text-popover-foreground shadow-e2 backdrop-blur-md";
      return (
        <div className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-card">
          <div className="flex min-h-0 flex-1 flex-col sm:absolute sm:inset-0">
            {drawingEnabled ? (
              <ExcalidrawSurface
                key={activeNote.id}
                ref={drawingSurfaceRef}
                noteId={activeNote.id}
                title={activeNote.title}
                onSaveState={setDrawingSaveState}
                onRequestClose={() => void backToGrid()}
                onDeletedElsewhere={() => {
                  setView("grid");
                  setActiveNote(null);
                  toast({ title: t("drawing.deletedElsewhere") });
                }}
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
                <PenTool className="size-8 text-muted-foreground" aria-hidden />
                <p className="font-semibold">
                  {t(drawingGate === "admin-off" ? "drawing.locked.adminTitle"
                    : drawingGate === "disabled" ? "drawing.locked.disabledTitle"
                    : "drawing.locked.notInstalledTitle")}
                </p>
                <p className="max-w-md text-sm text-muted-foreground">
                  {t(drawingGate === "admin-off" ? "drawing.locked.adminBody"
                    : drawingGate === "disabled" ? "drawing.locked.disabledBody"
                    : "drawing.locked.notInstalledBody")}
                </p>
              </div>
            )}
          </div>
          {/* No translucent bg utility on this container: the global
              blur-off material override forces bg-card/* and
              bg-popover/* opaque with !important at every width
              (the class substring matches even under a max-sm:
              variant), which painted a solid band over
              Excalidraw's toolbar. The phone bar's material is a
              separate sm:hidden layer instead. */}
          <div className="pointer-events-none relative z-30 order-first flex h-11 shrink-0 items-center justify-between gap-2 px-2 sm:absolute sm:inset-x-0 sm:top-0 sm:h-auto sm:px-3 sm:pt-3 md:pt-[calc(0.75rem+var(--osler-top-inset,0px))] md:osler-titlebar-safe-x">
            <div aria-hidden className="absolute inset-0 border-b border-border bg-popover/90 backdrop-blur-md sm:hidden" />
            <div className={cn("pointer-events-auto relative flex min-w-0 items-center gap-1", !rtl && "sm:ms-13", "sm:min-h-11 sm:rounded-full sm:border sm:border-border sm:bg-popover/90 sm:px-1.5 sm:py-1 sm:text-popover-foreground sm:shadow-e2 sm:backdrop-blur-md")}>
              <Button
                variant="ghost"
                size="icon"
                onClick={backToGrid}
                title={t("qbank.notes.editor.done")}
                aria-label={t("qbank.notes.editor.done")}
                className="min-h-11 min-w-11 shrink-0"
              >
                <ArrowLeft className={cn("size-4", rtl && "rtl-flip-x")} />
              </Button>
              <input
                aria-label={t("drawing.titlePlaceholder")}
                value={activeNote.title}
                onChange={(e) => updateActive({ title: e.target.value })}
                onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); void backToGrid(); } }}
                placeholder={t("drawing.titlePlaceholder")}
                disabled={!drawingEnabled}
                className="w-32 min-w-0 bg-transparent pe-2 text-base font-semibold outline-none placeholder:text-muted-foreground/60 disabled:opacity-70 sm:w-20 sm:text-sm lg:w-44"
              />
            </div>
            <div className={cn("flex shrink-0 items-center gap-1", pill, "max-sm:pointer-events-auto max-sm:min-h-0 max-sm:rounded-none max-sm:border-0 max-sm:bg-transparent max-sm:p-0 max-sm:shadow-none max-sm:backdrop-blur-none")}>
              {drawingEnabled && (
                <span
                  className={cn(
                    "flex shrink-0 items-center gap-1.5 px-1 text-2xs text-muted-foreground",
                    drawingSaveState === "saving" && "text-warning",
                    drawingSaveFailed && "text-destructive",
                  )}
                  role="status"
                >
                  <span
                    className={cn("size-1.5 rounded-full", drawingSaveFailed ? "bg-destructive" : drawingSaveState === "saving" || drawingSaveState === "loading" ? "bg-warning animate-pulse" : "bg-success")}
                    aria-hidden
                  />
                  {drawingSaveFailed ? (
                    <button
                      type="button"
                      className="max-w-44 truncate underline underline-offset-2 sm:max-w-none"
                      title={t(drawingSaveState === "quota" ? "drawing.quotaSaveFailed" : drawingSaveState === "gone" ? "drawing.pluginGone" : "drawing.saveFailed")}
                      onClick={() => { haptic("light"); drawingSurfaceRef.current?.retry(); }}
                    >
                      {t(drawingSaveState === "quota" ? "drawing.quotaSaveFailed" : drawingSaveState === "gone" ? "drawing.pluginGone" : "drawing.saveFailed")}
                    </button>
                  ) : (
                    <span className="max-lg:sr-only">
                      {drawingSaveState === "saving" || drawingSaveState === "loading"
                        ? t("qbank.notes.editor.saving") : t("qbank.notes.editor.saved")}
                    </span>
                  )}
                </span>
              )}
              {drawingEnabled && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      title={t("qbank.notes.export")}
                      aria-label={t("qbank.notes.export")}
                      onClick={() => haptic("light")}
                      className="min-h-11 min-w-11"
                    >
                      <Download className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => void drawingSurfaceRef.current?.exportScene("file")}>
                      {t("drawing.exportFile")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void drawingSurfaceRef.current?.exportScene("png")}>
                      {t("drawing.exportPng")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void drawingSurfaceRef.current?.exportScene("svg")}>
                      {t("drawing.exportSvg")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {deleteButton}
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="flex-1 min-h-0 flex flex-col w-full p-0 sm:p-4 lg:p-6 md:pt-[calc(1rem+var(--osler-top-inset,0px))] lg:pt-[calc(1.5rem+var(--osler-top-inset,0px))]">
        <div className="flex-1 min-h-0 flex flex-col w-full max-w-6xl sm:mx-auto rounded-none sm:rounded-xl border border-border sm:shadow-e1 overflow-hidden bg-card">
          <div className="h-12 flex items-center px-3 sm:px-4 gap-2 shrink-0 border-b border-border bg-card/60 backdrop-blur-md">
            <Button variant="ghost" size="sm" onClick={backToGrid}>
              <ArrowLeft className={cn("size-4", rtl && "rtl-flip-x")} />
              {t("qbank.notes.editor.done")}
            </Button>
            <span
              className={cn(
                "flex items-center gap-1.5 text-2xs text-muted-foreground",
                saving && "text-warning",
                saveFailed && "text-destructive",
              )}
            >
              <span
                className={cn("size-1.5 rounded-full", saveFailed ? "bg-destructive" : saving ? "bg-warning animate-pulse" : "bg-success")}
                aria-hidden
              />
              {saveFailed ? (
                <button type="button" className="underline underline-offset-2" onClick={() => { haptic("light"); retrySave(); }}>
                  {t("qbank.notes.editor.saveFailedRetry")}
                </button>
              ) : saving ? t("qbank.notes.editor.saving") : t("qbank.notes.editor.saved")}
            </span>
            <div className="ms-auto flex items-center gap-1">
              <CalculatorNotesButton iconOnly />
              <Button
                variant="ghost"
                size="icon"
                onClick={() => {
                  haptic("light");
                  downloadNoteMarkdown(activeNote);
                }}
                title={t("qbank.notes.export")}
                aria-label={t("qbank.notes.export")}
              >
                <Download className="size-4" />
              </Button>
              {deleteButton}
            </div>
          </div>
          <EditorView
            note={activeNote}
            conflict={
              externalChange
                ? { onLoadNewer: loadExternalChange, onKeepMine: () => void keepMineAsCopy() }
                : undefined
            }
            onUpdate={(patch) => updateActive(patch)}
            onAddTag={() => {
              const tag = tagInput.trim();
              if (!activeNote || !tag || activeNote.tags.includes(tag)) {
                setTagInput("");
                return;
              }
              updateActive({ tags: [...activeNote.tags, tag] });
              setTagInput("");
            }}
            onRemoveTag={(tag) => {
              if (!activeNote) return;
              updateActive({ tags: activeNote.tags.filter((x) => x !== tag) });
            }}
            tagInput={tagInput}
            onTagInputChange={setTagInput}
            folders={folders}
            wide
            autoFocusTitle={createdNoteId !== null && createdNoteId === activeNote.id}
          />
        </div>
      </div>
    );
  }

  /* ── Page layers ────────────────────────────────────────────────── */

  /**
   * New-note button. Only when the drawing plugin is enabled does it
   * become a split button (primary stays text note; the chevron offers
   * Note / Drawing) — no third toolbar button, and no trace at all
   * when the plugin is absent.
   */
  const CreateNoteButton = ({ variant, label }: { variant?: "outline"; label?: string }) => {
    const text = label ?? t("qbank.notes.newNote");
    if (!drawingEnabled) {
      return (
        <Button size="sm" variant={variant} onClick={() => void handleCreate()}>
          <Plus className="size-3.5" />
          {text}
        </Button>
      );
    }
    return (
      <div className="flex items-center">
        <Button size="sm" variant={variant} className="rounded-e-none" onClick={() => void handleCreate()}>
          <Plus className="size-3.5" />
          {text}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="sm"
              variant={variant}
              className="rounded-s-none border-s border-s-background/30 px-1.5"
              aria-label={t("drawing.splitLabel")}
              title={t("drawing.splitLabel")}
              onClick={() => haptic("light")}
            >
              <ChevronDown className="size-3.5" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => void handleCreate()}>
              <NotepadText className="size-3.5 me-2" aria-hidden />
              {t("drawing.menuNote")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void handleCreateDrawing()}>
              <PenTool className="size-3.5 me-2" aria-hidden />
              {t("drawing.menuDrawing")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  };

  /** Toolbar shared by the root hub, folder pages and the unfiled bucket. */
  const Toolbar = ({
    folderId: pageFolderId,
    notes: notesHere,
    tags,
    scope,
  }: {
    folderId: string | null;
    notes: NoteRecord[];
    tags: string[];
    /** The unfiled bucket page can't host folders — its toolbar hides them. */
    scope: "root" | "folder" | "unfiled";
  }) => (
    <div className="flex flex-wrap items-center gap-2">
      {/* The root header carries the Create CTAs; the toolbar holds them on
          subpages, which have no page header. */}
      {scope !== "root" && (
        <>
          <CreateNoteButton />
          {scope !== "unfiled" && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                haptic("light");
                setCreatingFolder(true);
              }}
            >
              <FolderPlus className="size-3.5" />
              {pageFolderId == null ? undefined : t("qbank.notes.folders.new")}
            </Button>
          )}
        </>
      )}
      <CalculatorNotesButton />
      {notesHere.length > 0 && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            haptic("light");
            void exportNotesZip(notesHere, folders);
          }}
          title={t("qbank.notes.exportAll")}
        >
          <Download className="size-3.5" />
          {t("qbank.notes.exportShort")}
        </Button>
      )}
      <Button
        size="sm"
        variant="outline"
        disabled={notesHere.length === 0 && !selectMode}
        aria-pressed={selectMode}
        onClick={() => {
          haptic("selection");
          setSelectMode((v) => !v);
          setSelectedIds([]);
          setConfirmBulkDelete(false);
        }}
        className={selectMode ? "border-primary/40 bg-primary/5" : undefined}
        title={t("qbank.notes.select")}
      >
        <CheckSquare className="size-3.5" />
        {t("qbank.notes.select")}
      </Button>
      <Select value={sortMode} onValueChange={(v) => setSortMode(v as SortMode)} disabled={notesHere.length === 0}>
        <SelectTrigger className="h-8 w-36 shrink-0 text-xs" aria-label={t("qbank.notes.sort.label")}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="recent">{t("qbank.notes.sort.recent")}</SelectItem>
          <SelectItem value="oldest">{t("qbank.notes.sort.oldest")}</SelectItem>
          <SelectItem value="title">{t("qbank.notes.sort.title")}</SelectItem>
        </SelectContent>
      </Select>
      {(tags.length > 0 || tagFilter) && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Tag className="size-3 text-muted-foreground" />
          {(tagFilter && !tags.includes(tagFilter) ? [tagFilter, ...tags] : tags).map((tag) => (
            <button
              key={tag}
              type="button"
              aria-pressed={tagFilter === tag}
              onClick={() => {
                haptic("selection");
                setTagFilter((cur) => (cur === tag ? null : tag)); setSelectedIds([]); setConfirmBulkDelete(false);
              }}
              className={cn(
                "min-h-8 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                tagFilter === tag
                  ? "bg-primary/10 border-primary/40 text-primary-bright"
                  : "bg-muted/60 border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {tag}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  /** Inline folder-name input used for create (root + subfolder alike). */
  const FolderCreateRow = () => (
    <div className="flex items-center gap-2 my-3" data-folder-input>
      <input aria-label={t("qbank.notes.folders.newPlaceholder")}
        autoFocus
        value={newFolderName}
        onChange={(e) => setNewFolderName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void handleCreateFolder();
          if (e.key === "Escape") {
            e.stopPropagation();
            setCreatingFolder(false);
            setNewFolderName("");
          }
        }}
        placeholder={t("qbank.notes.folders.newPlaceholder")}
        className="flex-1 max-w-sm h-9 rounded-xl border border-border bg-card px-3 text-sm outline-none focus:ring-2 focus:ring-primary/20"
      />
      <Button size="sm" onClick={() => void handleCreateFolder()}>
        {t("common.confirm")}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setCreatingFolder(false);
          setNewFolderName("");
        }}
      >
        {t("common.cancel")}
      </Button>
    </div>
  );

  /** Selection bar (mode-dependent). */
  const SelectionStrip = (notesHere: NoteRecord[]) => (
    <div className="mt-3">
      <SelectionBar
        selectedCount={selectedIds.length}
        totalVisible={notesHere.length}
        folders={folders}
        confirmBulkDelete={confirmBulkDelete}
        onSelectAllVisible={() => { setConfirmBulkDelete(false); setSelectedIds(notesHere.map((n) => n.id)); }}
        onClearSelection={() => {
          setSelectMode(false);
          setSelectedIds([]);
          setConfirmBulkDelete(false);
        }}
        onRequestBulkDelete={() => {
          if (confirmBulkDelete) void deleteSelected();
          else setConfirmBulkDelete(true);
        }}
        onMoveSelected={(dest) => void moveSelected(dest)}
        onExportSelected={exportSelected}
      />
    </div>
  );

  /** Folder grid + note grid + section headings; empty states by caller. */
  const Grids = (pageFolderId: string | null, notesHere: NoteRecord[], foldersHere: NoteFolderRecord[]) => (
    <>
      {foldersHere.length > 0 && (
        <>
          <SectionHeading className="mt-6">
            {pageFolderId == null ? t("notes.page.section.folders") : t("notes.page.subfolders")}
          </SectionHeading>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 mt-1">
            {foldersHere.map((f, idx) => (
              <FolderCard
                key={f.id}
                folder={f}
                count={folderNoteCounts.get(f.id) ?? 0}
                subCount={foldersHere.reduce((n, x) => n + (x.parentId === f.id ? 1 : 0), 0)}
                idx={idx}
                renaming={renamingId === f.id}
                renameValue={renameValue}
                onRenameValueChange={setRenameValue}
                onRenameCommit={() => void commitRename(f.id)}
                onRenameCancel={() => setRenamingId(null)}
                confirmDelete={confirmDeleteFolderId === f.id}
                onDelete={() => setConfirmDeleteFolderId(f.id)}
                onCancelDelete={() => setConfirmDeleteFolderId(null)}
                onConfirmDelete={() => {
                  setConfirmDeleteFolderId(null);
                  void deleteFolder(f.id);
                }}
                onStartRename={() => {
                  haptic("light");
                  setRenamingId(f.id);
                  setRenameValue(f.name);
                }}
                dragOver={drag?.overKey === f.id}
                draggable={!selectMode}
                onDragPointerDown={(e) => beginPress(e, "folder", f.id)}
                onOpen={() => pushFolder(f.id)}
              />
            ))}
          </div>
        </>
      )}
      {notesHere.length > 0 && (
        <>
          <SectionHeading className="mt-6">{t("notes.page.section.notes")}</SectionHeading>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 mt-1">
            {notesHere.map((n, idx) => (
              <div
                key={n.id}
                className="osler-fade-in"
                style={{ animationDelay: `${Math.min(idx, 10) * 0.04}s` }}
              >
                <NoteCard
                  note={n}
                  onOpen={() => openNote(n)}
                  onRequestDelete={() => requestDeleteNote(n.id)}
                  confirming={confirmDeleteId === n.id}
                  folderName={pageFolderId == null && n.folderId ? folderById.get(n.folderId)?.name : undefined}
                  selectMode={selectMode}
                  selected={selectedIds.includes(n.id)}
                  onToggleSelect={() => toggleSelect(n.id)}
                  onDragPointerDown={(e) => beginPress(e, "note", n.id)}
                  dragGhosting={drag?.kind === "note" && drag.item.id === n.id}
                  drawingLocked={n.kind === "drawing" && !drawingEnabled}
                />
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );

  /** The ROOT hub layer (PageHeader + toolbar + folder grid + unfiled bucket). */
  const RootPage = () => {
    const { foldersHere, notesHere, tags } = pageContent(null);
    return (
      <div className="osler-page">
        <div className="osler-page__inner">
          <PageHeader
            inline
            inlineIcon={NotebookPen}
            title={t("qbank.notes.title")}
            subtitle={t("notes.page.subtitle")}
            stackActions
            actions={
              <div className="flex items-center gap-2">
                <CreateNoteButton />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    haptic("light");
                    setCreatingFolder(true);
                  }}
                >
                  <FolderPlus className="size-3.5" />
                  {t("qbank.notes.folders.new")}
                </Button>
              </div>
            }
          />
          <div className="mt-5 flex flex-col gap-3">
            {Toolbar({ folderId: null, notes: notesHere, tags, scope: "root" })}
            {/* Experimental: what the student marked while reading. Renders
                nothing unless the experiment is on for this device. */}
            <AnnotationsFromReading />
            {creatingFolder && <FolderCreateRow />}
            {selectMode && SelectionStrip(notesHere)}
          </div>
          {/* File explorer: the root lists FOLDERS only — loose notes live in
              the unfiled bucket below, and everything else lives inside a
              folder page. */}
          {Grids(null, [], foldersHere)}
          {notesHere.length > 0 && (
            <>
              <SectionHeading className="mt-6">{t("notes.page.section.unfiled")}</SectionHeading>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 mt-1">
                <UnfiledBucketCard
                  count={notesHere.length}
                  dragOver={drag?.overKey === "root"}
                  onOpen={pushUnfiled}
                />
              </div>
            </>
          )}

          {notesHere.length === 0 && foldersHere.length === 0 && (
            <div className="mt-6">
              <EmptyState
                icon={NotebookPen}
                title={t("qbank.notes.empty.title")}
                description={t("qbank.notes.empty.body")}
                actions={
                  <CreateNoteButton label={t("qbank.notes.empty.createFirst")} />
                }
              />
            </div>
          )}
          <p className="mt-10 text-xs text-muted-foreground/60 hidden sm:block text-center">
            {t("notes.page.dragTip")}
          </p>
        </div>
      </div>
    );
  };

  /** One folder layer (flashcard folder-page pattern). */
  const FolderPage = (pageFolderId: string, depth: number) => {
    const { foldersHere, notesHere, tags } = pageContent(pageFolderId);
    const folder = folderById.get(pageFolderId);
    // Leaf-first chain: [self, parent, grandparent, …].
    const chain = folderChain(folders, pageFolderId);
    return (
      <div key={pageFolderId} className="osler-page__inner w-full">
        <div>
          <button
            onClick={() => popFolder()}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors mb-3"
          >
            <ArrowLeft className={cn("size-3.5", rtl && "rtl-flip-x")} />
            {depth > 0 ? (chain[1]?.name ?? t("qbank.notes.folders.all")) : t("qbank.notes.folders.all")}
          </button>
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <Folder className="size-3.5" />
            <span>{t("qbank.notes.title")}</span>
          </div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight mb-3">{folder?.name}</h1>
          {/* Breadcrumbs double as drag targets — an ancestor chip files a
              dragged card into that ancestor; the root chip unfiles. */}
          <div className="flex items-center gap-1.5 flex-wrap mb-4">
            {[...chain].reverse().map((f, i) => (
              <React.Fragment key={f.id}>
                {i > 0 && <ChevronRight className="size-3 text-muted-foreground/40 rtl-flip-x" />}
                <FoldChip
                  label={f.name}
                  targetKey={f.id}
                  active={drag?.overKey === f.id}
                  rootish={i === 0}
                />
              </React.Fragment>
            ))}
          </div>
          {Toolbar({ folderId: pageFolderId, notes: notesHere, tags, scope: "folder" })}
          {creatingFolder && <FolderCreateRow />}
          {selectMode && SelectionStrip(notesHere)}
          {Grids(pageFolderId, notesHere, foldersHere)}
          {notesHere.length === 0 && foldersHere.length === 0 && (
            <div className="mt-6">
              <EmptyState
                icon={NotebookPen}
                title={t("notes.page.emptyFolder.title")}
                description={t("notes.page.emptyFolder.body")}
                actions={
                  <CreateNoteButton variant="outline" />
                }
              />
            </div>
          )}
        </div>
      </div>
    );
  };

  /** The Unfiled bucket layer: loose notes only, opened from the root. */
  const UnfiledPage = () => {
    const { notesHere, tags } = pageContent(null);
    return (
      <div className="osler-page__inner w-full">
        <div>
          <button
            onClick={() => setUnfiledOpen(false)}
            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors mb-3"
          >
            <ArrowLeft className={cn("size-3.5", rtl && "rtl-flip-x")} />
            {t("qbank.notes.folders.all")}
          </button>
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <NotepadText className="size-3.5" />
            <span>{t("qbank.notes.title")}</span>
          </div>
          <h1 className="text-2xl md:text-3xl font-bold tracking-tight mb-3">
            {t("qbank.notes.folders.unfiled")}
          </h1>
          {Toolbar({ folderId: null, notes: notesHere, tags, scope: "unfiled" })}
          {selectMode && SelectionStrip(notesHere)}
          {Grids(null, notesHere, [])}
          {notesHere.length === 0 && (
            <div className="mt-6">
              <EmptyState
                icon={NotebookPen}
                title={t("notes.page.emptyFolder.title")}
                description={t("notes.page.emptyFolder.body")}
                actions={
                  <CreateNoteButton variant="outline" />
                }
              />
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <Motion.div className="flex-1 min-h-0 flex flex-col w-full" {...outerDismiss}>
      <NavigationStack
        className="flex-1 min-h-0"
        subpageClassName="osler-page"
        rtl={rtl}
        home={RootPage()}
        subpage={[...folderPath.map((id, i) => FolderPage(id, i)), unfiledOpen ? UnfiledPage() : null]}
        onBack={popLayer}
      />
      <DragGhost drag={drag} folders={folders} noteCounts={folderNoteCounts} />
    </Motion.div>
  );
}

/* ── Small shared pieces ───────────────────────────────────────────── */

/** The root page's loose-notes bucket — a pseudo-folder card matching the
 *  folder-card anatomy so it reads as part of the same explorer grid.
 *  Doubles as a drop target (dropping here unfiles). */
function UnfiledBucketCard({
  count,
  dragOver,
  onOpen,
}: {
  count: number;
  dragOver: boolean;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      data-fold-target="root"
      onClick={onOpen}
      className={cn(
        "group flex flex-col gap-3 rounded-xl border bg-card p-5 text-start cursor-pointer select-none transition-[color,background-color,border-color,box-shadow,transform] hover:border-primary/40 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        dragOver && "border-primary bg-primary/5 ring-2 ring-primary/40",
      )}
    >
      <div className="flex items-center gap-3.5 min-w-0">
        <span
          className={cn(
            "size-12 rounded-xl bg-muted text-muted-foreground flex items-center justify-center shrink-0 transition-[color,background-color,border-color,box-shadow,transform]",
            dragOver ? "text-primary scale-110" : "group-hover:text-primary group-hover:scale-105",
          )}
        >
          <NotepadText className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-sm truncate text-foreground leading-snug">
            {t("qbank.notes.folders.unfiled")}
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            {t(count === 1 ? "notes.page.unfiledCountOne" : "notes.page.unfiledCount", { n: count })}
          </p>
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 pt-3 border-t border-border">
        <span className="text-xs text-muted-foreground/60 transition-colors group-hover:text-primary">
          {t("notes.page.openBucket")}
        </span>
        <ChevronRight className="size-4 text-muted-foreground/40 transition-[color,background-color,border-color,box-shadow,transform] group-hover:text-primary group-hover:translate-x-0.5 rtl-flip-x rtl:group-hover:-translate-x-0.5 shrink-0" />
      </div>
    </button>
  );
}

/** Chip used as breadcrumb AND drop target on folder pages. */
function FoldChip({
  label,
  targetKey,
  active,
  rootish,
}: {
  label: string;
  /** Drop-target id: a folder id or "root". */
  targetKey: string;
  active: boolean;
  /** The root chip always reads "All notes" (its label doubles as unfile). */
  rootish?: boolean;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      data-fold-target={targetKey}
      title={targetKey === "root" ? t("notes.page.moveToRoot") : label}
      className={cn(
        "max-w-44 truncate px-2 py-0.5 rounded-full text-2xs border shrink-0 transition-colors",
        active
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border text-muted-foreground hover:text-foreground hover:border-primary/40 hover:bg-primary/5",
      )}
    >
      {rootish ? t("qbank.notes.folders.all") : label}
    </button>
  );
}

/* ── Folder card (page-side; drag target + inline rename + menu) ───── */

function FolderCard({
  folder,
  count,
  subCount,
  idx,
  renaming,
  renameValue,
  onRenameValueChange,
  onRenameCommit,
  onRenameCancel,
  confirmDelete,
  onDelete,
  onCancelDelete,
  onConfirmDelete,
  onStartRename,
  dragOver,
  draggable,
  onDragPointerDown,
  onOpen,
}: {
  folder: NoteFolderRecord;
  /** Recursive note count across the folder's subtree. */
  count: number;
  /** Direct subfolders, folded into the meta line like the other hubs. */
  subCount: number;
  /** Grid position, driving the staggered entrance delay. */
  idx: number;
  renaming: boolean;
  renameValue: string;
  onRenameValueChange: (s: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  confirmDelete: boolean;
  onDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  onStartRename: () => void;
  dragOver: boolean;
  draggable: boolean;
  onDragPointerDown?: (e: React.PointerEvent) => void;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const gateRef = useDragPressGate(draggable ? onDragPointerDown : undefined);

  if (renaming) {
    return (
      <div className="rounded-xl border border-border bg-card p-4" data-folder-input>
        <input aria-label={t("qbank.notes.folders.newPlaceholder")}
          autoFocus
          value={renameValue}
          onChange={(e) => onRenameValueChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onRenameCommit();
            if (e.key === "Escape") {
              e.stopPropagation();
              onRenameCancel();
            }
          }}
          onBlur={onRenameCommit}
          placeholder={t("qbank.notes.folders.newPlaceholder")}
          className="w-full text-sm font-semibold bg-transparent outline-none"
        />
      </div>
    );
  }

  return (
    <div
      ref={gateRef}
      data-fold-target={draggable ? folder.id : undefined}
      style={{ animationDelay: `${Math.min(idx, 10) * 0.04}s` }}
      className={cn(
        "osler-fade-in group flex flex-col gap-3 rounded-xl border bg-card p-5 cursor-pointer select-none transition-[color,background-color,border-color,box-shadow,transform] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        confirmDelete ? "border-destructive/40" : "border-border",
        dragOver
          ? "border-primary bg-primary/5 ring-2 ring-primary/40"
          : "hover:border-primary/40 hover:shadow-e2",
      )}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      aria-label={folder.name}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.repeat) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="flex items-center gap-3.5 min-w-0">
        <span
          className={cn(
            "size-12 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0 transition-transform duration-200",
            dragOver ? "scale-110" : "group-hover:scale-105",
          )}
        >
          <Folder className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-sm truncate text-foreground leading-snug">{folder.name}</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            {count === 1 ? t("notes.page.meta.notesOne") : t("notes.page.meta.notes", { n: count })}
            {subCount > 0 && (
              <>{" · "}{t(subCount === 1 ? "notes.page.meta.foldersOne" : "notes.page.meta.folders", { n: subCount })}</>
            )}
          </p>
        </div>
        {!confirmDelete && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
              <button
                aria-label={t("notes.page.folderMenu")}
                className="osler-hover-reveal--tap size-8 rounded-md flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100 focus-visible:bg-muted"
              >
                <MoreHorizontal className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={onStartRename}>
                <Pencil className="size-3.5" />
                {t("qbank.notes.folders.rename")}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={onDelete}
                className="text-destructive focus:text-destructive"
              >
                <Trash2 className="size-3.5" />
                {t("qbank.notes.folders.delete")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {confirmDelete ? (
        <div
          className="flex items-center gap-1 pt-3 border-t border-border"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="text-2xs text-destructive truncate flex-1">
            {t("qbank.notes.folders.confirmDelete", { name: folder.name })}
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-8 px-3 text-xs"
            onClick={onConfirmDelete}
          >
            {t("qbank.notes.folders.confirmYes")}
          </Button>
          <Button size="sm" variant="ghost" className="h-8 px-3 text-xs" onClick={onCancelDelete}>
            {t("qbank.notes.folders.keep")}
          </Button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3 pt-3 border-t border-border">
          <span className="text-xs text-muted-foreground/60 transition-colors group-hover:text-primary">
            {t("notes.page.openFolder")}
          </span>
          <ChevronRight className="size-4 text-muted-foreground/40 transition-[color,background-color,border-color,box-shadow,transform] group-hover:text-primary group-hover:translate-x-0.5 rtl-flip-x rtl:group-hover:-translate-x-0.5 shrink-0" />
        </div>
      )}
    </div>
  );
}

/* ── Ghost (drag payload) ──────────────────────────────────────────── */

function DragGhost({
  drag,
  folders,
  noteCounts,
}: {
  drag: DragInfo | null;
  folders: NoteFolderRecord[];
  noteCounts: Map<string, number>;
}) {
  const { t } = useI18n();
  if (!drag) return null;
  return (
    <div
      className="fixed z-[70] pointer-events-none select-none"
      style={{ top: drag.y - drag.grabY, left: drag.x - drag.grabX, width: Math.max(drag.grabW, 200) }}
    >
      <div className="rotate-[1.5deg] shadow-e3">
        {drag.kind === "note" ? (
          <NoteCard
            note={drag.item as NoteRecord}
            onOpen={() => {}}
            onRequestDelete={() => {}}
            confirming={false}
            dragGhosting
          />
        ) : (
          (() => {
            const f = drag.item as NoteFolderRecord;
            const memberNotes = noteCounts.get(f.id) ?? 0;
            // A dragged folder travelling with notes shows its cumulative
            // payload; a childless folder just shows the plain folder look.
            const nested =
              folders.filter((x) => x.parentId === f.id).length +
              memberNotes;
            return (
              <div className="rounded-xl border border-border bg-card p-4 flex items-center gap-3">
                <span className="size-10 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                  <Folder className="size-5" />
                </span>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold truncate"><bdi>{f.name}</bdi></h3>
                  <p className="text-xs text-muted-foreground">
                    {t("qbank.notes.count", { n: nested })}
                  </p>
                </div>
              </div>
            );
          })()
        )}
      </div>
    </div>
  );
}


