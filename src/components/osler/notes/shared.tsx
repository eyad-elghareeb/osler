"use client";

/**
 * Shared notes building blocks.
 *
 * One home for the pieces the Notes surfaces compose: the context panels
 * (`notes-panel.tsx` — QBank session / flashcard deck / library reader) and
 * the full-page notes hub (`notes-studio.tsx`). The panel owns its shell and
 * overlay behavior; everything here is presentation + pure helpers so both
 * surfaces read and write the same stores with the same affordances.
 *
 * Layered like the house folder-module convention: pure helpers (time/paths/
 * export/folder tree) → editor state hook → leaf components. Nothing in this
 * file decides WHERE notes render.
 */

import * as React from "react";
import {
  Clock,
  Download,
  Folder,
  PenTool,
  Tag,
  Trash2,
  X,
  CheckSquare,
  Square,
  ExternalLink,
} from "lucide-react";
import { cn } from "@/lib/utils";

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
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { notes as notesStore, type NoteRecord, type NoteFolderRecord } from "@/lib/osler/storage";
import { isExternalNoteChange } from "@/lib/osler/notes-merge";
import { haptic } from "@/lib/osler/native";
import { useI18n } from "../i18n-provider";
import { MilkdownEditor } from "@/components/osler/lazy-tools";
import { downloadBlob } from "@/lib/osler/download";
import { dateLocale, type UiLang } from "@/lib/osler/i18n";
import { PluginActionMenu } from "@plugins/_host/action-menu";

/* ── Time-ago formatter ─────────────────────────────────────────────── */

export function timeAgo(ts: number, t: (k: any, p?: any) => string, lang: UiLang): string {
  const diff = Date.now() - ts;
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return t("qbank.notes.time.now");
  const min = Math.floor(sec / 60);
  if (min < 60) return t("qbank.notes.time.minAgo", { n: min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t("qbank.notes.time.hourAgo", { n: hr });
  const day = Math.floor(hr / 24);
  if (day < 7) return t("qbank.notes.time.dayAgo", { n: day });
  return new Date(ts).toLocaleDateString(dateLocale(lang));
}

/* ── Sort modes for the notes list ──────────────────────────── */

export type SortMode = "recent" | "oldest" | "title";

/** Deterministic ordering shared by the panel list and the notes hub. */
export function sortNotes(list: NoteRecord[], mode: SortMode): NoteRecord[] {
  const sorted = [...list];
  if (mode === "recent") sorted.sort((a, b) => b.updatedAt - a.updatedAt);
  else if (mode === "oldest") sorted.sort((a, b) => a.updatedAt - b.updatedAt);
  else sorted.sort((a, b) => (a.title || "").localeCompare(b.title || ""));
  return sorted;
}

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
export function downloadNoteMarkdown(note: NoteRecord): void {
  // Drawing pages export from their editor (.excalidraw/PNG/SVG) or the
  // zip below — a markdown file would be an empty lie.
  if (note.kind === "drawing") return;
  const blob = new Blob([noteToMarkdown(note)], { type: "text/markdown;charset=utf-8" });
  downloadBlob(blob, noteFileName(note));
}

/* ── Folder helpers ───────────────────────────────────────────── */

/**
 * Breadcrumb chain for a folder (root-first). Unknown ids stop the walk, and so
 * does a folder seen twice: a cyclic tree (two devices moving X under Y and Y
 * under X while offline, both accepted locally, both kept by the sync merge)
 * would otherwise spin here forever and freeze the surface that renders it.
 */
export function folderChain(folders: NoteFolderRecord[], id: string | null): NoteFolderRecord[] {
  return folderChainById(new Map(folders.map((f) => [f.id, f])), id);
}

function folderChainById(byId: Map<string, NoteFolderRecord>, id: string | null): NoteFolderRecord[] {
  const chain: NoteFolderRecord[] = [];
  const seen = new Set<string>();
  let cur = id == null ? null : byId.get(id) ?? null;
  while (cur) {
    if (seen.has(cur.id)) break;
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentId == null ? null : byId.get(cur.parentId) ?? null;
  }
  return chain;
}

/** Display path for a folder ("Parent / Child"). */
export function folderPathLabel(folders: NoteFolderRecord[], id: string | null): string {
  if (id == null) return "";
  return folderChain(folders, id).map((f) => f.name).join(" / ");
}

/**
 * Every folder's display path, computed with ONE id map. The pickers used to
 * call `folderPathLabel` inside their sort comparator (and again per rendered
 * row): each call rebuilt the id map, so sorting F folders cost
 * O(F^2 log F) map insertions - measured 621 ms for 600 folders, against
 * ~1 ms with the labels precomputed once. Same labels, cycle rule included.
 */
export function folderPathLabels(folders: NoteFolderRecord[]): Map<string, string> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const labels = new Map<string, string>();
  for (const f of folders) {
    labels.set(f.id, folderChainById(byId, f.id).map((x) => x.name).join(" / "));
  }
  return labels;
}

/** All descendant folder ids of `id` (excluding `id` itself). */
export function descendantFolderIds(folders: NoteFolderRecord[], id: string): Set<string> {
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
    // A cyclic tree walks back to the starting folder; it is not its own
    // descendant, and letting it in would put the folder inside its own subtree.
    if (cur === id || out.has(cur)) continue;
    out.add(cur);
    stack.push(...(kids.get(cur) ?? []));
  }
  return out;
}

/** Sanitize one zip path segment (folder or file base name). Exported for
 *  the folder test: a segment that is only dots ("." / "..") is a path
 *  instruction, not a name — joined into the entry path it would walk
 *  out of the extraction folder (zip slip) in extractors that honour it,
 *  and a trailing dot/space is silently mangled by Windows. */
export function zipSegment(name: string, fallback: string): string {
  const base = name.trim().replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, "-").slice(0, 80)
    .replace(/^-+|-+$/g, "").replace(/[. ]+$/g, "");
  return base && base !== "." && base !== ".." ? base : fallback;
}

/** Export notes as a `.zip` of markdown files, mirroring the folder tree
 *  (jszip lazy-loads so non-exporters never pay for it). */
async function drawingExportText(note: NoteRecord): Promise<string> {
  try {
    const [{ loadScene }, { sceneFileText }] = await Promise.all([
      import("@plugins/excalidraw/src/data"),
      import("@plugins/excalidraw/src/scene"),
    ]);
    const result = await loadScene(note.id);
    if (result.status === "ok") return sceneFileText(result.scene);
  } catch { /* plugin off / offline: fall through to the note below */ }
  return "Sketch unavailable (plugin not installed/enabled or sketch missing). "
    + "Open the drawing page in Osler with the plugin enabled to export it.\n";
}

export async function exportNotesZip(notes: NoteRecord[], folders: NoteFolderRecord[]): Promise<void> {
  const mod = await import("jszip");
  const JSZip = (mod as { default?: unknown }).default ?? mod;
  const zip = new (JSZip as any)();
  const usedPaths = new Set<string>();
  // One id map + one dir per folder: folderChain per note rebuilt the map
  // for every note in the export.
  const byId = new Map(folders.map((f) => [f.id, f]));
  const dirByFolder = new Map<string, string>();
  for (const note of notes) {
    let dir = "";
    if (note.folderId) {
      dir = dirByFolder.get(note.folderId) ?? folderChainById(byId, note.folderId).map((f) => zipSegment(f.name, "folder")).join("/");
      dirByFolder.set(note.folderId, dir);
    }
    let base = noteFileName(note).replace(/\.md$/, "");
    base = zipSegment(base, `note-${note.id.slice(0, 8)}`);
    // Drawing pages travel as .excalidraw scene files in the same folder
    // path; when the sketch is unavailable (plugin off/missing) a plain
    // note says so instead of an empty markdown file.
    const ext = note.kind === "drawing" ? "excalidraw" : "md";
    let rel = dir ? `${dir}/${base}.${ext}` : `${base}.${ext}`;
    let n = 1;
    while (usedPaths.has(rel)) {
      n += 1;
      rel = dir ? `${dir}/${base}-${n}.${ext}` : `${base}-${n}.${ext}`;
    }
    usedPaths.add(rel);
    if (note.kind === "drawing") {
      zip.file(rel, await drawingExportText(note));
    } else {
      zip.file(rel, noteToMarkdown(note));
    }
  }
  const blob = await zip.generateAsync({ type: "blob" });
  downloadBlob(blob, `osler-notes-${new Date().toISOString().slice(0, 10)}.zip`);
}

/**
 * Folder-tree indexes shared by every notes surface: id map, parent→children
 * (name-sorted), and RECURSIVE note counts per folder (descendants included —
 * the number a folder breadcrumb/card promises).
 */
export function folderIndex(folders: NoteFolderRecord[], notes: NoteRecord[]) {
  const folderById = new Map(folders.map((f) => [f.id, f]));
  // Display parent, which is the stored parent only while the chain from it
  // reaches the root. A folder whose chain is broken (dangling parent) or
  // cyclic is shown at the ROOT instead: it stays visible and movable, and the
  // renderer cannot recurse through the cycle, because a cycle member is nobody's
  // child in this map.
  const displayParent = new Map<string, string | null>();
  for (const f of folders) {
    const seen = new Set<string>([f.id]);
    let p = f.parentId ?? null;
    let parentOk = p === null;
    while (p !== null) {
      if (!folderById.has(p) || seen.has(p)) break;
      seen.add(p);
      const next = folderById.get(p)?.parentId ?? null;
      if (next === null) {
        parentOk = true;
        break;
      }
      p = next;
    }
    displayParent.set(f.id, parentOk ? f.parentId ?? null : null);
  }
  const childFolders = new Map<string | null, NoteFolderRecord[]>();
  for (const f of folders) {
    const parent = displayParent.get(f.id) ?? null;
    const arr = childFolders.get(parent) ?? [];
    arr.push(f);
    childFolders.set(parent, arr);
  }
  for (const arr of childFolders.values()) arr.sort((a, b) => a.name.localeCompare(b.name));

  const folderNoteCounts = new Map<string, number>();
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
    folderNoteCounts.set(f.id, notes.filter((n) => n.folderId != null && scope.has(n.folderId)).length);
  }
  return { folderById, childFolders, folderNoteCounts };
}

/* ── Editor draft state ─────────────────────────────────────────────── */

/**
 * Debounced-save state machine behind the note editor (title input, Milkdown
 * body, tag edits all funnel through `updateActive`). `flushSave` persists a
 * pending edit immediately — used before leaving the editor (Escape, Done,
 * Ctrl/⌘+Enter) so nothing is lost mid-flight. A timer that fires after the
 * surface unmounted still saves the final state on purpose: an unmount
 * mid-debounce must not silently drop the last ~400 ms of typing.
 */
export function useNoteDraft() {
  const [activeNote, setActiveNote] = React.useState<NoteRecord | null>(null);
  const [saving, setSaving] = React.useState(false);
  /**
   * The stored version of the open note when it changed underneath this editor
   * (a pull from another device, or the merge keeping a newer body). While this
   * is set the editor stops autosaving: writing the text on screen over a newer
   * copy would replace words the student has not seen, and swapping the text
   * under them mid-sentence is worse. They choose: load the newer version, or
   * keep what they wrote as its own note.
   */
  const [externalChange, setExternalChange] = React.useState<NoteRecord | null>(null);
  const externalChangeRef = React.useRef<NoteRecord | null>(null);
  externalChangeRef.current = externalChange;
  // A rejected write used to leave the editor on its green "Saved" check (the
  // spinner cleared only on the success path), so a note that never reached
  // IndexedDB looked saved. The editor reads this instead of guessing.
  const [saveFailed, setSaveFailed] = React.useState(false);
  const saveFailedRef = React.useRef(false);
  saveFailedRef.current = saveFailed;
  const saveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveInFlightRef = React.useRef<Promise<boolean> | null>(null);
  const saveGenerationRef = React.useRef(0);
  const activeNoteRef = React.useRef<NoteRecord | null>(null);
  activeNoteRef.current = activeNote;
  // The last version this editor loaded or saved itself - the baseline the
  // external-change watch compares storage against. The store stamps a
  // fresh updatedAt on every save, so without this the editor's own
  // autosave + continued typing reads as another device's edit and the
  // conflict banner stops autosave mid-sentence (QC flows r2).
  const baselineRef = React.useRef<NoteRecord | null>(null);

  const updateActive = React.useCallback(
    (patch: Partial<NoteRecord>) => {
      if (!activeNote) return;
      const next: NoteRecord = { ...activeNote, ...patch };
      setActiveNote(next);
      activeNoteRef.current = next;
      // A newer stored copy is waiting for a decision: keep the typing in the
      // editor, write nothing over it (see externalChange above).
      if (externalChange) return;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      setSaving(true);
      const generation = saveGenerationRef.current;
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (externalChangeRef.current || generation !== saveGenerationRef.current) { setSaving(false); return; }
        const holder: { run?: Promise<boolean> } = {};
        const run = (async (): Promise<boolean> => {
          try {
            baselineRef.current = await notesStore.save(next);
            if (generation === saveGenerationRef.current) setSaveFailed(false);
            return true;
          } catch {
            if (generation === saveGenerationRef.current) setSaveFailed(true);
            return false;
          } finally {
            if (saveInFlightRef.current === holder.run) saveInFlightRef.current = null;
            setSaving(false);
          }
        })();
        holder.run = run;
        saveInFlightRef.current = run;
      }, 400);
    },
    [activeNote, externalChange]
  );

  const cancelPendingSave = React.useCallback(async () => {
    saveGenerationRef.current += 1;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    setSaveFailed(false);
    setSaving(false);
    // An already-running write cannot be un-sent; delete must wait for it
    // to land first or it resurrects the note over the tombstone.
    if (saveInFlightRef.current) await saveInFlightRef.current.catch(() => false);
  }, []);

  const flushSave = React.useCallback(async (): Promise<boolean> => {
    if (externalChangeRef.current) return false;
    if (saveInFlightRef.current && !(await saveInFlightRef.current)) return false;
    if (!saveTimerRef.current && !saveFailedRef.current) return true;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    const note = activeNoteRef.current;
    if (!note) return true;
    setSaving(true);
    try {
      baselineRef.current = await notesStore.save(note);
      setSaveFailed(false);
      return true;
    } catch {
      setSaveFailed(true);
      return false;
    } finally {
      setSaving(false);
    }
  }, []);

  /** Re-run the write that failed, not the load: the note in the editor is the
   *  newest state, and it is the thing that did not reach storage. */
  const retrySave = React.useCallback(async () => {
    const note = activeNoteRef.current;
    if (!note) return;
    setSaving(true);
    try {
      baselineRef.current = await notesStore.save(note);
      setSaveFailed(false);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }, []);

  // Watch the stored note behind the editor. A pull, a merge or another tab
  // can replace it while the student is typing; this is the only place that
  // sees it happen.
  React.useEffect(() => {
    const id = activeNote?.id;
    if (!id) {
      setExternalChange(null);
      return;
    }
    // A newly opened note resets the baseline to the version just loaded;
    // from then on only this editor's own saves move it.
    if (baselineRef.current?.id !== id) baselineRef.current = activeNoteRef.current;
    const check = async () => {
      const stored = await notesStore.get(id).catch(() => null);
      const open = activeNoteRef.current;
      if (!open || open.id !== id) return;
      // Compare against the baseline (loaded / last own save), not the
      // typing: the editor's own debounced save moves updatedAt too, and
      // that is not news.
      if (!stored || !isExternalNoteChange(open, stored, baselineRef.current)) return;
      setExternalChange((prev) => (prev && prev.updatedAt >= stored.updatedAt ? prev : stored));
    };
    void check();
    const unsub = notesStore.subscribe(() => void check());
    return unsub;
  }, [activeNote?.id]);

  /** Take the newer stored version, dropping the text on screen. */
  const loadExternalChange = React.useCallback(async () => {
    const stored = externalChange;
    if (!stored) return;
    await cancelPendingSave();
    baselineRef.current = await notesStore.save(stored).catch(() => stored);
    setActiveNote(stored);
    activeNoteRef.current = stored;
    setExternalChange(null);
    setSaveFailed(false);
  }, [externalChange, cancelPendingSave]);

  /**
   * Keep what was written: it becomes its own note pointing at the original,
   * and the newer stored version becomes the open note. Nothing is discarded
   * and nothing is overwritten.
   */
  const keepMineAsCopy = React.useCallback(async () => {
    await cancelPendingSave();
    const stored = externalChange;
    const mine = activeNoteRef.current;
    if (!stored || !mine) return;
    const copy: NoteRecord = {
      ...mine,
      id: `${mine.id}::conflict::${stored.updatedAt}`,
      conflictOf: mine.id,
      updatedAt: stored.updatedAt,
    };
    await notesStore.save(copy).catch(() => {});
    baselineRef.current = stored;
    setActiveNote(stored);
    activeNoteRef.current = stored;
    setExternalChange(null);
    setSaveFailed(false);
  }, [externalChange, cancelPendingSave]);

  return {
    activeNote,
    setActiveNote,
    saving,
    saveFailed,
    updateActive,
    flushSave,
    cancelPendingSave,
    retrySave,
    externalChange,
    loadExternalChange,
    keepMineAsCopy,
  };
}

/* ── Selection bar / move picker ────────────────────────────────────── */

export function MoveDestinationMenu({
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
  const pathLabels = React.useMemo(() => folderPathLabels(folders), [folders]);
  const options = folders
    .filter((f) => !excludeIds?.has(f.id))
    .sort((a, b) => (pathLabels.get(a.id) ?? "").localeCompare(pathLabels.get(b.id) ?? ""));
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
              <span className="truncate"><bdi>{f.name}</bdi></span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function SelectionBar({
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
      <span className="text-2xs font-semibold text-primary tabular-nums px-1">
        {t("qbank.notes.selectedN", { n: selectedCount })}
      </span>
      <button
        onClick={onSelectAllVisible}
        className="px-2 py-1 rounded-md text-2xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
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
              className="px-2 py-1 rounded-md text-2xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors disabled:pointer-events-none disabled:opacity-50"
              title={t("qbank.notes.folders.moveTo")}
            >
              {t("qbank.notes.move")}
            </button>
          }
        />
        <button
          onClick={onExportSelected}
          disabled={selectedCount === 0}
          className="px-2 py-1 rounded-md text-2xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors disabled:pointer-events-none disabled:opacity-50 flex items-center gap-1"
        >
          <Download className="size-3" />
          {t("qbank.notes.exportShort")}
        </button>
        <button
          onClick={onRequestBulkDelete}
          disabled={selectedCount === 0}
          className={cn(
            "px-2 py-1 rounded-md text-2xs font-medium transition-colors flex items-center gap-1 disabled:pointer-events-none disabled:opacity-50",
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

/* ── Swipe gate ─────────────────────────────────────────────────────── */

/**
 * Blocks the page layer's swipe-back pan for presses on drag cards AND
 * arms the page-level drag from that press. framer-motion's pan listens
 * for pointerdown NATIVELY on the layer ancestors, while React dispatches
 * its synthetic bubble handlers from a delegated listener on the root
 * container — so a capture-phase stopPropagation at the card root kills
 * the ancestor pan but ALSO the React dispatch, and the card's own
 * onPointerDown would never fire (the "drag stopped working" bug). The
 * gate therefore does both halves natively: it hands the raw pointer
 * event to the page's press handler FIRST, then stops propagation to keep
 * the pan asleep. Taps still land — pointerup/click dispatch is a
 * separate event — and select-none on the card root keeps iOS's
 * long-press callout away.
 */
export function useDragPressGate(
  pointerDown: ((e: React.PointerEvent) => void) | undefined,
): React.RefObject<HTMLDivElement | null> {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const cbRef = React.useRef(pointerDown);
  cbRef.current = pointerDown;
  React.useEffect(() => {
    const el = ref.current;
    if (!el || !cbRef.current) return;
    const onDown = (e: PointerEvent) => {
      cbRef.current?.(e as unknown as React.PointerEvent);
      e.stopPropagation();
    };
    el.addEventListener("pointerdown", onDown, true);
    return () => el.removeEventListener("pointerdown", onDown, true);
  }, []);
  return ref;
}

/* ── Note card ──────────────────────────────────────────────────────── */

export function NoteCard({
  note,
  onOpen,
  onRequestDelete,
  confirming,
  folderName,
  selectMode,
  selected,
  onToggleSelect,
  onOpenInQBank,
  onDragPointerDown,
  dragGhosting,
  drawingLocked,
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
  /** Page-level organize (notes hub): the hub arms its tracker-style pointer
   *  drag from the card; the card itself stays a plain tap surface. */
  onDragPointerDown?: (e: React.PointerEvent) => void;
  dragGhosting?: boolean;
  /** Drawing page while the plugin is disabled/absent: dimmed, locked. */
  drawingLocked?: boolean;
}) {
  const { t, lang } = useI18n();
  const isDrawing = note.kind === "drawing";
  const gateRef = useDragPressGate(onDragPointerDown);
  const preview = React.useMemo(() => {
    const body = note.body || "";
    // Strip markdown for preview — including the callout blockquote's
    // `[!type]` opening line (the editor hides it; cards must too).
    return body
      .replace(/^#+\s+/gm, "")
      .replace(/\*\*/g, "")
      .replace(/\*/g, "")
      .replace(/`/g, "")
      .replace(/\[(.*?)\]\(.*?\)/g, "$1")
      .replace(/^\s*[-+]\s+/gm, "")
      .replace(/^\s*\d+\.\s+/gm, "")
      .replace(/^[ \t]*>[ \t]*\[![a-z-]+\][+-]?\s*/gim, "")
      .replace(/^\s*>\s+/gm, "")
      .replace(/\n+/g, " ")
      .trim()
      .slice(0, 120);
  }, [note.body]);

  return (
    <div
      ref={gateRef}
      className={cn(
        "group rounded-xl border bg-card hover:border-primary/40 hover:bg-primary/5 transition-colors p-3 cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 active:bg-primary/[0.07] active:border-primary/40",
        confirming ? "border-destructive/40" : selected ? "border-primary/50 bg-primary/5" : "border-border",
        dragGhosting && "opacity-40",
        drawingLocked && "opacity-60 saturate-50",
      )}
      role="button"
      tabIndex={0}
      aria-label={note.title || t(isDrawing ? "drawing.untitled" : "qbank.notes.card.untitled")}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.repeat) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (selectMode) onToggleSelect?.();
          else onOpen();
        }
      }}
    >
      <div onClick={selectMode ? onToggleSelect : onOpen} className="space-y-1">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-2 flex-1 min-w-0">
            {selectMode && (
              <span className={cn("shrink-0 mt-0.5", selected ? "text-primary" : "text-muted-foreground")}>
                {selected ? <CheckSquare className="size-4" /> : <Square className="size-4" />}
              </span>
            )}
            <h4 className="text-sm font-semibold truncate flex-1">
              {note.title || <span className="italic text-muted-foreground">{t(isDrawing ? "drawing.untitled" : "qbank.notes.card.untitled")}</span>}
            </h4>
            {isDrawing && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-1.5 py-0.5 text-2xs font-medium text-primary">
                <PenTool className="size-3" aria-hidden />
                {t("drawing.badge")}
              </span>
            )}
          </div>
          <div className="flex items-center gap-0.5 text-2xs text-muted-foreground shrink-0">
            <Clock className="size-3" />
            <span>{timeAgo(note.updatedAt, t, lang)}</span>
          </div>
        </div>
        {isDrawing ? (
          <div
            aria-hidden
            className="flex h-14 items-center justify-center rounded-lg border border-dashed border-border bg-muted/40 text-muted-foreground"
            style={{ backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1px)", backgroundSize: "12px 12px" }}
          >
            <PenTool className="size-5" />
          </div>
        ) : preview && (
          <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed">
            {preview}
          </p>
        )}
        {note.tags.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-1">
            {note.tags.slice(0, 4).map((tag) => (
              <span
                key={tag}
                className="px-1.5 py-0.5 rounded-xs text-2xs bg-muted text-muted-foreground"
              >
                {tag}
              </span>
            ))}
            {note.tags.length > 4 && (
              <span className="text-2xs text-muted-foreground">
                +{note.tags.length - 4}
              </span>
            )}
          </div>
        )}
        {folderName && (
          <div className="flex items-center gap-1 text-2xs text-muted-foreground pt-1">
            <Folder className="size-3" />
            <span className="truncate">{folderName}</span>
          </div>
        )}
        {note.packTitle && (
          <div className="flex items-center gap-1 text-2xs text-muted-foreground pt-1">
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
        confirming ? "opacity-100" : "[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100 focus-within:opacity-100",
      )}>
        {onOpenInQBank && (
          <button
            onClick={onOpenInQBank}
            className="px-2 py-0.5 rounded-xs text-2xs text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center gap-1"
            title={t("qbank.notes.card.openInQBank")}
          >
            <ExternalLink className="size-3" />
            {t("qbank.notes.card.openInQBank")}
          </button>
        )}
        {!isDrawing && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            haptic("light");
            downloadNoteMarkdown(note);
          }}
          className="px-2 py-0.5 rounded-xs text-2xs text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center gap-1"
          title={t("qbank.notes.export")}
        >
          <Download className="size-3" />
          {t("qbank.notes.exportShort")}
        </button>
        )}
        <button
          onClick={(e) => {
            e.stopPropagation();
            onRequestDelete();
          }}
          className={cn(
            "px-2 py-0.5 rounded-xs text-2xs transition-colors flex items-center gap-1",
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

export function EditorView({
  note,
  onUpdate,
  onAddTag,
  onRemoveTag,
  tagInput,
  onTagInputChange,
  folders,
  wide,
  maximized,
  conflict,
  autoFocusTitle,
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
  /** Focus the title on mount. Set only for a note the student just
   *  created: without it, typing right after New note went nowhere
   *  (focus stayed on <body>) and an empty note was autosaved. Opening
   *  an existing note must not steal focus or pop the keyboard. */
  autoFocusTitle?: boolean;
  /** Set when the stored note moved underneath this editor: autosave is held
   *  until the student picks one of these (see useNoteDraft). */
  conflict?: { onLoadNewer: () => void; onKeepMine: () => void };
}) {
  const { t } = useI18n();
  const pathLabels = React.useMemo(() => folderPathLabels(folders), [folders]);
  const rootRef = React.useRef<HTMLDivElement>(null);
  // Enter in the title hands over to the body editor, but that editor is
  // a lazy chunk: a fast create -> title -> Enter lands before Milkdown
  // mounts, the focus query found nothing, and the body text the student
  // typed next appended itself to the TITLE (measured in Chromium, QC
  // flows r4 — stored title "…Body …", body empty, 3/3). While the
  // handover is pending, title edits are diverted into a buffer that is
  // flushed into the body the moment the editor mounts and takes focus.
  // The pending handover is bound to the note it started on (review r5):
  // EditorView is reused across notes (no key at either surface), so an
  // unbound buffer flushed through the latest onUpdate landed the typed
  // body text in whichever note was open when the editor mounted — or
  // vanished when the editor closed first, since the unmount cleanup
  // only cleared the timer.
  const bodyHandoverRef = React.useRef<{ noteId: string; baseBody: string; buffer: string; timer: number } | null>(null);
  const latestRef = React.useRef({ note, onUpdate });
  latestRef.current = { note, onUpdate };
  // The note the buffer belongs to is no longer open: append it to that
  // note in the store instead of the open one. Delayed past the 400ms
  // autosave debounce so the stored copy already holds the title the
  // student typed before Enter. "Already landed" is judged against the
  // body the handover started from (review r6): an endsWith(buffer)
  // check silently dropped the typed text whenever the old body happened
  // to end with the same characters, and a note deleted inside the delay
  // got the buffer written into its tombstone.
  const flushOrphanHandover = React.useCallback((pending: { noteId: string; baseBody: string; buffer: string }) => {
    if (!pending.buffer) return;
    window.setTimeout(() => {
      void (async () => {
        const stored = await notesStore.get(pending.noteId).catch(() => null);
        if (stored && !stored.deletedAt && stored.body !== pending.baseBody + pending.buffer) {
          await notesStore.save({ ...stored, body: stored.body + pending.buffer }).catch(() => {});
        }
      })();
    }, 600);
  }, []);
  const flushBodyHandover = React.useCallback((focus: boolean) => {
    const pending = bodyHandoverRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    bodyHandoverRef.current = null;
    const { note: current, onUpdate: update } = latestRef.current;
    if (!current || current.id !== pending.noteId) {
      flushOrphanHandover(pending);
      return;
    }
    if (pending.buffer) update({ body: current.body + pending.buffer });
    if (focus) {
      rootRef.current
        ?.querySelector<HTMLElement>(".ProseMirror[contenteditable='true']")
        ?.focus();
    }
  }, [flushOrphanHandover]);
  const handOverToBody = React.useCallback(() => {
    const editor = rootRef.current
      ?.querySelector<HTMLElement>(".ProseMirror[contenteditable='true']");
    if (editor) {
      editor.focus();
      return;
    }
    if (bodyHandoverRef.current) return;
    const startNote = latestRef.current.note;
    if (!startNote) return;
    const noteId = startNote.id;
    const deadline = Date.now() + 5_000;
    const poll = () => {
      const mounted = rootRef.current
        ?.querySelector<HTMLElement>(".ProseMirror[contenteditable='true']");
      if (mounted) {
        flushBodyHandover(true);
        return;
      }
      if (Date.now() > deadline) {
        // The chunk never arrived: keep the typed text in the body
        // rather than losing it or leaving it in the title.
        flushBodyHandover(false);
        return;
      }
      if (bodyHandoverRef.current) {
        bodyHandoverRef.current.timer = window.setTimeout(poll, 50);
      }
    };
    bodyHandoverRef.current = { noteId, baseBody: startNote.body, buffer: "", timer: window.setTimeout(poll, 50) };
  }, [flushBodyHandover]);
  // Switching notes (or closing to the list) mid-handover: the buffer
  // belongs to the note that just left, never the one arriving.
  const openNoteId = note?.id ?? null;
  React.useEffect(() => {
    const pending = bodyHandoverRef.current;
    if (pending && pending.noteId !== openNoteId) {
      window.clearTimeout(pending.timer);
      bodyHandoverRef.current = null;
      flushOrphanHandover(pending);
    }
  }, [openNoteId, flushOrphanHandover]);
  React.useEffect(() => () => {
    const pending = bodyHandoverRef.current;
    if (pending) {
      window.clearTimeout(pending.timer);
      bodyHandoverRef.current = null;
      flushOrphanHandover(pending);
    }
  }, [flushOrphanHandover]);
  if (!note) return null;

  return (
    <div ref={rootRef} className="flex flex-col flex-1 min-h-0">
      {conflict && (
        <div
          role="status"
          className={cn(
            "shrink-0 border-b border-warning/40 bg-warning/10 text-xs",
            wide ? "px-5 py-3" : "px-4 py-2.5",
          )}
        >
          <p className="font-semibold text-warning">{t("notes.conflict.title")}</p>
          <p className="mt-0.5 text-muted-foreground">{t("notes.conflict.body")}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={conflict.onLoadNewer}>
              {t("notes.conflict.loadNewer")}
            </Button>
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={conflict.onKeepMine}>
              {t("notes.conflict.keepMine")}
            </Button>
          </div>
        </div>
      )}
      {/* Title input + folder + tags */}
      <div className={cn("border-b border-border space-y-2.5 shrink-0", wide ? "px-5 py-4" : "px-4 py-3")}>
        <div className="flex items-center gap-1.5">
        <input aria-label={t("qbank.notes.editor.titlePlaceholder")}
          autoFocus={autoFocusTitle}
          value={note.title}
          onChange={(e) => {
            const pending = bodyHandoverRef.current;
            if (pending && pending.noteId === note.id) {
              // Handover in flight: this keystroke belongs to the body.
              // Diff against the title rather than requiring a prefix:
              // an arrow-key caret mid-title inserts inside it, and the
              // old prefix checks dropped that keystroke outright
              // (review r5). Inserted text joins the buffer wherever
              // the caret sat; a deletion shrinks the buffer instead
              // of eating title characters.
              const value = e.target.value;
              const title = note.title;
              let start = 0;
              while (start < title.length && start < value.length && title[start] === value[start]) start++;
              let endTitle = title.length;
              let endValue = value.length;
              while (endTitle > start && endValue > start && title[endTitle - 1] === value[endValue - 1]) {
                endTitle--;
                endValue--;
              }
              const inserted = value.slice(start, endValue);
              const removed = endTitle - start;
              if (inserted) pending.buffer += inserted;
              else if (removed) {
                pending.buffer = pending.buffer.slice(
                  0, Math.max(0, pending.buffer.length - removed),
                );
              }
              return;
            }
            onUpdate({ title: e.target.value });
          }}
          onMouseDown={() => flushBodyHandover(false)}
          onKeyDown={(e) => {
            // Title is one line: Enter hands over to the body editor
            // instead of doing nothing, so create -> type title -> Enter
            // -> type body is one uninterrupted flow.
            if (e.key !== "Enter") return;
            e.preventDefault();
            handOverToBody();
          }}
          placeholder={t("qbank.notes.editor.titlePlaceholder")}
          className={cn(
            "min-w-0 flex-1 min-h-9 bg-transparent outline-none placeholder:text-muted-foreground/60",
            wide ? "text-lg font-bold tracking-tight" : "text-base font-semibold",
          )}
        />
        {/* Generic notes-editor plugin actions (ui.notesActions): the
            menu renders nothing without a consented action, carries
            only the note id, and hides in restricted sessions. The
            official drawing widget keeps its own New-note entry. */}
        <PluginActionMenu surface="notes" context={{ noteId: note.id }} />
        </div>
        {/* Folder picker */}
        <div className="flex items-center gap-1.5">
          <Folder className="size-3 text-muted-foreground shrink-0" />
          <Select
            value={note.folderId ?? "unfiled"}
            onValueChange={(v) => onUpdate({ folderId: v === "unfiled" ? null : v })}
          >
            <SelectTrigger
              className="h-9 flex-1 min-w-0 text-xs rounded-lg border-border"
              aria-label={t("qbank.notes.editor.folder")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-h-64">
              <SelectItem value="unfiled">{t("qbank.notes.folders.unfiled")}</SelectItem>
              {folders.map((f) => (
                <SelectItem key={f.id} value={f.id}>
                  {pathLabels.get(f.id) ?? ""}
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
              className="inline-flex items-center gap-1 ps-2 pe-1 py-0.5 rounded-full bg-muted text-xs text-foreground"
            >
              {tag}
              <button
                onClick={() => onRemoveTag(tag)}
                aria-label={t("notes.page.removeTag")}
                className="size-6 rounded-full hover:bg-muted-foreground/20 flex items-center justify-center"
              >
                <X className="size-3.5" />
              </button>
            </span>
          ))}
          <input aria-label={t("qbank.notes.editor.tagPlaceholder")}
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
            className="flex-1 min-w-[80px] min-h-8 bg-transparent outline-none text-sm placeholder:text-muted-foreground"
          />
        </div>
      </div>

      {/* Body — when `wide` (fullscreen / embedded), constrain to a comfortable
          max-width and center so long-form writing stays readable.
          When `maximized` (desktop maximize toggle), use a wider max-width so
          the editor fills more of the large viewport — useful on wide monitors. */}
      <div className={cn("flex-1 min-h-0", wide ? "flex justify-center p-4" : "p-3")}>
        <div
          className={cn(
            "h-full w-full",
            wide && (maximized ? "max-w-6xl" : "max-w-3xl"),
          )}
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
            enableNoteInsert
            enableTopBar
            enableImageUpload={false}
            showCounters
          />
        </div>
      </div>
    </div>
  );
}
