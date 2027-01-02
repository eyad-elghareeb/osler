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
  BarChart3,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Download,
  Eye,
  FileBadge,
  Lock,
  Megaphone,
  RefreshCw,
  RotateCcw,
  Trash2,
  Trophy,
  Medal,
  Share2,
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
  SectionHeading,
  StatTile,
} from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";
import { AdminTable } from "@/components/osler/admin/admin-table";
import { LoadFailedState } from "@/components/osler/admin/load-failed-state";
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
import { AR_DATE_LOCALE } from "@/lib/osler/i18n";

import { LETTERS, fmtDate, fmtMinutes, downloadCsv } from "./utils";

import { ConvertExamDialog } from "./convert-exam-dialog";
import { AttemptDetailDialog } from "./attempt-detail";

export function ExamScoresPanel({ exam, onBack }: { exam: AdminExam; onBack: () => void }) {
  const { t, lang } = useI18n();
  const locale = lang === "ar" ? AR_DATE_LOCALE : "en";
  const [data, setData] = React.useState<AdminExamScores | null>(null);
  const [loading, setLoading] = React.useState(true);
  // A failed scores load left `data` null with loading false, which used to
  // render the loading skeleton forever.
  const [failed, setFailed] = React.useState(false);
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
      lang,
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
      setFailed(false);
    } catch (err) {
      setFailed(true);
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
            <ArrowLeft className="size-4 rtl-flip-x" />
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
        {loading ? (
          <LoadingState className="min-h-[40dvh]" label={t("admin.exams.loading")} />
        ) : failed || !data ? (
          <LoadFailedState onRetry={load} />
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
                value={data.summary.avgScorePercent != null ? formatPercent(lang, Math.round(data.summary.avgScorePercent * 10) / 10) : "—"}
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
                        <p className="text-2xs text-muted-foreground">{t("admin.exams.rank", { n: String(index + 1) })}</p>
                      </div>
                      <span className="text-sm font-bold tabular-nums text-success">{formatPercent(lang, Math.round(row.score))}</span>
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
                      sortable: true,
                      sortValue: (a) => a.displayName || a.username || a.userId,
                      render: (a) => (
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium">{a.displayName || a.username || a.userId}</div>
                          <div className="text-2xs text-muted-foreground"><bdi>@{a.username ?? "—"} · #{a.attemptNumber}</bdi></div>
                        </div>
                      ),
                    },
                    {
                      key: "status",
                      label: t("admin.exams.colAttemptStatus"),
                      sortable: true,
                      sortValue: (a) => a.status,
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
                      sortable: true,
                      sortValue: (a) => a.scorePercent,
                      render: (a) =>
                        a.scorePercent != null ? (
                          <div className="min-w-[120px]">
                            <div className="mb-1 flex items-center justify-between text-xs tabular-nums">
                              <span className="font-semibold">{formatPercent(lang, Math.round(a.scorePercent * 10) / 10)}</span>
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
                      sortable: true,
                      sortValue: (a) => a.submittedAt ?? a.startedAt,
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
                                <span className="w-9 text-end tabular-nums text-muted-foreground">{q.avgScorePercent != null ? formatPercent(lang, rate) : "—"}</span>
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
        <AlertDialogContent className="p-4 sm:p-6">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("admin.exams.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("admin.exams.confirmDelete", { title: exam.title })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive-hover active:bg-destructive-hover/80"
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
