"use client";

/**
 * ExamsAdmin — the /admin/exams panel.
 *
 * Surfaces in one route:
 *  1. the exam list (schedule state, attempts, avg score, release state,
 *     pending-grading badge, gradebook CSV export)
 *  2. the create/edit dialogs (attempts policy, window, release policy,
 *     scheduled release, release emails)
 *  3. the manual GRADING QUEUE — every submitted attempt with written
 *     answers awaiting a teacher's score (+ feedback), gradable inline
 *  4. the per-exam scores drill-in: who tried, per-question analytics (from
 *     the precomputed stats table), one-attempt detail with the answer key,
 *     per-exam CSV export
 *
 * Conversion ("make this a normal quiz/bank pack") is a two-call chain:
 * convertExam() rewrites the pack + flips its content type, then the standard
 * publishDirect() flow lands it in the student QBank — the same publish the
 * Content Studio uses.
 */

import * as React from "react";
import {
  ChevronRight,
  FileBadge,
  Folder,
  FolderPlus,
  MoreVertical,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

import { Input } from "@/components/ui/input";



import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";

import type { StringKey } from "@/lib/osler/i18n";
import {
  EmptyState,
} from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";

import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";

import { specFromExamTop3, type CardSpec } from "@/lib/osler/cards";

import {
  type AdminExam,
  type AdminExamConfig,
  type AdminExamScores,
  type AdminExamAttemptRow,
  type AdminExamGradingEntry,
  type AdminGradingWrittenItem,
  type AdminExamFolder,
  type ContentObject,
} from "@/components/osler/admin/admin-api";
import { folderChildren, folderExamCounts, folderPath, folderSubtreeIds } from "@/lib/osler/exam-folders";

import { flattenFolderOptions } from "./utils";

export function ExamFolderBar({
  folders,
  exams,
  selectedId,
  busy,
  onSelect,
  onCreate,
  onRename,
  onMoveFolder,
  onDelete,
  className,
}: {
  folders: AdminExamFolder[];
  exams: AdminExam[];
  selectedId: string | null;
  busy: boolean;
  onSelect: (id: string | null) => void;
  onCreate: (parentId: string | null) => void;
  onRename: (folder: AdminExamFolder) => void;
  onMoveFolder: (id: string, parentId: string | null) => void;
  onDelete: (folder: AdminExamFolder, cascade: boolean) => void;
  className?: string;
}) {
  const { t, rtl } = useI18n();
  const [confirm, setConfirm] = React.useState<AdminExamFolder | null>(null);
  const crumbs = folderPath(folders, selectedId);
  const current = crumbs.length > 0 ? crumbs[crumbs.length - 1] : null;
  const currentId = current?.id ?? null;
  const children = folderChildren(folders, currentId);
  const direct = folderExamCounts<AdminExam>(exams);
  const subtreeCount = (id: string) => folderSubtreeIds(folders, id).reduce((n, fid) => n + (direct.get(fid) ?? 0), 0);
  const selectedCount = selectedId == null ? exams.length : subtreeCount(selectedId);
  const moveTargets = currentId != null ? flattenFolderOptions(folders, currentId) : [];
  const breadcrumbBtn = (active: boolean) =>
    cn(
      "inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors",
      active ? "bg-primary/10 text-primary-bright" : "text-muted-foreground hover:text-foreground",
    );

  return (
    <div className={cn("flex flex-col gap-2 rounded-xl border border-border bg-muted/20 p-2.5", className)}>
      <div className="flex items-center gap-0.5 overflow-x-auto">
        <button onClick={() => onSelect(null)} className={breadcrumbBtn(selectedId == null)}>
          {t("admin.exams.folders.all")}
        </button>
        {crumbs.map((c, i) => (
          <React.Fragment key={c.id}>
            <ChevronRight className={cn("size-3 shrink-0 text-muted-foreground/50", rtl && "rtl-flip-x")} />
            <button
              onClick={() => onSelect(c.id)}
              className={cn(breadcrumbBtn(i === crumbs.length - 1), "max-w-40 truncate")}
            >
              {c.name}
            </button>
          </React.Fragment>
        ))}
        <div className="ms-auto flex items-center gap-1 ps-2">
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
            {t("admin.exams.folders.showing", { n: String(selectedCount) })}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="iconSm" aria-label={t("admin.exams.folders.manage")} disabled={busy}>
                <MoreVertical className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-80 w-64 overflow-y-auto">
              <DropdownMenuLabel>{current?.name ?? t("admin.exams.folders.all")}</DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => onCreate(currentId)} className="gap-2">
                <FolderPlus className="size-3.5" />
                {currentId != null ? t("admin.exams.folders.newSubfolder") : t("admin.exams.folders.newFolder")}
              </DropdownMenuItem>
              {current && (
                <DropdownMenuItem onSelect={() => onRename(current)} className="gap-2">
                  <Pencil className="size-3.5" />
                  {t("admin.exams.folders.rename")}
                </DropdownMenuItem>
              )}
              {current && (moveTargets.length > 0 || current.parentId != null) && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>{t("admin.exams.folders.moveTo")}</DropdownMenuLabel>
                  <DropdownMenuItem
                    onSelect={() => onMoveFolder(current.id, null)}
                    disabled={current.parentId == null}
                  >
                    {t("admin.exams.folders.topLevel")}
                  </DropdownMenuItem>
                  {moveTargets.map((o) => (
                    <DropdownMenuItem
                      key={o.id}
                      onSelect={() => onMoveFolder(current.id, o.id)}
                      disabled={current.parentId === o.id}
                      className="gap-2 text-xs"
                    >
                      <Folder className="size-3.5 shrink-0" />
                      <span className="truncate">{o.path}</span>
                    </DropdownMenuItem>
                  ))}
                </>
              )}
              {current && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="gap-2 text-destructive focus:text-destructive" onSelect={() => setConfirm(current)}>
                    <Trash2 className="size-3.5" />
                    {t("admin.exams.folders.delete")}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {children.length > 0 && (
        <div className="flex flex-wrap gap-1.5 px-0.5 pb-0.5">
          {children.map((c) => {
            const selected = selectedId === c.id;
            return (
              <button
                key={c.id}
                onClick={() => { haptic("selection"); onSelect(c.id); }}
                className={cn(
                  "inline-flex min-w-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                  selected
                    ? "border-primary/30 bg-primary/10 text-primary-bright"
                    : "border-border bg-card text-foreground hover:border-primary/40 hover:shadow-xs",
                )}
              >
                <Folder className={cn("size-3.5 shrink-0", !selected && "text-muted-foreground")} />
                <span className="max-w-40 truncate">{c.name}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground/80">{subtreeCount(c.id)}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* ── Delete confirmation: scope always stated, nothing silent ── */}
      <AlertDialog open={confirm != null} onOpenChange={(o) => !o && setConfirm(null)}>
        {confirm && (() => {
          const nested = folderSubtreeIds(folders, confirm.id).length - 1;
          const parentName = confirm.parentId != null ? (folders.find((f) => f.id === confirm.parentId)?.name ?? null) : null;
          return (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{t("admin.exams.folderDeleteTitle", { name: confirm.name })}</AlertDialogTitle>
                <AlertDialogDescription>
                  {nested > 0
                    ? t("admin.exams.folderDeleteCascade", { n: String(nested), parent: parentName ?? t("admin.exams.folders.topLevel") })
                    : t("admin.exams.folderDeleteBody", { parent: parentName ?? t("admin.exams.folders.topLevel"), n: String(folderExamCounts<AdminExam>(exams).get(confirm.id) ?? 0) })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busy}>{t("common.cancel")}</AlertDialogCancel>
                <AlertDialogAction
                  disabled={busy}
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90 active:bg-destructive/25"
                  onClick={() => {
                    const target = confirm;
                    setConfirm(null);
                    onDelete(target, nested > 0);
                  }}
                >
                  {t("admin.exams.folders.deleteConfirm")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          );
        })()}
      </AlertDialog>
    </div>
  );
}

/** Create/rename dialog for one folder (shared by the header button and the
 *  ⋯ menu). The worker owns every rule (sibling names, depth cap, cycles). */
export function ExamFolderDialog({
  state,
  folders,
  busy,
  onClose,
  onSubmit,
}: {
  state: { mode: "create"; parentId: string | null } | { mode: "rename"; folder: AdminExamFolder };
  folders: AdminExamFolder[];
  busy: boolean;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [name, setName] = React.useState(state.mode === "rename" ? state.folder.name : "");
  React.useEffect(() => {
    if (state.mode === "rename") setName(state.folder.name);
  }, [state]);
  const parentName =
    state.mode === "create" && state.parentId != null
      ? (folders.find((f) => f.id === state.parentId)?.name ?? null)
      : null;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-sm p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>
            {state.mode === "create" ? t("admin.exams.folderCreateTitle") : t("admin.exams.folderRenameTitle")}
          </DialogTitle>
          <DialogDescription>
            {state.mode === "create"
              ? parentName
                ? t("admin.exams.folderCreateInside", { parent: parentName })
                : t("admin.exams.folderCreateRoot")
              : undefined}
          </DialogDescription>
        </DialogHeader>
        <Input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("admin.exams.folders.namePlaceholder")}
          className="text-sm"
          aria-label={t("admin.exams.folders.namePlaceholder")}
          onKeyDown={(e) => {
            if (e.key === "Enter" && name.trim() && !busy) {
              e.preventDefault();
              void onSubmit(name.trim());
            }
          }}
        />
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button size="sm" onClick={() => void onSubmit(name.trim())} disabled={busy || !name.trim()} className="gap-1.5">
            {busy && <RefreshCw className="size-3.5 animate-spin" />}
            {state.mode === "create" ? t("admin.exams.folderCreateSubmit") : t("admin.exams.folderRenameSubmit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Per-row "move to folder" menu for the exam table. Unfiled is the first
 *  entry — moving back out of organization must be as easy as moving in. */
export function ExamRowMoveMenu({ folders, onMove }: { folders: AdminExamFolder[]; onMove: (folderId: string | null) => void }) {
  const { t } = useI18n();
  const options = flattenFolderOptions(folders);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="iconSm" aria-label={t("admin.exams.moveExam")} title={t("admin.exams.moveExam")}>
          <FolderPlus className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-72 w-56 overflow-y-auto">
        <DropdownMenuLabel>{t("admin.exams.moveExam")}</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => { haptic("light"); onMove(null); }}>
          {t("admin.exams.fieldFolderUnfiled")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {options.map((o) => (
          <DropdownMenuItem key={o.id} onSelect={() => { haptic("light"); onMove(o.id); }} className="gap-2 text-xs">
            <Folder className="size-3.5 shrink-0" />
            <span className="truncate">{o.path}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Shown on /admin/exams when the exam plugin is off for this instance
 *  (engines.exam, default off). The sidebar/quick-actions entries hide
 *  themselves — this covers direct navigation. */
export function ExamsAdminNotConfigured() {
  const { t } = useI18n();
  return (
    <AdminPageFrame title={t("admin.exams.title")} subtitle={t("admin.exams.subtitle")}>
      <div className="p-4 lg:p-6">
        <EmptyState icon={FileBadge} title={t("admin.exams.notConfiguredTitle")} description={t("admin.exams.notConfiguredBody")} />
      </div>
    </AdminPageFrame>
  );
}
