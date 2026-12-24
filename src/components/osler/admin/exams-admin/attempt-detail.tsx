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
  CheckCircle2,
  ClipboardCheck,
  Hourglass,
  RefreshCw,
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
  SectionHeading,
} from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";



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
import { folderChildren, examsInSubtree, folderExamCounts, folderPath, folderSubtreeIds } from "@/lib/osler/exam-folders";

import { LETTERS } from "./utils";

import { WrittenItemGrader } from "./written-item-grader";

export function AttemptDetailDialog({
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
  const { t, lang } = useI18n();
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
          ? t("admin.exams.gradingSavedPending", { n: String(res.stillPending), score: formatPercent(lang, Math.round(res.scorePercent * 10) / 10) })
          : t("admin.exams.gradingSavedDone", { score: formatPercent(lang, Math.round(res.scorePercent * 10) / 10) }),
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
      <DialogContent className="sm:max-w-2xl max-h-[85dvh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>
            {t("admin.exams.attemptDetailTitle", {
              user: attempt.displayName || attempt.username || attempt.userId,
              n: String(attempt.attemptNumber),
            })}
          </DialogTitle>
          <DialogDescription>
            {attempt.scorePercent != null
              ? t("admin.exams.attemptDetailScore", { score: formatPercent(lang, Math.round(attempt.scorePercent * 10) / 10) })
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
                    <span className="me-auto text-2xs text-warning">{t("admin.exams.gradingPendingHint")}</span>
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
