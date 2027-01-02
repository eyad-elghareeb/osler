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
  ArrowRight,
  Mail,
  Plus,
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
import { Switch } from "@/components/ui/switch";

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

import { toLocalInput, fromLocalInput, flattenFolderOptions } from "./utils";

export interface ExamFormState {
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

export function formFromExam(e: AdminExam): ExamFormState {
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
export function ExamFormFields({
  form,
  setForm,
  showContentPicker,
  examPacks,
  loadingPacks,
  packsFailed,
  folders,
}: {
  form: ExamFormState;
  setForm: (mutate: (draft: ExamFormState) => ExamFormState) => void;
  showContentPicker: boolean;
  examPacks: ContentObject[];
  loadingPacks: boolean;
  /** True when the pack list could not be read: not the same as "none yet". */
  packsFailed?: boolean;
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
          <Select aria-label={loadingPacks ? t("admin.exams.packsLoading") : t("admin.exams.fieldPackPlaceholder")} value={form.contentId} onValueChange={(v) => setForm((d) => ({ ...d, contentId: v }))}>
            <SelectTrigger className="text-xs">
              <SelectValue placeholder={loadingPacks ? t("admin.exams.packsLoading") : t("admin.exams.fieldPackPlaceholder")} />
            </SelectTrigger>
            <SelectContent>
              {examPacks.map((p) => (
                <SelectItem key={p.id} value={p.id} className="text-xs">
                  {p.title ?? p.id}
                </SelectItem>
              ))}
              {!loadingPacks && packsFailed && (
                <div className="px-2 py-1.5 text-xs text-destructive">{t("admin.exams.packsFailed")}</div>
              )}
              {!loadingPacks && !packsFailed && examPacks.length === 0 && (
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
          <p className="text-2xs leading-relaxed text-muted-foreground">{t("admin.exams.fieldPackHint")}</p>
          <p className="text-2xs leading-relaxed text-muted-foreground">{t("admin.exams.packHint")}</p>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldDuration")}</Label>
          <Input aria-label={t("admin.exams.fieldDuration")}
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
          <Input aria-label={t("admin.exams.fieldPassMark")}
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
        <Select aria-label={t("admin.exams.fieldPolicy")} value={form.attemptsPolicy} onValueChange={(v) => setForm((d) => ({ ...d, attemptsPolicy: v as ExamFormState["attemptsPolicy"] }))}>
          <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="single" className="text-xs">{t("admin.exams.policySingleOption")}</SelectItem>
            <SelectItem value="multiple" className="text-xs">{t("admin.exams.policyMultiOption")}</SelectItem>
          </SelectContent>
        </Select>
        {form.attemptsPolicy === "multiple" && (
          <div className="grid gap-1.5 pt-1">
            <Label className="text-xs">{t("admin.exams.fieldMaxAttempts")}</Label>
            <Input aria-label={t("admin.exams.unlimited")}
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
          <Input aria-label={t("admin.exams.fieldFrom")}
            type="datetime-local"
            value={form.availableFrom}
            onChange={(e) => setForm((d) => ({ ...d, availableFrom: e.target.value }))}
            className="text-xs"
          />
        </div>
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldUntil")}</Label>
          <Input aria-label={t("admin.exams.fieldUntil")}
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
          <Select aria-label={t("admin.exams.fieldRelease")} value={form.releasePolicy} onValueChange={(v) => setForm((d) => ({ ...d, releasePolicy: v as ExamFormState["releasePolicy"] }))}>
            <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="manual" className="text-xs">{t("admin.exams.releaseManualOption")}</SelectItem>
              <SelectItem value="immediate" className="text-xs">{t("admin.exams.releaseImmediateOption")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldShowAnswers")}</Label>
          <Select aria-label={t("admin.exams.fieldShowAnswers")} value={form.showAnswers} onValueChange={(v) => setForm((d) => ({ ...d, showAnswers: v as ExamFormState["showAnswers"] }))}>
            <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="full" className="text-xs">{t("admin.exams.showFullOption")}</SelectItem>
              <SelectItem value="score_only" className="text-xs">{t("admin.exams.showScoreOnlyOption")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {form.releasePolicy === "immediate" && (
        <p className="text-2xs leading-relaxed text-muted-foreground">{t("admin.exams.releaseImmediateHint")}</p>
      )}

      {form.releasePolicy === "manual" && (
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("admin.exams.fieldReleaseAt")}</Label>
          <Input aria-label={t("admin.exams.fieldReleaseAt")}
            type="datetime-local"
            value={form.releaseAt}
            onChange={(e) => setForm((d) => ({ ...d, releaseAt: e.target.value }))}
            className="text-xs"
          />
          <p className="text-2xs leading-relaxed text-muted-foreground">{t("admin.exams.fieldReleaseAtHint")}</p>
        </div>
      )}

      <div className="flex items-center justify-between rounded-lg border border-border bg-muted/20 px-3 py-2.5">
        <div className="flex items-start gap-2">
          <Mail className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div>
            <div className="text-xs font-medium">{t("admin.exams.fieldNotifyEmail")}</div>
            <div className="text-2xs text-muted-foreground">{t("admin.exams.fieldNotifyEmailHint")}</div>
          </div>
        </div>
        <Switch aria-label={t("admin.exams.fieldNotifyEmail")} checked={form.notifyEmail} onCheckedChange={(v) => setForm((d) => ({ ...d, notifyEmail: v }))} />
      </div>

      <div className="grid gap-1.5">
        <Label className="text-xs">{t("admin.exams.fieldFolder")}</Label>
        <Select aria-label={t("admin.exams.fieldFolder")} value={form.folderId ?? "none"} onValueChange={(v) => setForm((d) => ({ ...d, folderId: v === "none" ? null : v }))}>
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
          <div className="text-2xs text-muted-foreground">{t("admin.exams.fieldShuffleHint")}</div>
        </div>
        <Switch aria-label={t("admin.exams.fieldShuffle")} checked={form.shuffleQuestions} onCheckedChange={(v) => setForm((d) => ({ ...d, shuffleQuestions: v }))} />
      </div>

      <div className="flex items-center justify-between rounded-lg border border-border bg-muted/20 px-3 py-2.5">
        <div>
          <div className="text-xs font-medium">{t("admin.exams.fieldShuffleChoices")}</div>
          <div className="text-2xs text-muted-foreground">{t("admin.exams.fieldShuffleChoicesHint")}</div>
        </div>
        <Switch aria-label={t("admin.exams.fieldShuffleChoices")} checked={form.shuffleChoices} onCheckedChange={(v) => setForm((d) => ({ ...d, shuffleChoices: v }))} />
      </div>
    </div>
  );
}

export function formToConfig(form: ExamFormState): AdminExamConfig {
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

export function CreateExamDialog({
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
  // A failed pack read used to render the "no packs yet, create one" call to
  // action, which tells an admin to author content they already have.
  const [packsFailed, setPacksFailed] = React.useState(false);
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
    setPacksFailed(false);
    adminApi.examFolders
      .list()
      .then((res) => setFolders(res.folders ?? []))
      .catch(() => setFolders([]));
    adminApi
      .listAllContent("all")
      .then((all) => {
        setPacks(all.filter((c) => c.content_type === "exam"));
        setPacksFailed(false);
      })
      .catch(() => {
        setPacks([]);
        setPacksFailed(true);
      })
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
      <DialogContent className="sm:max-w-lg max-h-[85dvh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.exams.newTitle")}</DialogTitle>
          <DialogDescription>{t("admin.exams.newBody")}</DialogDescription>
        </DialogHeader>
        <ExamFormFields form={form} setForm={patch} showContentPicker examPacks={packs} loadingPacks={loadingPacks} packsFailed={packsFailed} folders={folders} />
        {selected && (
          <p className="text-2xs text-muted-foreground">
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

export function EditExamDialog({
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
      <DialogContent className="sm:max-w-lg max-h-[85dvh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.exams.editTitle", { title: exam.title })}</DialogTitle>
          <DialogDescription>{t("admin.exams.editBody")}</DialogDescription>
        </DialogHeader>
        <Input
          value={form.title}
          onChange={(e) => patch((d) => ({ ...d, title: e.target.value }))}
          placeholder={exam.title}
          maxLength={200}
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
