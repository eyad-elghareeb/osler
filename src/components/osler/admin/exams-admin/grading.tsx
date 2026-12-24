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
  CheckCircle2,
  ClipboardCheck,
  FileSpreadsheet,
  FileJson,
  Hourglass,
  RefreshCw,
  Sparkles,
  Upload,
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
} from "@/components/osler/ui-primitives";
import { Stagger, StaggerItem } from "@/components/osler/motion-primitives";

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
import { folderChildren, examsInSubtree, folderExamCounts, folderPath, folderSubtreeIds } from "@/lib/osler/exam-folders";
import { AR_DATE_LOCALE } from "@/lib/osler/i18n";

import { fmtDate, downloadCsv } from "./utils";

import { WrittenItemGrader } from "./written-item-grader";
import { LoadFailedState } from "@/components/osler/admin/load-failed-state";

export function GradingQueuePanel({ onBack }: { onBack: () => void }) {
  const { t, lang } = useI18n();
  const locale = lang === "ar" ? AR_DATE_LOCALE : "en";
  const [queue, setQueue] = React.useState<AdminExamGradingEntry[] | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [exporting, setExporting] = React.useState(false);
  // A failed load left `queue` null, which rendered "nothing to grade" - a
  // clean bill of health for a grading queue nobody had managed to read.
  const [failed, setFailed] = React.useState(false);
  const [importOpen, setImportOpen] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      const res = await adminApi.examGradingQueue();
      setQueue(res.queue ?? []);
      setFailed(false);
    } catch (err) {
      setFailed(true);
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
          <Button variant="ghost" size="sm" onClick={onBack} aria-label={t("admin.exams.backToList")} title={t("admin.exams.backToList")} className="gap-1.5">
            <ArrowLeft className="size-3.5 rtl-flip-x" />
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
        ) : failed ? (
          <LoadFailedState onRetry={load} />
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
        <p className="text-2xs leading-relaxed text-muted-foreground">{t("admin.exams.gradingLlmHint")}</p>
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
export type GradingImportPayload =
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

export function GradingImportDialog({ open, onOpenChange, onImported }: { open: boolean; onOpenChange: (open: boolean) => void; onImported: () => void }) {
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
      <DialogContent className="sm:max-w-md p-4 sm:p-6">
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
export function GradingCard({ entry, locale, onGraded }: { entry: AdminExamGradingEntry; locale: string; onGraded: () => void }) {
  const { t, lang } = useI18n();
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
          ? t("admin.exams.gradingSavedPending", { n: String(res.stillPending), score: formatPercent(lang, Math.round(res.scorePercent * 10) / 10) })
          : t("admin.exams.gradingSavedDone", { score: formatPercent(lang, Math.round(res.scorePercent * 10) / 10) }),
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
          <div className="text-2xs text-muted-foreground">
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
