"use client";

/**
 * Move Content Dialog — Move files, folders, or multiple items to another folder.
 */

import * as React from "react";
import {
  FolderInput,
  Folder,
  FolderOpen,
  Loader2,
  Check,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import { hasControlChars } from "./folder-prefix";
import { haptic } from "@/lib/osler/native";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import { CATEGORIES, folderPathOf, type CategoryDef, isDraftsFolder } from "./types";
import { folderRowCls } from "./ui";

export interface MoveContentDialogProps {
  open: boolean;
  onClose: () => void;
  targetNodes: ContentTreeNode[];
  categoryFolder: string;
  unifiedTree: ContentTreeNode[];
  onConfirmMove: (destinationFolder: string, targetNodes: ContentTreeNode[]) => Promise<void>;
}

export function MoveContentDialog({
  open,
  onClose,
  targetNodes,
  categoryFolder,
  unifiedTree,
  onConfirmMove,
}: MoveContentDialogProps) {
  const { t } = useI18n();
  const [selectedCategory, setSelectedCategory] = React.useState<string>(categoryFolder || "library");
  const [subfolderPath, setSubfolderPath] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  /** True when any selected node is a folder: folders cannot cross categories
   *  (r2-rename-prefix rejects it), so the destination category is pinned.
   *  This used to require *every* node to be a folder, so a mixed folder+file
   *  selection kept the category picker enabled and let the folder member be
   *  aimed at a guaranteed 400. */
  const onlyFolders = targetNodes.length > 0 && targetNodes.some((n) => n.kind === "folder");

  // Update selected category when dialog opens
  React.useEffect(() => {
    if (open) {
      setSelectedCategory(categoryFolder || "library");
      setSubfolderPath("");
      setBusy(false);
    }
  }, [open, categoryFolder]);

  // Extract all existing folders for the selected category
  // Must be declared before any early returns to satisfy Rules of Hooks
  const categoryFolders = React.useMemo<{ path: string; label: string; depth: number }[]>(() => {
    const root = unifiedTree.find((n) => n.id === `unified-root-${selectedCategory}`);
    if (!root) return [];

    const list: { path: string; label: string; depth: number }[] = [];

    function collectFolders(node: ContentTreeNode, depth: number) {
      for (const item of node.items ?? []) {
        if (item.kind === "folder" && !isDraftsFolder(item)) {
          const rawRel = folderPathOf(item);
          // Strip category prefix from path
          const relPath = rawRel.startsWith(`${selectedCategory}/`)
            ? rawRel.slice(selectedCategory.length + 1)
            : rawRel === selectedCategory
              ? ""
              : rawRel;

          if (relPath) {
            list.push({
              path: relPath,
              label: item.name,
              depth,
            });
          }
          collectFolders(item, depth + 1);
        }
      }
    }

    collectFolders(root, 0);
    return list;
  }, [unifiedTree, selectedCategory]);

  // Early return AFTER all hooks
  if (!open || targetNodes.length === 0) return null;

  const isBatch = targetNodes.length > 1;
  const singleName = targetNodes[0]?.name || "";

  const cleanDestination = subfolderPath.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const fullDestinationPath = cleanDestination ? `${selectedCategory}/${cleanDestination}` : selectedCategory;
  // Flagged inline so a typo fails HERE with a readable message, not as a
  // worker 400 ("Invalid key") after the dialog closes. Same rule as the
  // folder fields (no `..`, no backslash, no control characters).
  const destinationInvalid = cleanDestination.includes("..") || cleanDestination.includes("\\") || hasControlChars(cleanDestination);

  async function handleMove() {
    haptic("light");
    setBusy(true);
    try {
      await onConfirmMove(fullDestinationPath, targetNodes);
      onClose();
    } catch {
      // Error handled in hook
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md max-h-[85dvh] flex flex-col gap-0 p-0 overflow-hidden">
        <DialogHeader className="shrink-0 p-4 pb-3">
          <DialogTitle className="flex items-center gap-2 text-base">
            <FolderInput className="size-4 text-primary" />
            {t("admin.studio.move.title")}
          </DialogTitle>
        </DialogHeader>

        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden osler-scroll-y px-4 space-y-3 py-1">
          <p className="text-xs text-muted-foreground">
            {isBatch
              ? t("admin.studio.move.batchDesc", { n: String(targetNodes.length) })
              : t("admin.studio.move.desc", { name: singleName })}
          </p>

          {/* Category Selector */}
          <div className="space-y-1.5">
            <label htmlFor="move-category" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.categoryLibrary")}
            </label>
            {/* A folder cannot change category: r2-rename-prefix rejects the
                move outright when the two sides name different categories, so
                offering a second category for a folder selection guaranteed a
                failure with no warning. Single files can cross categories, so
                the select stays fully enabled for them. */}
            <Select
              value={selectedCategory}
              onValueChange={(val) => { setSelectedCategory(val); setSubfolderPath(""); }}
              disabled={onlyFolders}
            >
              <SelectTrigger id="move-category" className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CATEGORIES.map((cat) => (
                  <SelectItem key={cat.folder} value={cat.folder}>
                    {t(cat.labelKey as any)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {onlyFolders && (
              <p className="text-2xs text-muted-foreground">
                {t("admin.studio.move.folderCategoryLocked")}
              </p>
            )}
          </div>

          {/* Existing Folder Quick Picker */}
          <div className="space-y-1.5 min-w-0">
            <label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.move.selectExisting")}
            </label>
            <div className="max-h-44 overflow-y-auto overflow-x-hidden osler-scroll-y rounded-md border border-border bg-card p-1 space-y-0.5">
              {/* Category Root Option */}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  haptic("selection");
                  setSubfolderPath("");
                }}
                className={cn(
                  "w-full justify-start h-7 min-w-0 overflow-hidden text-xs font-normal",
                  !cleanDestination ? "bg-primary/10 text-foreground font-medium" : "text-muted-foreground hover:bg-muted/60 active:bg-muted/95",
                )}
              >
                <Folder className="size-3 shrink-0 text-primary" />
                <span className="min-w-0 flex-1 truncate text-start">{t("admin.studio.move.rootFolder")}</span>
                {!cleanDestination && <Check className="ms-auto size-3 shrink-0 text-primary" />}
              </Button>

              {categoryFolders.map((f) => {
                const active = cleanDestination === f.path;
                return (
                  <Button
                    key={f.path}
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      haptic("selection");
                      setSubfolderPath(f.path);
                    }}
                    className={cn(
                      "w-full justify-start h-7 min-w-0 overflow-hidden text-xs font-normal",
                      active ? "bg-primary/10 text-foreground font-medium" : "hover:bg-muted/60 active:bg-muted/95 text-foreground/80",
                    )}
                    style={{ paddingInlineStart: `${8 + f.depth * 12}px` }}
                  >
                    <FolderOpen className={cn("size-3 shrink-0", folderRowCls)} />
                    <span className="min-w-0 flex-1 truncate text-start">{f.label}</span>
                    <span className="hidden sm:inline shrink-0 font-mono text-2xs text-muted-foreground opacity-60 truncate max-w-[45%] text-end">
                      {f.path}
                    </span>
                    {active && <Check className="ms-auto size-3 shrink-0 text-primary" />}
                  </Button>
                );
              })}
            </div>
          </div>

          {/* Destination Path Input */}
          <div className="space-y-1.5 min-w-0">
            <label htmlFor="move-subfolder" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.move.destinationFolder")}
            </label>
            <div className="flex items-center gap-1 min-w-0 overflow-hidden rounded-md border border-border bg-background px-2 py-1 font-mono text-xs text-muted-foreground">
              <span className="shrink-0 text-primary font-semibold">{selectedCategory}/</span>
              <Input
                id="move-subfolder"
                value={subfolderPath}
                onChange={(e) => setSubfolderPath(e.target.value)}
                placeholder="e.g. cardiology/acute-coronary"
                className="h-6 min-w-0 flex-1 border-0 bg-transparent p-0 text-xs text-foreground font-mono focus-visible:ring-0 shadow-none"
              />
            </div>
            {destinationInvalid && (
              <p className="text-xs text-destructive">{t("admin.studio.folder.error.invalid")}</p>
            )}
          </div>
        </div>

        <DialogFooter className="shrink-0 border-t bg-background p-4 pt-3">
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button size="sm" onClick={handleMove} disabled={busy || destinationInvalid}>
            {busy ? (
              <>
                <Loader2 className="me-1.5 size-3.5 animate-spin" />
                {t("admin.studio.move.moving")}
              </>
            ) : (
              <>
                <FolderInput className="me-1.5 size-3.5" />
                {t("admin.studio.move.moveButton")}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
