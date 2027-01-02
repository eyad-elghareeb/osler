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
  BarChart3,
  CalendarClock,
  ClipboardCheck,
  Download,
  FileBadge,
  Folder,
  FolderPlus,
  Hourglass,
  Megaphone,
  PlayCircle,
  Plus,
  RefreshCw,
  Settings2,
  Upload,
  Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { formatPercent } from "@/lib/number-format";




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
import { toast } from "@/hooks/use-toast";
import type { StringKey } from "@/lib/osler/i18n";
import {
  EmptyState,
  LoadingState,
  MetricBar,
  StatTile,
} from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";
import { AdminTable } from "@/components/osler/admin/admin-table";
import { LoadFailedState } from "@/components/osler/admin/load-failed-state";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";

import { specFromExamTop3, type CardSpec } from "@/lib/osler/cards";

import {
  adminApi,
  errText,
  type AdminExam,
  type AdminExamConfig,
  type AdminExamScores,
  type AdminExamAttemptRow,
  type AdminExamGradingEntry,
  type AdminGradingWrittenItem,
  type AdminExamFolder,
  type ContentObject,
} from "@/components/osler/admin/admin-api";
import { examsInSubtree, folderPath } from "@/lib/osler/exam-folders";
import { AR_DATE_LOCALE } from "@/lib/osler/i18n";

import { fmtDate, downloadCsv } from "./utils";
import { ExamScoresPanel } from "./scores-panel";
import { GradingQueuePanel, GradingImportDialog } from "./grading";
import { ExamFolderBar, ExamFolderDialog, ExamRowMoveMenu } from "./folders";
import { CreateExamDialog, EditExamDialog } from "./exam-form";

export function ExamsAdmin() {
  const { t, lang } = useI18n();
  const locale = lang === "ar" ? AR_DATE_LOCALE : "en";
  const [loading, setLoading] = React.useState(true);
  // A failed load used to fall through to the empty table, which claims the
  // instance has no exams at all.
  const [failed, setFailed] = React.useState(false);
  const [exams, setExams] = React.useState<AdminExam[]>([]);
  const [folders, setFolders] = React.useState<AdminExamFolder[]>([]);
  const [folderId, setFolderId] = React.useState<string | null>(null);
  const [folderBusy, setFolderBusy] = React.useState(false);
  const [scoresId, setScoresId] = React.useState<string | null>(null);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AdminExam | null>(null);
  const [showGrading, setShowGrading] = React.useState(false);
  const [importOpen, setImportOpen] = React.useState(false);
  const [exporting, setExporting] = React.useState(false);
  const [notConfigured, setNotConfigured] = React.useState(false);
  /** Inline create/rename dialog: create targets a parent (null = top
   *  level), rename targets the folder itself. */
  const [folderDialog, setFolderDialog] = React.useState<
    { mode: "create"; parentId: string | null } | { mode: "rename"; folder: AdminExamFolder } | null
  >(null);

  const load = React.useCallback(async () => {
    try {
      const [res, folderRes] = await Promise.all([adminApi.listExams(), adminApi.examFolders.list().catch(() => null)]);
      setExams(res.exams ?? []);
      setFolders(folderRes?.folders ?? res.folders ?? []);
      // The worker flags list responses when the dedicated exams DB is not
      // bound — the console paints that instead of an empty table.
      setNotConfigured(!!res.notConfigured);
      setFailed(false);
    } catch (err) {
      setFailed(true);
      toast({ title: t("admin.exams.loadFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  React.useEffect(() => {
    void load();
  }, [load]);

  /* ── Folder operations (0002). Failures surface with the worker's error
   *  message — cycle/depth/sibling conflicts are admin mistakes, not bugs. ── */
  const createFolder = async (name: string, parentId: string | null) => {
    haptic("light");
    setFolderBusy(true);
    try {
      await adminApi.examFolders.create(name, parentId);
      toast({ title: t("admin.exams.folderCreated", { name }) });
      await load();
    } catch (err) {
      toast({ title: t("admin.exams.folderSaveFailed"), description: errText(err), variant: "destructive" });
      haptic("error");
    } finally {
      setFolderBusy(false);
    }
  };
  const updateFolder = async (id: string, patch: { name?: string; parentId?: string | null }) => {
    haptic("light");
    setFolderBusy(true);
    try {
      await adminApi.examFolders.update(id, patch);
      toast({ title: t("admin.exams.folderUpdated") });
      await load();
    } catch (err) {
      toast({ title: t("admin.exams.folderSaveFailed"), description: errText(err), variant: "destructive" });
      haptic("error");
    } finally {
      setFolderBusy(false);
    }
  };
  const deleteFolder = async (folder: AdminExamFolder, cascade: boolean) => {
    haptic("light");
    setFolderBusy(true);
    try {
      const res = await adminApi.examFolders.delete(folder.id, cascade);
      toast({ title: t("admin.exams.folderDeleted", { name: folder.name, n: String(res.movedExams ?? 0) }) });
      setFolderId((cur) => (cur != null && folderPath(folders, cur).some((f) => f.id === folder.id) ? null : cur));
      await load();
    } catch (err) {
      toast({ title: t("admin.exams.folderSaveFailed"), description: errText(err), variant: "destructive" });
      haptic("error");
    } finally {
      setFolderBusy(false);
    }
  };
  const moveExam = async (exam: AdminExam, targetId: string | null) => {
    haptic("selection");
    setFolderBusy(true);
    try {
      await adminApi.updateExam(exam.id, { folderId: targetId });
      await load();
    } catch (err) {
      toast({ title: t("admin.exams.folderSaveFailed"), description: errText(err), variant: "destructive" });
      haptic("error");
    } finally {
      setFolderBusy(false);
    }
  };

  const pendingGradingTotal = exams.reduce((n, e) => n + (e.pendingGradingAttempts ?? 0), 0);
  // Attempt-weighted mean over the exams that already have scores, so one
  // tiny early exam doesn't drag the whole console's average. (The scoped
  // versions below drive the visible tiles + table.)
  // The exam table + stat tiles reflect the selected folder's subtree (the
  // root, "All exams", shows everything — including unfiled exams).
  const scopedExams = folderId == null ? exams : examsInSubtree(exams, folders, folderId);
  const scopedActiveCount = scopedExams.filter((e) => e.status === "active").length;
  const scopedStudentTotal = scopedExams.reduce((n, e) => n + e.attemptUsers, 0);
  const scopedPendingTotal = scopedExams.reduce((n, e) => n + (e.pendingGradingAttempts ?? 0), 0);
  const scopedScored = scopedExams.filter((e) => e.avgScorePercent != null && e.attemptUsers > 0);
  const scopedAvgAll = scopedScored.length > 0
    ? scopedScored.reduce((n, e) => n + (e.avgScorePercent as number) * e.attemptUsers, 0)
      / scopedScored.reduce((n, e) => n + e.attemptUsers, 0)
    : null;

  const byId = exams.find((e) => e.id === scoresId);
  if (scoresId && byId) {
    return (
      <ExamScoresPanel
        exam={byId}
        onBack={() => {
          setScoresId(null);
          void load();
        }}
      />
    );
  }

  if (showGrading) {
    return <GradingQueuePanel onBack={() => { setShowGrading(false); void load(); }} />;
  }

  return (
    <AdminPageFrame
      title={t("admin.exams.title")}
      subtitle={t("admin.exams.subtitle")}
      inlineIcon={FileBadge}
      stackActions
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="icon" className="size-11 sm:size-9" aria-label={t("admin.exams.refresh")} onClick={() => { haptic("light"); void load(); }}>
            <RefreshCw className={cn("size-4", loading && "animate-spin")} />
          </Button>
          <Button variant="outline" size="sm" className="min-h-11 gap-1.5 sm:min-h-8" onClick={() => { haptic("selection"); setImportOpen(true); }}
            aria-label={t("admin.exams.gradingImport")} title={t("admin.exams.gradingImport")}>
            <Upload className="size-3.5" />
            <span className="hidden md:inline">{t("admin.exams.gradingImport")}</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="min-h-11 gap-1.5 sm:min-h-8"
            disabled={exporting}
            aria-label={t("admin.exams.exportGradebook")}
            title={t("admin.exams.exportGradebook")}
            onClick={async () => {
              haptic("light");
              setExporting(true);
              await downloadCsv(() => adminApi.examGradebookCsv(), "osler-gradebook.csv", (message) =>
                toast({ title: t("admin.exams.exportFailed"), description: message, variant: "destructive" }));
              setExporting(false);
            }}
          >
            <Download className="size-3.5" />
            <span className="hidden md:inline">{t("admin.exams.exportGradebook")}</span>
          </Button>
          {pendingGradingTotal > 0 && (
            <Button variant="outline" size="sm" className="min-h-11 gap-1.5 border-warning/40 text-warning sm:min-h-8" onClick={() => { haptic("selection"); setShowGrading(true); }}>
              <ClipboardCheck className="size-3.5" />
              {t("admin.exams.gradingQueue", { n: String(pendingGradingTotal) })}
            </Button>
          )}
          <Button variant="outline" size="sm" className="min-h-11 gap-1.5 sm:min-h-8" onClick={() => { haptic("selection"); setFolderDialog({ mode: "create", parentId: null }); }}
            aria-label={t("admin.exams.folders.newFolder")} title={t("admin.exams.folders.newFolder")}>
            <FolderPlus className="size-3.5" />
            <span className="hidden md:inline">{t("admin.exams.folders.newFolder")}</span>
          </Button>
          <Button size="sm" className="min-h-11 gap-1.5 sm:min-h-8" onClick={() => { haptic("selection"); setCreateOpen(true); }}>
            <Plus className="size-3.5" />
            {t("admin.exams.new")}
          </Button>
        </div>
      }
    >
      {/* No extra padding: AdminPageFrame already pads the page; the
          old p-4 lg:p-6 inset exams twice as deep as every other admin
          surface and misaligned stats/empty state with the header. */}
      <div>
        {!loading && scopedExams.length > 0 && (
          // Even grid at every width — md:flex shrink-wrapped each tile to its
          // content, jamming the label against the icon on short labels.
          <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <StatTile compact label={t("admin.exams.statScheduled")} value={scopedExams.length} icon={FileBadge} />
            <StatTile compact label={t("admin.exams.statActive")} value={scopedActiveCount} icon={PlayCircle} />
            <StatTile compact label={t("admin.exams.statAttemptedUsers")} value={scopedStudentTotal} icon={Users} />
            <StatTile compact label={t("admin.exams.statAvg")} value={scopedAvgAll != null ? formatPercent(lang, Math.round(scopedAvgAll * 10) / 10) : "—"} icon={BarChart3} />
            <StatTile compact label={t("admin.exams.statPendingGrading")} value={scopedPendingTotal} icon={ClipboardCheck} color={scopedPendingTotal > 0 ? "warning" : "primary"} onClick={() => scopedPendingTotal > 0 && setShowGrading(true)} />
          </div>
        )}
        {!loading && folders.length > 0 && (
          <ExamFolderBar
            folders={folders}
            exams={exams}
            selectedId={folderId}
            busy={folderBusy}
            onSelect={setFolderId}
            onCreate={(parentId) => setFolderDialog({ mode: "create", parentId })}
            onRename={(folder) => setFolderDialog({ mode: "rename", folder })}
            onMoveFolder={(id, parentId) => void updateFolder(id, { parentId })}
            onDelete={deleteFolder}
            className="mb-4"
          />
        )}
        {loading ? (
          <LoadingState className="min-h-[40dvh]" label={t("admin.exams.loading")} />
        ) : failed ? (
          <LoadFailedState onRetry={load} />
        ) : notConfigured && exams.length === 0 ? (
          <EmptyState
            icon={FileBadge}
            title={t("admin.exams.notConfiguredTitle")}
            description={t("admin.exams.notConfiguredBody")}
          />
        ) : exams.length === 0 ? (
          <EmptyState
            icon={FileBadge}
            title={t("admin.exams.emptyTitle")}
            description={t("admin.exams.emptyBody")}
            actions={
              <Button size="sm" className="min-h-11 gap-1.5 sm:min-h-9" onClick={() => setCreateOpen(true)}>
                <Plus className="size-3.5" />
                {t("admin.exams.new")}
              </Button>
            }
          />
        ) : scopedExams.length === 0 ? (
          <EmptyState
            icon={Folder}
            title={t("admin.exams.folderEmptyTitle")}
            description={t("admin.exams.folderEmptyBody")}
            actions={
              folderId != null && (
                <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setFolderId(null)}>
                  {t("admin.exams.folders.all")}
                </Button>
              )
            }
          />
        ) : (
          <AdminTable<AdminExam>
            columns={[
              {
                key: "title",
                label: t("admin.exams.colTitle"),
                sortable: true,
                sortValue: (e) => e.title,
                // Cap the title cell on phones so status + row actions stay
                // on screen instead of sliding off into a horizontal scroll.
                className: "max-w-[10.5rem] sm:max-w-none",
                render: (e) => (
                  <div className="min-w-0">
                    <div className="truncate font-medium" title={e.title}>{e.title}</div>
                    <div className="text-xs text-muted-foreground">
                      {t("admin.exams.rowQuestions", { n: String(e.questionCount) })} ·{" "}
                      {e.attemptsPolicy === "single"
                        ? t("admin.exams.policySingle")
                        : t("admin.exams.policyMulti", { max: e.maxAttempts != null ? String(e.maxAttempts) : "∞" })}{" "}
                      · {t("admin.exams.rowDuration", { minutes: String(e.durationMinutes) })}
                    </div>
                  </div>
                ),
              },
              {
                key: "status",
                label: t("admin.exams.colStatus"),
                sortable: true,
                sortValue: (e) => e.status,
                render: (e) => (
                  <div className="flex flex-col items-start gap-1">
                    <Badge variant={e.status === "active" ? "default" : "outline"} className="capitalize">
                      {t(`admin.exams.status.${e.status}` as StringKey)}
                    </Badge>
                    <span className={cn("flex items-center gap-1 text-xs", e.releasedAt != null ? "text-success" : "text-muted-foreground")}>
                      {e.releasedAt != null ? (
                        <>
                          <Megaphone className="size-3" />
                          {t("admin.exams.released")}
                        </>
                      ) : e.releaseAt != null ? (
                        <>
                          <CalendarClock className="size-3" />
                          {t("admin.exams.scheduledRelease", { date: fmtDate(e.releaseAt, locale) })}
                        </>
                      ) : (
                        <>
                          <Hourglass className="size-3" />
                          {t("admin.exams.notReleased")}
                        </>
                      )}
                    </span>
                  </div>
                ),
              },
              {
                key: "window",
                label: t("admin.exams.colWindow"),
                hideOnMobile: true,
                sortable: true,
                sortValue: (e) => e.availableFrom,
                render: (e) => (
                  <div className="text-xs text-muted-foreground">
                    {!e.availableFrom && !e.availableUntil
                      ? t("admin.exams.windowAlways")
                      : <>{fmtDate(e.availableFrom, locale)} → {fmtDate(e.availableUntil, locale)}</>}
                  </div>
                ),
              },
              {
                key: "attempts",
                label: t("admin.exams.colAttempts"),
                hideOnMobile: true,
                sortable: true,
                sortValue: (e) => e.attempts,
                render: (e) => (
                  <div className="flex items-center gap-1 text-sm tabular-nums">
                    {e.attempts}
                    <span className="flex items-center gap-1 text-muted-foreground">
                      / {e.attemptUsers}
                      <Users className="size-3" aria-hidden />
                    </span>
                    {e.inProgressAttempts > 0 && (
                      <Badge variant="outline" className="ms-2 text-warning">{e.inProgressAttempts}</Badge>
                    )}
                  </div>
                ),
              },
              {
                key: "avg",
                label: t("admin.exams.colAvg"),
                hideOnMobile: true,
                sortable: true,
                sortValue: (e) => e.avgScorePercent,
                render: (e) => (
                  <div className="min-w-[110px]">
                    {(e.pendingGradingAttempts ?? 0) > 0 ? (
                      <Badge variant="outline" className="gap-1 text-warning">
                        <ClipboardCheck className="size-3" />
                        {t("admin.exams.pendingGradingBadge", { n: String(e.pendingGradingAttempts) })}
                      </Badge>
                    ) : e.avgScorePercent != null ? (
                      <MetricBar
                        label={formatPercent(lang, Math.round(e.avgScorePercent * 10) / 10)}
                        value={e.avgScorePercent}
                        color={e.passingPercent != null && e.avgScorePercent < e.passingPercent ? "warning" : "success"}
                      />
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </div>
                ),
              },
              {
                key: "actions",
                label: "",
                className: "w-0",
                render: (e) => (
                  <div className="flex items-center justify-end gap-1">
                    {folders.length > 0 && <ExamRowMoveMenu folders={folders} onMove={(target) => void moveExam(e, target)} />}
                    <Button
                      variant="ghost"
                      size="iconSm"
                      className="size-10 sm:size-7"
                      title={t("admin.exams.actionScores")}
                      aria-label={t("admin.exams.actionScores")}
                      onClick={() => { haptic("selection"); setScoresId(e.id); }}
                    >
                      <BarChart3 className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="iconSm"
                      className="size-10 sm:size-7"
                      title={t("admin.exams.actionEdit")}
                      aria-label={t("admin.exams.actionEdit")}
                      onClick={() => { haptic("selection"); setEditing(e); }}
                    >
                      <Settings2 className="size-4" />
                    </Button>
                  </div>
                ),
              },
            ]}
            data={scopedExams}
            total={scopedExams.length}
            page={1}
            pageSize={scopedExams.length || 1}
            rowKey={(e) => e.id}
          />
        )}
      </div>

      <CreateExamDialog
        open={createOpen}
        defaultFolderId={folderId}
        onClose={() => { setCreateOpen(false); }}
        onCreated={() => {
          setCreateOpen(false);
          void load();
        }}
      />
      {folderDialog && (
        <ExamFolderDialog
          state={folderDialog}
          folders={folders}
          busy={folderBusy}
          onClose={() => setFolderDialog(null)}
          onSubmit={async (name) => {
            if (folderDialog.mode === "create") {
              await createFolder(name, folderDialog.parentId);
              setFolderDialog(null);
            } else {
              await updateFolder(folderDialog.folder.id, { name });
              setFolderDialog(null);
            }
          }}
        />
      )}
      {editing && (
        <EditExamDialog
          exam={editing}
          folders={folders}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}
      <GradingImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={() => {
          setImportOpen(false);
          void load();
        }}
      />
    </AdminPageFrame>
  );
}

/* ═════════════════════════ Create / edit dialogs ════════════════════════ */
