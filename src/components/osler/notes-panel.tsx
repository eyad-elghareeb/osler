"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { springSoft } from "@/lib/osler/motion";
import {
  Plus,
  Trash2,
  NotebookPen,
  Notebook,
  Tag,
  X,
  Clock,
  Check,
  CheckCheck,
  CheckSquare,
  Square,
  Download,
  Folder,
  FolderPlus,
  ChevronRight,
  MoreHorizontal,
  Pencil,
  ExternalLink,
  Maximize2,
  Minimize2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import { usePlatform } from "@/hooks/use-platform";
import {
  useResizableSidebar,
  SidebarResizeHandle,
} from "@/hooks/use-resizable-sidebar";
import { useSwipeBackDismiss } from "@/hooks/use-swipe-back-dismiss";
import { notes as notesStore, noteFolders, type NoteRecord, type NoteFolderRecord } from "@/lib/osler/storage";
import { isTextInput } from "@/lib/osler/shortcuts";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "./i18n-provider";
import { MilkdownEditor } from "./milkdown-editor";
import { downloadBlob } from "@/lib/osler/download";

/* ── Time-ago formatter ─────────────────────────────────────────────── */
function timeAgo(ts: number, t: (k: any, p?: any) => string): string {
  const diff = Date.now() - ts;
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return t("qbank.notes.time.now");
  const min = Math.floor(sec / 60);
  if (min < 60) return t("qbank.notes.time.minAgo", { n: min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t("qbank.notes.time.hourAgo", { n: hr });
  const day = Math.floor(hr / 24);
  if (day < 7) return t("qbank.notes.time.dayAgo", { n: day });
  return new Date(ts).toLocaleDateString();
}

/* ── Sort modes for the notes list ──────────────────────────── */
type SortMode = "recent" | "oldest" | "title";

/* ── Markdown export ────────────────────────────────────────── */

/** Slugify a note title into a safe `.md` filename (falls back to a date). */
function noteFileName(note: NoteRecord): string {
  const base = (note.title || "")
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "")
    .replace(/\s+/g, "-")
    .slice(0, 80)
    .replace(/^-+|-+$/g, "");
  return `${base || `note-${new Date(note.updatedAt).toISOString().slice(0, 10)}`}.md`;
}

/** Serialize a note to a portable markdown file (title heading + body). */
function noteToMarkdown(note: NoteRecord): string {
  const title = note.title.trim();
  const body = note.body ?? "";
  return title ? `# ${title}\n\n${body}` : body;
}

/** Download a note as a `.md` file (used by the editor + list card buttons). */
function downloadNoteMarkdown(note: NoteRecord): void {
  const blob = new Blob([noteToMarkdown(note)], { type: "text/markdown;charset=utf-8" });
  downloadBlob(blob, noteFileName(note));
}

/* ── Folder helpers ───────────────────────────────────────────── */

/** Breadcrumb chain for a folder (root-first). Unknown ids stop the walk. */
function folderChain(folders: NoteFolderRecord[], id: string | null): NoteFolderRecord[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const chain: NoteFolderRecord[] = [];
  let cur = id == null ? null : byId.get(id) ?? null;
  while (cur) {
    chain.unshift(cur);
    cur = cur.parentId == null ? null : byId.get(cur.parentId) ?? null;
  }
  return chain;
}

/** Display path for a folder ("Parent / Child"). */
function folderPathLabel(folders: NoteFolderRecord[], id: string | null): string {
  if (id == null) return "";
  return folderChain(folders, id).map((f) => f.name).join(" / ");
}

/** All descendant folder ids of `id` (excluding `id` itself). */
function descendantFolderIds(folders: NoteFolderRecord[], id: string): Set<string> {
  const kids = new Map<string, string[]>();
  for (const f of folders) {
    if (f.parentId == null) continue;
    const arr = kids.get(f.parentId) ?? [];
    arr.push(f.id);
    kids.set(f.parentId, arr);
  }
  const out = new Set<string>();
  const stack = [...(kids.get(id) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    if (out.has(cur)) continue;
    out.add(cur);
    stack.push(...(kids.get(cur) ?? []));
  }
  return out;
}

/** Sanitize one zip path segment (folder or file base name). */
function zipSegment(name: string, fallback: string): string {
  const base = name.trim().replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, "-").slice(0, 80).replace(/^-+|-+$/g, "");
  return base || fallback;
}

/** Export notes as a `.zip` of markdown files, mirroring the folder tree
 *  (jszip lazy-loads so non-exporters never pay for it). */
async function exportNotesZip(notes: NoteRecord[], folders: NoteFolderRecord[]): Promise<void> {
  const mod = await import("jszip");
  const JSZip = (mod as { default?: unknown }).default ?? mod;
  const zip = new (JSZip as any)();
  const usedPaths = new Set<string>();
  for (const note of notes) {
    const dir = note.folderId ? folderChain(folders, note.folderId).map((f) => zipSegment(f.name, "folder")).join("/") : "";
    let base = noteFileName(note).replace(/\.md$/, "");
    base = zipSegment(base, `note-${note.id.slice(0, 8)}`);
    let rel = dir ? `${dir}/${base}.md` : `${base}.md`;
    let n = 1;
    while (usedPaths.has(rel)) {
      n += 1;
      rel = dir ? `${dir}/${base}-${n}.md` : `${base}-${n}.md`;
    }
    usedPaths.add(rel);
    zip.file(rel, noteToMarkdown(note));
  }
  const blob = await zip.generateAsync({ type: "blob" });
  downloadBlob(blob, `osler-notes-${new Date().toISOString().slice(0, 10)}.zip`);
}

/* ── Main panel component ───────────────────────────────────────────── */

/** What a parent may pre-seed into a note it asks the panel to create.
 *  Deliberately narrow: the panel still owns id, timestamps, folder and pack
 *  linkage, so a caller can fill in content but never detach the note from the
 *  folder the user is currently browsing. */
export interface NotePrefill {
  title?: string;
  body?: string;
  tags?: string[];
  engine?: NoteRecord["engine"];
  itemId?: string;
}

interface NotesPanelProps {
  /** When provided, the panel filters to notes for this pack. When undefined, all notes are shown. */
  packUid?: string;
  packTitle?: string;
  /** Optional question index for new notes (auto-set on the new note) */
  currentQuestionIdx?: number;
  /** "sidebar" (right side, fullscreen on mobile) | "embedded" (inline, used by Profile) */
  variant?: "sidebar" | "embedded";
  open?: boolean;
  onClose?: () => void;
  /** Optional callback fired when a note is opened in a separate view */
  onOpenNote?: (noteId: string) => void;
  /** Optional callback fired when user clicks "open in profile" */
  onOpenInProfile?: () => void;
  /** Optional callback fired when user clicks "open in qbank" (from profile) */
  onOpenInQBank?: (note: NoteRecord) => void;
  /** Incremented by the parent to request "create a note now" (wired to the
   *  qbank.notesNew shortcut: opens the panel and immediately starts a note). */
  createSignal?: number;
  /** Seeds the note a `createSignal` request makes — the flashcard "Send to
   *  notes" action prefills the card's front/back. A function rather than an
   *  object so it reads the card on screen at the moment it is pressed, not the
   *  one present when the panel opened. */
  createPrefill?: () => NotePrefill | null;
}

type View = "list" | "editor";

export function NotesPanel({
  packUid,
  packTitle,
  currentQuestionIdx,
  variant = "sidebar",
  open = true,
  onClose,
  onOpenInProfile,
  onOpenInQBank,
  createSignal,
  createPrefill,
}: NotesPanelProps) {
  const platform = usePlatform();
  const { t, rtl } = useI18n();
  const isPhone = platform.isPhone;

  const [allNotes, setAllNotes] = React.useState<NoteRecord[]>([]);
  const [folders, setFolders] = React.useState<NoteFolderRecord[]>([]);
  const [view, setView] = React.useState<View>("list");
  const [activeNote, setActiveNote] = React.useState<NoteRecord | null>(null);
  const [tagInput, setTagInput] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [showAllPacks, setShowAllPacks] = React.useState(!packUid);
  // Folder drill-down (null = all notes) + inline folder editing state.
  const [selectedFolderId, setSelectedFolderId] = React.useState<string | null>(null);
  const [creatingFolderIn, setCreatingFolderIn] = React.useState<string | null | undefined>(undefined);
  const [creatingFolderName, setCreatingFolderName] = React.useState("");
  const [renamingFolderId, setRenamingFolderId] = React.useState<string | null>(null);
  const [renamingFolderName, setRenamingFolderName] = React.useState("");
  const [confirmDeleteFolderId, setConfirmDeleteFolderId] = React.useState<string | null>(null);
  // Bulk selection mode (checkboxes + move / export / delete bar).
  const [selectMode, setSelectMode] = React.useState(false);
  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
  const [confirmBulkDelete, setConfirmBulkDelete] = React.useState(false);
  // Maximize toggle — only meaningful on desktop (sidebar variant). When true,
  // the panel takes the full viewport (like the mobile fullscreen experience)
  // to give a larger writing area.
  const [maximized, setMaximized] = React.useState(false);
  // Portal gate — document.body is unavailable during prerender, so the
  // sidebar overlay (portaled below) waits one frame before mounting.
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => {
    setMounted(true);
    return () => setMounted(false);
  }, []);

  // ── List controls: tag filter / sort ─────────────────────────
  const [tagFilter, setTagFilter] = React.useState<string | null>(null);
  const [sortMode, setSortMode] = React.useState<SortMode>("recent");

  // ── Inline delete confirmation (click again within 2.5s to confirm) ──
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null);
  const confirmTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const resizable = useResizableSidebar({
    storageKey: "osler-notes-width",
    defaultWidth: 448,
    minWidth: 320,
    maxWidth: 900,
    // Disable resizing when: on phone, or in fullscreen (maximized) mode,
    // or when embedded (used inside Profile page — sized by parent).
    disabled: isPhone || maximized || variant === "embedded",
  });

  // ── Swipe-to-dismiss (mirrors Settings NavigationStack pattern) ──────
  // Only meaningful for the sidebar variant (embedded mode is rendered
  // inline, no overlay to dismiss). When the editor sub-view is open the
  // swipe-back dismisses the editor (back to list), not the whole panel —
  // that's handled separately via the inner back button + Escape key.
  // Here we wire the outer overlay: dragging the panel away closes it.
  // The editor → list transition uses the same hook in `inner` below.
  const useFullscreen = isPhone || maximized;
  const outerDismiss = useSwipeBackDismiss({
    onDismiss: () => onClose?.(),
    direction: useFullscreen ? "vertical" : "horizontal",
    rtl,
    disabled: variant === "embedded" || !onClose,
  });
  // Inner editor → list transition (Done button, Escape, Ctrl/⌘+Enter) is
  // handled separately; the outer dismiss here only closes the whole panel.

  // Load notes + folders from the stores + subscribe
  const refresh = React.useCallback(async () => {
    const [list, folderList] = await Promise.all([notesStore.list(), noteFolders.list()]);
    setAllNotes(list);
    setFolders(folderList);
    // Drop the drill-down level when its folder vanished (deleted elsewhere).
    setSelectedFolderId((cur) => (cur != null && !folderList.some((f) => f.id === cur) ? null : cur));
  }, []);

  React.useEffect(() => {
    refresh();
    const unsubNotes = notesStore.subscribe(() => refresh());
    const unsubFolders = noteFolders.subscribe(() => refresh());
    return () => {
      unsubNotes();
      unsubFolders();
    };
  }, [refresh]);

  // Folder lookup + tree maps (breadcrumb, children, recursive counts).
  const folderById = React.useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const childFolders = React.useMemo(() => {
    const map = new Map<string | null, NoteFolderRecord[]>();
    for (const f of folders) {
      const arr = map.get(f.parentId) ?? [];
      arr.push(f);
      map.set(f.parentId, arr);
    }
    for (const arr of map.values()) arr.sort((a, b) => a.name.localeCompare(b.name));
    return map;
  }, [folders]);
  const folderNoteCounts = React.useMemo(() => {
    // Recursive note counts per folder (descendants included).
    const counts = new Map<string, number>();
    const kids = new Map<string | null, string[]>();
    for (const f of folders) {
      const arr = kids.get(f.parentId) ?? [];
      arr.push(f.id);
      kids.set(f.parentId, arr);
    }
    const subtree = (id: string): Set<string> => {
      const out = new Set<string>([id]);
      const stack = [...(kids.get(id) ?? [])];
      while (stack.length > 0) {
        const cur = stack.pop() as string;
        if (out.has(cur)) continue;
        out.add(cur);
        stack.push(...(kids.get(cur) ?? []));
      }
      return out;
    };
    for (const f of folders) {
      const scope = subtree(f.id);
      counts.set(f.id, allNotes.filter((n) => n.folderId != null && scope.has(n.folderId)).length);
    }
    return counts;
  }, [folders, allNotes]);
  const breadcrumb = React.useMemo(() => folderChain(folders, selectedFolderId), [folders, selectedFolderId]);

  // Filtered notes — the tag filter applies within the pack + folder scope.
  const visibleNotes = React.useMemo(() => {
    let list = showAllPacks || !packUid
      ? allNotes
      : allNotes.filter((n) => n.packUid === packUid);
    if (selectedFolderId != null) list = list.filter((n) => n.folderId === selectedFolderId);
    if (tagFilter) list = list.filter((n) => n.tags.includes(tagFilter));
    const sorted = [...list];
    if (sortMode === "recent") sorted.sort((a, b) => b.updatedAt - a.updatedAt);
    else if (sortMode === "oldest") sorted.sort((a, b) => a.updatedAt - b.updatedAt);
    else sorted.sort((a, b) => (a.title || "").localeCompare(b.title || ""));
    return sorted;
  }, [allNotes, packUid, showAllPacks, selectedFolderId, tagFilter, sortMode]);

  // Tag chips — the most-used tags within the current scope (pre-search).
  const scopeTags = React.useMemo(() => {
    const scoped = showAllPacks || !packUid
      ? allNotes
      : allNotes.filter((n) => n.packUid === packUid);
    const counts = new Map<string, number>();
    for (const n of scoped) for (const tag of n.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([tag]) => tag);
  }, [allNotes, packUid, showAllPacks]);

  const handleCreate = async (prefill?: NotePrefill | null) => {
    haptic("light");
    setSelectMode(false);
    setSelectedIds([]);
    setConfirmBulkDelete(false);
    const note = await notesStore.create({
      title: prefill?.title ?? "",
      body: prefill?.body ?? "",
      // A prefill states its own tags; otherwise honour the panel's tag filter.
      tags: prefill?.tags ?? (tagFilter ? [tagFilter] : []),
      packUid,
      packTitle,
      questionIdx: currentQuestionIdx,
      engine: prefill?.engine,
      itemId: prefill?.itemId,
      // New notes land in the drilled-in folder so filing is automatic.
      folderId: selectedFolderId,
    });
    setActiveNote(note);
    setView("editor");
  };

  // Parent-requested creation (qbank.notesNew shortcut): the signal only
  // ever increments, so compare against the last-seen value.
  const lastCreateSignalRef = React.useRef(createSignal);
  React.useEffect(() => {
    if (createSignal === undefined || createSignal === lastCreateSignalRef.current) return;
    lastCreateSignalRef.current = createSignal;
    if (open) void handleCreate(createPrefill?.());
  }, [createSignal, open, createPrefill]);

  const handleOpen = (note: NoteRecord) => {
    haptic("selection");
    setActiveNote(note);
    setView("editor");
  };

  // Debounced save for the active note
  const saveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeNoteRef = React.useRef<NoteRecord | null>(null);
  activeNoteRef.current = activeNote;
  const updateActive = React.useCallback(
    (patch: Partial<NoteRecord>) => {
      if (!activeNote) return;
      const next: NoteRecord = { ...activeNote, ...patch };
      setActiveNote(next);
      activeNoteRef.current = next;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      setSaving(true);
      saveTimerRef.current = setTimeout(async () => {
        await notesStore.save(next);
        setSaving(false);
      }, 400);
    },
    [activeNote]
  );

  /** Persist any pending debounced edit immediately (used before leaving the
   *  editor — Escape, Done, Ctrl+Enter — so nothing is ever lost mid-flight). */
  const flushSave = React.useCallback(() => {
    if (!saveTimerRef.current) return;
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    const note = activeNoteRef.current;
    if (!note) return;
    setSaving(true);
    void notesStore.save(note).then(() => setSaving(false));
  }, []);

  const backToList = React.useCallback(() => {
    flushSave();
    setView("list");
    setActiveNote(null);
  }, [flushSave]);

  const handleDelete = async (id: string) => {
    haptic("warning");
    await notesStore.delete(id);
    if (activeNote?.id === id) {
      setActiveNote(null);
      setView("list");
    }
  };

  /** Two-step delete: first click arms the button, second click within 2.5s
   *  confirms. Prevents accidental data loss with no modal in the way. */
  const requestDelete = (id: string) => {
    if (confirmDeleteId === id) {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      setConfirmDeleteId(null);
      void handleDelete(id);
      return;
    }
    haptic("light");
    setConfirmDeleteId(id);
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    confirmTimerRef.current = setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmDeleteId((cur) => (cur === id ? null : cur));
    }, 2500);
  };
  React.useEffect(() => () => {
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
  }, []);

  // ── Keyboard shortcuts (panel-scoped; only while the panel is open) ──
  //   Escape  → editor: back to list (flushing the save) · list: close panel
  //   Ctrl/⌘+Enter → done editing (flush + back to list)
  // Folder rename/create inputs swallow Escape themselves (commit on Enter,
  // cancel on Escape) — the panel must not close underneath them.
  React.useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const el = e.target as HTMLElement | null;
        if (el?.closest?.("[data-folder-input]")) return;
        e.preventDefault();
        if (view === "editor") backToList();
        else onClose?.();
        return;
      }
      if (isTextInput(e.target)) return;
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && view === "editor") {
        e.preventDefault();
        backToList();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, view, onClose, backToList]);

  const handleAddTag = () => {
    if (!activeNote) return;
    const tag = tagInput.trim();
    if (!tag) return;
    if (activeNote.tags.includes(tag)) {
      setTagInput("");
      return;
    }
    updateActive({ tags: [...activeNote.tags, tag] });
    setTagInput("");
  };

  // ── Folder CRUD ────────────────────────────────────────────
  const commitCreateFolder = async () => {
    const name = creatingFolderName.trim();
    if (creatingFolderIn === undefined || !name) {
      setCreatingFolderIn(undefined);
      setCreatingFolderName("");
      return;
    }
    haptic("light");
    const folder = await noteFolders.create({ name, parentId: creatingFolderIn });
    setCreatingFolderIn(undefined);
    setCreatingFolderName("");
    setSelectedFolderId(folder.id);
  };

  const commitRenameFolder = async () => {
    const name = renamingFolderName.trim();
    if (renamingFolderId == null) return;
    const folder = folderById.get(renamingFolderId);
    setRenamingFolderId(null);
    setRenamingFolderName("");
    if (!folder || !name || name === folder.name) return;
    haptic("light");
    await noteFolders.save({ ...folder, name });
  };

  const commitDeleteFolder = async () => {
    if (confirmDeleteFolderId == null) return;
    const folder = folderById.get(confirmDeleteFolderId);
    const parent = folder?.parentId ?? null;
    // Everything under the deleted folder moves up with the cascade.
    const rehomed = folder ? new Set([folder.id, ...descendantFolderIds(folders, folder.id)]) : new Set<string>();
    setConfirmDeleteFolderId(null);
    if (!folder) return;
    haptic("warning");
    await noteFolders.delete(folder.id);
    // Follow the cascade: land on the parent the contents moved to.
    setSelectedFolderId((cur) => (cur != null && rehomed.has(cur) ? parent : cur));
  };

  // ── Bulk selection ─────────────────────────────────────────
  const toggleSelectMode = () => {
    haptic("selection");
    setSelectMode((m) => !m);
    setSelectedIds([]);
    setConfirmBulkDelete(false);
  };

  const toggleSelectNote = (id: string) => {
    haptic("selection");
    setConfirmBulkDelete(false);
    setSelectedIds((cur) => (cur.includes(id) ? cur.filter((s) => s !== id) : [...cur, id]));
  };

  const moveSelectedNotes = async (destFolderId: string | null) => {
    if (selectedIds.length === 0) return;
    haptic("light");
    const byId = new Map(allNotes.map((n) => [n.id, n]));
    for (const id of selectedIds) {
      const note = byId.get(id);
      if (!note) continue;
      if ((note.folderId ?? null) === destFolderId) continue;
      await notesStore.save({ ...note, folderId: destFolderId });
    }
    setSelectedIds([]);
    setSelectMode(false);
  };

  const commitBulkDelete = async () => {
    if (selectedIds.length === 0) return;
    haptic("warning");
    await Promise.all(selectedIds.map((id) => notesStore.delete(id)));
    haptic("success");
    setSelectedIds([]);
    setSelectMode(false);
    setConfirmBulkDelete(false);
  };

  /** Export-all scope: every note in the current pack scope (folder drill
   *  and tag filter don't narrow it — the button means *all*). */
  const scopeNotes = React.useMemo(() => (
    showAllPacks || !packUid ? allNotes : allNotes.filter((n) => n.packUid === packUid)
  ), [allNotes, packUid, showAllPacks]);

  const exportAll = async () => {
    if (scopeNotes.length === 0) return;
    haptic("light");
    await exportNotesZip(scopeNotes, folders);
    haptic("success");
  };

  const exportSelected = async () => {
    const byId = new Map(allNotes.map((n) => [n.id, n]));
    const picked = selectedIds.map((id) => byId.get(id)).filter((n): n is NoteRecord => !!n);
    if (picked.length === 0) return;
    haptic("light");
    await exportNotesZip(picked, folders);
    haptic("success");
  };

  const handleRemoveTag = (tag: string) => {
    if (!activeNote) return;
    updateActive({ tags: activeNote.tags.filter((tt) => tt !== tag) });
  };

  // Subtitle text for the header
  const subtitleText = view === "list"
    ? packUid && !showAllPacks
      ? t("qbank.notes.subtitle.thisPack", { name: packTitle ?? t("qbank.notes.subtitle.thisPack").split(":")[0].trim() })
      : t("qbank.notes.subtitle.all")
    : t("qbank.notes.editing");

  /* ── Inner content (shared between sidebar and embedded variants) ── */
  const inner = (
    <div className="flex flex-col h-full bg-card text-foreground">
      {/* Header — px-4 matches the toolbar below so the icon/title
          left edge lines up with the list controls (no md:px-6 step). */}
      <div className="flex items-center gap-3 px-4 py-3 border-b border-border bg-card shrink-0">
        <div className="size-9 rounded-full bg-primary/15 text-primary flex items-center justify-center">
          <NotebookPen className="size-4" />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-semibold">{t("qbank.notes.title")}</h3>
          <p className="text-[11px] text-muted-foreground truncate">{subtitleText}</p>
        </div>
        {view === "editor" && activeNote && (
          <>
            {saving ? (
              <span className="text-[11px] text-muted-foreground shrink-0">{t("qbank.notes.editor.saving")}</span>
            ) : (
              <span className="text-[11px] text-success flex items-center gap-1 shrink-0">
                <Check className="size-3" />
                {t("qbank.notes.editor.saved")}
              </span>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={backToList}
              className="h-7 px-2 text-[11px] rounded-md shrink-0"
              title={t("qbank.notes.editor.doneHint")}
            >
              <CheckCheck className="size-3.5 me-1" />
              <span className="hidden sm:inline">{t("qbank.notes.editor.done")}</span>
            </Button>
            <button
              onClick={() => {
                haptic("light");
                downloadNoteMarkdown(activeNote);
              }}
              className="size-7 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground flex items-center justify-center transition-colors shrink-0"
              title={t("qbank.notes.export")}
              aria-label={t("qbank.notes.export")}
            >
              <Download className="size-3.5" />
            </button>
            <button
              onClick={() => handleDelete(activeNote.id)}
              className="size-7 rounded-md hover:bg-destructive/10 text-muted-foreground hover:text-destructive flex items-center justify-center transition-colors shrink-0"
              title={t("qbank.notes.editor.delete")}
              aria-label={t("qbank.notes.editor.delete")}
            >
              <Trash2 className="size-3.5" />
            </button>
          </>
        )}
        {/* Maximize / restore button — only on desktop sidebar variant */}
        {variant === "sidebar" && !isPhone && (
          <button
            onClick={() => setMaximized((m) => !m)}
            className="size-7 rounded-lg hover:bg-muted flex items-center justify-center transition-colors text-muted-foreground hover:text-foreground"
            title={maximized ? t("qbank.notes.minimize") : t("qbank.notes.maximize")}
            aria-label={maximized ? t("qbank.notes.minimize") : t("qbank.notes.maximize")}
            aria-pressed={maximized}
          >
            {maximized ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
          </button>
        )}
        {onClose && (
          <button
            onClick={onClose}
            className="size-7 rounded-lg hover:bg-muted flex items-center justify-center transition-colors"
            aria-label={t("qbank.notes.close")}
          >
            <X className="size-4" />
          </button>
        )}
      </div>

      {/* Body */}
      {view === "list" ? (
        <ListView
          notes={visibleNotes}
          onCreate={() => void handleCreate()}
          onOpen={handleOpen}
          onRequestDelete={requestDelete}
          confirmDeleteId={confirmDeleteId}
          hasPack={!!packUid}
          showAllPacks={showAllPacks}
          onToggleScope={() => setShowAllPacks((s) => !s)}
          onOpenInProfile={onOpenInProfile}
          onOpenInQBank={onOpenInQBank}
          controls={{
            tagFilter,
            onTagFilterChange: setTagFilter,
            sortMode,
            onSortChange: setSortMode,
            scopeTags,
          }}
          folders={folders}
          folderById={folderById}
          childFolders={childFolders}
          folderNoteCounts={folderNoteCounts}
          breadcrumb={breadcrumb}
          selectedFolderId={selectedFolderId}
          onSelectFolder={(id) => {
            haptic("selection");
            setSelectedFolderId(id);
          }}
          creatingFolderIn={creatingFolderIn}
          creatingFolderName={creatingFolderName}
          onCreatingFolderNameChange={setCreatingFolderName}
          onStartCreateFolder={(parentId) => {
            haptic("light");
            setCreatingFolderName("");
            setCreatingFolderIn(parentId);
          }}
          onCancelCreateFolder={() => {
            setCreatingFolderIn(undefined);
            setCreatingFolderName("");
          }}
          onCommitCreateFolder={() => void commitCreateFolder()}
          renamingFolderId={renamingFolderId}
          renamingFolderName={renamingFolderName}
          onRenamingFolderNameChange={setRenamingFolderName}
          onStartRenameFolder={(f) => {
            haptic("light");
            setRenamingFolderId(f.id);
            setRenamingFolderName(f.name);
          }}
          onCancelRenameFolder={() => {
            setRenamingFolderId(null);
            setRenamingFolderName("");
          }}
          onCommitRenameFolder={() => void commitRenameFolder()}
          confirmDeleteFolderId={confirmDeleteFolderId}
          onRequestDeleteFolder={(id) => {
            haptic("light");
            setConfirmDeleteFolderId(id);
          }}
          onCancelDeleteFolder={() => setConfirmDeleteFolderId(null)}
          onCommitDeleteFolder={() => void commitDeleteFolder()}
          onMoveFolder={(id, dest) => void noteFolders.move(id, dest)}
          selectMode={selectMode}
          selectedIds={selectedIds}
          onToggleSelectMode={toggleSelectMode}
          onToggleSelectNote={toggleSelectNote}
          onSelectAllVisible={() => {
            haptic("selection");
            setConfirmBulkDelete(false);
            setSelectedIds(visibleNotes.map((n) => n.id));
          }}
          onClearSelection={() => {
            setSelectedIds([]);
            setConfirmBulkDelete(false);
          }}
          confirmBulkDelete={confirmBulkDelete}
          onRequestBulkDelete={() => {
            if (confirmBulkDelete) void commitBulkDelete();
            else {
              haptic("warning");
              setConfirmBulkDelete(true);
            }
          }}
          onMoveSelected={(dest) => void moveSelectedNotes(dest)}
          onExportSelected={() => void exportSelected()}
          onExportAll={() => void exportAll()}
          exportableCount={scopeNotes.length}
        />
      ) : (
        <EditorView
          note={activeNote}
          onUpdate={updateActive}
          onAddTag={handleAddTag}
          onRemoveTag={handleRemoveTag}
          tagInput={tagInput}
          onTagInputChange={setTagInput}
          folders={folders}
          // `wide` = the panel takes the full viewport (maximized / phone / embedded).
          // `maximized` = specifically the desktop "maximize" toggle — used to give
          // the editor a wider max-width on PC where the viewport is large.
          wide={maximized || isPhone || variant === "embedded"}
          maximized={maximized}
        />
      )}
    </div>
  );

  // Embedded variant: just render the inner content directly
  if (variant === "embedded") {
    return <div className="h-full">{inner}</div>;
  }

  // Sidebar variant: drawer behavior like AI Assistant
  // - Desktop default: resizable right sidebar (drag handle on inner edge)
  // - Desktop maximized: full-viewport overlay (same as mobile)
  // - Mobile: always full-viewport overlay
  // (useFullscreen was computed above alongside the swipe-back-dismiss hook.)
  // The overlay portals to <body>: inside quiz sessions / readers an
  // ancestor transform, filter, or stacking context can trap `fixed`
  // positioning and squash the overlay's z-index — the maximized topbar
  // then painted behind the shell chrome instead of over it. The portal
  // escapes every ancestor, so the overlay always covers the viewport and
  // its z-50/z-[60] wins over the header (z-40) and tab bar (z-50).
  // Gated on mount (no document during prerender); the one-frame delay is
  // invisible behind the enter animation.
  if (!mounted) return null;
  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          initial={useFullscreen ? { y: "100%", opacity: 0 } : { x: rtl ? -448 : 448, opacity: 0 }}
          animate={useFullscreen ? { y: 0, opacity: 1 } : { x: 0, opacity: 1 }}
          exit={useFullscreen ? { y: "100%", opacity: 0 } : { x: rtl ? -448 : 448, opacity: 0 }}
          transition={springSoft}
          {...outerDismiss}
          className={
            useFullscreen
              ? "fixed inset-0 z-[60] bg-card flex flex-col safe-screen"
              : cn(
                  // Docked root starts below the grown session header (3rem +
                  // top inset) so the two never overlap on inset devices.
                  "fixed top-[calc(3rem+env(safe-area-inset-top,0px))] bottom-0 z-50 border-l border-border bg-card shadow-e4 flex flex-col safe-pb",
                  rtl ? "left-0 border-r border-l-0" : "right-0",
                )
          }
          style={
            useFullscreen
              ? undefined
              : { width: resizable.width ? `${resizable.width}px` : "28rem" }
          }
          role="dialog"
          aria-label={t("qbank.notes.title")}
        >
          {/* Resize handle — only when in docked (non-fullscreen) sidebar mode */}
          {!useFullscreen && (
            <SidebarResizeHandle
              onMouseDown={resizable.onDragHandleMouseDown}
              onTouchStart={resizable.onDragHandleTouchStart}
              active={resizable.isResizing}
              ariaLabel={t("sidebar.resize")}
            />
          )}
          {inner}
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/* ── List view ──────────────────────────────────────────────────────── */

interface ListControls {
  tagFilter: string | null;
  onTagFilterChange: (tag: string | null) => void;
  sortMode: SortMode;
  onSortChange: (m: SortMode) => void;
  scopeTags: string[];
}

interface FolderProps {
  folders: NoteFolderRecord[];
  folderById: Map<string, NoteFolderRecord>;
  childFolders: Map<string | null, NoteFolderRecord[]>;
  folderNoteCounts: Map<string, number>;
  breadcrumb: NoteFolderRecord[];
  selectedFolderId: string | null;
  onSelectFolder: (id: string | null) => void;
  creatingFolderIn: string | null | undefined;
  creatingFolderName: string;
  onCreatingFolderNameChange: (s: string) => void;
  onStartCreateFolder: (parentId: string | null) => void;
  onCancelCreateFolder: () => void;
  onCommitCreateFolder: () => void;
  renamingFolderId: string | null;
  renamingFolderName: string;
  onRenamingFolderNameChange: (s: string) => void;
  onStartRenameFolder: (f: NoteFolderRecord) => void;
  onCancelRenameFolder: () => void;
  onCommitRenameFolder: () => void;
  confirmDeleteFolderId: string | null;
  onRequestDeleteFolder: (id: string) => void;
  onCancelDeleteFolder: () => void;
  onCommitDeleteFolder: () => void;
  onMoveFolder: (id: string, dest: string | null) => void;
}

interface SelectionProps {
  selectMode: boolean;
  selectedIds: string[];
  onToggleSelectMode: () => void;
  onToggleSelectNote: (id: string) => void;
  onSelectAllVisible: () => void;
  onClearSelection: () => void;
  confirmBulkDelete: boolean;
  onRequestBulkDelete: () => void;
  onMoveSelected: (dest: string | null) => void;
  onExportSelected: () => void;
  onExportAll: () => void;
  exportableCount: number;
}

function ListView({
  notes,
  onCreate,
  onOpen,
  onRequestDelete,
  confirmDeleteId,
  hasPack,
  showAllPacks,
  onToggleScope,
  onOpenInProfile,
  onOpenInQBank,
  controls,
  folders,
  folderById,
  childFolders,
  folderNoteCounts,
  breadcrumb,
  selectedFolderId,
  onSelectFolder,
  creatingFolderIn,
  creatingFolderName,
  onCreatingFolderNameChange,
  onStartCreateFolder,
  onCancelCreateFolder,
  onCommitCreateFolder,
  renamingFolderId,
  renamingFolderName,
  onRenamingFolderNameChange,
  onStartRenameFolder,
  onCancelRenameFolder,
  onCommitRenameFolder,
  confirmDeleteFolderId,
  onRequestDeleteFolder,
  onCancelDeleteFolder,
  onCommitDeleteFolder,
  onMoveFolder,
  selectMode,
  selectedIds,
  onToggleSelectMode,
  onToggleSelectNote,
  onSelectAllVisible,
  onClearSelection,
  confirmBulkDelete,
  onRequestBulkDelete,
  onMoveSelected,
  onExportSelected,
  onExportAll,
  exportableCount,
}: {
  notes: NoteRecord[];
  onCreate: () => void;
  onOpen: (n: NoteRecord) => void;
  onRequestDelete: (id: string) => void;
  confirmDeleteId: string | null;
  hasPack: boolean;
  showAllPacks: boolean;
  onToggleScope: () => void;
  onOpenInProfile?: () => void;
  onOpenInQBank?: (n: NoteRecord) => void;
  controls: ListControls;
} & FolderProps & SelectionProps) {
  const { t } = useI18n();
  const { tagFilter, onTagFilterChange, sortMode, onSortChange, scopeTags } = controls;
  const filtering = !!tagFilter;
  const subfolders = childFolders.get(selectedFolderId) ?? [];
  const selectedSet = React.useMemo(() => new Set(selectedIds), [selectedIds]);

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Toolbar */}
      <div className="px-4 py-3 border-b border-border space-y-2.5 shrink-0">
        <div className="flex items-center gap-2 flex-wrap">
          <Button
            size="sm"
            onClick={onCreate}
            className="h-9 rounded-lg shrink-0"
            title={t("qbank.notes.new")}
          >
            <Plus className="size-3.5 me-1" />
            <span className="hidden sm:inline">{t("qbank.notes.new")}</span>
          </Button>
          <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
            {t("qbank.notes.count", { n: notes.length })}
          </span>
          <div className="ms-auto flex items-center gap-1 shrink-0">
            <button
              onClick={onToggleSelectMode}
              aria-pressed={selectMode}
              className={cn(
                "size-8 rounded-lg flex items-center justify-center transition-colors",
                selectMode
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
              )}
              title={t("qbank.notes.select")}
              aria-label={t("qbank.notes.select")}
            >
              {selectMode ? <CheckSquare className="size-4" /> : <Square className="size-4" />}
            </button>
            <button
              onClick={onExportAll}
              disabled={exportableCount === 0}
              className="size-8 rounded-lg flex items-center justify-center transition-colors text-muted-foreground hover:text-foreground hover:bg-muted/60 disabled:pointer-events-none disabled:opacity-50"
              title={t("qbank.notes.exportAll")}
              aria-label={t("qbank.notes.exportAll")}
            >
              <Download className="size-4" />
            </button>
            {onOpenInProfile && (
              <button
                onClick={onOpenInProfile}
                className="px-2 py-1 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center gap-1"
                title={t("qbank.notes.openInProfile")}
              >
                <ExternalLink className="size-3" />
                {t("qbank.notes.openInProfile")}
              </button>
            )}
            <Select value={sortMode} onValueChange={(v) => onSortChange(v as SortMode)}>
              <SelectTrigger
                className="h-8 w-[110px] text-[11px] rounded-lg"
                aria-label={t("qbank.notes.sort.label")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="recent">{t("qbank.notes.sort.recent")}</SelectItem>
                <SelectItem value="oldest">{t("qbank.notes.sort.oldest")}</SelectItem>
                <SelectItem value="title">{t("qbank.notes.sort.title")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Bulk selection bar */}
        {selectMode && (
          <SelectionBar
            selectedCount={selectedIds.length}
            totalVisible={notes.length}
            folders={folders}
            confirmBulkDelete={confirmBulkDelete}
            onSelectAllVisible={onSelectAllVisible}
            onClearSelection={onClearSelection}
            onRequestBulkDelete={onRequestBulkDelete}
            onMoveSelected={onMoveSelected}
            onExportSelected={onExportSelected}
          />
        )}

        {/* Folder breadcrumb + new folder */}
        <div className="flex items-center gap-1 text-[11px] flex-wrap">
          <button
            onClick={() => onSelectFolder(null)}
            className={cn(
              "px-2 py-1 rounded-md font-medium transition-colors flex items-center gap-1",
              selectedFolderId == null ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-muted",
            )}
          >
            <Folder className="size-3" />
            {t("qbank.notes.folders.all")}
          </button>
          {breadcrumb.map((f) => (
            <React.Fragment key={f.id}>
              <ChevronRight className="size-3 text-muted-foreground/60 shrink-0 rtl-flip-x" />
              <button
                onClick={() => onSelectFolder(f.id)}
                className={cn(
                  "px-2 py-1 rounded-md font-medium transition-colors max-w-32 truncate",
                  f.id === selectedFolderId ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-muted",
                )}
              >
                {f.name}
              </button>
            </React.Fragment>
          ))}
          <button
            onClick={() => onStartCreateFolder(selectedFolderId)}
            className="ms-auto px-2 py-1 rounded-md font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center gap-1 shrink-0"
            title={t("qbank.notes.folders.new")}
          >
            <FolderPlus className="size-3.5" />
            {t("qbank.notes.folders.new")}
          </button>
        </div>

        {/* Tag filter chips */}
        {scopeTags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            {scopeTags.map((tag) => {
              const active = tagFilter === tag;
              return (
                <button
                  key={tag}
                  onClick={() => onTagFilterChange(active ? null : tag)}
                  className={cn(
                    "px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors",
                    active
                      ? "bg-primary/15 text-primary border-primary/30"
                      : "text-muted-foreground border-border hover:text-foreground hover:bg-muted",
                  )}
                >
                  {tag}
                </button>
              );
            })}
          </div>
        )}

        {/* Pack scope toggle */}
        {hasPack && (
          <div className="flex items-center gap-1 text-[11px]">
            <button
              onClick={onToggleScope}
              className={cn(
                "px-2 py-1 rounded-md font-medium transition-colors",
                !showAllPacks ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-muted",
              )}
            >
              {t("qbank.notes.scope.thisPack")}
            </button>
            <button
              onClick={onToggleScope}
              className={cn(
                "px-2 py-1 rounded-md font-medium transition-colors",
                showAllPacks ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-muted",
              )}
            >
              {t("qbank.notes.scope.all")}
            </button>
          </div>
        )}
      </div>

      {/* List */}
      <div className="flex-1 overflow-y-auto osler-scroll p-3 space-y-2">
        {/* Subfolders of the current level */}
        {subfolders.map((folder) => (
          <FolderRow
            key={folder.id}
            folder={folder}
            noteCount={folderNoteCounts.get(folder.id) ?? 0}
            folders={folders}
            renaming={renamingFolderId === folder.id}
            renamingName={renamingFolderName}
            onRenamingNameChange={onRenamingFolderNameChange}
            onStartRename={() => onStartRenameFolder(folder)}
            onCancelRename={onCancelRenameFolder}
            onCommitRename={onCommitRenameFolder}
            confirmingDelete={confirmDeleteFolderId === folder.id}
            onRequestDelete={() => onRequestDeleteFolder(folder.id)}
            onCancelDelete={onCancelDeleteFolder}
            onCommitDelete={onCommitDeleteFolder}
            onOpen={() => onSelectFolder(folder.id)}
            onStartSubfolder={() => onStartCreateFolder(folder.id)}
            onMove={(dest) => onMoveFolder(folder.id, dest)}
          />
        ))}
        {/* Inline new-folder input */}
        {creatingFolderIn !== undefined && (
          <div data-folder-input className="rounded-xl border border-primary/40 bg-primary/5 p-2 flex items-center gap-2">
            <FolderPlus className="size-4 text-primary shrink-0" />
            <input
              autoFocus
              value={creatingFolderName}
              onChange={(e) => onCreatingFolderNameChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onCommitCreateFolder();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  onCancelCreateFolder();
                }
              }}
              placeholder={t("qbank.notes.folders.newPlaceholder")}
              enterKeyHint="done"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              className="flex-1 min-w-0 bg-transparent outline-none text-sm placeholder:text-muted-foreground"
            />
            <button
              onClick={onCommitCreateFolder}
              className="size-7 rounded-md bg-primary/15 text-primary hover:bg-primary/25 flex items-center justify-center transition-colors shrink-0"
              aria-label={t("qbank.notes.folders.new")}
            >
              <Check className="size-3.5" />
            </button>
            <button
              onClick={onCancelCreateFolder}
              className="size-7 rounded-md hover:bg-muted text-muted-foreground flex items-center justify-center transition-colors shrink-0"
              aria-label={t("qbank.notes.cancel")}
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}
        {notes.length === 0 && subfolders.length === 0 && creatingFolderIn === undefined ? (
          <EmptyNotesState onCreate={onCreate} searching={filtering} />
        ) : (
          notes.map((note) => (
            <NoteCard
              key={note.id}
              note={note}
              onOpen={() => onOpen(note)}
              onRequestDelete={() => onRequestDelete(note.id)}
              confirming={confirmDeleteId === note.id}
              folderName={note.folderId != null && selectedFolderId == null
                ? folderById.get(note.folderId)?.name
                : undefined}
              selectMode={selectMode}
              selected={selectedSet.has(note.id)}
              onToggleSelect={() => onToggleSelectNote(note.id)}
              onOpenInQBank={
                onOpenInQBank && note.packUid
                  ? () => onOpenInQBank(note)
                  : undefined
              }
            />
          ))
        )}
      </div>
    </div>
  );
}

/* ── Folder row / selection bar / move picker ─────────────────────── */

function MoveDestinationMenu({
  folders,
  excludeIds,
  onPick,
  trigger,
}: {
  folders: NoteFolderRecord[];
  /** Folder ids that must not be offered (self + descendants on folder move). */
  excludeIds?: Set<string>;
  onPick: (dest: string | null) => void;
  trigger: React.ReactNode;
}) {
  const { t } = useI18n();
  const depth = React.useMemo(() => {
    const byId = new Map(folders.map((f) => [f.id, f]));
    const d = new Map<string, number>();
    for (const f of folders) {
      let n = 0;
      let cur = f.parentId == null ? null : byId.get(f.parentId) ?? null;
      while (cur) {
        n += 1;
        cur = cur.parentId == null ? null : byId.get(cur.parentId) ?? null;
      }
      d.set(f.id, n);
    }
    return d;
  }, [folders]);
  const options = folders
    .filter((f) => !excludeIds?.has(f.id))
    .sort((a, b) => folderPathLabel(folders, a.id).localeCompare(folderPathLabel(folders, b.id)));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-64 overflow-y-auto">
        <DropdownMenuItem onClick={() => onPick(null)}>
          <Folder className="size-3.5 me-1 text-muted-foreground" />
          {t("qbank.notes.folders.unfiled")}
        </DropdownMenuItem>
        {options.length > 0 && <DropdownMenuSeparator />}
        {options.map((f) => (
          <DropdownMenuItem key={f.id} onClick={() => onPick(f.id)}>
            <span className="flex items-center gap-1 min-w-0" style={{ paddingInlineStart: (depth.get(f.id) ?? 0) * 12 }}>
              <Folder className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{f.name}</span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FolderRow({
  folder,
  noteCount,
  folders,
  renaming,
  renamingName,
  onRenamingNameChange,
  onStartRename,
  onCancelRename,
  onCommitRename,
  confirmingDelete,
  onRequestDelete,
  onCancelDelete,
  onCommitDelete,
  onOpen,
  onStartSubfolder,
  onMove,
}: {
  folder: NoteFolderRecord;
  noteCount: number;
  folders: NoteFolderRecord[];
  renaming: boolean;
  renamingName: string;
  onRenamingNameChange: (s: string) => void;
  onStartRename: () => void;
  onCancelRename: () => void;
  onCommitRename: () => void;
  confirmingDelete: boolean;
  onRequestDelete: () => void;
  onCancelDelete: () => void;
  onCommitDelete: () => void;
  onOpen: () => void;
  onStartSubfolder: () => void;
  onMove: (dest: string | null) => void;
}) {
  const { t } = useI18n();
  // Self + descendants are not valid move destinations (would cycle).
  const excludeIds = React.useMemo(() => new Set([folder.id, ...descendantFolderIds(folders, folder.id)]), [folders, folder.id]);
  const moveOptions = React.useMemo(() => folders
    .filter((f) => !excludeIds.has(f.id))
    .sort((a, b) => folderPathLabel(folders, a.id).localeCompare(folderPathLabel(folders, b.id))),
  [folders, excludeIds]);

  if (confirmingDelete) {
    return (
      <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-2.5 flex items-center gap-2">
        <Trash2 className="size-4 text-destructive shrink-0" />
        <p className="flex-1 min-w-0 text-xs">
          {t("qbank.notes.folders.confirmDelete", { name: folder.name })}
        </p>
        <button
          onClick={onCommitDelete}
          className="px-2 py-1 rounded-md text-[11px] font-medium bg-destructive/10 text-destructive hover:bg-destructive/20 transition-colors shrink-0"
        >
          {t("qbank.notes.folders.confirmYes")}
        </button>
        <button
          onClick={onCancelDelete}
          className="px-2 py-1 rounded-md text-[11px] text-muted-foreground hover:bg-muted transition-colors shrink-0"
        >
          {t("qbank.notes.folders.keep")}
        </button>
      </div>
    );
  }

  return (
    <div className="group rounded-xl border border-border bg-card hover:border-primary/40 hover:bg-primary/5 transition-colors p-2.5 flex items-center gap-2">
      <button
        onClick={onOpen}
        className="flex-1 min-w-0 flex items-center gap-2 text-start rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        title={folder.name}
      >
        <span className="size-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
          <Folder className="size-4" />
        </span>
        {renaming ? (
          <span data-folder-input className="flex-1 min-w-0 flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
            <input
              autoFocus
              value={renamingName}
              onChange={(e) => onRenamingNameChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onCommitRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  onCancelRename();
                }
              }}
              enterKeyHint="done"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              className="flex-1 min-w-0 bg-transparent outline-none text-sm font-semibold border-b border-primary/40"
            />
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => { e.stopPropagation(); onCommitRename(); }}
              onKeyDown={(e) => { if (e.key === "Enter") onCommitRename(); }}
              className="size-6 rounded-md bg-primary/15 text-primary hover:bg-primary/25 flex items-center justify-center shrink-0"
              aria-label={t("qbank.notes.folders.rename")}
            >
              <Check className="size-3.5" />
            </span>
          </span>
        ) : (
          <span className="flex-1 min-w-0">
            <span className="block text-sm font-semibold truncate">{folder.name}</span>
            <span className="block text-[11px] text-muted-foreground tabular-nums">
              {t("qbank.notes.count", { n: noteCount })}
            </span>
          </span>
        )}
        <ChevronRight className="size-4 text-muted-foreground shrink-0 rtl-flip-x" />
      </button>
      {!renaming && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              className="size-7 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground flex items-center justify-center transition-colors shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              aria-label={t("qbank.notes.folders.menu")}
            >
              <MoreHorizontal className="size-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onStartRename}>
              <Pencil className="size-3.5 me-1" />
              {t("qbank.notes.folders.rename")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onStartSubfolder}>
              <FolderPlus className="size-3.5 me-1" />
              {t("qbank.notes.folders.newSubfolder")}
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Folder className="size-3.5 me-1" />
                {t("qbank.notes.folders.moveTo")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-64 overflow-y-auto">
                <DropdownMenuItem onClick={() => onMove(null)}>
                  {t("qbank.notes.folders.unfiled")}
                </DropdownMenuItem>
                {moveOptions.length > 0 && <DropdownMenuSeparator />}
                {moveOptions.map((f) => (
                  <DropdownMenuItem key={f.id} onClick={() => onMove(f.id)}>
                    <span className="truncate">{folderPathLabel(folders, f.id)}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onRequestDelete} className="text-destructive">
              <Trash2 className="size-3.5 me-1" />
              {t("qbank.notes.folders.delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

function SelectionBar({
  selectedCount,
  totalVisible,
  folders,
  confirmBulkDelete,
  onSelectAllVisible,
  onClearSelection,
  onRequestBulkDelete,
  onMoveSelected,
  onExportSelected,
}: {
  selectedCount: number;
  totalVisible: number;
  folders: NoteFolderRecord[];
  confirmBulkDelete: boolean;
  onSelectAllVisible: () => void;
  onClearSelection: () => void;
  onRequestBulkDelete: () => void;
  onMoveSelected: (dest: string | null) => void;
  onExportSelected: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-primary/30 bg-primary/5 p-2 flex items-center gap-1.5 flex-wrap">
      <span className="text-[11px] font-semibold text-primary tabular-nums px-1">
        {t("qbank.notes.selectedN", { n: selectedCount })}
      </span>
      <button
        onClick={onSelectAllVisible}
        className="px-2 py-1 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
      >
        {t("qbank.notes.selectAll", { n: totalVisible })}
      </button>
      <div className="ms-auto flex items-center gap-1">
        <MoveDestinationMenu
          folders={folders}
          onPick={onMoveSelected}
          trigger={
            <button
              disabled={selectedCount === 0}
              className="px-2 py-1 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors disabled:pointer-events-none disabled:opacity-50"
              title={t("qbank.notes.folders.moveTo")}
            >
              {t("qbank.notes.move")}
            </button>
          }
        />
        <button
          onClick={onExportSelected}
          disabled={selectedCount === 0}
          className="px-2 py-1 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors disabled:pointer-events-none disabled:opacity-50 flex items-center gap-1"
        >
          <Download className="size-3" />
          {t("qbank.notes.exportShort")}
        </button>
        <button
          onClick={onRequestBulkDelete}
          disabled={selectedCount === 0}
          className={cn(
            "px-2 py-1 rounded-md text-[11px] font-medium transition-colors flex items-center gap-1 disabled:pointer-events-none disabled:opacity-50",
            confirmBulkDelete
              ? "bg-destructive/10 text-destructive hover:bg-destructive/20"
              : "text-muted-foreground hover:text-destructive hover:bg-destructive/10",
          )}
        >
          <Trash2 className="size-3" />
          {confirmBulkDelete ? t("qbank.notes.confirmDeleteN", { n: selectedCount }) : t("qbank.notes.card.delete")}
        </button>
        <button
          onClick={onClearSelection}
          className="size-7 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground flex items-center justify-center transition-colors"
          aria-label={t("qbank.notes.cancel")}
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

function EmptyNotesState({
  onCreate,
  searching,
}: {
  onCreate: () => void;
  searching: boolean;
}) {  const { t } = useI18n();
  return (
    <div className="flex flex-col items-center justify-center h-full text-center py-16">
      <div className="size-14 rounded-full bg-primary/10 text-primary flex items-center justify-center mb-3">
        <Notebook className="size-7" />
      </div>
      <h3 className="text-sm font-semibold mb-1">
        {searching ? t("qbank.notes.empty.searching") : t("qbank.notes.empty.title")}
      </h3>
      <p className="text-xs text-muted-foreground max-w-xs mb-4">
        {searching
          ? t("qbank.notes.empty.searchingBody")
          : t("qbank.notes.empty.body")}
      </p>
      {!searching && (
        <Button onClick={onCreate} size="sm" className="rounded-lg">
          <Plus className="size-3.5 mr-1" />
          {t("qbank.notes.empty.createFirst")}
        </Button>
      )}
    </div>
  );
}

function NoteCard({
  note,
  onOpen,
  onRequestDelete,
  confirming,
  folderName,
  selectMode,
  selected,
  onToggleSelect,
  onOpenInQBank,
}: {
  note: NoteRecord;
  onOpen: () => void;
  onRequestDelete: () => void;
  confirming: boolean;
  folderName?: string;
  selectMode?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  onOpenInQBank?: () => void;
}) {
  const { t } = useI18n();
  const preview = React.useMemo(() => {
    const body = note.body || "";
    // Strip markdown for preview
    return body
      .replace(/^#+\s+/gm, "")
      .replace(/\*\*/g, "")
      .replace(/\*/g, "")
      .replace(/`/g, "")
      .replace(/\[(.*?)\]\(.*?\)/g, "$1")
      .replace(/^\s*[-+]\s+/gm, "")
      .replace(/^\s*\d+\.\s+/gm, "")
      .replace(/^\s*>\s+/gm, "")
      .replace(/\n+/g, " ")
      .trim()
      .slice(0, 120);
  }, [note.body]);

  return (
    <div className={cn(
      "group rounded-xl border bg-card hover:border-primary/40 hover:bg-primary/5 transition-colors p-3 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
      confirming ? "border-destructive/40" : selected ? "border-primary/50 bg-primary/5" : "border-border",
    )}>
      <div onClick={selectMode ? onToggleSelect : onOpen} className="space-y-1">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-2 flex-1 min-w-0">
            {selectMode && (
              <span className={cn("shrink-0 mt-0.5", selected ? "text-primary" : "text-muted-foreground")}>
                {selected ? <CheckSquare className="size-4" /> : <Square className="size-4" />}
              </span>
            )}
            <h4 className="text-sm font-semibold truncate flex-1">
              {note.title || <span className="italic text-muted-foreground">{t("qbank.notes.card.untitled")}</span>}
            </h4>
          </div>
          <div className="flex items-center gap-0.5 text-[11px] text-muted-foreground shrink-0">
            <Clock className="size-3" />
            <span>{timeAgo(note.updatedAt, t)}</span>
          </div>
        </div>
        {preview && (
          <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed">
            {preview}
          </p>
        )}
        {note.tags.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-1">
            {note.tags.slice(0, 4).map((tag) => (
              <span
                key={tag}
                className="px-1.5 py-0.5 rounded text-[11px] bg-muted text-muted-foreground"
              >
                {tag}
              </span>
            ))}
            {note.tags.length > 4 && (
              <span className="text-[11px] text-muted-foreground">
                +{note.tags.length - 4}
              </span>
            )}
          </div>
        )}
        {folderName && (
          <div className="flex items-center gap-1 text-[11px] text-muted-foreground pt-1">
            <Folder className="size-3" />
            <span className="truncate">{folderName}</span>
          </div>
        )}
        {note.packTitle && (
          <div className="flex items-center gap-1 text-[11px] text-muted-foreground pt-1">
            <Folder className="size-3" />
            <span className="truncate">{note.packTitle}</span>
            {note.questionIdx !== undefined && (
              <>
                <span>·</span>
                <span>Q{note.questionIdx + 1}</span>
              </>
            )}
          </div>
        )}
      </div>
      {!selectMode && (
      <div className={cn(
        "flex items-center justify-end gap-1 mt-2 pt-2 border-t border-border transition-opacity",
        confirming ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100",
      )}>
        {onOpenInQBank && (
          <button
            onClick={onOpenInQBank}
            className="px-2 py-0.5 rounded text-[11px] text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center gap-1"
            title={t("qbank.notes.card.openInQBank")}
          >
            <ExternalLink className="size-3" />
            {t("qbank.notes.card.openInQBank")}
          </button>
        )}
        <button
          onClick={(e) => {
            e.stopPropagation();
            haptic("light");
            downloadNoteMarkdown(note);
          }}
          className="px-2 py-0.5 rounded text-[11px] text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center gap-1"
          title={t("qbank.notes.export")}
        >
          <Download className="size-3" />
          {t("qbank.notes.exportShort")}
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onRequestDelete();
          }}
          className={cn(
            "px-2 py-0.5 rounded text-[11px] transition-colors flex items-center gap-1",
            confirming
              ? "bg-destructive/10 text-destructive font-medium"
              : "text-muted-foreground hover:text-destructive hover:bg-destructive/10",
          )}
          title={t("qbank.notes.card.delete")}
        >
          <Trash2 className="size-3" />
          {confirming ? t("qbank.notes.card.confirmDelete") : t("qbank.notes.card.delete")}
        </button>
      </div>
      )}
    </div>
  );
}

/* ── Editor view ────────────────────────────────────────────────────── */

function EditorView({
  note,
  onUpdate,
  onAddTag,
  onRemoveTag,
  tagInput,
  onTagInputChange,
  folders,
  wide,
  maximized,
}: {
  note: NoteRecord | null;
  onUpdate: (patch: Partial<NoteRecord>) => void;
  onAddTag: () => void;
  onRemoveTag: (tag: string) => void;
  tagInput: string;
  onTagInputChange: (s: string) => void;
  folders: NoteFolderRecord[];
  wide?: boolean;
  maximized?: boolean;
}) {
  const { t } = useI18n();
  if (!note) return null;

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Title input + folder + tags */}
      <div className="px-4 py-3 border-b border-border space-y-2.5 shrink-0">
        <input
          value={note.title}
          onChange={(e) => onUpdate({ title: e.target.value })}
          placeholder={t("qbank.notes.editor.titlePlaceholder")}
          className="w-full bg-transparent outline-none text-base font-semibold placeholder:text-muted-foreground/60"
        />
        {/* Folder picker */}
        <div className="flex items-center gap-1.5">
          <Folder className="size-3 text-muted-foreground shrink-0" />
          <Select
            value={note.folderId ?? "unfiled"}
            onValueChange={(v) => onUpdate({ folderId: v === "unfiled" ? null : v })}
          >
            <SelectTrigger
              className="h-7 flex-1 min-w-0 text-[11px] rounded-lg border-border"
              aria-label={t("qbank.notes.editor.folder")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-h-64">
              <SelectItem value="unfiled">{t("qbank.notes.folders.unfiled")}</SelectItem>
              {folders.map((f) => (
                <SelectItem key={f.id} value={f.id}>
                  {folderPathLabel(folders, f.id)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {/* Tags */}
        <div className="flex flex-wrap items-center gap-1.5">
          <Tag className="size-3 text-muted-foreground" />
          {note.tags.map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-[11px] text-foreground"
            >
              {tag}
              <button
                onClick={() => onRemoveTag(tag)}
                className="size-3 rounded hover:bg-muted-foreground/20 flex items-center justify-center"
              >
                <X className="size-2.5" />
              </button>
            </span>
          ))}
          <input
            value={tagInput}
            onChange={(e) => onTagInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === ",") {
                e.preventDefault();
                onAddTag();
              } else if (e.key === "Backspace" && !tagInput && note.tags.length > 0) {
                onRemoveTag(note.tags[note.tags.length - 1]);
              }
            }}
            placeholder={t("qbank.notes.editor.tagPlaceholder")}
            // Single-word tags: autocorrect / autocapitalization mangles
            // them, and Enter commits the tag.
            enterKeyHint="done"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="flex-1 min-w-[80px] bg-transparent outline-none text-[11px] placeholder:text-muted-foreground"
          />
        </div>
      </div>

      {/* Body — when `wide` (fullscreen / embedded), constrain to a comfortable
          max-width and center so long-form writing stays readable.
          When `maximized` (desktop maximize toggle), use a wider max-width so
          the editor fills more of the large viewport — useful on wide monitors. */}
      <div className={`flex-1 min-h-0 p-3 ${wide ? "flex justify-center" : ""}`}>
        <div
          className={`h-full w-full ${
            wide ? (maximized ? "max-w-6xl" : "max-w-3xl") : ""
          }`}
        >
          <MilkdownEditor
            value={note.body}
            onChange={(v) => onUpdate({ body: v })}
            placeholder={t("qbank.notes.editor.placeholder")}
            className="h-full"
            // Notes is a long-form writing context — enable mermaid
            // diagrams and the persistent top formatting bar.
            // Image upload is DISABLED because notes don't have an R2
            // destination — uploads would silently fail.
            enableMermaid
            enableTopBar
            enableImageUpload={false}
            showCounters
          />
        </div>
      </div>
    </div>
  );
}
