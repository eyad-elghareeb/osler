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
  ArrowLeft,
  ArrowRight,
  BarChart3,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  ClipboardCheck,
  Clock,
  Database,
  Download,
  FileSpreadsheet,
  FileJson,
  Eye,
  FileBadge,
  FileText,
  Folder,
  FolderPlus,
  Hourglass,
  Lock,
  LockOpen,
  Mail,
  Megaphone,
  MoreVertical,
  Pencil,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Trash2,
  Trophy,
  Medal,
  Share2,
  Upload,
  Users,
  X,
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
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
  SectionHeading,
  StatTile,
} from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";
import { AdminTable } from "@/components/osler/admin/admin-table";
import { AdminPageFrame } from "@/components/osler/admin/admin-page-frame";
import { CardComposerDialog } from "@/components/osler/admin/cards/card-composer-dialog";
import { specFromExamTop3, type CardSpec } from "@/lib/osler/cards";
import { getSiteName } from "@/lib/osler/config";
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
import { folderChildren, examsInSubtree, folderExamCounts, folderPath, folderSubtreeIds } from "@/lib/osler/exam-folders";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function fmtDate(ts: number | null, locale: string): string {
  if (ts == null) return "—";
  return new Date(ts).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

function fmtMinutes(ms: number | null): string {
  if (ms == null) return "—";
  const m = Math.round(ms / 60000);
  return `${m}m`;
}

/** datetime-local input value ⇄ epoch ms. */
function toLocalInput(ts: number | null): string {
  if (ts == null) return "";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInput(value: string): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Trigger a browser download for a bearer-authed CSV fetched as a Blob. */
async function downloadCsv(fetchBlob: () => Promise<Blob>, filename: string, onError: (message: string) => void): Promise<void> {
  try {
    const blob = await fetchBlob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    onError(errText(err));
  }
}

/** Folder tree → flat options ordered parent-first with breadcrumb-style
 *  paths ("Neuro / Block 1") and a nesting depth for indentation. When an
 *  exclusion root is given, its whole subtree is dropped (prevents moving a
 *  folder into itself and the edit dialogs offering it as its own parent). */
function flattenFolderOptions(
  folders: AdminExamFolder[],
  excludeSubtreeOf?: string | null,
): { id: string; path: string; depth: number }[] {
  const excluded = excludeSubtreeOf ? new Set(folderSubtreeIds(folders, excludeSubtreeOf)) : null;
  const out: { id: string; path: string; depth: number }[] = [];
  const walk = (parentId: string | null, prefix: string, depth: number) => {
    for (const f of folderChildren(folders, parentId)) {
      if (excluded?.has(f.id)) continue;
      const path = prefix ? `${prefix} / ${f.name}` : f.name;
      out.push({ id: f.id, path, depth });
      walk(f.id, path, depth + 1);
    }
  };
  walk(null, "", 0);
  return out;
}

/* ═════════════════════════════ Root ═════════════════════════════════════ */

export function ExamsAdmin() {
  const { t, lang } = useI18n();
  const locale = lang === "ar" ? "ar" : "en";
  const [loading, setLoading] = React.useState(true);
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
    } catch (err) {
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
          <Button variant="ghost" size="icon" aria-label={t("admin.exams.refresh")} onClick={() => { haptic("light"); void load(); }}>
            <RefreshCw className={cn("size-4", loading && "animate-spin")} />
          </Button>
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => { haptic("selection"); setImportOpen(true); }}>
            <Upload className="size-3.5" />
            <span className="hidden md:inline">{t("admin.exams.gradingImport")}</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            disabled={exporting}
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
            <Button variant="outline" size="sm" className="gap-1.5 border-warning/40 text-warning" onClick={() => { haptic("selection"); setShowGrading(true); }}>
              <ClipboardCheck className="size-3.5" />
              {t("admin.exams.gradingQueue", { n: String(pendingGradingTotal) })}
            </Button>
          )}
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => { haptic("selection"); setFolderDialog({ mode: "create", parentId: null }); }}>
            <FolderPlus className="size-3.5" />
            <span className="hidden md:inline">{t("admin.exams.folders.newFolder")}</span>
          </Button>
          <Button size="sm" className="gap-1.5" onClick={() => { haptic("selection"); setCreateOpen(true); }}>
            <Plus className="size-3.5" />
            {t("admin.exams.new")}
          </Button>
        </div>
      }
    >
      <div className="p-4 lg:p-6">
        {!loading && scopedExams.length > 0 && (
          // Even grid at every width — md:flex shrink-wrapped each tile to its
          // content, jamming the label against the icon on short labels.
          <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <StatTile compact label={t("admin.exams.statScheduled")} value={scopedExams.length} icon={FileBadge} />
            <StatTile compact label={t("admin.exams.statActive")} value={scopedActiveCount} icon={PlayCircle} />
            <StatTile compact label={t("admin.exams.statAttemptedUsers")} value={scopedStudentTotal} icon={Users} />
            <StatTile compact label={t("admin.exams.statAvg")} value={scopedAvgAll != null ? `${Math.round(scopedAvgAll * 10) / 10}%` : "—"} icon={BarChart3} />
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
              <Button size="sm" className="gap-1.5" onClick={() => setCreateOpen(true)}>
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
                render: (e) => (
                  <div className="min-w-0">
                    <div className="truncate font-medium">{e.title}</div>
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
                render: (e) => (
                  <div className="min-w-[110px]">
                    {(e.pendingGradingAttempts ?? 0) > 0 ? (
                      <Badge variant="outline" className="gap-1 text-warning">
                        <ClipboardCheck className="size-3" />
                        {t("admin.exams.pendingGradingBadge", { n: String(e.pendingGradingAttempts) })}
                      </Badge>
                    ) : e.avgScorePercent != null ? (
                      <MetricBar
                        label={`${Math.round(e.avgScorePercent * 10) / 10}%`}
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
                      title={t("admin.exams.actionScores")}
                      aria-label={t("admin.exams.actionScores")}
                      onClick={() => { haptic("selection"); setScoresId(e.id); }}
                    >
                      <BarChart3 className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="iconSm"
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

interface ExamFormState {
  contentId: string;
  title: string;
  durationMinutes: string;
  attemptsPolicy: "single" | "multiple";
  maxAttempts: string;
  availableFrom: string;
  availableUntil: string;
  releasePolicy: "immediate" | "manual";
  releaseAt: string;
  notifyEmail: boolean;
  showAnswers: "full" | "score_only";
  passingPercent: string;
  shuffleQuestions: boolean;
  /** Shuffle the answer options within each question, per attempt. */
  shuffleChoices: boolean;
  /** Target folder; null = unfiled (top level of "All exams"). */
  folderId: string | null;
}

function formFromExam(e: AdminExam): ExamFormState {
  return {
    contentId: e.contentId,
    title: e.title,
    durationMinutes: String(e.durationMinutes),
    attemptsPolicy: e.attemptsPolicy,
    maxAttempts: e.maxAttempts != null ? String(e.maxAttempts) : "",
    availableFrom: toLocalInput(e.availableFrom),
    availableUntil: toLocalInput(e.availableUntil),
    releasePolicy: e.releasePolicy,
    releaseAt: toLocalInput(e.releaseAt),
    notifyEmail: e.notifyEmail ?? true,
    showAnswers: e.showAnswers,
    passingPercent: e.passingPercent != null ? String(e.passingPercent) : "",
    shuffleQuestions: e.shuffleQuestions,
    shuffleChoices: e.shuffleChoices,
    folderId: e.folderId ?? null,
  };
}

/** Shared field rows for create + edit (identical semantics on both). */
function ExamFormFields({
  form,
  setForm,
  showContentPicker,
  examPacks,
  loadingPacks,
  folders,
}: {
  form: ExamFormState;
  setForm: (mutate: (draft: ExamFormState) => ExamFormState) => void;
  showContentPicker: boolean;
  examPacks: ContentObject[];
  loadingPacks: boolean;
  /** Folder tree for the placement select (folders may be empty pre-0002). */
  folders: AdminExamFolder[];
}) {
  const { t } = useI18n();
  const num = (v: string): number | null => (v.trim() === "" ? null : Number(v));
  return (
    <div className="flex flex-col gap-3">
      {showContentPicker && (
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldPack")}</Label>
          <Select value={form.contentId} onValueChange={(v) => setForm((d) => ({ ...d, contentId: v }))}>
            <SelectTrigger className="text-xs">
              <SelectValue placeholder={loadingPacks ? t("admin.exams.packsLoading") : t("admin.exams.fieldPackPlaceholder")} />
            </SelectTrigger>
            <SelectContent>
              {examPacks.map((p) => (
                <SelectItem key={p.id} value={p.id} className="text-xs">
                  {p.title ?? p.id}
                </SelectItem>
              ))}
              {!loadingPacks && examPacks.length === 0 && (
                // The empty state is where the authoring journey starts: a
                // dead-end "no packs" line strands the admin in the dialog.
                <div className="flex flex-col items-start gap-1.5 px-2 py-1.5 text-xs text-muted-foreground">
                  <span>{t("admin.exams.noPacks")}</span>
                  <a href="/admin/content/?create=exam" className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
                    {t("admin.exams.noPacksCta")}
                    <ArrowRight className="size-3 rtl-flip-x" />
                  </a>
                </div>
              )}
            </SelectContent>
          </Select>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{t("admin.exams.fieldPackHint")}</p>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{t("admin.exams.packHint")}</p>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldDuration")}</Label>
          <Input
            type="number"
            min={1}
            max={600}
            inputMode="numeric"
            value={form.durationMinutes}
            onChange={(e) => setForm((d) => ({ ...d, durationMinutes: e.target.value }))}
            className="text-xs"
          />
        </div>
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldPassMark")}</Label>
          <Input
            type="number"
            min={0}
            max={100}
            inputMode="numeric"
            placeholder="—"
            value={form.passingPercent}
            onChange={(e) => setForm((d) => ({ ...d, passingPercent: e.target.value }))}
            className="text-xs"
          />
        </div>
      </div>

      <div className="grid gap-1.5">
        <Label className="text-xs">{t("admin.exams.fieldPolicy")}</Label>
        <Select value={form.attemptsPolicy} onValueChange={(v) => setForm((d) => ({ ...d, attemptsPolicy: v as ExamFormState["attemptsPolicy"] }))}>
          <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="single" className="text-xs">{t("admin.exams.policySingleOption")}</SelectItem>
            <SelectItem value="multiple" className="text-xs">{t("admin.exams.policyMultiOption")}</SelectItem>
          </SelectContent>
        </Select>
        {form.attemptsPolicy === "multiple" && (
          <div className="grid gap-1.5 pt-1">
            <Label className="text-xs">{t("admin.exams.fieldMaxAttempts")}</Label>
            <Input
              type="number"
              min={1}
              max={50}
              inputMode="numeric"
              placeholder={t("admin.exams.unlimited")}
              value={form.maxAttempts}
              onChange={(e) => setForm((d) => ({ ...d, maxAttempts: e.target.value }))}
              className="text-xs"
            />
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldFrom")}</Label>
          <Input
            type="datetime-local"
            value={form.availableFrom}
            onChange={(e) => setForm((d) => ({ ...d, availableFrom: e.target.value }))}
            className="text-xs"
          />
        </div>
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldUntil")}</Label>
          <Input
            type="datetime-local"
            value={form.availableUntil}
            onChange={(e) => setForm((d) => ({ ...d, availableUntil: e.target.value }))}
            className="text-xs"
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldRelease")}</Label>
          <Select value={form.releasePolicy} onValueChange={(v) => setForm((d) => ({ ...d, releasePolicy: v as ExamFormState["releasePolicy"] }))}>
            <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="manual" className="text-xs">{t("admin.exams.releaseManualOption")}</SelectItem>
              <SelectItem value="immediate" className="text-xs">{t("admin.exams.releaseImmediateOption")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldShowAnswers")}</Label>
          <Select value={form.showAnswers} onValueChange={(v) => setForm((d) => ({ ...d, showAnswers: v as ExamFormState["showAnswers"] }))}>
            <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="full" className="text-xs">{t("admin.exams.showFullOption")}</SelectItem>
              <SelectItem value="score_only" className="text-xs">{t("admin.exams.showScoreOnlyOption")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {form.releasePolicy === "manual" && (
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldReleaseAt")}</Label>
          <Input
            type="datetime-local"
            value={form.releaseAt}
            onChange={(e) => setForm((d) => ({ ...d, releaseAt: e.target.value }))}
            className="text-xs"
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">{t("admin.exams.fieldReleaseAtHint")}</p>
        </div>
      )}

      <div className="flex items-center justify-between rounded-lg border border-border bg-muted/20 px-3 py-2.5">
        <div className="flex items-start gap-2">
          <Mail className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div>
            <div className="text-xs font-medium">{t("admin.exams.fieldNotifyEmail")}</div>
            <div className="text-[11px] text-muted-foreground">{t("admin.exams.fieldNotifyEmailHint")}</div>
          </div>
        </div>
        <Switch checked={form.notifyEmail} onCheckedChange={(v) => setForm((d) => ({ ...d, notifyEmail: v }))} />
      </div>

      <div className="grid gap-1.5">
        <Label className="text-xs">{t("admin.exams.fieldFolder")}</Label>
        <Select value={form.folderId ?? "none"} onValueChange={(v) => setForm((d) => ({ ...d, folderId: v === "none" ? null : v }))}>
          <SelectTrigger className="text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none" className="text-xs">{t("admin.exams.fieldFolderUnfiled")}</SelectItem>
            {flattenFolderOptions(folders).map((o) => (
              <SelectItem key={o.id} value={o.id} className="text-xs" style={{ paddingInlineStart: `${8 + o.depth * 14}px` }}>
                {o.path}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="flex items-center justify-between rounded-lg border border-border bg-muted/20 px-3 py-2.5">
        <div>
          <div className="text-xs font-medium">{t("admin.exams.fieldShuffle")}</div>
          <div className="text-[11px] text-muted-foreground">{t("admin.exams.fieldShuffleHint")}</div>
        </div>
        <Switch checked={form.shuffleQuestions} onCheckedChange={(v) => setForm((d) => ({ ...d, shuffleQuestions: v }))} />
      </div>

      <div className="flex items-center justify-between rounded-lg border border-border bg-muted/20 px-3 py-2.5">
        <div>
          <div className="text-xs font-medium">{t("admin.exams.fieldShuffleChoices")}</div>
          <div className="text-[11px] text-muted-foreground">{t("admin.exams.fieldShuffleChoicesHint")}</div>
        </div>
        <Switch checked={form.shuffleChoices} onCheckedChange={(v) => setForm((d) => ({ ...d, shuffleChoices: v }))} />
      </div>
    </div>
  );
}

function formToConfig(form: ExamFormState): AdminExamConfig {
  const num = (v: string): number | null => (v.trim() === "" ? null : Number(v));
  return {
    contentId: form.contentId,
    title: form.title.trim() || undefined,
    durationMinutes: Math.max(1, Math.min(600, Math.round(num(form.durationMinutes) ?? 60))),
    attemptsPolicy: form.attemptsPolicy,
    maxAttempts: form.attemptsPolicy === "multiple" ? (num(form.maxAttempts) != null ? Math.max(1, Math.min(50, Math.round(num(form.maxAttempts)!))) : null) : null,
    availableFrom: fromLocalInput(form.availableFrom),
    availableUntil: fromLocalInput(form.availableUntil),
    releasePolicy: form.releasePolicy,
    releaseAt: form.releasePolicy === "manual" ? fromLocalInput(form.releaseAt) : null,
    notifyEmail: form.notifyEmail,
    showAnswers: form.showAnswers,
    passingPercent: num(form.passingPercent) != null ? Math.max(0, Math.min(100, Math.round(num(form.passingPercent)!))) : null,
    shuffleQuestions: form.shuffleQuestions,
    shuffleChoices: form.shuffleChoices,
    folderId: form.folderId ?? null,
  };
}

function CreateExamDialog({
  open,
  defaultFolderId = null,
  onClose,
  onCreated,
}: {
  open: boolean;
  /** Start the new exam in the folder currently browsed (null = unfiled). */
  defaultFolderId?: string | null;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = React.useState(false);
  const [packs, setPacks] = React.useState<ContentObject[]>([]);
  const [loadingPacks, setLoadingPacks] = React.useState(false);
  const [folders, setFolders] = React.useState<AdminExamFolder[]>([]);
  const [form, setForm] = React.useState<ExamFormState>({
    contentId: "",
    title: "",
    durationMinutes: "60",
    attemptsPolicy: "single",
    maxAttempts: "",
    availableFrom: "",
    availableUntil: "",
    releasePolicy: "manual",
    releaseAt: "",
    notifyEmail: true,
    showAnswers: "full",
    passingPercent: "",
    shuffleQuestions: false,
    shuffleChoices: false,
    folderId: null,
  });

  React.useEffect(() => {
    if (!open) return;
    setForm((d) => ({ ...d, folderId: defaultFolderId ?? null }));
    setLoadingPacks(true);
    adminApi.examFolders
      .list()
      .then((res) => setFolders(res.folders ?? []))
      .catch(() => setFolders([]));
    adminApi
      .listAllContent("all")
      .then((all) => setPacks(all.filter((c) => c.content_type === "exam")))
      .catch(() => setPacks([]))
      .finally(() => setLoadingPacks(false));
  }, [open, defaultFolderId]);

  const selected = packs.find((p) => p.id === form.contentId);
  const patch = (mutate: (d: ExamFormState) => ExamFormState) => setForm(mutate);

  const create = async () => {
    if (!form.contentId) {
      toast({ title: t("admin.exams.needPack"), variant: "destructive" });
      return;
    }
    const minutes = Number(form.durationMinutes);
    if (!Number.isFinite(minutes) || minutes < 1) {
      toast({ title: t("admin.exams.needDuration"), variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      await adminApi.createExam(formToConfig(form));
      haptic("success");
      toast({ title: t("admin.exams.created") });
      onCreated();
    } catch (err) {
      toast({ title: t("admin.exams.createFailed"), description: errText(err), variant: "destructive" });
      haptic("error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("admin.exams.newTitle")}</DialogTitle>
          <DialogDescription>{t("admin.exams.newBody")}</DialogDescription>
        </DialogHeader>
        <ExamFormFields form={form} setForm={patch} showContentPicker examPacks={packs} loadingPacks={loadingPacks} folders={folders} />
        {selected && (
          <p className="text-[11px] text-muted-foreground">
            {t("admin.exams.packIsDraft", { status: t(`admin.exams.packStatus.${selected.status ?? "draft"}` as StringKey) })}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button size="sm" onClick={() => void create()} disabled={busy || !form.contentId} className="gap-1.5">
            {busy ? <RefreshCw className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
            {t("admin.exams.create")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EditExamDialog({
  exam,
  folders,
  onClose,
  onSaved,
}: {
  exam: AdminExam;
  folders: AdminExamFolder[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = React.useState(false);
  const [form, setForm] = React.useState<ExamFormState>(() => formFromExam(exam));
  const patch = (mutate: (d: ExamFormState) => ExamFormState) => setForm(mutate);

  const save = async () => {
    setBusy(true);
    try {
      await adminApi.updateExam(exam.id, {
        ...formToConfig(form),
        contentId: undefined,
        title: form.title.trim() || exam.title,
        refreshQuestionCount: true,
      });
      haptic("success");
      toast({ title: t("admin.exams.saved") });
      onSaved();
    } catch (err) {
      toast({ title: t("admin.exams.saveFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("admin.exams.editTitle", { title: exam.title })}</DialogTitle>
          <DialogDescription>{t("admin.exams.editBody")}</DialogDescription>
        </DialogHeader>
        <Input
          value={form.title}
          onChange={(e) => patch((d) => ({ ...d, title: e.target.value }))}
          placeholder={exam.title}
          className="text-sm"
          aria-label={t("admin.exams.fieldTitle")}
        />
        <ExamFormFields form={form} setForm={patch} showContentPicker={false} examPacks={[]} loadingPacks={false} folders={folders} />
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button size="sm" onClick={() => void save()} disabled={busy} className="gap-1.5">
            {busy && <RefreshCw className="size-3.5 animate-spin" />}
            {t("common.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ═════════════════════════ Manual grading queue ════════════════════════ */

/**
 * The cross-exam grading queue: every submitted attempt with written answers
 * still pending. Each card grades inline (score 0–100 + feedback per item);
 * saving recomputes the attempt's score server-side.
 */
function GradingQueuePanel({ onBack }: { onBack: () => void }) {
  const { t, lang, rtl } = useI18n();
  const locale = lang === "ar" ? "ar" : "en";
  const [queue, setQueue] = React.useState<AdminExamGradingEntry[] | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [exporting, setExporting] = React.useState(false);
  const [importOpen, setImportOpen] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      const res = await adminApi.examGradingQueue();
      setQueue(res.queue ?? []);
    } catch (err) {
      toast({ title: t("admin.exams.gradingLoadFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  React.useEffect(() => {
    void load();
  }, [load]);

  return (
    <AdminPageFrame
      title={t("admin.exams.gradingTitle")}
      subtitle={t("admin.exams.gradingSubtitle")}
      breadcrumbs={[{ label: t("admin.exams.title"), href: "/admin/exams" }, { label: t("admin.exams.gradingTitle") }]}
      inlineIcon={ClipboardCheck}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" onClick={onBack} className="gap-1.5">
            <ArrowLeft className={cn("size-3.5", rtl && "rotate-180")} />
            <span className="hidden sm:inline">{t("admin.exams.backToList")}</span>
          </Button>
          <Button variant="ghost" size="icon" aria-label={t("admin.exams.refresh")} onClick={() => { haptic("light"); void load(); }}>
            <RefreshCw className={cn("size-4", loading && "animate-spin")} />
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            disabled={exporting}
            onClick={async () => {
              haptic("light");
              setExporting(true);
              await downloadCsv(() => adminApi.examWrittenExportCsv(), "osler-written-grading.csv", (message) =>
                toast({ title: t("admin.exams.exportFailed"), description: message, variant: "destructive" }));
              setExporting(false);
            }}
          >
            <FileSpreadsheet className={cn("size-3.5", exporting && "animate-pulse")} />
            <span className="hidden md:inline">{t("admin.exams.gradingExportCsv")}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5"
            disabled={exporting}
            aria-label={t("admin.exams.gradingExportJson")}
            title={t("admin.exams.gradingExportJson")}
            onClick={async () => {
              haptic("light");
              setExporting(true);
              await downloadCsv(() => adminApi.examWrittenExport(), "osler-written-grading.json", (message) =>
                toast({ title: t("admin.exams.exportFailed"), description: message, variant: "destructive" }));
              setExporting(false);
            }}
          >
            <FileJson className={cn("size-3.5", exporting && "animate-pulse")} />
            <span className="hidden lg:inline">{t("admin.exams.gradingExportJson")}</span>
          </Button>
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => { haptic("selection"); setImportOpen(true); }}>
            <Upload className="size-3.5" />
            <span className="hidden md:inline">{t("admin.exams.gradingImport")}</span>
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4 p-4 lg:p-6">
        {loading ? (
          <LoadingState className="min-h-[40dvh]" label={t("admin.exams.loading")} />
        ) : !queue || queue.length === 0 ? (
          <EmptyState
            icon={CheckCircle2}
            title={t("admin.exams.gradingEmptyTitle")}
            description={t("admin.exams.gradingEmptyBody")}
          />
        ) : (
          <Stagger className="flex flex-col gap-4">
            {queue.map((entry) => (
              <StaggerItem key={entry.attempt.id} variant="listItem">
                <GradingCard entry={entry} locale={locale} onGraded={load} />
              </StaggerItem>
            ))}
          </Stagger>
        )}
        <p className="text-[11px] leading-relaxed text-muted-foreground">{t("admin.exams.gradingLlmHint")}</p>
      </div>
      <GradingImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={() => {
          void load();
          onBack();
        }}
      />
    </AdminPageFrame>
  );
}

/**
 * GradingImportDialog — upload a graded written-grading file and apply it in
 * bulk. Accepts both round-trip formats: the CSV the export produces (fill
 * score/feedback in any spreadsheet) and the JSON export (LLM pipelines).
 * The file is parsed and validated on the WORKER too; this dialog only
 * previews what it found so the admin sees the shape before sending.
 */
type GradingImportPayload =
  | { kind: "json"; grades: Array<{ attemptId: string; questionId: string; score: number; feedback?: string }> }
  | { kind: "csv"; text: string; count: number };

/** Count gradable rows in a grading CSV — mirrors the worker's header-name
 *  matching (attemptId/questionId/score) so the preview matches what the
 *  server will apply. Minimal RFC-4180 split (quotes, "" escapes). */
function countCsvGradeRows(text: string): number {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== "" || row.length > 0) { row.push(field); if (row.length > 1 || row[0] !== "") rows.push(row); }
  if (rows.length < 2) return 0;
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const ai = header.indexOf("attemptid"), qi = header.indexOf("questionid"), si = header.indexOf("score");
  if (ai < 0 || qi < 0 || si < 0) return 0;
  let n = 0;
  for (const r of rows.slice(1)) {
    if ((r[ai] ?? "").trim() && (r[qi] ?? "").trim() && Number.isFinite(Number((r[si] ?? "").trim()))) n++;
  }
  return n;
}

function GradingImportDialog({ open, onOpenChange, onImported }: { open: boolean; onOpenChange: (open: boolean) => void; onImported: () => void }) {
  const { t } = useI18n();
  const [payload, setPayload] = React.useState<GradingImportPayload | null>(null);
  const [fileName, setFileName] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const reset = () => {
    setPayload(null);
    setFileName("");
  };

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      if (/\.csv$/i.test(file.name) || file.type === "text/csv") {
        const text = await file.text();
        const count = countCsvGradeRows(text);
        if (count === 0) {
          toast({ title: t("admin.exams.gradingImportInvalid"), variant: "destructive" });
          return;
        }
        setPayload({ kind: "csv", text, count });
        setFileName(file.name);
        return;
      }
      const parsed = JSON.parse(await file.text()) as { grades?: unknown } | unknown[];
      const list = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { grades?: unknown }).grades) ? (parsed as { grades: unknown[] }).grades : null;
      if (!list || list.length === 0) {
        toast({ title: t("admin.exams.gradingImportInvalid"), variant: "destructive" });
        return;
      }
      setPayload({ kind: "json", grades: list as Array<{ attemptId: string; questionId: string; score: number; feedback?: string }> });
      setFileName(file.name);
    } catch (err) {
      toast({ title: t("admin.exams.gradingImportInvalid"), description: errText(err), variant: "destructive" });
    }
  };

  const apply = async () => {
    if (!payload) return;
    setBusy(true);
    try {
      const res = payload.kind === "csv"
        ? await adminApi.examGradingImportCsv(payload.text)
        : await adminApi.examGradingImport(payload.grades);
      toast({
        title: t("admin.exams.gradingImportDone"),
        description: t("admin.exams.gradingImportSummary", { applied: String(res.applied), attempts: String(res.attemptsTouched), pending: String(res.stillPending) }),
      });
      onOpenChange(false);
      reset();
      onImported();
    } catch (err) {
      toast({ title: t("admin.exams.gradingFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { onOpenChange(next); if (!next) reset(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Sparkles className="size-4 text-primary" />{t("admin.exams.gradingImport")}</DialogTitle>
          <DialogDescription>{t("admin.exams.gradingImportBody")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border bg-muted/20 px-4 py-6 text-center text-xs text-muted-foreground transition-colors hover:border-primary/40">
            <Upload className="size-4" />
            <span>{fileName || t("admin.exams.gradingImportPick")}</span>
            <input
              type="file"
              accept=".csv,.json,application/json,text/csv"
              className="hidden"
              onChange={(e) => { haptic("selection"); void pickFile(e.target.files?.[0]); }}
            />
          </label>
          {payload && (
            <p className="text-xs text-muted-foreground">
              {t("admin.exams.gradingImportFound", { n: String(payload.kind === "csv" ? payload.count : payload.grades.length) })}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>{t("admin.exams.backToList")}</Button>
          <Button size="sm" disabled={!payload || busy} onClick={() => { haptic("medium"); void apply(); }}>
            {busy ? <RefreshCw className="me-1.5 size-3.5 animate-spin" /> : <ClipboardCheck className="me-1.5 size-3.5" />}
            {t("admin.exams.gradingImportApply", { n: String(payload ? (payload.kind === "csv" ? payload.count : payload.grades.length) : 0) })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** One attempt in the queue: header + every written item with grading inputs. */
function GradingCard({ entry, locale, onGraded }: { entry: AdminExamGradingEntry; locale: string; onGraded: () => void }) {
  const { t } = useI18n();
  const [scores, setScores] = React.useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const w of entry.written) {
      if (w.graded && w.score != null) out[w.id] = String(w.score);
    }
    return out;
  });
  const [feedback, setFeedback] = React.useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const w of entry.written) {
      if (w.feedback) out[w.id] = w.feedback;
    }
    return out;
  });
  const [busy, setBusy] = React.useState(false);

  const pendingCount = entry.written.filter((w) => !w.graded).length;

  const save = async () => {
    const written: Record<string, { score: number; feedback?: string }> = {};
    for (const [qid, raw] of Object.entries(scores)) {
      const score = Number(raw);
      if (!Number.isFinite(score) || raw.trim() === "") continue;
      written[qid] = { score, ...(feedback[qid]?.trim() ? { feedback: feedback[qid].trim() } : {}) };
    }
    if (Object.keys(written).length === 0) {
      toast({ title: t("admin.exams.gradingNeedScore"), variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      const res = await adminApi.gradeExamAttempt(entry.exam.id, entry.attempt.id, written);
      haptic("success");
      toast({
        title: t("admin.exams.gradingSaved"),
        description: res.stillPending > 0
          ? t("admin.exams.gradingSavedPending", { n: String(res.stillPending), score: `${Math.round(res.scorePercent * 10) / 10}%` })
          : t("admin.exams.gradingSavedDone", { score: `${Math.round(res.scorePercent * 10) / 10}%` }),
      });
      onGraded();
    } catch (err) {
      toast({ title: t("admin.exams.gradingFailed"), description: errText(err), variant: "destructive" });
      haptic("error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-xl border border-border">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <ClipboardCheck className="size-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">
            {entry.attempt.displayName || entry.attempt.username || entry.attempt.userId}
            <span className="text-muted-foreground"> · {entry.exam.title}</span>
          </div>
          <div className="text-[11px] text-muted-foreground">
            #{entry.attempt.attemptNumber} · {fmtDate(entry.attempt.submittedAt ?? entry.attempt.startedAt, locale)}
            {entry.attempt.autoSubmitted && ` · ${t("admin.exams.autoSubmitted")}`}
          </div>
        </div>
        {pendingCount > 0 && (
          <Badge variant="outline" className="gap-1 text-warning">
            <Hourglass className="size-3" />
            {t("admin.exams.gradingPendingItems", { n: String(pendingCount) })}
          </Badge>
        )}
      </header>
      <div className="flex flex-col gap-4 px-4 py-3">
        {entry.written.map((w) => (
          <WrittenItemGrader
            key={w.id}
            item={w}
            score={scores[w.id] ?? ""}
            feedback={feedback[w.id] ?? ""}
            onScore={(v) => setScores((prev) => ({ ...prev, [w.id]: v }))}
            onFeedback={(v) => setFeedback((prev) => ({ ...prev, [w.id]: v }))}
          />
        ))}
      </div>
      <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
        <Button size="sm" onClick={() => void save()} disabled={busy} className="gap-1.5">
          {busy ? <RefreshCw className="size-3.5 animate-spin" /> : <CheckCircle2 className="size-3.5" />}
          {t("admin.exams.gradingSave")}
        </Button>
      </footer>
    </section>
  );
}

/** One written item: prompt, student answer, answer key, score + feedback. */
function WrittenItemGrader({
  item,
  score,
  feedback,
  onScore,
  onFeedback,
}: {
  item: AdminGradingWrittenItem;
  score: string;
  feedback: string;
  onScore: (value: string) => void;
  onFeedback: (value: string) => void;
}) {
  const { t } = useI18n();
  const [showKey, setShowKey] = React.useState(true);
  return (
    <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/10 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 whitespace-pre-wrap text-sm font-medium leading-relaxed">{item.prompt}</div>
        {item.graded ? (
          <Badge variant="outline" className="shrink-0 text-success">
            {t("admin.exams.gradingGraded", { score: String(item.score ?? 0) })}
          </Badge>
        ) : (
          <Badge variant="outline" className="shrink-0 text-warning">{t("admin.exams.gradingPendingShort")}</Badge>
        )}
      </div>

      <div className="rounded-lg border border-border bg-background p-3">
        <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.exams.gradingStudentAnswer")}</div>
        <div className="max-h-60 overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed">
          {item.studentAnswer?.trim() ? item.studentAnswer : <span className="text-muted-foreground">{t("admin.exams.gradingNoAnswer")}</span>}
        </div>
      </div>

      {(item.modelAnswer || (item.rubric && item.rubric.length > 0)) && (
        <div className="rounded-lg border border-success/30 bg-success-soft p-3">
          <button
            type="button"
            onClick={() => setShowKey((v) => !v)}
            aria-expanded={showKey}
            className="flex w-full items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-success"
          >
            <ChevronRight className={cn("size-3 transition-transform", showKey && "rotate-90")} />
            {t("admin.exams.gradingAnswerKey")}
          </button>
          {showKey && (
            <div className="mt-2 flex flex-col gap-2">
              {item.modelAnswer && (
                <div className="whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">{item.modelAnswer}</div>
              )}
              {item.rubric && item.rubric.length > 0 && (
                <ul className="ms-4 list-disc text-xs leading-relaxed text-muted-foreground">
                  {item.rubric.map((r, i) => (
                    <li key={`${item.id}-rubric-${i}`}>{r}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      <div className="grid gap-2 sm:grid-cols-[120px_1fr]">
        <div className="grid gap-1">
          <Label className="text-[11px]">{t("admin.exams.gradingScore")}</Label>
          <Input
            type="number"
            min={0}
            max={100}
            inputMode="numeric"
            placeholder="0–100"
            value={score}
            onChange={(e) => onScore(e.target.value)}
            className="text-xs"
          />
        </div>
        <div className="grid gap-1">
          <Label className="text-[11px]">{t("admin.exams.gradingFeedback")}</Label>
          <Textarea
            rows={2}
            value={feedback}
            onChange={(e) => onFeedback(e.target.value)}
            placeholder={t("admin.exams.gradingFeedbackPlaceholder")}
            className="min-h-16 resize-y text-xs"
          />
        </div>
      </div>
    </div>
  );
}

/* ═════════════════════════ Scores drill-in ═════════════════════════════ */

export function ExamScoresPanel({ exam, onBack }: { exam: AdminExam; onBack: () => void }) {
  const { t, lang, rtl } = useI18n();
  const locale = lang === "ar" ? "ar" : "en";
  const [data, setData] = React.useState<AdminExamScores | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [busyAction, setBusyAction] = React.useState<string | null>(null);
  const [convertOpen, setConvertOpen] = React.useState(false);
  const [attemptDetail, setAttemptDetail] = React.useState<AdminExamAttemptRow | null>(null);
  const [exporting, setExporting] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [cardOpen, setCardOpen] = React.useState(false);
  const [cardSpec, setCardSpec] = React.useState<CardSpec | null>(null);

  // Best score per student, sorted — the same rule the worker uses for its
  // own best-result view, applied to the rows already loaded for this panel.
  const top3 = React.useMemo(() => {
    if (!data) return [];
    const best = new Map<string, { name: string; score: number }>();
    for (const attempt of data.attempts) {
      if (attempt.scorePercent == null) continue;
      const key = attempt.userId;
      const name = attempt.displayName || attempt.username || attempt.userId;
      const previous = best.get(key);
      if (!previous || attempt.scorePercent > previous.score) {
        best.set(key, { name, score: attempt.scorePercent });
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, 3);
  }, [data]);

  const openCardComposer = () => {
    if (top3.length === 0) return;
    haptic("selection");
    setCardSpec(specFromExamTop3({
      siteName: getSiteName(),
      examTitle: exam.title,
      top3,
      labels: {
        eyebrow: t("admin.cards.fromExam.eyebrow"),
        title: t("admin.cards.fromExam.title"),
        support: t("admin.cards.fromExam.support", { exam: exam.title }),
        unknown: t("admin.cards.unknownUser"),
      },
    }));
    setCardOpen(true);
  };

  const load = React.useCallback(async () => {
    try {
      const res = await adminApi.examScores(exam.id);
      setData(res);
    } catch (err) {
      toast({ title: t("admin.exams.scoresLoadFailed"), description: errText(err), variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [exam.id, t, toast]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const runAction = async (key: string, fn: () => Promise<unknown>, successKey: string) => {
    setBusyAction(key);
    try {
      await fn();
      haptic("success");
      toast({ title: successKey });
      await load();
    } catch (err) {
      toast({ title: t("admin.exams.actionFailed"), description: errText(err), variant: "destructive" });
      haptic("error");
    } finally {
      setBusyAction(null);
    }
  };

  const released = exam.releasedAt != null;
  const converted = exam.status === "converted";
  const pendingGrading = data?.summary.pendingGradingAttempts ?? exam.pendingGradingAttempts ?? 0;

  return (
    <AdminPageFrame
      title={exam.title}
      subtitle={t("admin.exams.scoresSubtitle")}
      breadcrumbs={[{ label: t("admin.exams.title"), href: "/admin/exams" }, { label: exam.title }]}
      inlineIcon={FileBadge}
      stackActions
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="ghost"
            size="icon"
            aria-label={t("admin.exams.backToList")}
            title={t("admin.exams.backToList")}
            onClick={() => { haptic("selection"); onBack(); }}
          >
            <ArrowLeft className={cn("size-4", rtl && "rotate-180")} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t("admin.exams.refresh")}
            title={t("admin.exams.refresh")}
            onClick={() => { haptic("light"); void load(); }}
          >
            <RefreshCw className={cn("size-4", loading && "animate-spin")} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t("admin.exams.exportCsv")}
            title={t("admin.exams.exportCsv")}
            disabled={!data || exporting}
            onClick={async () => {
              haptic("light");
              setExporting(true);
              await downloadCsv(
                () => adminApi.examScoresCsv(exam.id),
                `exam-${exam.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-scores.csv`,
                (message) => toast({ title: t("admin.exams.exportFailed"), description: message, variant: "destructive" }),
              );
              setExporting(false);
            }}
          >
            <Download className="size-4" />
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            disabled={top3.length === 0}
            onClick={openCardComposer}
            title={t("admin.cards.fromExam.action")}
          >
            <Share2 className="size-3.5" />
            {t("admin.cards.fromExam.action")}
          </Button>
          {!converted && (
            <>
              {!released && (
                <Button
                  size="sm"
                  variant="default"
                  className="gap-1.5"
                  disabled={busyAction != null}
                  onClick={() => void runAction("release", () => adminApi.releaseExam(exam.id), t("admin.exams.releasedToast"))}
                >
                  <Megaphone className="size-3.5" />
                  {t("admin.exams.release")}
                </Button>
              )}
              <Button
                variant="ghost"
                size="icon"
                aria-label={exam.status === "closed" ? t("admin.exams.closedBadge") : t("admin.exams.close")}
                title={exam.status === "closed" ? t("admin.exams.closedBadge") : t("admin.exams.close")}
                disabled={busyAction != null || exam.status === "active"}
                onClick={() => void runAction("close", () => adminApi.closeExam(exam.id), t("admin.exams.closedToast"))}
              >
                <Lock className="size-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("admin.exams.convert")}
                title={t("admin.exams.convert")}
                disabled={busyAction != null}
                onClick={() => setConvertOpen(true)}
              >
                <RotateCcw className="size-4" />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="gap-1.5 text-destructive hover:text-destructive"
                aria-label={t("admin.exams.delete")}
                disabled={busyAction != null}
                onClick={() => { haptic("light"); setDeleteOpen(true); }}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </>
          )}
        </div>
      }
    >
      <div className="flex flex-col gap-5 p-4 lg:p-6">
        {loading || !data ? (
          <LoadingState className="min-h-[40dvh]" label={t("admin.exams.loading")} />
        ) : (
          <>
            {/* ── Summary tiles ── */}
            <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
              <StatTile
                label={t("admin.exams.statAttemptedUsers")}
                value={String(data.summary.attemptedUsers)}
                icon={Users}
                color="primary"
                compact
              />
              <StatTile
                label={t("admin.exams.statSubmitted")}
                value={String(data.summary.submittedAttempts)}
                icon={CheckCircle2}
                color="success"
                footer={data.summary.inProgressAttempts > 0 ? t("admin.exams.statInProgress", { n: String(data.summary.inProgressAttempts) }) : undefined}
                compact
              />
              <StatTile
                label={t("admin.exams.statPendingGrading")}
                value={String(pendingGrading)}
                icon={ClipboardCheck}
                color={pendingGrading > 0 ? "warning" : "primary"}
                compact
              />
              <StatTile
                label={t("admin.exams.statAvg")}
                value={data.summary.avgScorePercent != null ? `${Math.round(data.summary.avgScorePercent * 10) / 10}%` : "—"}
                icon={BarChart3}
                color="info"
                compact
              />
              <StatTile
                label={t("admin.exams.statPassed")}
                value={data.summary.passedUsers != null ? `${data.summary.passedUsers}/${data.summary.attemptedUsers}` : "—"}
                icon={Trophy}
                color={data.summary.passMark != null ? "success" : "primary"}
                footer={data.summary.passMark != null ? t("admin.exams.statPassMark", { mark: String(data.summary.passMark) }) : undefined}
                compact
              />
            </div>

            {/* ── Top 3 podium — also the data source of the share card ── */}
            {top3.length > 0 && (
              <section className="space-y-3">
                <SectionHeading icon={Trophy}>{t("admin.exams.topThree")}</SectionHeading>
                <div className="grid gap-3 sm:grid-cols-3">
                  {top3.map((row, index) => (
                    <div
                      key={`${row.name}-${index}`}
                      className="osler-card--default flex items-center gap-3"
                    >
                      <div className={cn(
                        "flex size-9 shrink-0 items-center justify-center rounded-full",
                        index === 0 ? "bg-warning-soft text-warning" : "bg-muted text-muted-foreground",
                      )}>
                        <Medal className="size-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{row.name}</p>
                        <p className="text-[11px] text-muted-foreground">{t("admin.exams.rank", { n: String(index + 1) })}</p>
                      </div>
                      <span className="text-sm font-bold tabular-nums text-success">{Math.round(row.score)}%</span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* ── Who tried / per-attempt table ── */}
            <section className="flex flex-col gap-3">
              <SectionHeading icon={Users}>{t("admin.exams.attemptsHeading")}</SectionHeading>
              {data.attempts.length === 0 ? (
                <EmptyState icon={Users} title={t("admin.exams.noAttemptsTitle")} description={t("admin.exams.noAttemptsBody")} />
              ) : (
                <AdminTable<AdminExamAttemptRow>
                  columns={[
                    {
                      key: "user",
                      label: t("admin.exams.colUser"),
                      render: (a) => (
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium">{a.displayName || a.username || a.userId}</div>
                          <div className="text-[11px] text-muted-foreground">@{a.username ?? "—"} · #{a.attemptNumber}</div>
                        </div>
                      ),
                    },
                    {
                      key: "status",
                      label: t("admin.exams.colAttemptStatus"),
                      render: (a) => (
                        <div className="flex flex-col items-start gap-1">
                          <Badge variant={a.status === "submitted" ? "default" : "outline"} className="capitalize">
                            {t(`admin.exams.attemptStatus.${a.status}` as StringKey)}
                          </Badge>
                          {a.autoSubmitted && <Badge variant="outline" className="text-warning">{t("admin.exams.autoSubmitted")}</Badge>}
                          {a.gradingStatus === "pending" && (
                            <Badge variant="outline" className="gap-1 text-warning">
                              <ClipboardCheck className="size-3" />
                              {t("admin.exams.gradingNeeded")}
                            </Badge>
                          )}
                        </div>
                      ),
                    },
                    {
                      key: "score",
                      label: t("admin.exams.colScore"),
                      render: (a) =>
                        a.scorePercent != null ? (
                          <div className="min-w-[120px]">
                            <div className="mb-1 flex items-center justify-between text-xs tabular-nums">
                              <span className="font-semibold">{Math.round(a.scorePercent * 10) / 10}%</span>
                              <span className="text-muted-foreground">
                                {a.correctCount ?? "—"}/{a.totalQuestions ?? "—"}
                              </span>
                            </div>
                            <MetricBar
                              value={Math.round(a.scorePercent)}
                              color={a.gradingStatus === "pending" ? "warning" : (data.summary.passMark == null || a.scorePercent >= data.summary.passMark) ? "success" : "destructive"}
                            />
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t("admin.exams.pendingGrading")}</span>
                        ),
                    },
                    {
                      key: "when",
                      label: t("admin.exams.colSubmitted"),
                      hideOnMobile: true,
                      render: (a) => (
                        <div className="text-xs text-muted-foreground">
                          <div>{fmtDate(a.submittedAt ?? a.startedAt, locale)}</div>
                          <div className="flex items-center gap-1">
                            <Clock className="size-3" />
                            {fmtMinutes(a.timeSpentMs)}
                          </div>
                        </div>
                      ),
                    },
                    {
                      key: "actions",
                      label: "",
                      className: "w-0",
                      render: (a) => (
                        <div className="flex justify-end">
                          <Button
                            variant="ghost"
                            size="iconSm"
                            title={t("admin.exams.actionAttemptDetail")}
                            aria-label={t("admin.exams.actionAttemptDetail")}
                            disabled={a.status === "in_progress"}
                            onClick={() => {
                              haptic("selection");
                              setAttemptDetail(a);
                            }}
                          >
                            <Eye className="size-4" />
                          </Button>
                        </div>
                      ),
                    },
                  ]}
                  data={data.attempts}
                  total={data.attempts.length}
                  page={1}
                  pageSize={data.attempts.length || 1}
                  rowKey={(a) => a.id}
                />
              )}
            </section>

            {/* ── Per-question analytics (precomputed stats) ── */}
            <section className="flex flex-col gap-3">
              <SectionHeading icon={BarChart3}>{t("admin.exams.questionsHeading")}</SectionHeading>
              {(data.questions ?? []).length === 0 ? (
                <EmptyState icon={FileBadge} title={t("admin.exams.questionsUnavailable")} description={t("admin.exams.questionsUnavailableBody")} />
              ) : (
                <div className="overflow-x-auto rounded-xl border border-border">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/40 text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 text-start font-medium">#</th>
                        <th className="px-3 py-2 text-start font-medium">{t("admin.exams.colType")}</th>
                        <th className="px-3 py-2 text-start font-medium">{t("admin.exams.colQuestion")}</th>
                        <th className="px-3 py-2 text-start font-medium">{t("admin.exams.colAnswer")}</th>
                        <th className="px-3 py-2 text-end font-medium">{t("admin.exams.colTries")}</th>
                        <th className="px-3 py-2 text-end font-medium text-success">{t("admin.exams.colRight")}</th>
                        <th className="px-3 py-2 text-end font-medium text-destructive">{t("admin.exams.colWrong")}</th>
                        <th className="px-3 py-2 text-end font-medium">{t("admin.exams.colSkipped")}</th>
                        <th className="px-3 py-2 text-start font-medium min-w-[120px]">{t("admin.exams.colSuccessRate")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.questions.map((q) => {
                        const rate = q.attempts > 0 && q.avgScorePercent != null ? Math.round(q.avgScorePercent) : 0;
                        return (
                          <tr key={q.id} className="border-t border-border align-top">
                            <td className="px-3 py-2.5 tabular-nums text-muted-foreground">{q.index + 1}</td>
                            <td className="px-3 py-2.5">
                              <Badge variant="outline" className="capitalize">
                                {t(`admin.exams.itemType.${q.type}` as StringKey)}
                              </Badge>
                            </td>
                            <td className="max-w-[280px] px-3 py-2.5">
                              <div className="line-clamp-2 leading-relaxed">{q.stem || q.id}</div>
                            </td>
                            <td className="px-3 py-2.5 font-semibold text-success">
                              {q.type === "written" ? "—" : LETTERS[q.answer ?? 0] ?? (q.answer ?? 0) + 1}
                            </td>
                            <td className="px-3 py-2.5 text-end tabular-nums">{q.attempts}</td>
                            <td className="px-3 py-2.5 text-end tabular-nums text-success">{q.correct}</td>
                            <td className="px-3 py-2.5 text-end tabular-nums text-destructive">{q.wrong}</td>
                            <td className="px-3 py-2.5 text-end tabular-nums text-muted-foreground">{q.skipped}</td>
                            <td className="px-3 py-2.5">
                              <div className="flex items-center gap-2">
                                <MetricBar value={rate} color={rate >= 60 ? "success" : rate >= 40 ? "warning" : "destructive"} className="flex-1" />
                                <span className="w-9 text-end tabular-nums text-muted-foreground">{q.avgScorePercent != null ? `${rate}%` : "—"}</span>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </div>

      {/* ── Convert dialog ── */}
      <ConvertExamDialog
        open={convertOpen}
        exam={exam}
        onClose={() => setConvertOpen(false)}
        onConverted={() => {
          setConvertOpen(false);
          onBack();
        }}
      />

      {/* ── Delete confirmation — destructive sheet, cancel is the safe default ── */}
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.exams.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("admin.exams.confirmDelete", { title: exam.title })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive-hover"
              onClick={(e) => {
                e.preventDefault();
                setDeleteOpen(false);
                void runAction("delete", () => adminApi.deleteExam(exam.id), t("admin.exams.deletedToast")).then(() => onBack());
              }}
            >
              <Trash2 className="size-3.5" />
              {t("admin.exams.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── Attempt detail dialog ── */}
      {attemptDetail && (
        <AttemptDetailDialog exam={exam} attempt={attemptDetail} onClose={() => setAttemptDetail(null)} onGraded={load} />
      )}
      <CardComposerDialog
        open={cardOpen}
        onOpenChange={setCardOpen}
        spec={cardSpec}
        title={t("admin.cards.fromExam.title")}
      />
    </AdminPageFrame>
  );
}

/* ═════════════════════════ Convert + attempt detail ═════════════════════ */

function ConvertExamDialog({
  open,
  exam,
  onClose,
  onConverted,
}: {
  open: boolean;
  exam: AdminExam;
  onClose: () => void;
  onConverted: () => void;
}) {
  const { t } = useI18n();
  const [targetType, setTargetType] = React.useState<"quiz" | "bank">("quiz");
  const [targetPath, setTargetPath] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const convert = async () => {
    setBusy(true);
    try {
      // 1) rewrite the pack + flip its content type (worker convert route)
      const res = await adminApi.convertExam(exam.id, targetType);
      haptic("success");
      // 2) land it in the student QBank through the standard publish flow —
      //    the same one the Content Studio uses, manifest + version bump
      //    included. Optional targetPath keeps the folder tidy.
      try {
        await adminApi.publishDirect(res.contentId, targetPath.trim() ? { targetPath: targetPath.trim() } : undefined);
        toast({ title: t("admin.exams.convertedPublished") });
      } catch (err) {
        // The conversion itself succeeded; publishing can be retried from
        // the Content Studio (the object is now a normal quiz/bank draft).
        toast({
          title: t("admin.exams.convertedPublishFailed"),
          description: errText(err),
          variant: "destructive",
        });
      }
      onConverted();
    } catch (err) {
      toast({ title: t("admin.exams.convertFailed"), description: errText(err), variant: "destructive" });
      haptic("error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("admin.exams.convertTitle", { title: exam.title })}</DialogTitle>
          <DialogDescription>{t("admin.exams.convertBody")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <div className="grid gap-1.5">
            <Label className="text-xs">{t("admin.exams.convertTarget")}</Label>
            <Select value={targetType} onValueChange={(v) => setTargetType(v as "quiz" | "bank")}>
              <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="quiz" className="text-xs">{t("admin.exams.convertToQuiz")}</SelectItem>
                <SelectItem value="bank" className="text-xs">{t("admin.exams.convertToBank")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label className="text-xs">{t("admin.exams.convertPath")}</Label>
            <Input
              value={targetPath}
              onChange={(e) => setTargetPath(e.target.value)}
              placeholder="exams/cardiology-midterm"
              className="font-mono text-xs"
            />
            <p className="text-[11px] text-muted-foreground">{t("admin.exams.convertPathHint")}</p>
          </div>
          <div className="rounded-lg bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
            {t("admin.exams.convertNote")}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>{t("common.cancel")}</Button>
          <Button size="sm" onClick={() => void convert()} disabled={busy} className="gap-1.5">
            {busy ? <RefreshCw className="size-3.5 animate-spin" /> : <LockOpen className="size-3.5" />}
            {t("admin.exams.convertConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * One attempt in full. MCQ / EMQ / passage items render compact verdict rows
 * (chosen vs. the answer key); written items render the full grading form —
 * student answer, model answer + rubric, score and feedback — so a teacher
 * can grade straight from the drill-in without visiting the queue.
 */
function AttemptDetailDialog({
  exam,
  attempt,
  onClose,
  onGraded,
}: {
  exam: AdminExam;
  attempt: AdminExamAttemptRow;
  onClose: () => void;
  onGraded: () => void;
}) {
  const { t } = useI18n();
  const [detail, setDetail] = React.useState<Awaited<ReturnType<typeof adminApi.examAttempt>> | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [scores, setScores] = React.useState<Record<string, string>>({});
  const [feedback, setFeedback] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);

  const reload = React.useCallback(() => {
    adminApi
      .examAttempt(exam.id, attempt.id)
      .then((d) => {
        setDetail(d);
        setScores(() => {
          const out: Record<string, string> = {};
          for (const item of d.items ?? []) {
            if (item.type === "written" && !item.pending && item.score != null) out[item.id] = String(Math.round(item.score * 100));
          }
          return out;
        });
        setFeedback(() => {
          const out: Record<string, string> = {};
          for (const item of d.items ?? []) {
            if (item.type === "written" && item.feedback) out[item.id] = item.feedback;
          }
          return out;
        });
      })
      .catch((err) => setError(errText(err)));
  }, [exam.id, attempt.id]);

  React.useEffect(() => {
    reload();
  }, [reload]);

  const writtenItems = (detail?.items ?? []).filter((i) => i.type === "written");
  const hasPendingWritten = writtenItems.some((i) => i.pending);

  const saveGrades = async () => {
    const written: Record<string, { score: number; feedback?: string }> = {};
    for (const [qid, raw] of Object.entries(scores)) {
      const score = Number(raw);
      if (!Number.isFinite(score) || raw.trim() === "") continue;
      written[qid] = { score, ...(feedback[qid]?.trim() ? { feedback: feedback[qid].trim() } : {}) };
    }
    if (Object.keys(written).length === 0) {
      toast({ title: t("admin.exams.gradingNeedScore"), variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      const res = await adminApi.gradeExamAttempt(exam.id, attempt.id, written);
      haptic("success");
      toast({
        title: t("admin.exams.gradingSaved"),
        description: res.stillPending > 0
          ? t("admin.exams.gradingSavedPending", { n: String(res.stillPending), score: `${Math.round(res.scorePercent * 10) / 10}%` })
          : t("admin.exams.gradingSavedDone", { score: `${Math.round(res.scorePercent * 10) / 10}%` }),
      });
      reload();
      onGraded();
    } catch (err) {
      toast({ title: t("admin.exams.gradingFailed"), description: errText(err), variant: "destructive" });
      haptic("error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {t("admin.exams.attemptDetailTitle", {
              user: attempt.displayName || attempt.username || attempt.userId,
              n: String(attempt.attemptNumber),
            })}
          </DialogTitle>
          <DialogDescription>
            {attempt.scorePercent != null
              ? t("admin.exams.attemptDetailScore", { score: `${Math.round(attempt.scorePercent * 10) / 10}%` })
              : t("admin.exams.pendingGrading")}
            {attempt.gradingStatus === "pending" && ` · ${t("admin.exams.gradingNeeded")}`}
          </DialogDescription>
        </DialogHeader>
        {error && <div className="rounded-lg border border-destructive/30 bg-destructive-soft p-3 text-xs text-destructive">{error}</div>}
        {detail && (
          <div className="flex flex-col gap-4">
            {/* Auto-graded items: compact verdict rows */}
            {(detail.items ?? []).length > 0 ? (
              <ol className="flex flex-col gap-2">
                {(detail.items ?? [])
                  .filter((item) => item.type !== "written")
                  .map((item, i) => (
                    <li
                      key={item.id}
                      className={cn(
                        "flex items-center gap-3 rounded-lg border px-3 py-2 text-xs",
                        item.correct ? "border-success/30 bg-success-soft" : item.chosen == null ? "border-border bg-muted/20" : "border-destructive/30 bg-destructive-soft",
                      )}
                    >
                      <span className="w-6 shrink-0 tabular-nums text-muted-foreground">{i + 1}</span>
                      <Badge variant="outline" className="shrink-0 capitalize">
                        {t(`admin.exams.itemType.${item.type}` as StringKey)}
                      </Badge>
                      <span className="min-w-0 flex-1 truncate">{item.question || item.id}</span>
                      <Badge variant="outline" className="shrink-0 tabular-nums">
                        {t("admin.exams.chosen")}:{" "}
                        {typeof item.chosen === "number"
                          ? LETTERS[item.chosen] ?? item.chosen
                          : item.chosen == null
                            ? "—"
                            : t("admin.exams.writtenChoice")}
                      </Badge>
                      <Badge variant="outline" className="shrink-0 tabular-nums text-success">
                        {t("admin.exams.answerShort")}: {LETTERS[item.answer ?? 0] ?? item.answer}
                      </Badge>
                      <span className="shrink-0">
                        {item.correct ? (
                          <CheckCircle2 className="size-4 text-success" />
                        ) : item.chosen == null ? (
                          <Hourglass className="size-4 text-muted-foreground" />
                        ) : (
                          <X className="size-4 font-bold text-destructive" aria-label={t("admin.exams.wrong")} />
                        )}
                      </span>
                    </li>
                  ))}
              </ol>
            ) : (
              /* Legacy packs without `items`: fall back to raw question results. */
              <ol className="flex flex-col gap-2">
                {(detail.questionResults ?? []).map((r, i) => (
                  <li
                    key={r.id}
                    className={cn(
                      "flex items-center gap-3 rounded-lg border px-3 py-2 text-xs",
                      r.correct ? "border-success/30 bg-success-soft" : r.chosen == null ? "border-border bg-muted/20" : "border-destructive/30 bg-destructive-soft",
                    )}
                  >
                    <span className="w-6 shrink-0 tabular-nums text-muted-foreground">{i + 1}</span>
                    <span className="min-w-0 flex-1 truncate font-mono">{r.id}</span>
                    <Badge variant="outline" className="shrink-0 tabular-nums">
                      {t("admin.exams.chosen")}: {typeof r.chosen === "number" ? LETTERS[r.chosen] ?? r.chosen : r.chosen == null ? "—" : t("admin.exams.writtenChoice")}
                    </Badge>
                    <Badge variant="outline" className="shrink-0 tabular-nums text-success">
                      {t("admin.exams.answerShort")}: {r.answer != null ? LETTERS[r.answer] ?? r.answer : "—"}
                    </Badge>
                    <span className="shrink-0">
                      {r.correct ? (
                        <CheckCircle2 className="size-4 text-success" />
                      ) : r.pending ? (
                        <Hourglass className="size-4 text-warning" />
                      ) : r.chosen == null ? (
                        <Hourglass className="size-4 text-muted-foreground" />
                      ) : (
                        <X className="size-4 font-bold text-destructive" aria-label={t("admin.exams.wrong")} />
                      )}
                    </span>
                  </li>
                ))}
              </ol>
            )}

            {/* Written items: full grading form */}
            {writtenItems.length > 0 && (
              <div className="flex flex-col gap-3 border-t border-border pt-3">
                <SectionHeading icon={ClipboardCheck}>{t("admin.exams.gradingWrittenHeading")}</SectionHeading>
                {writtenItems.map((item) => (
                  <WrittenItemGrader
                    key={item.id}
                    item={{
                      id: item.id,
                      prompt: item.question,
                      images: item.images,
                      modelAnswer: item.modelAnswer,
                      rubric: item.rubric,
                      wordLimit: item.wordLimit ?? undefined,
                      studentAnswer: typeof item.chosen === "string" ? item.chosen : "",
                      graded: !item.pending,
                      score: item.score != null ? Math.round(item.score * 100) : null,
                      feedback: item.feedback,
                    }}
                    score={scores[item.id] ?? ""}
                    feedback={feedback[item.id] ?? ""}
                    onScore={(v) => setScores((prev) => ({ ...prev, [item.id]: v }))}
                    onFeedback={(v) => setFeedback((prev) => ({ ...prev, [item.id]: v }))}
                  />
                ))}
                <div className="flex items-center justify-end gap-2">
                  {hasPendingWritten && (
                    <span className="me-auto text-[11px] text-warning">{t("admin.exams.gradingPendingHint")}</span>
                  )}
                  <Button size="sm" onClick={() => void saveGrades()} disabled={busy} className="gap-1.5">
                    {busy ? <RefreshCw className="size-3.5 animate-spin" /> : <CheckCircle2 className="size-3.5" />}
                    {t("admin.exams.gradingSave")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>{t("common.cancel")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ═════════════════════════ Folder organization ══════════════════════════ */

/**
 * The console's folder navigator: breadcrumb (root = "All exams") + one row
 * of navigable subfolder chips with subtree counts. Management (create /
 * rename / move / delete) lives in the ⋯ menu and opens dialogs in the
 * parent — the chips row stays pure navigation, mirroring file-manager
 * conventions.
 */
function ExamFolderBar({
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
      active ? "bg-primary/10 text-primary" : "text-muted-foreground hover:text-foreground",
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
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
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
                    ? "border-primary/30 bg-primary/10 text-primary"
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
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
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
function ExamFolderDialog({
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
      <DialogContent className="max-w-sm">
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
function ExamRowMoveMenu({ folders, onMove }: { folders: AdminExamFolder[]; onMove: (folderId: string | null) => void }) {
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


