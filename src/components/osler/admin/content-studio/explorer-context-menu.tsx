"use client";

/**
 * Right-click context menu for the File Explorer.
 *
 * Renders different menu items based on the kind of node that was right-
 * clicked (managed leaf, loose R2 leaf, staged leaf, or folder). The
 * parent passes a `contextActions` object with all the handlers — this
 * component just decides which items to show.
 */

import {
  Eye,
  Pencil,
  Trash2,
  Download,
  Copy,
  PackagePlus,
  Sparkles,
  FilePlus,
  FolderPlus,
  RefreshCw,
  Send,
  Repeat2,
  CloudUpload,
  FolderInput,
  DatabaseBackup,
  Archive,
  Link,
  Search,
  CheckSquare,
  Plus,
  Upload,
  Pin,
  PinOff,
  ArrowUp,
  ArrowDown,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { errText } from "@/components/osler/admin/admin-api";
import {
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import type { ContextMenuActions } from "./file-explorer";
import { nodeContainsStaged, folderPathOf, stripKeyspace, isDraftsFolder } from "./types";

interface ExplorerContextMenuProps {
  node: ContentTreeNode | null;
  canManage: boolean;
  actions: ContextMenuActions;
}

export function ExplorerContextMenu({ node, canManage, actions }: ExplorerContextMenuProps) {
  const { t } = useI18n();
  const { toast } = useToast();

  async function copyToClipboard(text: string, labelKey = "admin.studio.context.copied") {
    haptic("light");
    try {
      await navigator.clipboard.writeText(text);
      toast({ title: t(labelKey as any) });
    } catch (err) {
      // Denied (permissions, insecure context): the old code toasted success
      // before the write even completed, so a denial read as a success.
      haptic("error");
      toast({ title: t("admin.studio.context.copyFailed"), description: errText(err), variant: "destructive" });
    }
  }

  // ── Empty area right-click (no node) ─────────────────────────────────
  if (!node) {
    return (
      <>
        {actions.onSearch && (
          <ContextMenuItem onClick={actions.onSearch}>
            <Search className="size-3.5 me-2" /> {t("admin.studio.context.searchEverything")}
          </ContextMenuItem>
        )}
        {actions.onSelectAll && (
          <ContextMenuItem onClick={actions.onSelectAll}>
            <CheckSquare className="size-3.5 me-2" /> {t("admin.studio.context.selectAll")}
          </ContextMenuItem>
        )}
        {(actions.onSearch || actions.onSelectAll) && <ContextMenuSeparator />}
        {canManage && (
          <>
            {actions.onNewContent && (
              <ContextMenuItem onClick={actions.onNewContent}>
                <Plus className="size-3.5 me-2 text-primary" /> {t("admin.studio.newContent")}
              </ContextMenuItem>
            )}
            <ContextMenuItem onClick={() => actions.onNewFile("")}>
              <FilePlus className="size-3.5 me-2" /> {t("admin.content.context.newFileHere")}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => actions.onNewFolder("")}>
              <FolderPlus className="size-3.5 me-2" /> {t("admin.content.context.newFolderHere")}
            </ContextMenuItem>
            {actions.onUpload && (
              <ContextMenuItem onClick={actions.onUpload}>
                <Upload className="size-3.5 me-2" /> {t("admin.studio.upload")}
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuItem onClick={() => actions.onOpen(node as any)}>
          <RefreshCw className="size-3.5 me-2" /> {t("admin.content.context.refresh")}
        </ContextMenuItem>
      </>
    );
  }

  const isFolder = node.kind === "folder";
  const isManagedLeaf = !isFolder && !!node.managed;
  const isStagedLeaf = !isFolder && !!node.staged;
  const isLooseLeaf = !isFolder && !!node.r2Key && !node.managed && !node.staged;
  const folderHasStaged = isFolder && !!node.items?.some(nodeContainsStaged);
  const isPublished = node.cloudObject?.status === "published";

  // ── Managed leaf ──────────────────────────────────────────────────────
  if (isManagedLeaf) {
    return (
      <>
        <ContextMenuItem onClick={() => actions.onOpen(node)}>
          <Eye className="size-3.5 me-2" /> {t("admin.studio.openEditor")}
        </ContextMenuItem>
        {actions.onMove && canManage && (
          <ContextMenuItem onClick={() => actions.onMove?.(node)}>
            <FolderInput className="size-3.5 me-2 text-primary" /> {t("admin.studio.context.move")}
          </ContextMenuItem>
        )}
        <ContextMenuItem onClick={() => actions.onConvert(node)}>
          <Repeat2 className="size-3.5 me-2" /> {t("admin.studio.convert")}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => actions.onDownload(node)}>
          <Download className="size-3.5 me-2" /> {t("admin.studio.download")}
        </ContextMenuItem>
        {actions.onExport && (
          <ContextMenuItem onClick={() => actions.onExport?.(node)}>
            <Archive className="size-3.5 me-2" /> {t("admin.studio.exportBundle")}
          </ContextMenuItem>
        )}

        <ContextMenuSeparator />
        {/* Copy utilities */}
        {node.cloudObject && (
          <ContextMenuItem onClick={() => copyToClipboard(node.cloudObject!.id)}>
            <Link className="size-3.5 me-2" /> {t("admin.studio.context.copyId")}
          </ContextMenuItem>
        )}
        {node.r2Key && (
          <ContextMenuItem onClick={() => copyToClipboard(node.r2Key!)}>
            <Copy className="size-3.5 me-2" /> {t("admin.studio.context.copyKey")}
          </ContextMenuItem>
        )}

        {canManage && (
          <>
            <ContextMenuSeparator />
            {isPublished && actions.onUnpublish ? (
              <ContextMenuItem onClick={() => actions.onUnpublish?.(node)}>
                <CloudUpload className="size-3.5 me-2" /> {t("admin.studio.unpublish")}
              </ContextMenuItem>
            ) : actions.onPublish ? (
              <ContextMenuItem onClick={() => actions.onPublish?.(node)}>
                <Send className="size-3.5 me-2" /> {t("admin.studio.publish")}
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem onClick={() => actions.onDuplicate(node)}>
              <Copy className="size-3.5 me-2" /> {t("admin.studio.duplicate")}
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onClick={() => actions.onDelete(node)}>
              <Trash2 className="size-3.5 me-2 text-destructive" /> {t("admin.studio.delete")}
            </ContextMenuItem>
          </>
        )}
      </>
    );
  }

  // ── Staged R2 leaf ────────────────────────────────────────────────────
  if (isStagedLeaf) {
    return (
      <>
        <ContextMenuItem onClick={() => actions.onOpen(node)}>
          <Eye className="size-3.5 me-2" /> {t("admin.studio.openRaw")}
        </ContextMenuItem>
        {/* Staged keys cannot be moved: r2-rename is restricted to
            content-files/, so offering Move here produced a guaranteed refusal.
            The detail panel already hides it for staged nodes. */}
        {actions.onMove && canManage && !node.staged && (
          <ContextMenuItem onClick={() => actions.onMove?.(node)}>
            <FolderInput className="size-3.5 me-2 text-primary" /> {t("admin.studio.context.move")}
          </ContextMenuItem>
        )}
        {actions.onConvert && node.r2Key?.toLowerCase().endsWith('.epub') && (
          <ContextMenuItem onClick={() => actions.onConvert(node)}>
            <Repeat2 className="size-3.5 me-2" /> {t("admin.studio.convert")}
          </ContextMenuItem>
        )}
        {node.r2Key && (
          <ContextMenuItem onClick={() => copyToClipboard(node.r2Key!)}>
            <Copy className="size-3.5 me-2" /> {t("admin.studio.context.copyKey")}
          </ContextMenuItem>
        )}
        {canManage && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => actions.onPublishStaged(node)}>
              <Sparkles className="size-3.5 me-2" /> {t("admin.studio.publishStaged")}
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onClick={() => actions.onDiscardStaged(node)}>
              <Trash2 className="size-3.5 me-2 text-destructive" /> {t("admin.studio.discardStaged")}
            </ContextMenuItem>
          </>
        )}
      </>
    );
  }

  // ── Loose R2 leaf ─────────────────────────────────────────────────────
  if (isLooseLeaf) {
    return (
      <>
        <ContextMenuItem onClick={() => actions.onOpen(node)}>
          <Eye className="size-3.5 me-2" /> {t("admin.studio.openRaw")}
        </ContextMenuItem>
        {actions.onMove && canManage && (
          <ContextMenuItem onClick={() => actions.onMove?.(node)}>
            <FolderInput className="size-3.5 me-2 text-primary" /> {t("admin.studio.context.move")}
          </ContextMenuItem>
        )}
        <ContextMenuItem onClick={() => actions.onConvert(node)}>
          <Repeat2 className="size-3.5 me-2" /> {t("admin.studio.convert")}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => actions.onDownload(node)}>
          <Download className="size-3.5 me-2" /> {t("admin.studio.download")}
        </ContextMenuItem>
        {node.r2Key && (
          <ContextMenuItem onClick={() => copyToClipboard(node.r2Key!)}>
            <Copy className="size-3.5 me-2" /> {t("admin.studio.context.copyKey")}
          </ContextMenuItem>
        )}
        {canManage && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => actions.onPromote(node)}>
              <PackagePlus className="size-3.5 me-2" /> {t("admin.studio.promoteToManaged")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => actions.onRename(node)}>
              <Pencil className="size-3.5 me-2" /> {t("admin.studio.rename")}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => actions.onDuplicate(node)}>
              <Copy className="size-3.5 me-2" /> {t("admin.studio.duplicate")}
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onClick={() => actions.onDelete(node)}>
              <Trash2 className="size-3.5 me-2 text-destructive" /> {t("admin.studio.delete")}
            </ContextMenuItem>
          </>
        )}
      </>
    );
  }

  // ── Folder, read-only ─────────────────────────────────────────────────
  // Returning null here opened an empty popover: a folder a cohort
  // admin may browse but not manage still has honest read actions.
  if (isFolder && !canManage) {
    const folderPath = folderPathOf(node);
    const isDrafts = isDraftsFolder(node);
    return (
      <>
        {!isDrafts && node.r2Key && actions.onDownloadFolder && (
          <ContextMenuItem onClick={() => actions.onDownloadFolder?.(node)}>
            <Download className="size-3.5 me-2" /> {t("admin.studio.downloadFolder")}
          </ContextMenuItem>
        )}
        {!isDrafts && (
          <ContextMenuItem onClick={() => copyToClipboard(folderPath)}>
            <Copy className="size-3.5 me-2" /> {t("admin.studio.context.copyPath")}
          </ContextMenuItem>
        )}
      </>
    );
  }

  // ── Folder ────────────────────────────────────────────────────────────
  if (isFolder && canManage) {
    const folderPath = folderPathOf(node);
    const isDrafts = isDraftsFolder(node);
    const folderPinned = actions.isFolderPinned?.(node) ?? false;
    return (
      <>
        {actions.onPinFolder && !isDrafts && (
          <ContextMenuItem onClick={() => actions.onPinFolder?.(node)}>
            {folderPinned ? (
              <PinOff className="size-3.5 me-2" />
            ) : (
              <Pin className="size-3.5 me-2" />
            )}
            {folderPinned ? t("admin.studio.unpinFolder") : t("admin.studio.pinFolder")}
          </ContextMenuItem>
        )}
        {!isDrafts && !actions.reordering && (
          (actions.onMoveUp && actions.canMoveUp?.(node) !== false) ||
          (actions.onMoveDown && actions.canMoveDown?.(node) !== false)
        ) && (
          <>
            <ContextMenuSeparator />
            {actions.onMoveUp && actions.canMoveUp?.(node) !== false && (
              <ContextMenuItem onClick={() => actions.onMoveUp?.(node)}>
                <ArrowUp className="size-3.5 me-2" /> {t("admin.studio.reorderUp")}
              </ContextMenuItem>
            )}
            {actions.onMoveDown && actions.canMoveDown?.(node) !== false && (
              <ContextMenuItem onClick={() => actions.onMoveDown?.(node)}>
                <ArrowDown className="size-3.5 me-2" /> {t("admin.studio.reorderDown")}
              </ContextMenuItem>
            )}
          </>
        )}
        {folderHasStaged && (
          <>
            <ContextMenuItem onClick={() => actions.onPublishStaged(node)}>
              <Sparkles className="size-3.5 me-2" /> {t("admin.studio.publishStaged")}
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onClick={() => actions.onDiscardStaged(node)}>
              <Trash2 className="size-3.5 me-2 text-destructive" /> {t("admin.studio.discardStaged")}
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        {/* The drafts folder is synthetic (no real R2 path) — creating a
            file/folder inside it would write to a fake __drafts__ key. */}
        {!isDrafts && (
          <>
            <ContextMenuItem onClick={() => actions.onNewFile(folderPath)}>
              <FilePlus className="size-3.5 me-2" /> {t("admin.content.context.newFileHere")}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => actions.onNewFolder(folderPath)}>
              <FolderPlus className="size-3.5 me-2" /> {t("admin.content.context.newFolderHere")}
            </ContextMenuItem>
          </>
        )}
        {/* Move folder */}
        {!isDrafts && node.r2Key && actions.onMove && (
          <ContextMenuItem onClick={() => actions.onMove?.(node)}>
            <FolderInput className="size-3.5 me-2 text-primary" /> {t("admin.studio.context.move")}
          </ContextMenuItem>
        )}
        {/* Adopt unregistered files under this folder only — the scoped
            alternative to the whole-bucket toolbar sweep. Drafts are
            synthetic (no R2 path) and managed objects need no adoption. */}
        {!isDrafts && node.r2Key?.startsWith("content-files/") && actions.onBackfillFolder && (
          <ContextMenuItem onClick={() => actions.onBackfillFolder?.(node)}>
            <DatabaseBackup className="size-3.5 me-2" /> {t("admin.studio.backfillFolder")}
          </ContextMenuItem>
        )}
        {/* Recursive zip of the whole folder (subject, lecture set, images). */}
        {!isDrafts && node.r2Key && actions.onDownloadFolder && (
          <ContextMenuItem onClick={() => actions.onDownloadFolder?.(node)}>
            <Download className="size-3.5 me-2" /> {t("admin.studio.downloadFolder")}
          </ContextMenuItem>
        )}
        {/* Copy folder path */}
        {!isDrafts && (
          <ContextMenuItem onClick={() => copyToClipboard(folderPath)}>
            <Copy className="size-3.5 me-2" /> {t("admin.studio.context.copyPath")}
          </ContextMenuItem>
        )}
        {/* Only non-root, non-drafts folders can be renamed/deleted. A root
            tile's key is "content-files/<category>", so deleting it would wipe
            the entire category in one click; the detail panel and the action
            layer both refuse it, so the menu must not offer it. */}
        {!isDrafts && node.r2Key && stripKeyspace(node.r2Key).includes("/") && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => actions.onRename(node)}>
              <Pencil className="size-3.5 me-2" /> {t("admin.content.context.renameFolder")}
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onClick={() => actions.onDelete(node)}>
              <Trash2 className="size-3.5 me-2 text-destructive" /> {t("admin.content.context.deleteFolder")}
            </ContextMenuItem>
          </>
        )}
      </>
    );
  }

  return null;
}

// Exported for parents that want to know if a folder has staged children
// without importing the types module.

