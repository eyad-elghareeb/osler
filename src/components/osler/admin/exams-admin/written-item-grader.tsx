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
} from "lucide-react";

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


import type { StringKey } from "@/lib/osler/i18n";
import {
  EmptyState,
  LoadingState,
  MetricBar,
  SectionHeading,
  StatTile,
} from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";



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
import { folderChildren, examsInSubtree, folderExamCounts, folderPath, folderSubtreeIds } from "@/lib/osler/exam-folders";


export function WrittenItemGrader({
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
  const keyId = `written-answer-key-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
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
        <div className="mb-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">{t("admin.exams.gradingStudentAnswer")}</div>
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
            aria-controls={showKey ? keyId : undefined}
            className="flex w-full items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-success"
          >
            <ChevronRight className={cn("size-3 transition-transform rtl-flip-x", showKey && "rotate-90")} />
            {t("admin.exams.gradingAnswerKey")}
          </button>
          {showKey && (
            <div id={keyId} className="mt-2 flex flex-col gap-2">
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
          <Label className="text-2xs">{t("admin.exams.gradingScore")}</Label>
          <Input aria-label={t("admin.exams.gradingScore")}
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
          <Label className="text-2xs">{t("admin.exams.gradingFeedback")}</Label>
          <Textarea aria-label={t("admin.exams.gradingFeedbackPlaceholder")}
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
