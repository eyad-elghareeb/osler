"use client";

/**
 * File Explorer — the center pane of the Content Studio.
 *
 * Renders the contents of the currently-selected folder (or category root)
 * in either grid or list mode, with file-explorer-style interactions:
 *
 *   - Single-click selects a file.
 *   - Tapping the already-selected item opens it (touch-friendly — no
 *     double-click / double-tap timing needed); double-click still works
 *     as a fallback and is deduped against the tap-to-open.
 *   - Ctrl/Cmd+click toggles a file in the multi-selection.
 *   - Shift+click extends the selection from the anchor to the clicked file.
 *   - Ctrl/Cmd+A selects all files in the current view.
 *   - Esc clears the selection.
 *   - Enter opens the anchor file.
 *   - F2 starts inline rename (falls back to the rename dialog).
 *   - Delete moves the anchor file to the trash (with a confirm dialog).
 *
 * The explorer also accepts drag-and-dropped files (forwarded to the parent
 * for staging) and renders an empty-state placeholder when the folder is
 * empty.
 *
 * UI primitives (NodeIcon, NodeBadges) are imported from `./ui` so this
 * file stays focused on selection logic + rendering, not on badge styling.
 */

import * as React from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Inbox, Loader2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { haptic } from "@/lib/osler/native";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import { walkDropEntries } from "@/components/osler/admin/content-dropzone";
import { STATUS_BADGE, formatSize, formatRelativeTime, findNodeInTree, folderPathOf, type ViewMode, isDraftsFolder } from "./types";
import { ExplorerContextMenu } from "./explorer-context-menu";
import { TreeView } from "./tree-view";
import { NodeIcon, NodeBadges, folderIconCls, folderTileCls, folderRowCls } from "./ui";
import { PaidBadge, packIdOfNode } from "./paid-pack";
import {
  nextExplorerSort,
  parseExplorerSort,
  serializeExplorerSort,
  sortExplorerItems,
  type ExplorerSort,
  type ExplorerSortKey,
} from "./explorer-sort";
import { readLocal, removeLocal, writeLocal } from "@/lib/osler/local";
import type { AdminBilling } from "@/components/osler/admin/admin-api";

// ── Types ───────────────────────────────────────────────────────────────────

export interface FileExplorerProps {
  items: ContentTreeNode[];
  /** Full category trees, used by tree view mode to render every level. */
  treeRoots: ContentTreeNode[];
  /** Shared toolbar search query, forwarded to the tree view. */
  query: string;
  selectedIds: Set<string>;
  onSelectionChange: (ids: Set<string>) => void;
  onOpen: (node: ContentTreeNode) => void;
  onOpenFolder: (node: ContentTreeNode) => void;
  viewMode: ViewMode;
  loading?: boolean;
  canManage: boolean;
  /** Paid state for pack badges, scoped to the active batch. */
  billing?: AdminBilling | null;
  cohortId?: string | null;
  /** Files dropped into the explorer's empty area. `targetPath` is the folder
   *  they resolved to (the currently open folder, or a category when dropped
   *  on a category tile). When undefined, the parent opens its upload dialog. */
  onDropFiles?: (files: File[], paths: Map<File, string>, targetPath?: string) => void;
  /** Full path of the folder currently open (used to resolve container drops). */
  dropTargetPath?: string;
  contextActions: ContextMenuActions;
  className?: string;
}

export interface ContextMenuActions {
  onOpen: (node: ContentTreeNode) => void;
  onRename: (node: ContentTreeNode) => void;
  onDelete: (node: ContentTreeNode) => void;
  onMove?: (node: ContentTreeNode | ContentTreeNode[]) => void;
  onDuplicate: (node: ContentTreeNode) => void;
  onDownload: (node: ContentTreeNode) => void;
  /** Download a whole folder as a zip. */
  onDownloadFolder?: (node: ContentTreeNode) => void;
  /** Download managed pack(s) as an offline-editable bundle. */
  onExport?: (node: ContentTreeNode) => void;
  onPromote: (node: ContentTreeNode) => void;
  onPublishStaged: (node: ContentTreeNode) => void;
  onDiscardStaged: (node: ContentTreeNode) => void;
  onNewFile: (parentPath: string) => void;
  onNewFolder: (parentPath: string) => void;
  onNewContent?: () => void;
  onUpload?: () => void;
  onSearch?: () => void;
  onSelectAll?: () => void;
  onConvert: (node: ContentTreeNode) => void;
  onPublish?: (node: ContentTreeNode) => void;
  onUnpublish?: (node: ContentTreeNode) => void;
  /** Adopt unregistered files under one folder (folder context menu). */
  onBackfillFolder?: (node: ContentTreeNode) => void;
  /** Pin a folder for quick access (folder context menu). */
  onPinFolder?: (node: ContentTreeNode) => void;
  /** Whether a folder is currently pinned. */
  isFolderPinned?: (node: ContentTreeNode) => boolean;
  /** Move a folder/pack one position earlier among its siblings. */
  onMoveUp?: (node: ContentTreeNode) => void;
  /** Move a folder/pack one position later among its siblings. */
  onMoveDown?: (node: ContentTreeNode) => void;
  /** False at a boundary — the menu item is hidden rather than inert. */
  canMoveUp?: (node: ContentTreeNode) => boolean;
  canMoveDown?: (node: ContentTreeNode) => boolean;
  /** A reorder write is in flight. */
  reordering?: boolean;
}

// ── Component ───────────────────────────────────────────────────────────────

export function FileExplorer({
  items: rawItems, treeRoots, query, selectedIds, onSelectionChange, onOpen, onOpenFolder,
  viewMode, loading, canManage, billing, cohortId, onDropFiles, dropTargetPath,
  contextActions, className,
}: FileExplorerProps) {
  const { t, lang } = useI18n();
  const anchorRef = React.useRef<number | null>(null);
  // Column sort (#1201), persisted like the view mode. Applied here, once,
  // so grid inherits the order and selection/keyboard indices match the
  // rows on screen; tree view keeps hierarchy order. Null = authored.
  const [sort, setSort] = React.useState<ExplorerSort | null>(() =>
    parseExplorerSort(readLocal("osler-studio-sort")),
  );
  const cycleSort = React.useCallback((key: ExplorerSortKey) => {
    haptic("selection");
    setSort((prev) => {
      const next = nextExplorerSort(prev, key);
      if (next) writeLocal("osler-studio-sort", serializeExplorerSort(next));
      else removeLocal("osler-studio-sort");
      return next;
    });
    anchorRef.current = null;
  }, []);
  const items = React.useMemo(
    () => sortExplorerItems(rawItems, sort, lang),
    [rawItems, sort, lang],
  );
  const containerRef = React.useRef<HTMLDivElement>(null);
  const [dragOver, setDragOver] = React.useState(false);
  const [contextNode, setContextNode] = React.useState<ContentTreeNode | null>(null);

  // Dedupe rapid open triggers: tap-to-open on an already-selected item and
  // the native dblclick event can fire back-to-back for the same node — the
  // second open is a no-op navigation, so swallow it within a short window.
  const lastOpenRef = React.useRef<{ id: string; at: number }>({ id: "", at: 0 });
  const openDeduped = React.useCallback((node: ContentTreeNode) => {
    const now = Date.now();
    if (lastOpenRef.current.id === node.id && now - lastOpenRef.current.at < 600) return;
    lastOpenRef.current = { id: node.id, at: now };
    (node.kind === "folder" ? onOpenFolder : onOpen)(node);
  }, [onOpen, onOpenFolder]);

  // ── Selection helpers ──────────────────────────────────────────────────
  const selectSingle = (idx: number, node: ContentTreeNode) => {
    anchorRef.current = idx;
    onSelectionChange(new Set([node.id]));
  };
  const toggleInSelection = (idx: number, node: ContentTreeNode) => {
    anchorRef.current = idx;
    const next = new Set(selectedIds);
    if (next.has(node.id)) next.delete(node.id);
    else next.add(node.id);
    onSelectionChange(next);
  };
  const selectRange = (idx: number) => {
    const anchor = anchorRef.current ?? 0;
    const start = Math.min(anchor, idx);
    const end = Math.max(anchor, idx);
    const next = new Set(selectedIds);
    for (let i = start; i <= end; i++) if (items[i]) next.add(items[i].id);
    onSelectionChange(next);
  };

  // ── Keyboard navigation ────────────────────────────────────────────────
  function handleKeyDown(e: React.KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key === "a") {
      e.preventDefault();
      onSelectionChange(new Set(items.map((i) => i.id)));
      return;
    }
    if (e.key === "Escape") { e.preventDefault(); onSelectionChange(new Set()); return; }
    if (items.length === 0) return;
    const curIdx = anchorRef.current ?? 0;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      e.preventDefault();
      const nextIdx = Math.min(items.length - 1, curIdx + 1);
      anchorRef.current = nextIdx;
      selectSingle(nextIdx, items[nextIdx]);
    } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      const nextIdx = Math.max(0, curIdx - 1);
      anchorRef.current = nextIdx;
      selectSingle(nextIdx, items[nextIdx]);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const node = items[curIdx];
      if (node) (node.kind === "folder" ? onOpenFolder : onOpen)(node);
    } else if (e.key === "F2") {
      e.preventDefault();
      const node = items[curIdx];
      if (node && canManage) contextActions.onRename(node);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      const node = items[curIdx];
      if (node && canManage) contextActions.onDelete(node);
    }
  }

  // ── Drag-and-drop ──────────────────────────────────────────────────────
  function handleDragOver(e: React.DragEvent) {
    if (!onDropFiles) return;
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDragOver(true);
    }
  }
  function handleDragLeave(e: React.DragEvent) {
    if (!containerRef.current?.contains(e.relatedTarget as Node)) setDragOver(false);
  }
  async function handleDrop(e: React.DragEvent) {
    if (!onDropFiles) return;
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    // Walk entries so a dropped folder keeps its internal structure.
    const { files, paths } = await walkDropEntries(e.dataTransfer);
    if (files.length > 0) onDropFiles(files, paths, dropTargetPath || undefined);
    setDragOver(false);
  }

  /** Shared collection helper for drops that land directly on a folder tile:
   *  resolves to that folder's path so the parent stages into it even when a
   *  different folder is open. */
  async function collectDropOnFolder(
    e: React.DragEvent,
    folderNode: ContentTreeNode,
  ): Promise<void> {
    if (!onDropFiles) return;
    e.preventDefault();
    e.stopPropagation();
    const { files, paths } = await walkDropEntries(e.dataTransfer);
    if (files.length > 0) onDropFiles(files, paths, folderPathOf(folderNode));
  }

  // ── Container-level right-click handler ────────────────────────────────
  function handleContextMenu(e: React.MouseEvent) {
    const row = (e.target as HTMLElement).closest("[data-node-id]") as HTMLElement | null;
    if (!row) { setContextNode(null); return; }
    const id = row.dataset.nodeId;
    const node = id
      ? items.find((n) => n.id === id) ?? findNodeInTree(treeRoots, id)
      : undefined;
    // An unresolvable row must clear the previous node, not keep it:
    // the menu would offer Delete/Rename for a node the cursor is not on.
    setContextNode(node ?? null);
    // Right-click selects what it acts on (unless it is part of the
    // current multi-selection), so the highlighted row and the menu
    // never disagree about the target.
    if (node && !selectedIds.has(node.id)) onSelectionChange(new Set([node.id]));
  }

  const sharedProps = {
    // Radix owns the touch long-press here (700ms); the app-wide menu
    // synthesizes its own at 500ms, so without this both menus open.
    "data-suppress-ctx-longpress": true,
    ref: containerRef,
    onDragOver: handleDragOver,
    onDragLeave: handleDragLeave,
    onDrop: handleDrop,
    onKeyDown: handleKeyDown,
    tabIndex: 0,
    className: cn(
      "relative flex h-full flex-col overflow-hidden outline-none",
      dragOver && "bg-primary/5 ring-2 ring-inset ring-primary/30",
      className,
    ),
  };

  // ── Render: empty state ────────────────────────────────────────────────
  if (items.length === 0 && !loading) {
    return (
      <ContextMenu>
      <ContextMenuTrigger asChild>
      <div {...sharedProps} onContextMenu={handleContextMenu} className={cn(sharedProps.className, "items-center justify-center gap-2 p-8 text-center")}>
        <div className="osler-empty__icon"><Inbox className="size-6" /></div>
        <div>
          <p className="osler-empty__title text-sm">{t("admin.studio.empty")}</p>
          <p className="osler-empty__body text-xs">{t("admin.studio.emptyDesc")}</p>
        </div>
        {dragOver && <p className="text-xs font-medium text-primary">{t("admin.studio.dropToUpload")}</p>}
      </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ExplorerContextMenu node={contextNode} canManage={canManage} actions={contextActions} />
      </ContextMenuContent>
      </ContextMenu>
    );
  }

  // ── Render: list or grid ───────────────────────────────────────────────
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          {...sharedProps}
          onContextMenu={handleContextMenu}
          role="listbox"
          aria-multiselectable
        >
          {viewMode === "tree" ? (
            <TreeView
              roots={treeRoots}
              billing={billing}
              cohortId={cohortId}
              selectedIds={selectedIds}
              onSelect={(node) => {
                anchorRef.current = -1;
                onSelectionChange(new Set([node.id]));
              }}
              onOpen={openDeduped}
              query={query}
              onDropOnFolder={onDropFiles ? collectDropOnFolder : undefined}
            />
          ) : viewMode === "grid" ? (
            <GridView
              items={items}
              billing={billing}
              cohortId={cohortId}
              selectedIds={selectedIds}
              onSelectSingle={selectSingle}
              onToggle={toggleInSelection}
              onSelectRange={selectRange}
              onOpenFolder={openDeduped}
              onOpen={openDeduped}
              onDropOnFolder={onDropFiles ? collectDropOnFolder : undefined}
            />
          ) : (
            <ListView
              sort={sort}
              onSort={cycleSort}
              items={items}
              billing={billing}
              cohortId={cohortId}
              selectedIds={selectedIds}
              onSelectSingle={selectSingle}
              onToggle={toggleInSelection}
              onSelectRange={selectRange}
              onOpenFolder={openDeduped}
              onOpen={openDeduped}
              onDropOnFolder={onDropFiles ? collectDropOnFolder : undefined}
            />
          )}

          {loading && (
            <div
              role="status"
              aria-label={t("common.loading")}
              className="absolute inset-0 z-20 flex items-center justify-center bg-background/60 backdrop-blur-sm"
            >
              <Loader2 className="size-5 animate-spin text-primary" aria-hidden />
            </div>
          )}
          </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ExplorerContextMenu node={contextNode} canManage={canManage} actions={contextActions} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

// ── Grid view ───────────────────────────────────────────────────────────────

interface ItemViewProps {
  items: ContentTreeNode[];
  billing?: AdminBilling | null;
  cohortId?: string | null;
  selectedIds: Set<string>;
  onSelectSingle: (idx: number, node: ContentTreeNode) => void;
  onToggle: (idx: number, node: ContentTreeNode) => void;
  onSelectRange: (idx: number) => void;
  onOpenFolder: (node: ContentTreeNode) => void;
  onOpen: (node: ContentTreeNode) => void;
  /** Called when files are dropped on a folder tile — stages into that folder. */
  onDropOnFolder?: (e: React.DragEvent, node: ContentTreeNode) => void;
}

function GridView({ items, billing, cohortId, selectedIds, onSelectSingle, onToggle, onSelectRange, onOpenFolder, onOpen, onDropOnFolder }: ItemViewProps) {
  return (
    <div className="flex-1 overflow-y-auto osler-scroll-y p-3">
      {/* Fixed medium cards (Eyad, 2026-12-29): every card is the same
          224px track and the row fits as many as the pane allows, instead
          of a fixed count stretching/shrinking with the view. On a phone
          narrower than one track plus padding, min(100%,…) keeps a single
          full-width card rather than overflowing. */}
      <div
        role="listbox"
        aria-multiselectable
        data-content-card-grid
        className="grid [content-visibility:auto] [contain-intrinsic-size:auto_640px] grid-cols-[repeat(auto-fill,minmax(min(100%,224px),224px))] justify-start gap-2.5"
      >
        {items.map((node, idx) => (
          <GridTile
            key={node.id}
            node={node}
            billing={billing}
            cohortId={cohortId}
            selected={selectedIds.has(node.id)}
            onClick={(e) => {
              if (e.ctrlKey || e.metaKey) onToggle(idx, node);
              else if (e.shiftKey) onSelectRange(idx);
              else if (selectedIds.has(node.id)) (node.kind === "folder" ? onOpenFolder : onOpen)(node);
              else onSelectSingle(idx, node);
            }}
            onDoubleClick={() => (node.kind === "folder" ? onOpenFolder : onOpen)(node)}
            onDropOnFolder={node.kind === "folder" && !isDraftsFolder(node) ? onDropOnFolder : undefined}
          />
        ))}
      </div>
    </div>
  );
}

function GridTile({
  node, billing, cohortId, selected, onClick, onDoubleClick, onDropOnFolder,
}: {
  node: ContentTreeNode;
  billing?: AdminBilling | null;
  cohortId?: string | null;
  selected: boolean;
  onClick: (e: React.MouseEvent) => void;
  onDoubleClick: () => void;
  onDropOnFolder?: (e: React.DragEvent, node: ContentTreeNode) => void;
}) {
  const { t } = useI18n();
  const isFolder = node.kind === "folder";
  const status = node.cloudObject?.status;
  const [dropActive, setDropActive] = React.useState(false);

  function handleTileDragOver(e: React.DragEvent) {
    if (!onDropOnFolder || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    setDropActive(true);
  }
  function handleTileDragLeave() { setDropActive(false); }
  function handleTileDrop(e: React.DragEvent) {
    if (!onDropOnFolder) return;
    setDropActive(false);
    void onDropOnFolder(e, node);
  }

  const rawKey = node.r2Key ? node.r2Key.split("/").pop() : null;
  const hasDistinctSlug = rawKey && rawKey !== node.name && !isFolder;

  return (
    <Button
      type="button"
      variant="ghost"
      role="option"
      data-node-id={node.id}
      onDragOver={handleTileDragOver}
      onDragLeave={handleTileDragLeave}
      onDrop={handleTileDrop}
      aria-selected={selected}
      onClick={(e) => { haptic("selection"); onClick(e); }}
      onDoubleClick={() => { haptic("light"); onDoubleClick(); }}
      className={cn(
        "group relative flex h-28 w-full flex-col justify-between overflow-hidden rounded-xl border p-3 text-start shadow-none transition-[border-color,box-shadow,background-color,transform] hover:-translate-y-px",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        selected
          ? "border-primary/50 bg-primary/10 ring-1 ring-primary/30"
          : "border-border bg-card hover:border-border hover:bg-muted/40 hover:shadow-e1",
        dropActive && "border-primary ring-2 ring-primary/50",
      )}
    >
      {/* Drop target overlay */}
      {dropActive && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-primary/10">
          <span className="max-w-[90%] truncate rounded-xs bg-primary px-2 py-0.5 text-xs font-semibold text-primary-foreground">
            {t("admin.studio.dropOnFolder", { name: node.name })}
          </span>
        </div>
      )}

      {/* Top row: Icon + Badges */}
      <div className="flex w-full items-start justify-between gap-1.5">
        <div
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-lg border",
            isFolder
              ? cn(folderTileCls, folderIconCls)
              : "border-primary/20 bg-primary/5 text-primary shadow-2xs",
          )}
        >
          <NodeIcon node={node} className="size-4" />
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <PaidBadge billing={billing ?? null} cohortId={cohortId ?? null} packId={packIdOfNode(node)} />
          <NodeBadges node={node} variant="compact" />
        </div>
      </div>

      {/* Middle: Title & Slug */}
      <div className="w-full min-w-0 space-y-0.5 my-auto">
        <p
          className={cn(
            "w-full break-words text-balance font-semibold text-sm leading-snug text-foreground",
            isFolder ? "line-clamp-2" : "line-clamp-2",
          )}
          title={node.name}
        >
          {node.name}
        </p>
        {hasDistinctSlug && (
          <p className="w-full truncate font-mono text-2xs text-muted-foreground/80">
            {rawKey}
          </p>
        )}
      </div>

      {/* Footer */}
      <div className="flex w-full items-center justify-between gap-1 border-t border-border pt-1 text-2xs text-muted-foreground font-mono">
        {isFolder ? (
          <span className="tabular-nums font-sans text-muted-foreground font-medium">
            {node.items ? (node.items.length === 1 ? t("admin.studio.itemsOne") : t("admin.studio.items", { n: String(node.items.length) })) : t("admin.studio.folder")}
          </span>
        ) : (
          <span className="min-w-0 truncate">{node.cloudObject?.content_type ?? node.ext ?? "file"}</span>
        )}

        {!isFolder && node.size != null && node.size > 0 && (
          <span className="shrink-0 tabular-nums">{formatSize(node.size)}</span>
        )}
      </div>
    </Button>
  );
}

// ── List view ───────────────────────────────────────────────────────────────

function ListView({ items, billing, cohortId, selectedIds, onSelectSingle, onToggle, onSelectRange, onOpenFolder, onOpen, onDropOnFolder, sort, onSort }: ItemViewProps & {
  sort: ExplorerSort | null;
  onSort: (key: ExplorerSortKey) => void;
}) {
  const { t } = useI18n();
  // The rows are a listbox, where aria-sort is not a valid attribute, so
  // each header is a real button whose label names the column and, when
  // active, the current direction (and that one more press restores the
  // authored order). Same indicator icons as AdminTable.
  const header = (key: ExplorerSortKey, label: string, className?: string) => {
    const active = sort?.key === key;
    const state = !active
      ? ""
      : sort.direction === "asc"
        ? `, ${t("admin.studio.sortedAscending")}`
        : `, ${t("admin.studio.sortedDescending")}`;
    return (
      <button
        type="button"
        onClick={() => onSort(key)}
        aria-label={`${t("admin.table.sortBy", { label })}${state}`}
        className={cn(
          "flex min-h-11 items-center gap-1 text-start uppercase tracking-wider outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 sm:min-h-9",
          active ? "text-foreground" : "text-muted-foreground",
          className,
        )}
      >
        <span className="truncate">{label}</span>
        {active ? (
          sort.direction === "asc"
            ? <ArrowUp className="size-3.5 shrink-0" aria-hidden />
            : <ArrowDown className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <ArrowUpDown className="size-3.5 shrink-0 opacity-50" aria-hidden />
        )}
      </button>
    );
  };
  return (
    // On a phone the list keeps name + status and drops size/type/updated
    // (the detail sheet carries them); forcing a 440px-wide grid made every
    // row a horizontal-scroll hunt. From sm up the full 5 columns return,
    // with horizontal scroll as the narrow-window fallback.
    <div className="flex-1 overflow-auto osler-scroll-y osler-scroll-x">
      <div className="sm:min-w-[440px]">
      {/* Header row: sortable columns (#1201) */}
      <div className="sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_88px] items-center gap-2 border-b border-border bg-background/95 px-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground backdrop-blur sm:grid-cols-[minmax(0,1fr)_100px_70px_100px_100px]">
        {header("name", t("admin.studio.columnName"))}
        {header("status", t("admin.studio.columnStatus"))}
        {header("size", t("admin.studio.columnSize"), "hidden justify-end text-end sm:flex")}
        {header("type", t("admin.studio.columnType"), "hidden sm:flex")}
        {header("updated", t("admin.studio.columnUpdated"), "hidden sm:flex")}
      </div>

      {/* Rows */}
      <div role="listbox" aria-multiselectable className="[content-visibility:auto] [contain-intrinsic-size:auto_640px]">
        {items.map((node, idx) => (
          <ListRow
            key={node.id}
            node={node}
            billing={billing}
            cohortId={cohortId}
            selected={selectedIds.has(node.id)}
            onClick={(e) => {
              if (e.ctrlKey || e.metaKey) onToggle(idx, node);
              else if (e.shiftKey) onSelectRange(idx);
              else if (selectedIds.has(node.id)) (node.kind === "folder" ? onOpenFolder : onOpen)(node);
              else onSelectSingle(idx, node);
            }}
            onDoubleClick={() => (node.kind === "folder" ? onOpenFolder : onOpen)(node)}
            onDropOnFolder={node.kind === "folder" && !isDraftsFolder(node) ? onDropOnFolder : undefined}
          />
        ))}
      </div>
      </div>
    </div>
  );
}

function ListRow({
  node, billing, cohortId, selected, onClick, onDoubleClick, onDropOnFolder,
}: {
  node: ContentTreeNode;
  billing?: AdminBilling | null;
  cohortId?: string | null;
  selected: boolean;
  onClick: (e: React.MouseEvent) => void;
  onDoubleClick: () => void;
  onDropOnFolder?: (e: React.DragEvent, node: ContentTreeNode) => void;
}) {
  const { t, lang } = useI18n();
  const status = node.cloudObject?.status;
  const isFolder = node.kind === "folder";
  const [dropActive, setDropActive] = React.useState(false);

  function handleRowDragOver(e: React.DragEvent) {
    if (!onDropOnFolder || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    setDropActive(true);
  }
  function handleRowDragLeave() { setDropActive(false); }
  function handleRowDrop(e: React.DragEvent) {
    if (!onDropOnFolder) return;
    setDropActive(false);
    void onDropOnFolder(e, node);
  }

  const rawKey = node.r2Key ? node.r2Key.split("/").pop() : null;
  const hasDistinctSlug = rawKey && rawKey !== node.name && !isFolder;

  return (
    <Button
      type="button"
      variant="ghost"
      role="option"
      data-node-id={node.id}
      onDragOver={handleRowDragOver}
      onDragLeave={handleRowDragLeave}
      onDrop={handleRowDrop}
      aria-selected={selected}
      onClick={(e) => { haptic("selection"); onClick(e); }}
      onDoubleClick={() => { haptic("light"); onDoubleClick(); }}
      className={cn(
        "grid h-auto min-h-11 w-full grid-cols-[minmax(0,1fr)_88px] items-center gap-2 rounded-none border-b border-border px-3 py-1.5 text-start text-xs transition-colors md:min-h-9 sm:grid-cols-[minmax(0,1fr)_100px_70px_100px_100px]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40",
        // A row is a SURFACE, not a call to action. Without `variant="ghost"`
        // the default variant's `bg-primary text-primary-foreground` stays in
        // force and every unselected row renders as a filled navy button with
        // near-black `text-foreground` on top of it. A `hover:bg-*` cannot fix
        // that — it is a different modifier, so tailwind-merge leaves the
        // resting `bg-primary` alone. The resting background must be named.
        selected ? "bg-primary/10 hover:bg-primary/10" : "bg-card hover:bg-muted/40",
        dropActive && "bg-primary/5 ring-1 ring-inset ring-primary/40",
      )}
    >
      {/* Drop target label — shown as an overlay chip on the row */}
      {dropActive && (
        <span className="col-span-5 inline-flex max-w-full items-center gap-1 overflow-hidden">
          <span className="max-w-full truncate rounded-xs bg-primary px-1.5 py-0.5 text-xs font-semibold text-primary-foreground">
            {t("admin.studio.dropOnFolder", { name: node.name })}
          </span>
        </span>
      )}

      {/* Name + icon + slug */}
      <div className="flex min-w-0 items-center gap-2.5">
        <NodeIcon
          node={node}
          className={cn(
            "size-4 shrink-0",
            isFolder ? folderRowCls : "text-primary",
          )}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-xs font-semibold text-foreground" title={node.name}>{node.name}</span>
            <PaidBadge billing={billing ?? null} cohortId={cohortId ?? null} packId={packIdOfNode(node)} />
            <NodeBadges node={node} variant="compact" />
          </div>
          {hasDistinctSlug && (
            <p className="truncate font-mono text-2xs text-muted-foreground/80" title={rawKey}>{rawKey}</p>
          )}
        </div>
      </div>

      {/* Status */}
      <div>
        {status ? (
          <span className={cn("rounded-full border px-1.5 py-0.5 text-2xs uppercase tracking-wider font-medium", STATUS_BADGE[status])}>
            {t(`admin.studio.row${status.charAt(0).toUpperCase() + status.slice(1)}` as any)}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        )}
      </div>

      {/* Size */}
      <div className="hidden text-end text-xs tabular-nums text-muted-foreground sm:block">
        {node.size != null && node.size > 0 ? formatSize(node.size) : "—"}
      </div>

      {/* Type */}
      <div className="hidden text-xs text-muted-foreground font-mono sm:block">
        {isFolder ? t("admin.studio.folder") : node.cloudObject?.content_type ?? node.ext ?? "—"}
      </div>

      {/* Updated */}
      <div className="hidden text-xs text-muted-foreground sm:block">
        {node.cloudObject?.updated_at ? formatRelativeTime(node.cloudObject.updated_at, t, lang) : "—"}
      </div>
    </Button>
  );
}

