"use client";

/**
 * Category Rail — the leftmost column of the Content Studio.
 *
 * Shows the 5 student-facing content categories (Library, Q-Bank, Flashcards,
 * OSCE, Videos) as compact tiles. Each tile shows:
 *   - The category icon
 *   - The category name (semibold)
 *   - The number of files in that category (badge)
 *
 * The description is shown as a hover tooltip so the tiles stay narrow.
 * Clicking a tile selects that category and the file explorer shows its
 * contents. The active tile gets a colored ring + filled background.
 *
 * Tiles are single-row and compact (32px icon block) so all 5 + the "All"
 * tile fit without scrolling on most viewports.
 */

import * as React from "react";
import { Database, LayoutGrid, FileText, Folder, Pin, PinOff, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { CATEGORIES, ACCENT_CLASSES, type CategoryDef } from "./types";
import { walkDropEntries } from "@/components/osler/admin/content-dropzone";
import type { AdminRecentItem } from "@/components/osler/admin/admin-settings-context";

interface CategoryRailProps {
  activeFolder: string | null;
  onSelect: (folder: string) => void;
  counts: Record<string, number>;
  totalCount: number;
  /** Files/folders dropped on a category tile — staged into that category's root. */
  onDropFiles?: (files: File[], paths: Map<File, string>, targetPath: string) => void;
  className?: string;
  /** Editor shortcuts — pinned + recent items above the categories. */
  pinned?: AdminRecentItem[];
  recent?: AdminRecentItem[];
  onOpenItem?: (item: AdminRecentItem) => void;
  /** Navigate the explorer to the folder holding the item's file. */
  onOpenItemFolder?: (item: AdminRecentItem) => void;
  onTogglePin?: (item: AdminRecentItem) => void;
  onRemoveRecent?: (id: string) => void;
  /** Pinned folders for quick access (studio folder paths). */
  pinnedFolders?: string[];
  onOpenFolder?: (folder: string) => void;
  onUnpinFolder?: (folder: string) => void;
  /** Opens the D1 question-bank registry. Rendered as its own entry above the
   *  categories: a bank is not a folder, so it takes no drop target and offers
   *  no folder actions. */
  onOpenBanks?: () => void;
  banksActive?: boolean;
}

export function CategoryRail({
  activeFolder, onSelect, counts, totalCount, onDropFiles, className,
  pinned = [], recent = [], onOpenItem, onOpenItemFolder, onTogglePin, onRemoveRecent,
  pinnedFolders = [], onOpenFolder, onUnpinFolder,
  onOpenBanks, banksActive = false,
}: CategoryRailProps) {
  const { t } = useI18n();

  const hasShortcuts = pinned.length > 0 || recent.length > 0 || pinnedFolders.length > 0;
  const heading = (label: string) => (
    <div className="px-1.5 pb-1 pt-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground first:pt-1">
      {label}
    </div>
  );

  return (
    <nav
      aria-label={t("admin.studio.allCategories")}
      className={cn(
        "flex h-full w-full flex-col gap-0.5 overflow-y-auto osler-scroll-y p-1.5",
        className,
      )}
    >
      {/* Categories first — the rail's one job. Shortcuts (pinned, recent,
          pinned folders) sit below under their own heading instead of
          pushing the categories down the rail. */}
      {heading(t("admin.studio.categories"))}
      <CategoryTile
        active={activeFolder === null}
        onClick={() => onSelect("")}
        icon={null}
        label={t("admin.studio.allCategories")}
        description={totalCount === 1 ? t("admin.studio.itemsOne") : t("admin.studio.items", { n: String(totalCount) })}
        count={totalCount}
        accent="slate"
      />
      {CATEGORIES.map((cat) => (
        <CategoryTile
          key={cat.folder}
          active={activeFolder === cat.folder}
          onClick={() => onSelect(cat.folder)}
          icon={cat.icon}
          label={t(cat.labelKey as any)}
          description={t(cat.descKey as any)}
          count={counts[cat.folder] ?? 0}
          accent={cat.accent}
          dropTarget={onDropFiles ? cat.folder : undefined}
          dropLabel={t("admin.studio.dropOnFolder", { name: t(cat.labelKey as any) })}
          onDropFiles={onDropFiles}
        />
      ))}
      {onOpenBanks && (
        <button
          type="button"
          onClick={() => { haptic("selection"); onOpenBanks(); }}
          aria-pressed={banksActive}
          className={cn(
            "group flex w-full items-center gap-2 rounded-md border border-transparent p-1.5 text-start transition-colors hover:bg-muted/50 active:bg-muted",
            banksActive && "border-primary/30 bg-primary/10",
          )}
        >
          <span className="grid size-7 shrink-0 place-items-center rounded-md border border-border bg-background/60 text-primary">
            <Database className="size-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-2xs font-semibold">{t("admin.banks.title")}</span>
            <span className="block truncate text-2xs text-muted-foreground">{t("admin.banks.railHint")}</span>
          </span>
        </button>
      )}

      {hasShortcuts && heading(t("admin.studio.shortcuts"))}
      {pinned.length > 0 && (
        <ShortcutGroup
          label={t("admin.studio.pinned")}
          items={pinned}
          onOpenItem={onOpenItem}
          trailing={(item) => (
            <ShortcutIconButton
              label={t("admin.studio.unpinItem")}
              onClick={() => onTogglePin?.(item)}
            >
              <PinOff className="size-3" />
            </ShortcutIconButton>
          )}
        />
      )}
      {recent.length > 0 && (
        <ShortcutGroup
          label={t("admin.studio.recent")}
          items={recent}
          onOpenItem={onOpenItem}
          trailing={(item) => (
            <>
              {(item.folder || item.rawKey) && (
                <ShortcutIconButton
                  label={t("admin.studio.showInFolder")}
                  onClick={() => onOpenItemFolder?.(item)}
                >
                  <Folder className="size-3" />
                </ShortcutIconButton>
              )}
              <ShortcutIconButton
                label={t("admin.studio.pinItem")}
                onClick={() => onTogglePin?.(item)}
              >
                <Pin className="size-3" />
              </ShortcutIconButton>
              <ShortcutIconButton
                label={t("admin.studio.removeRecent")}
                onClick={() => onRemoveRecent?.(item.id)}
              >
                <X className="size-3" />
              </ShortcutIconButton>
            </>
          )}
        />
      )}
      {pinnedFolders.length > 0 && (
        <PinnedFoldersGroup
          folders={pinnedFolders}
          activeFolder={activeFolder}
          onOpenFolder={onOpenFolder ?? onSelect}
          onUnpinFolder={onUnpinFolder}
        />
      )}
    </nav>
  );
}

// ── Shortcut groups (pinned / recent editor items) ────────────────────

function ShortcutGroup({
  label,
  items,
  onOpenItem,
  trailing,
}: {
  label: string;
  items: AdminRecentItem[];
  onOpenItem?: (item: AdminRecentItem) => void;
  trailing: (item: AdminRecentItem) => React.ReactNode;
}) {
  return (
    <div className="mb-1">
      <div className="px-1.5 pb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </div>
      <div className="flex flex-col gap-0.5">
        {items.map((item) => (
          <div
            key={item.id}
            className="group flex w-full items-center gap-1.5 rounded-md border border-transparent px-1.5 py-1 text-start transition-colors hover:border-border hover:bg-muted/40 active:bg-muted/60"
          >
            <button
              type="button"
              onClick={() => {
                haptic("selection");
                onOpenItem?.(item);
              }}
              title={item.title}
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <FileText className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-2xs font-medium leading-tight">{item.title}</span>
                <span className="block truncate text-xs leading-tight text-muted-foreground/70">{item.type}</span>
              </span>
            </button>
            <span className="osler-hover-reveal flex shrink-0 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
              {trailing(item)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ShortcutIconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => {
        haptic("selection");
        onClick();
      }}
      className="osler-hover-reveal--tap flex items-center justify-center rounded-xs p-1 text-muted-foreground transition-colors hover:bg-muted active:bg-muted/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      {children}
    </button>
  );
}

// ── Pinned folders (quick access) ───────────────────────────────────────

function PinnedFoldersGroup({
  folders,
  activeFolder,
  onOpenFolder,
  onUnpinFolder,
}: {
  folders: string[];
  activeFolder: string | null;
  onOpenFolder: (folder: string) => void;
  onUnpinFolder?: (folder: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="mb-1">
      <div className="px-1.5 pb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {t("admin.studio.pinnedFolders")}
      </div>
      <div className="flex flex-col gap-0.5">
        {folders.map((folder) => {
          const segs = folder.split("/").filter(Boolean);
          const name = segs[segs.length - 1] ?? folder;
          const active = activeFolder === folder;
          return (
            <div
              key={folder}
              className={cn(
                "group flex w-full items-center gap-1.5 rounded-md border px-1.5 py-1 text-start transition-colors",
                active
                  ? "border-primary/30 bg-primary/10"
                  : "border-transparent hover:border-border hover:bg-muted/40 active:bg-muted/60",
              )}
            >
              <button
                type="button"
                onClick={() => {
                  haptic("selection");
                  onOpenFolder(folder);
                }}
                title={folder}
                aria-current={active ? "page" : undefined}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <Folder className={cn("size-3.5 shrink-0", active ? "text-primary" : "text-muted-foreground")} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-2xs font-medium leading-tight">{name}</span>
                  <span className="block truncate text-xs leading-tight text-muted-foreground/70">{folder}</span>
                </span>
              </button>
              {onUnpinFolder && (
                <span className="osler-hover-reveal flex shrink-0 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                  <ShortcutIconButton
                    label={t("admin.studio.unpinFolder")}
                    onClick={() => onUnpinFolder(folder)}
                  >
                    <PinOff className="size-3" />
                  </ShortcutIconButton>
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Tile ────────────────────────────────────────────────────────────────────

interface CategoryTileProps {
  active: boolean;
  onClick: () => void;
  icon: React.ComponentType<{ className?: string }> | null;
  label: string;
  description: string;
  count: number;
  accent: CategoryDef["accent"];
  /** Category folder a drop lands in (e.g. "qbank"). Omit to disable drops. */
  dropTarget?: string;
  dropLabel?: string;
  onDropFiles?: (files: File[], paths: Map<File, string>, targetPath: string) => void;
}

function CategoryTile({
  active, onClick, icon: Icon, label, description, count, accent, dropTarget, dropLabel, onDropFiles,
}: CategoryTileProps) {
  const { t } = useI18n();
  const cls = ACCENT_CLASSES[accent];
  const [dropActive, setDropActive] = React.useState(false);

  function handleDragOver(e: React.DragEvent) {
    if (!onDropFiles || !dropTarget || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDropActive(true);
  }
  function handleDragLeave() { setDropActive(false); }
  async function handleDrop(e: React.DragEvent) {
    if (!onDropFiles || !dropTarget) return;
    e.preventDefault();
    setDropActive(false);
    // Walk entries so a dropped folder keeps its internal structure.
    const { files, paths } = await walkDropEntries(e.dataTransfer);
    if (files.length > 0) onDropFiles(files, paths, dropTarget);
  }

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="default"
            onClick={() => {
              haptic("selection");
              onClick();
            }}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            aria-pressed={active}
            className={cn(
              "group relative flex w-full items-center gap-2 rounded-md border p-1.5 text-start transition-[border-color,box-shadow,background-color,transform,width]",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-background",
              cls.tile,
              active && cls.tileActive,
              active ? `ring-1 ${cls.ring}` : "ring-0",
              dropActive && "ring-2 ring-primary/50",
            )}
          >
            {/* Drop target overlay */}
            {dropActive && (
              <span className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-md bg-primary/10">
                <span className="max-w-[90%] truncate rounded-xs bg-primary px-2 py-0.5 text-2xs font-semibold text-primary-foreground">
                  {dropLabel}
                </span>
              </span>
            )}

            {/* Icon block */}
            {Icon ? (
              <div
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-md border",
                  active ? cls.badge : "bg-background/60 border-border",
                )}
              >
                <Icon className="size-3.5" />
              </div>
            ) : (
              <div className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-background/60 text-muted-foreground">
                <LayoutGrid className="size-3.5" />
              </div>
            )}

            {/* Text block */}
            <div className="flex min-w-0 flex-1 items-center justify-between gap-1">
              <span className="truncate text-2xs font-semibold">{label}</span>
              <span
                className={cn(
                  "shrink-0 rounded-full px-1.5 py-px text-2xs font-medium tabular-nums",
                  active ? cls.badge : "bg-muted text-muted-foreground",
                )}
              >
                {count}
              </span>
            </div>
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right" className="max-w-[220px]">
          <p className="font-medium">{label}</p>
          <p className="text-xs text-muted-foreground">{description}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

