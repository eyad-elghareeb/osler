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
  LockOpen,
  RefreshCw,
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

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";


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


export function ConvertExamDialog({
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
      <DialogContent className="sm:max-w-md p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.exams.convertTitle", { title: exam.title })}</DialogTitle>
          <DialogDescription>{t("admin.exams.convertBody")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <div className="grid gap-1.5">
            <Label className="text-xs">{t("admin.exams.convertTarget")}</Label>
            <Select aria-label={t("admin.exams.convertTarget")} value={targetType} onValueChange={(v) => setTargetType(v as "quiz" | "bank")}>
              <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="quiz" className="text-xs">{t("admin.exams.convertToQuiz")}</SelectItem>
                <SelectItem value="bank" className="text-xs">{t("admin.exams.convertToBank")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label className="text-xs">{t("admin.exams.convertPath")}</Label>
            <Input aria-label={t("admin.exams.convertPath")}
              value={targetPath}
              onChange={(e) => setTargetPath(e.target.value)}
              placeholder="exams/cardiology-midterm"
              className="font-mono text-xs"
            />
            <p className="text-2xs text-muted-foreground">{t("admin.exams.convertPathHint")}</p>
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
