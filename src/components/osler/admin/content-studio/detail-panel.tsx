"use client";

/**
 * Detail Panel — the right-hand pane of the Content Studio.
 *
 * Shows metadata, validation status, and quick actions for the currently
 * selected file. When multiple files are selected, shows a batch-action
 * summary instead. When nothing is selected, shows a hint to click a file.
 *
 * The panel is intentionally compact (350–400px wide) so the file explorer
 * gets the lion's share of the window. All shared primitives (NodeIcon,
 * NodeBadges, MetaRow, ValidationBadge, FileTypeIcon) come from `./ui` so
 * this file stays focused on layout + the R2 preview fetch.
 */

import * as React from "react";
import dynamic from "next/dynamic";
import {
  Eye, Pencil, Send, CloudUpload, Copy, Download, Trash2,
  PackagePlus, Archive, Sparkles, Repeat2, Layers, FolderOpen, FolderInput, FileText,
  Clock, Undo2, ArrowUp, ArrowDown, ExternalLink, Link2, MoreHorizontal,
} from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import {
  adminApi,
  type AdminBilling,
  type ContentType,
} from "@/components/osler/admin/admin-api";
import { PaidPackSection, packIdOfNode } from "./paid-pack";
import { r2KeyToWorkerUrl, isImageR2Key, isEpubR2Key, formatBytes } from "@/components/osler/admin/editors/image-upload";
import { ImageLightbox } from "@/components/osler/admin/image-lightbox";
import { pdfShelfPath } from "@/lib/osler/pdf-file";
// epubjs only loads when an EPUB preview actually opens — same split the
// student article modal uses.
const EpubReader = dynamic(
  () => import("@/components/osler/epub-reader").then((m) => ({ default: m.EpubReader })),
  { ssr: false, loading: () => null },
);
import {
  formatRelativeTime,
  studentPathOf,
  collectStagedKeys,
  stripKeyspace,
  type ValidationState, isDraftsFolder } from "./types";
import {
  NodeIcon,
  NodeBadges,
  MetaRow,
  ValidationBadge,
  FileTypeIcon,
  folderIconCls,
  folderTileCls,
  folderRowCls,
} from "./ui";
import { ReviewWeightMount } from "./review-weight-mount";
import {
  MarkdownBody,
  RenderedContentPreview,
  inferContentType,
} from "./content-preview";

// ── Types ───────────────────────────────────────────────────────────────────

export interface DetailPanelProps {
  selectedNodes: ContentTreeNode[];
  categoryContentType: ContentType;
  validationStates: Map<string, ValidationState>;
  onOpen: (node: ContentTreeNode) => void;
  onRename: (node: ContentTreeNode) => void;
  onDelete: (node: ContentTreeNode | ContentTreeNode[]) => void;
  onMove?: (nodes: ContentTreeNode | ContentTreeNode[]) => void;
  /** Reorder a folder/pack among its siblings. Also surfaced here because a
   *  touch device has no right-click context menu. */
  onMoveUp?: (node: ContentTreeNode) => void;
  onMoveDown?: (node: ContentTreeNode) => void;
  canMoveUp?: (node: ContentTreeNode) => boolean;
  canMoveDown?: (node: ContentTreeNode) => boolean;
  reordering?: boolean;
  onDuplicate: (node: ContentTreeNode) => void;
  onDownload: (node: ContentTreeNode) => void;
  /** Download managed pack(s) as an offline-editable bundle. */
  onExport?: (nodes: ContentTreeNode | ContentTreeNode[]) => void;
  onConvert: (node: ContentTreeNode) => void;
  onPromote: (node: ContentTreeNode) => void;
  onPublishStaged: (node: ContentTreeNode | ContentTreeNode[]) => void;
  onDiscardStaged: (node: ContentTreeNode | ContentTreeNode[]) => void;
  onPublish?: (node: ContentTreeNode) => void;
  onUnpublish?: (node: ContentTreeNode) => void;
  canManage: boolean;
  /** Paid state for the selected pack, scoped to the active batch. */
  billing?: AdminBilling | null;
  cohortId?: string | null;
  cohortLabel?: string | null;
  canEditPaid?: boolean;
  onBillingChange?: (billing: AdminBilling) => void;
  /** A staged publish/discard is in flight — disables the actions that
   *  trigger it so a second click can't fire a concurrent request. */
  busy?: boolean;
  className?: string;
}

// ── Component ───────────────────────────────────────────────────────────────

export function DetailPanel(props: DetailPanelProps) {
  const { t } = useI18n();
  const { selectedNodes } = props;

  if (selectedNodes.length === 0) {
    return (
      <div className={cn("flex h-full flex-col items-center justify-center gap-2 p-6 text-center", props.className)}>
        <div className="osler-empty__icon"><Eye className="size-6" /></div>
        <div>
          <p className="osler-empty__title text-sm">{t("admin.studio.noSelection")}</p>
          <p className="osler-empty__body text-xs">{t("admin.studio.noSelectionDesc")}</p>
        </div>
      </div>
    );
  }

  if (selectedNodes.length > 1) {
    return (
      <div className={cn("flex h-full flex-col gap-3 overflow-y-auto p-3.5 osler-scroll-y", props.className)}>
        <BatchSummary nodes={selectedNodes} {...props} />
      </div>
    );
  }

  const node = selectedNodes[0];
  return (
    <div className={cn("flex h-full flex-col overflow-hidden", props.className)}>
      <SingleDetail key={node.id} node={node} {...props} />
    </div>
  );
}

// ── Batch summary ───────────────────────────────────────────────────────────

function BatchSummary({
  nodes, onDelete, onConvert, onPublishStaged, onDiscardStaged, onMove, onExport, canManage, busy,
}: DetailPanelProps & { nodes: ContentTreeNode[] }) {
  const { t } = useI18n();
  const managedCount = nodes.filter((n) => n.managed).length;
  // Recursive, matching collectStagedKeys. A shallow count under-reported a
  // folder's staged descendants, so the summary said "1 staged" above a
  // Discard that destroyed 41 files; worse, selecting only folders whose
  // staged keys were nested left hasStaged false and the Publish/Discard
  // buttons simply did not render. The context menu already used
  // nodeContainsStaged, so the two surfaces disagreed.
  const stagedCount = nodes.reduce((n, node) => n + collectStagedKeys(node).length, 0);
  const folderCount = nodes.filter((n) => n.kind === "folder").length;
  const fileCount = nodes.length - folderCount;
  const hasStaged = stagedCount > 0;

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex items-center gap-2">
        <div className="flex size-8 items-center justify-center rounded-xl border border-primary/30 bg-primary/10 text-primary">
          <Layers className="size-3.5" />
        </div>
        <div>
          <p className="text-sm font-semibold">{t("admin.studio.selected", { n: String(nodes.length) })}</p>
          <p className="text-xs text-muted-foreground">
            {t("admin.studio.filesCount", { n: String(fileCount) })} · {t("admin.studio.foldersCount", { n: String(folderCount) })}
            {managedCount > 0 && ` · ${t("admin.studio.managedCount", { n: String(managedCount) })}`}
            {stagedCount > 0 && ` · ${t("admin.studio.stagedCount", { n: String(stagedCount) })}`}
          </p>
        </div>
      </div>

      {/* Selection chips — preview the first 8 names */}
      <div className="flex flex-wrap gap-1">
        {nodes.slice(0, 8).map((n) => (
          <span
            key={n.id}
            className="inline-flex max-w-[130px] items-center gap-1 rounded-lg border border-border bg-muted/40 px-1.5 py-0.5 text-xs"
          >
            {n.kind === "folder" ? (
              <FolderOpen className={cn("size-2.5 shrink-0 fill-current/15", folderRowCls)} />
            ) : (
              <NodeIcon node={n} className="size-2.5 shrink-0 text-primary" />
            )}
            <span className="truncate">{n.name}</span>
          </span>
        ))}
        {nodes.length > 8 && (
          <span className="text-xs text-muted-foreground">{t("admin.studio.moreItems", { n: String(nodes.length - 8) })}</span>
        )}
      </div>

      {/* Batch actions: the two everyday actions stay visible; convert,
          export, discard and delete live in More. The explorer's bulk bar
          carries the same set, so nothing here is the only door. */}
      <div className="mt-1 flex flex-col gap-1.5">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("admin.studio.batchActions")}
        </p>
        <div className="flex gap-1.5">
          {hasStaged && canManage && (
            <Button size="sm" className="flex-1 justify-center" onClick={() => onPublishStaged(nodes)} disabled={busy}>
              <Sparkles className="me-1.5 size-3" /> {t("admin.studio.publishStaged")}
            </Button>
          )}
          {canManage && onMove && (
            <Button size="sm" variant="outline" className="flex-1 justify-center" onClick={() => onMove(nodes)}>
              <FolderInput className="me-1.5 size-3" /> {t("admin.studio.context.move")}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" aria-label={t("admin.studio.moreActions")}>
                <MoreHorizontal className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {/* Convert forks a single object into a new draft, so it cannot
                  take a selection. Name the target instead of leaving the
                  admin to guess which selected item it will act on. */}
              {managedCount > 0 && (
                <DropdownMenuItem
                  onClick={() => onConvert(nodes[0])}
                  title={nodes.length > 1 ? t("admin.studio.convertFirstOnly", { name: nodes[0].name }) : undefined}
                >
                  <Repeat2 className="me-2 size-3.5" /> {t("admin.studio.convert")}
                </DropdownMenuItem>
              )}
              {managedCount > 0 && (
                <DropdownMenuItem onClick={() => onExport?.(nodes)}>
                  <Archive className="me-2 size-3.5" /> {t("admin.studio.exportBundle")}
                </DropdownMenuItem>
              )}
              {hasStaged && canManage && (
                <DropdownMenuItem onClick={() => onDiscardStaged(nodes)} disabled={busy} className="text-destructive focus:text-destructive">
                  <Trash2 className="me-2 size-3.5" /> {t("admin.studio.discardStaged")}
                </DropdownMenuItem>
              )}
              {canManage && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => onDelete(nodes)} disabled={busy} className="text-destructive focus:text-destructive">
                    <Trash2 className="me-2 size-3.5" /> {t("admin.studio.batchDelete")}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>
  );
}

// ── Single-node detail ──────────────────────────────────────────────────────

function SingleDetail(props: DetailPanelProps & { node: ContentTreeNode }) {
  const { t, lang } = useI18n();
  const { node, validationStates, canManage, busy, onOpen, onConvert } = props;

  if (node.kind === "folder") {
    return (
      <FolderDetail
        node={node}
        canManage={canManage}
        busy={props.busy}
        onRename={props.onRename}
        onDelete={props.onDelete}
        onMove={props.onMove}
        onMoveUp={props.onMoveUp}
        onMoveDown={props.onMoveDown}
        canMoveUp={props.canMoveUp}
        canMoveDown={props.canMoveDown}
        reordering={props.reordering}
        onPublishStaged={props.onPublishStaged}
        billing={props.billing}
        cohortId={props.cohortId}
        cohortLabel={props.cohortLabel}
        canEditPaid={props.canEditPaid}
        onBillingChange={props.onBillingChange}
      />
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <div className="shrink-0 border-b border-border p-3.5">
        <div className="flex items-start gap-2.5">
          <FileTypeIcon node={node} className="size-11" />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold" title={node.name}>{node.name}</h3>
            <p className="truncate font-mono text-xs text-muted-foreground" title={node.sourcePath ?? node.r2Key ?? node.id}>
              {node.sourcePath ?? node.r2Key ?? node.id}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-1">
              <NodeBadges node={node} showText />
              {validationStates.has(node.id) && (
                <ValidationBadge state={validationStates.get(node.id)!} />
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Metadata grid. For a managed object the student-facing location is
          the single most useful fact about it, and it lives on the object
          (target_path / published_r2_key) rather than in `sourcePath`, which
          for a draft is just the opaque UUID. */}
      {node.cloudObject && (
        <div className="shrink-0 grid grid-cols-2 gap-1.5 border-b border-border p-3.5">
          <MetaRow label={t("admin.studio.columnType")} value={node.cloudObject.content_type} />
          <MetaRow label={t("admin.content.col.author")} value={node.cloudObject.creator_username ? `@${node.cloudObject.creator_username}` : "-"} />
          <MetaRow label={t("admin.content.language")} value={node.cloudObject.language} />
          <MetaRow label={t("admin.studio.columnUpdated")} value={formatRelativeTime(node.cloudObject.updated_at, t, lang)} />
          <div className="col-span-2">
            <MetaRow
              label={t("admin.studio.studentPath")}
              value={studentPathOf(node.cloudObject) ?? t("admin.studio.studentPathDraft")}
              hint={studentPathOf(node.cloudObject) ? undefined : t("admin.studio.studentPathDraftHint")}
              mono
            />
          </div>
        </div>
      )}

      {/* Body preview (managed + loose/staged R2 files) */}
      {node.r2Key && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden border-b border-border">
          <div className="flex shrink-0 items-center justify-between px-3 pt-2.5 pb-1">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.content")}
            </p>
            {node.cloudObject && (
              <p className="text-xs text-muted-foreground">{t("admin.studio.previewHint")}</p>
            )}
          </div>
          <R2Preview node={node} />
        </div>
      )}

      {packIdOfNode(node) ? (
        <div className="max-h-[45%] shrink-0 overflow-y-auto osler-scroll-y">
          <PaidPackSection
            packId={packIdOfNode(node)!}
            cohortId={props.cohortId ?? null}
            cohortLabel={props.cohortLabel ?? null}
            billing={props.billing ?? null}
            canEdit={props.canEditPaid ?? false}
            onBillingChange={props.onBillingChange ?? (() => {})}
          />
        </div>
      ) : null}

      {/* Quick actions: Open, plus the publish-state action when there is
          one, stay visible. Everything else — move, convert, duplicate,
          download, export, promote, rename, discard, delete — is one
          labelled tap away in More, instead of a column of ten buttons
          pushing the preview off the panel. */}
      <div className="shrink-0 space-y-1.5 p-3.5">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("admin.studio.quickActions")}
        </p>
        <div className="flex gap-1.5">
          <Button size="sm" className="flex-1 justify-center" onClick={() => onOpen(node)}>
            <Eye className="me-1 size-3" /> {t("admin.studio.openEditor")}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" aria-label={t("admin.studio.moreActions")}>
                <MoreHorizontal className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {canManage && props.onMove && !node.staged && (
                <DropdownMenuItem onClick={() => props.onMove?.(node)}>
                  <FolderInput className="me-2 size-3.5" /> {t("admin.studio.context.move")}
                </DropdownMenuItem>
              )}
              {canManage && node.managed && (
                <DropdownMenuItem onClick={() => onConvert(node)}>
                  <Repeat2 className="me-2 size-3.5" /> {t("admin.studio.convert")}
                </DropdownMenuItem>
              )}
              {canManage && (
                <DropdownMenuItem onClick={() => props.onDuplicate(node)}>
                  <Copy className="me-2 size-3.5" /> {t("admin.studio.duplicate")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => props.onDownload(node)}>
                <Download className="me-2 size-3.5" /> {t("admin.studio.download")}
              </DropdownMenuItem>
              {node.managed && node.cloudObject && props.onExport && (
                <DropdownMenuItem onClick={() => props.onExport?.(node)}>
                  <Archive className="me-2 size-3.5" /> {t("admin.studio.exportBundle")}
                </DropdownMenuItem>
              )}
              {/* Adopt only works on a published key. It was offered on staged
                  files too, where the Worker answers `key must start with
                  content-files/`. */}
              {canManage && !node.managed && !node.staged && (
                <DropdownMenuItem onClick={() => props.onPromote(node)}>
                  <PackagePlus className="me-2 size-3.5" /> {t("admin.studio.promoteToManaged")}
                </DropdownMenuItem>
              )}
              {/* Rename needs an R2 key. A managed draft has none, so the
                  button opened a dialog whose only outcome was the refusal
                  toast — the context menu already hides it for managed leaves. */}
              {canManage && node.r2Key && (
                <DropdownMenuItem onClick={() => props.onRename?.(node)}>
                  <Pencil className="me-2 size-3.5" /> {t("admin.studio.rename")}
                </DropdownMenuItem>
              )}
              {node.staged && canManage && (
                <DropdownMenuItem onClick={() => props.onDiscardStaged(node)} disabled={busy} className="text-destructive focus:text-destructive">
                  <Trash2 className="me-2 size-3.5" /> {t("admin.studio.discardStaged")}
                </DropdownMenuItem>
              )}
              {canManage && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => props.onDelete(node)} className="text-destructive focus:text-destructive">
                    <Trash2 className="me-2 size-3.5" /> {t("admin.studio.delete")}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* Staged files: publish was only reachable from the right-click
            menu, so a single staged file selected in the panel had no way
            to reach it at all. */}
        {node.staged && canManage && (
          <Button size="sm" variant="outline" className="w-full justify-center" onClick={() => props.onPublishStaged(node)} disabled={busy}>
            <Sparkles className="me-1 size-3 text-success" /> {t("admin.studio.publishStagedStudents")}
          </Button>
        )}
        {/* Publish skips review for anything not already published, which
            meant a pending or rejected object could be pushed live from
            here while the editor deliberately hid the same button. */}
        {node.managed && canManage && props.onPublish && node.cloudObject?.status === "draft" && (
          <Button size="sm" variant="outline" className="w-full justify-center" onClick={() => props.onPublish?.(node)}>
            <Send className="me-1 size-3" /> {t("admin.studio.publish")}
          </Button>
        )}
        {node.managed && node.cloudObject?.status === "pending" && (
          <span role="status" className="flex items-center gap-1.5 text-2xs text-warning">
            <Clock className="size-3 shrink-0" aria-hidden />
            {t("admin.studio.pendingNeedsReview")}
          </span>
        )}
        {node.managed && node.cloudObject?.status === "rejected" && (
          <span role="status" className="flex items-center gap-1.5 text-2xs text-destructive">
            <Undo2 className="size-3 shrink-0" aria-hidden />
            {t("admin.studio.rejectedNeedsResubmit")}
          </span>
        )}
        {node.managed && canManage && props.onUnpublish && node.cloudObject?.status === "published" && (
          <Button size="sm" variant="outline" className="w-full justify-center" onClick={() => props.onUnpublish?.(node)}>
            <CloudUpload className="me-1 size-3" /> {t("admin.studio.unpublish")}
          </Button>
        )}
      </div>
    </div>
  );
}

// ── Folder detail ───────────────────────────────────────────────────────────

function FolderDetail({ node, canManage, busy, onRename, onDelete, onMove, onMoveUp, onMoveDown, canMoveUp, canMoveDown, reordering, onPublishStaged, billing, cohortId, cohortLabel, canEditPaid, onBillingChange }: {
  node: ContentTreeNode;
  canManage: boolean;
  busy?: boolean;
  onRename?: (node: ContentTreeNode) => void;
  onDelete?: (node: ContentTreeNode | ContentTreeNode[]) => void;
  onMove?: (node: ContentTreeNode | ContentTreeNode[]) => void;
  onMoveUp?: (node: ContentTreeNode) => void;
  onMoveDown?: (node: ContentTreeNode) => void;
  canMoveUp?: (node: ContentTreeNode) => boolean;
  canMoveDown?: (node: ContentTreeNode) => boolean;
  reordering?: boolean;
  onPublishStaged?: (node: ContentTreeNode | ContentTreeNode[]) => void;
  billing?: AdminBilling | null;
  cohortId?: string | null;
  cohortLabel?: string | null;
  canEditPaid?: boolean;
  onBillingChange?: (billing: AdminBilling) => void;
}) {
  const { t } = useI18n();
  const childCount = node.items?.length ?? 0;
  const fileCount = node.items?.filter((c) => c.kind === "file").length ?? 0;
  const folderCount = childCount - fileCount;
  // Recursive, so a folder whose staged keys are nested still offers the
  // publish action and counts them in the summary.
  const stagedCount = collectStagedKeys(node).length;
  const isDrafts = isDraftsFolder(node);

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3.5 osler-scroll-y">
      <div className="flex items-start gap-2.5">
        <div className={cn("flex size-11 items-center justify-center rounded-xl border", folderTileCls, folderIconCls)}>
          <FolderOpen className="size-5 fill-current/15" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold">{node.name}</h3>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {node.r2Key ?? node.id}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <MetaRow label={t("admin.studio.files")} value={String(fileCount)} />
        <MetaRow label={t("admin.studio.folders")} value={String(folderCount)} />
        {stagedCount > 0 && <MetaRow label={t("admin.studio.rowStaged")} value={String(stagedCount)} />}
      </div>

      {/* Folder actions live here, not only in the right-click menu. On a
          touch device there is no context menu, so folder rename / move /
          delete / staged-publish were simply unreachable - the explorer and
          the mobile sheets both route selection into this panel. */}
      {canManage && !isDrafts && node.r2Key && stripKeyspace(node.r2Key).includes("/") && (
        <div className="flex flex-col gap-1.5">
          <div className="flex gap-1.5">
            <Button size="sm" variant="outline" className="flex-1 justify-center" onClick={() => onRename?.(node)}>
              <Pencil className="me-1 size-3" /> {t("admin.content.context.renameFolder")}
            </Button>
            {onMove && (
              <Button size="sm" variant="outline" className="flex-1 justify-center" onClick={() => onMove?.(node)}>
                <FolderInput className="me-1 size-3 text-primary" /> {t("admin.studio.context.move")}
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="outline" aria-label={t("admin.studio.moreActions")}>
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {onMoveUp && (
                  <DropdownMenuItem onClick={() => onMoveUp(node)} disabled={reordering || canMoveUp?.(node) === false}>
                    <ArrowUp className="me-2 size-3.5" /> {t("admin.studio.reorderUp")}
                  </DropdownMenuItem>
                )}
                {onMoveDown && (
                  <DropdownMenuItem onClick={() => onMoveDown(node)} disabled={reordering || canMoveDown?.(node) === false}>
                    <ArrowDown className="me-2 size-3.5" /> {t("admin.studio.reorderDown")}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => onDelete?.(node)} disabled={busy} className="text-destructive focus:text-destructive">
                  <Trash2 className="me-2 size-3.5" /> {t("admin.content.context.deleteFolder")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {stagedCount > 0 && onPublishStaged && (
            <Button size="sm" className="w-full justify-center" onClick={() => onPublishStaged?.(node)} disabled={busy}>
              <Sparkles className="me-1 size-3" /> {t("admin.studio.publishStaged")}
            </Button>
          )}
        </div>
      )}

      {packIdOfNode(node) ? (
        <div className="-mx-3.5 border-y border-border">
          <PaidPackSection
            packId={packIdOfNode(node)!}
            cohortId={cohortId ?? null}
            cohortLabel={cohortLabel ?? null}
            billing={billing ?? null}
            canEdit={canEditPaid ?? false}
            onBillingChange={onBillingChange ?? (() => {})}
          />
        </div>
      ) : null}

      {/* The weight the Review tab orders by: the folder's own number, and
          each exam's override, set here rather than by hand-editing JSON. */}
      {canManage && !isDrafts && fileCount > 0 && (
        <ReviewWeightMount node={node} canManage={canManage} />
      )}

      {!canManage && (
        <p className="text-2xs text-muted-foreground">{t("admin.content.clickToEdit")}</p>
      )}
    </div>
  );
}

// ── R2 preview ──────────────────────────────────────────────────────────────

const MAX_PREVIEW_CHARS = 500_000;

function R2Preview({ node }: { node: ContentTreeNode }) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [body, setBody] = React.useState<string | null>(null);
  const [truncated, setTruncated] = React.useState(false);
  // Distinct from "no preview": a failed fetch (network, 403, gone key) must
  // not render the same copy as genuinely-missing content.
  const [errored, setErrored] = React.useState(false);
  const [imageUrl, setImageUrl] = React.useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const isImage = !!node.r2Key && isImageR2Key(node.r2Key);
  const isEpub = !isImage && (!!node.r2Key && isEpubR2Key(node.r2Key));
  const isPdf = !isImage && !isEpub && (node.r2Key?.toLowerCase().endsWith(".pdf") ?? false);
  const isMarkdown = !isImage && !isEpub && !isPdf && (node.r2Key?.endsWith(".md") ?? false);

  React.useEffect(() => {
    if (!node.r2Key) { setLoading(false); return; }
    setLoading(true);
    setTruncated(false);
    setErrored(false);
    // Clear the previous file's preview so a slow fetch never flashes stale
    // content (the parent remounts per node, this is the backstop).
    setBody(null);
    setImageUrl(null);
    // PDFs preview as a placeholder — text-decoding the archive only yields
    // mojibake and multi-megabyte <pre> dumps.
    if (node.r2Key.toLowerCase().endsWith(".pdf")) { setLoading(false); return; }

    const fetchText = (p: Promise<string>) =>
      p.then((text) => {
        if (text.length > MAX_PREVIEW_CHARS) { setTruncated(true); return; }
        setBody(text);
      })
        .catch(() => { setBody(null); setErrored(true); })
        .finally(() => setLoading(false));
    const fetchImage = (p: Promise<Blob>) =>
      p.then((blob) => setImageUrl(URL.createObjectURL(blob)))
        .catch(() => { setImageUrl(null); setErrored(true); })
        .finally(() => setLoading(false));
    // EPUB archives preview through the real book reader — fetched as a blob
    // so staged (private) keys work and the worker URL is never embedded.
    // The blob is used as-is: re-wrapping with `new Blob([blob])` copies the
    // whole book in memory, and the reader sniffs bytes, not the MIME type.
    const fetchEpub = (p: Promise<Blob>) =>
      p.then((blob) => {
        if (blob.size === 0) { setImageUrl(null); return; }
        setImageUrl(URL.createObjectURL(blob));
      })
        .catch(() => { setImageUrl(null); setErrored(true); })
        .finally(() => setLoading(false));

    if (node.r2Key.startsWith("content-staging/")) {
      if (isImage) fetchImage(adminApi.getR2Binary(node.r2Key));
      else if (isEpub) fetchEpub(adminApi.getR2Binary(node.r2Key));
      else fetchText(adminApi.getR2Content(node.r2Key).then((r) => r.body));
      return;
    }
    const url = r2KeyToWorkerUrl(node.r2Key);
    if (!url) { setBody(null); setImageUrl(null); setLoading(false); return; }
    if (isImage) {
      fetchImage(fetch(url).then((r) => r.ok ? r.blob() : Promise.reject(new Error(`${r.status}`))));
    } else if (isEpub) {
      fetchEpub(fetch(url).then((r) => r.ok ? r.blob() : Promise.reject(new Error(`${r.status}`))));
    } else {
      fetchText(fetch(url).then((r) => r.ok ? r.text() : Promise.reject(new Error(`${r.status}`))));
    }
  }, [node.r2Key, isImage, isEpub]);

  React.useEffect(() => {
    return () => { if (imageUrl) URL.revokeObjectURL(imageUrl); };
  }, [imageUrl]);

  if (isEpub) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="min-h-0 flex-1 overflow-hidden">
          {loading ? (
            <div className="py-6 text-center text-xs text-muted-foreground">{t("common.loading")}</div>
          ) : imageUrl ? (
            // The book owns its scroller (continuous manager) — never nest an
            // `overflow-y-auto` around the stage or iOS momentum fights itself.
            <EpubReader
              fileUrl={imageUrl}
              fileKey={`admin-preview:${node.r2Key}`}
              title={node.name}
              fontSize={15}
              lineHeight={1.7}
              maxWidth={640}
            />
          ) : (
            <div className="py-6 text-center text-xs text-muted-foreground">
              {errored ? t("admin.content.previewFailedR2") : t("admin.content.previewUnavailableR2")}
            </div>
          )}
        </div>
        <div className="shrink-0 border-t border-border px-2.5 py-1 text-xs text-muted-foreground">
          {node.name}{node.size != null ? ` · ${formatBytes(node.size)}` : ""}
        </div>
      </div>
    );
  }

  // Binary artifacts (PDF) render as a compact placeholder — decoding the
  // archive as text only produces mojibake. The editor owns view/replace.
  if (isPdf) {
    // A PDF is a document the students open from the PDFs shelf, so the studio
    // shows where it lands there. The title is edited through the same sidecar
    // metadata panel every other library file uses (see content-editor), which
    // is the title the shelf and the reader render.
    //
    // `pdfShelfPath` owns the key-to-shelf-path rule (the pdf category, plus the
    // Library prefix for files the move has not reached). Deriving it here with
    // a hardcoded library prefix is what dropped both controls the moment PDFs
    // got a category of their own.
    const shelfPath = pdfShelfPath(node.r2Key);
    const shelfHref = shelfPath ? `/pdfs/?article=${encodeURIComponent(shelfPath)}` : null;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <FileText className="size-10 text-warning" />
        <p className="text-sm font-medium">{node.name}</p>
        <p className="text-xs text-muted-foreground">
          {node.size != null ? `${formatBytes(node.size)} · ` : ""}{t("admin.studio.previewBinaryHint")}
        </p>
        {shelfHref && (
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            <a
              href={shelfHref}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <ExternalLink className="size-3.5" />
              {t("admin.pdfs.openOnShelf")}
            </a>
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(`${window.location.origin}${shelfHref}`);
                  toast({ title: t("admin.pdfs.copied") });
                } catch (err) {
                  toast({
                    title: t("admin.pdfs.copyFailed"),
                    description: String(err),
                    variant: "destructive",
                  });
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <Link2 className="size-3.5" />
              {t("admin.pdfs.copyLink")}
            </button>
          </div>
        )}
      </div>
    );
  }

  if (isImage) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 min-h-0 overflow-auto osler-scroll-y p-2.5">
          {loading ? (
            <div className="text-xs text-muted-foreground text-center py-6">{t("common.loading")}</div>
          ) : imageUrl ? (
            <button
              type="button"
              onClick={() => setLightboxOpen(true)}
              className="block w-full"
              aria-label={t("admin.preview.previewImage")}
            >
              <img
                src={imageUrl}
                alt={node.name}
                className="mx-auto max-h-[35vh] max-w-full rounded-xl border border-border object-contain"
                decoding="async" loading="lazy"
              />
            </button>
          ) : (
            <div className="text-xs text-muted-foreground text-center py-6">
              {errored ? t("admin.content.previewFailedR2") : t("admin.content.previewUnavailableR2")}
            </div>
          )}
        </div>
        <div className="shrink-0 border-t border-border px-2.5 py-1 text-xs text-muted-foreground">
          {node.name}{node.size != null ? ` · ${formatBytes(node.size)}` : ""}
        </div>
        {/* Mount only with a real URL: an unconditional mount fires an
            empty-src fetch while closed. */}
        {lightboxOpen && imageUrl && (
          <ImageLightbox
            open={lightboxOpen}
            onOpenChange={setLightboxOpen}
            src={imageUrl}
            alt={node.name}
            fileName={node.name}
            sizeBytes={node.size}
          />
        )}
      </div>
    );
  }

  // Rendered preview: markdown articles + typed JSON packs. Falls back to a
  // raw text view when the body isn't parseable / renderable.
  const parsed = body == null ? null : (() => {
    if (isMarkdown) return null;
    try { return JSON.parse(body); } catch { return null; }
  })();
  const contentType = node.cloudObject?.content_type ?? null;
  const effectiveType = contentType ?? (parsed ? inferContentType(parsed) : null);
  const renderable = isMarkdown || (parsed && effectiveType);
  const lang = parsed?.meta?.lang ?? node.cloudObject?.language;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div dir={lang === "ar" ? "rtl" : "ltr"} className="min-h-0 flex-1 overflow-auto osler-scroll-y px-2.5 pt-2.5 pb-3">
        {loading ? (
          <div className="text-xs text-muted-foreground text-center py-6">{t("common.loading")}</div>
        ) : renderable && body != null ? (
          isMarkdown
            ? <MarkdownBody md={body} r2Key={node.r2Key} />
            : parsed && effectiveType
              ? <RenderedContentPreview node={node} contentType={effectiveType} parsed={parsed} />
              : null
        ) : truncated ? (
          <div className="text-xs text-muted-foreground text-center py-6">
            {t("admin.studio.preview.tooLarge")}
          </div>
        ) : body == null ? (
          <div className="text-xs text-muted-foreground text-center py-6">
            {errored ? t("admin.content.previewFailedR2") : t("admin.content.previewUnavailableR2")}
          </div>
        ) : (
          <pre className="whitespace-pre-wrap break-words font-mono text-xs text-foreground/90">
            {body}
          </pre>
        )}
      </div>
    </div>
  );
}
