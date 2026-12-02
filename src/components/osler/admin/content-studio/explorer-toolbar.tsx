"use client";

/**
 * Explorer Toolbar — the single top bar of the Content Studio.
 *
 * One row that holds everything the studio needs:
 *   - Side-panel collapse toggles (rail + detail)
 *   - Back / Up / Forward navigation (the parent manages history)
 *   - Breadcrumb trail showing category + current folder path
 *   - Search, status filter, grid/list toggle, refresh
 *   - "More" overflow menu (New empty file, Rebuild manifests)
 *   - Primary actions: Upload / New folder / New content
 *
 * The row wraps on narrow screens so nothing clips, and icon-only labels
 * collapse on small viewports. All tooltip-wrapped icon buttons use the
 * shared `IconActionButton` from `./ui` so they look + behave identically.
 */

import * as React from "react";
import {
  ChevronLeft, ChevronRight, ArrowUp, RefreshCw, Search,
  LayoutGrid, List as ListIcon, ListTree, FolderPlus, FilePlus, Upload,
  Plus, Sparkles, Loader2, Home, PanelLeft, PanelRight, MoreHorizontal,
  Trash2, Filter, FolderSearch, Copy, X, Pin, PinOff, ArchiveRestore,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip, TooltipContent, TooltipProvider, TooltipTrigger,
} from "@/components/ui/tooltip";
import type { Breadcrumb } from "./types";
import { IconActionButton } from "./ui";

export type ViewMode = "grid" | "list" | "tree";
export type StatusFilter = "all" | "draft" | "pending" | "published" | "rejected";

export interface ExplorerToolbarProps {
  breadcrumbs: Breadcrumb[];
  canGoBack: boolean;
  canGoForward: boolean;
  canGoUp: boolean;
  onBack: () => void;
  onForward: () => void;
  onUp: () => void;
  onBreadcrumbClick: (path: string) => void;
  /** Review-status button for the caller's own submissions. Rendered as a
   *  slot so the studio owns the data and the toolbar only owns placement. */
  myWork?: React.ReactNode;
  onOpenSearchModal: () => void;
  statusFilter: StatusFilter;
  onStatusFilterChange: (s: StatusFilter) => void;
  viewMode: ViewMode;
  onViewModeChange: (m: ViewMode) => void;
  onRefresh: () => void;
  loading?: boolean;
  canManage: boolean;
  onNewFile: () => void;
  onNewFolder: () => void;
  onUpload: () => void;
  onNewContent: () => void;
  /** Upload an edited content bundle (offline round-trip re-upload). */
  onImport?: () => void;
  /** Optional so the bulk-storage items can be gated on their own capability
   *  rather than riding on `canManage`: rebuild, backfill, GC, verify and copy
   *  all write straight to the content R2 bucket. */
  onRegenerateManifests?: () => void;
  onRegenerateFolderManifest?: () => void;
  regenerating?: boolean;
  onBackfill?: () => void;
  backfilling?: boolean;
  /** Live import counts while a sweep runs. */
  backfillProgress?: { runs: number; backfilled: number } | null;
  onCancelBackfill?: () => void;
  onGcOrphans?: () => void;
  gcRunning?: boolean;
  /** Live orphan-sweep counts. */
  gcProgress?: { runs: number; deleted: number } | null;
  onCancelGc?: () => void;
  onVerifyFolder?: () => void;
  onCopyFolder?: () => void;
  railOpen: boolean;
  onToggleRail: () => void;
  detailOpen: boolean;
  onToggleDetail: () => void;
  /** Pin toggle for the open folder. Null at the root (nothing to pin). */
  folderPin?: { pinned: boolean; onToggle: () => void } | null;
  className?: string;
}
export function ExplorerToolbar(props: ExplorerToolbarProps) {
  const { t } = useI18n();
  const {
    breadcrumbs, canGoBack, canGoForward, canGoUp,
    onBack, onForward, onUp, onBreadcrumbClick,
    myWork,
    onOpenSearchModal,
    statusFilter, onStatusFilterChange,
    viewMode, onViewModeChange,
    onRefresh, loading, canManage,
    onNewFile, onNewFolder, onUpload, onNewContent, onImport,
    onRegenerateManifests, onRegenerateFolderManifest, regenerating,
    onBackfill, backfilling, backfillProgress, onCancelBackfill,
    onGcOrphans, gcRunning, gcProgress, onCancelGc,
    onVerifyFolder, onCopyFolder,
    railOpen, onToggleRail, detailOpen, onToggleDetail, folderPin, className,
  } = props;

  return (
    <div className={cn("flex flex-wrap items-center gap-1.5 border-b border-border bg-card/90 px-2 sm:px-3 py-2 backdrop-blur-md", className)}>
      {/* Side-panel toggles */}
      <IconActionButton
        icon={PanelLeft}
        label={t("admin.studio.allCategories")}
        size="iconSm"
        onClick={onToggleRail}
        className={railOpen ? "text-primary bg-primary/10" : "text-muted-foreground"}
      />

      {/* Nav buttons. Back/Up stay visible on phones — they are the only way
          out of a deep folder once the breadcrumb row has scrolled away.
          Forward stays desktop-only (history back is what a phone user
          actually wants, and the row has to stay compact). */}
      <div className="flex items-center gap-0.5">
        <IconActionButton icon={ChevronLeft} label={t("admin.studio.back")} disabled={!canGoBack} onClick={onBack} size="iconSm" className="sm:hidden" />
        <IconActionButton icon={ArrowUp} label={t("admin.studio.up")} disabled={!canGoUp} onClick={onUp} size="iconSm" />
        <IconActionButton icon={ChevronRight} label={t("admin.studio.forward")} disabled={!canGoForward} onClick={onForward} size="iconSm" className="hidden sm:inline-flex" />
      </div>

      {/* Review status of the caller's own submissions. Sits with the nav
          cluster rather than as a full-width banner, so it never pushes the
          breadcrumb trail or the primary actions off the row. */}
      {myWork}

      {/* Breadcrumbs */}
      <nav
        aria-label={t("admin.studio.breadcrumbRoot")}
        className="flex min-w-0 flex-1 basis-full items-center gap-0.5 overflow-x-auto osler-scroll-x sm:basis-auto"
      >
        {breadcrumbs.map((crumb, i) => {
          const isLast = i === breadcrumbs.length - 1;
          return (
            <React.Fragment key={crumb.path + i}>
              {i > 0 && <ChevronRight className="size-2.5 shrink-0 text-muted-foreground/60 rtl-flip-x" />}
              {i === 0 && <Home className="size-3 shrink-0 text-muted-foreground/70" />}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => !isLast && onBreadcrumbClick(crumb.path)}
                disabled={isLast}
                className={cn(
                  "h-7 shrink-0 rounded px-1.5 text-xs font-medium",
                  isLast ? "max-w-[12rem] truncate text-foreground font-semibold" : "max-w-[10rem] truncate text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {crumb.label}
              </Button>
            </React.Fragment>
          );
        })}
      </nav>

      {/* Global Search Button */}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          haptic("selection");
          onOpenSearchModal();
        }}
        className="h-8 gap-2 px-2 sm:px-2.5 text-xs text-muted-foreground hover:text-foreground border-border bg-background/50 shadow-2xs"
      >
        <Search className="size-3.5 text-muted-foreground" />
        <span className="hidden lg:inline">{t("admin.studio.searchModal.title")}</span>
        <kbd className="hidden md:inline-flex items-center gap-0.5 rounded border border-border bg-muted/60 px-1 font-mono text-[11px] text-muted-foreground">
          Ctrl K
        </kbd>
      </Button>

      {/* Status filter. Labelled and tooltipped, because a bare select that
          only filters managed objects while leaving every raw and staged
          file visible reads as a filter that's silently broken. */}
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="flex shrink-0 items-center gap-1.5">
              <Filter className="size-3.5 shrink-0 text-muted-foreground" />
              <Select value={statusFilter} onValueChange={(v) => onStatusFilterChange(v as StatusFilter)}>
                <SelectTrigger
                  className="h-8 w-28 sm:w-36 shrink-0 text-xs bg-background/50"
                  aria-label={t("admin.studio.filterLabel")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("admin.content.tab.all")}</SelectItem>
                  <SelectItem value="published">{t("admin.content.tab.published")}</SelectItem>
                  <SelectItem value="draft">{t("admin.content.tab.drafts")}</SelectItem>
                  <SelectItem value="pending">{t("admin.content.tab.pending")}</SelectItem>
                  <SelectItem value="rejected">{t("admin.content.tab.rejected")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </TooltipTrigger>
          <TooltipContent>{t("admin.studio.filterLabelHint")}</TooltipContent>
        </Tooltip>
      </TooltipProvider>

      {/* View toggle */}
      <div className="flex shrink-0 items-center rounded-md border border-border bg-background/60">
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="iconSm"
                onClick={() => {
                  haptic("selection");
                  onViewModeChange("tree");
                }}
                aria-pressed={viewMode === "tree"}
                className={cn(
                  "flex h-7 w-7 sm:h-8 sm:w-8 items-center justify-center rounded-s-md transition-colors",
                  viewMode === "tree" ? "bg-primary/10 text-primary hover:bg-primary/10 hover:text-primary" : "text-muted-foreground hover:bg-muted",
                )}
              >
                <ListTree className="size-3" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("admin.studio.view.tree")}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="iconSm"
                onClick={() => {
                  haptic("selection");
                  onViewModeChange("grid");
                }}
                aria-pressed={viewMode === "grid"}
                className={cn(
                  "flex h-7 w-7 sm:h-8 sm:w-8 items-center justify-center transition-colors",
                  viewMode === "grid" ? "bg-primary/10 text-primary hover:bg-primary/10 hover:text-primary" : "text-muted-foreground hover:bg-muted",
                )}
              >
                <LayoutGrid className="size-3" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("admin.studio.view.grid")}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="iconSm"
                onClick={() => {
                  haptic("selection");
                  onViewModeChange("list");
                }}
                aria-pressed={viewMode === "list"}
                className={cn(
                  "flex h-7 w-7 sm:h-8 sm:w-8 items-center justify-center rounded-e-md transition-colors",
                  viewMode === "list" ? "bg-primary/10 text-primary hover:bg-primary/10 hover:text-primary" : "text-muted-foreground hover:bg-muted",
                )}
              >
                <ListIcon className="size-3" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("admin.studio.view.list")}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>

      {/* Refresh */}
      <IconActionButton
        icon={RefreshCw}
        label={t("admin.studio.refresh")}
        disabled={loading}
        onClick={onRefresh}
        size="iconSm"
        className={cn(loading && "[&_svg]:animate-spin")}
      />

      {/* Maintenance busy chip — Radix dropdowns close on select, so the
          per-menu spinners were invisible. This stays visible for the whole
          (potentially multi-round-trip) operation. */}
      {(regenerating || backfilling || gcRunning) && (
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2 py-1 text-[11px] font-medium text-primary">
          <Loader2 className="size-3 animate-spin" />
          {regenerating
            ? t("admin.studio.rebuildingManifests")
            : backfilling
              ? // Counts, not a progress bar: the server's own listing is
                // budget-limited, so there is no honest total to fill a bar
                // toward. A bar that never reaches the end would be a lie.
                t("admin.studio.backfillProgress", {
                  items: String(backfillProgress?.backfilled ?? 0),
                  runs: String(backfillProgress?.runs ?? 0),
                })
              : t("admin.studio.gcProgress", { files: String(gcProgress?.deleted ?? 0) })}
          {/* Interruptible: every long sweep is idempotent per run, so stopping
              costs at most the run in flight. */}
          {((backfilling && onCancelBackfill) || (gcRunning && onCancelGc)) && (
            <button
              type="button"
              onClick={backfilling ? onCancelBackfill : onCancelGc}
              aria-label={t("admin.studio.stopSweep")}
              title={t("admin.studio.stopSweep")}
              className="-me-0.5 ms-0.5 inline-flex size-4 items-center justify-center rounded-full hover:bg-primary/20 focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <X className="size-3" />
            </button>
          )}
        </span>
      )}

      {/* More actions (admin only) — overflow for secondary commands */}
      {canManage && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="iconSm" variant="ghost" aria-label={t("admin.studio.moreActions")}>
              <MoreHorizontal className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onNewFile}>
              <FilePlus className="me-2 size-3.5" /> {t("admin.studio.newFile")}
            </DropdownMenuItem>
            {onRegenerateManifests && (
              <DropdownMenuItem onClick={onRegenerateManifests} disabled={regenerating}>
                {regenerating ? (
                  <Loader2 className="me-2 size-3.5 animate-spin" />
                ) : (
                  <Sparkles className="me-2 size-3.5" />
                )}
                {t("admin.studio.regenerateManifests")}
              </DropdownMenuItem>
            )}
            {onRegenerateFolderManifest && (
              <DropdownMenuItem onClick={() => { haptic("light"); onRegenerateFolderManifest(); }} disabled={regenerating}>
                {regenerating ? (
                  <Loader2 className="me-2 size-3.5 animate-spin" />
                ) : (
                  <Sparkles className="me-2 size-3.5" />
                )}
                {t("admin.studio.regenerateFolderManifest")}
              </DropdownMenuItem>
            )}
            {onBackfill && (
              <DropdownMenuItem onClick={onBackfill} disabled={backfilling}>
                {backfilling ? (
                  <Loader2 className="me-2 size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="me-2 size-3.5" />
                )}
                {t("admin.studio.backfillContent")}
              </DropdownMenuItem>
            )}
            {onGcOrphans && (
              <DropdownMenuItem onClick={onGcOrphans} disabled={gcRunning}>
                {gcRunning ? (
                  <Loader2 className="me-2 size-3.5 animate-spin" />
                ) : (
                  <Trash2 className="me-2 size-3.5" />
                )}
                {t("admin.studio.gcOrphans")}
              </DropdownMenuItem>
            )}
            {/* The rclone-first workflow: preflight a folder before adopting it,
                and reorganise content server-side without moving bytes through
                the browser. Both are admin-only like everything else here. */}
            {onVerifyFolder && (
              <DropdownMenuItem onClick={onVerifyFolder}>
                <FolderSearch className="me-2 size-3.5" />
                {t("admin.studio.verifyFolder")}
              </DropdownMenuItem>
            )}
            {onCopyFolder && (
              <DropdownMenuItem onClick={onCopyFolder}>
                <Copy className="me-2 size-3.5" />
                {t("admin.studio.copyFolder")}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {/* Divider before primary actions */}
      <div className="hidden sm:block h-5 w-px shrink-0 bg-border" />

      {/* Primary actions. Every one of these writes straight to the content
          R2 bucket, which the Worker gates behind isAdmin -- so all three
          are behind `canManage`. Upload used to sit outside that gate and
          handed a content_admin a button that 403'd on click. */}
      <div className="flex items-center gap-1.5">
        {canManage && (
          <>
            <Button size="sm" variant="outline" onClick={onUpload} title={t("admin.studio.uploadTip")} className="h-8 shadow-2xs">
              <Upload className="size-3.5 text-muted-foreground" />
              <span className="hidden sm:inline">{t("admin.studio.upload")}</span>
            </Button>
            {onImport && (
              <Button size="sm" variant="outline" onClick={onImport} title={t("admin.studio.importBundleTip")} className="h-8 shadow-2xs">
                <ArchiveRestore className="size-3.5 text-muted-foreground" />
                <span className="hidden sm:inline">{t("admin.studio.importBundle")}</span>
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={onNewFolder} title={t("admin.studio.newFolderTip")} className="h-8 shadow-2xs">
              <FolderPlus className="size-3.5 text-muted-foreground" />
              <span className="hidden sm:inline">{t("admin.studio.newFolder")}</span>
            </Button>
            <Button size="sm" onClick={onNewContent} title={t("admin.studio.newContentTip")} className="h-8 shadow-2xs font-medium">
              <Plus className="size-3.5" />
              <span className="hidden sm:inline">{t("admin.studio.newContent")}</span>
            </Button>
          </>
        )}
      </div>

      {/* Detail toggle */}
      <IconActionButton
        icon={PanelRight}
        label={t("admin.studio.noSelection")}
        size="iconSm"
        onClick={onToggleDetail}
        className={detailOpen ? "text-primary bg-primary/10" : "text-muted-foreground"}
      />
      {/* Pin the open folder for quick access (rail shortcuts) */}
      {folderPin && (
        <IconActionButton
          icon={folderPin.pinned ? PinOff : Pin}
          label={t(folderPin.pinned ? "admin.studio.unpinFolder" : "admin.studio.pinFolder")}
          size="iconSm"
          onClick={folderPin.onToggle}
          className={folderPin.pinned ? "text-primary bg-primary/10" : "text-muted-foreground"}
        />
      )}
    </div>
  );
}
