"use client";

/**
 * The D1 question-bank registry, inside the Content tab.
 *
 * Slice 1: the registry only. It lists the banks this instance has registered
 * and creates new ones. There is no question content and no editor yet.
 *
 * Two rules from the spec show up on this screen:
 *   - a bank points at a database the Worker already has a binding for, so the
 *     form can only offer bindings the API reports as available, and the API
 *     refuses anything else loudly rather than falling back to the core DB;
 *   - a bank reads as a bank, not a folder: it has a slug, a binding, a table
 *     name and a status, and nothing here drops files onto it.
 */

import * as React from "react";
import { Database, Loader2, Plus, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { adminApi, type AdminCohort, type QuestionBankSummary } from "@/components/osler/admin/admin-api";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { dateLocale } from "@/lib/osler/i18n";
import { questionCountKey } from "@/lib/osler/qbank/question-count";
import { QuestionBankBackfillDialog } from "@/components/osler/admin/question-bank-backfill-dialog";
import { QuestionBankQuestionsDialog } from "@/components/osler/admin/question-bank-questions-dialog";

type LoadState =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; banks: QuestionBankSummary[]; bindings: string[]; registry: AdminCohort[]; cohort: string };

export function QuestionBanksPanel() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [state, setState] = React.useState<LoadState>({ kind: "loading" });
  const [creating, setCreating] = React.useState(false);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [backfillFor, setBackfillFor] = React.useState<QuestionBankSummary | null>(null);
  const [questionsFor, setQuestionsFor] = React.useState<QuestionBankSummary | null>(null);

  const load = React.useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const [res, cohorts] = await Promise.all([
        adminApi.questionBanks(),
        // The registry drives the semester pickers; an older worker without
        // it leaves whole-batch banks, which is the safe default.
        adminApi.cohorts().catch(() => null),
      ]);
      setState({
        kind: "ready",
        banks: res.banks ?? [],
        bindings: res.availableBindings ?? [],
        registry: (cohorts?.registry ?? []).filter((row) => row.kind !== "instance" && row.status === "active"),
        cohort: res.cohort ?? cohorts?.current ?? "default",
      });
    } catch (err) {
      // A failed load is never an empty list: the student-facing rule applies
      // to admin screens too, and an empty registry looks like "no banks yet".
      setState({ kind: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const create = async (input: { slug: string; name: string; tableName: string; dbBinding: string; paidPackId?: string | null; semesterId?: string | null }) => {
    setCreating(true);
    try {
      const { bank } = await adminApi.createQuestionBank(input);
      haptic("success");
      toast({ title: t("admin.banks.created", { name: bank.name }) });
      await load();
      return true;
    } catch (err) {
      haptic("error");
      // The API's refusal is specific on purpose (which bindings exist, which
      // table names are allowed), so it is shown as written.
      toast({
        title: t("admin.banks.createFailed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
      return false;
    } finally {
      setCreating(false);
    }
  };

  const setStatus = async (bank: QuestionBankSummary, status: QuestionBankSummary["status"]) => {
    setBusyId(bank.id);
    try {
      await adminApi.updateQuestionBank(bank.id, { status });
      haptic("success");
      toast({ title: t(status === "open" ? "admin.banks.opened" : "admin.banks.closed", { name: bank.name }) });
      await load();
    } catch (err) {
      haptic("error");
      toast({
        title: t("admin.banks.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setBusyId(null);
    }
  };

  if (state.kind === "loading") {
    return (
      <div className="grid place-items-center py-16 text-sm text-muted-foreground" aria-busy="true">
        <Loader2 className="size-4 animate-spin" />
      </div>
    );
  }

  if (state.kind === "failed") {
    return (
      <div role="alert" className="mx-auto max-w-lg py-12 text-center">
        <p className="text-sm font-semibold">{t("admin.banks.loadFailedTitle")}</p>
        <p className="mt-1 text-xs text-muted-foreground break-words">{state.message}</p>
        <Button variant="outline" size="sm" className="mt-4 gap-1.5" onClick={() => void load()}>
          <RefreshCw className="size-3.5" /> {t("admin.banks.retry")}
        </Button>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6 md:px-6">
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <Database className="size-4 text-primary" />
            {t("admin.banks.title")}
            <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-px text-2xs font-semibold text-primary">D1</span>
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">{t("admin.banks.subtitle")}</p>
        </div>
        <NewBankForm bindings={state.bindings} creating={creating} onCreate={create} semesters={semesterOptions(state.registry, state.cohort)} />
      </header>

      {state.banks.length === 0 ? (
        <Card className="p-8 text-center">
          <Database className="mx-auto size-6 text-muted-foreground" />
          <p className="mt-2 text-sm font-medium">{t("admin.banks.emptyTitle")}</p>
          <p className="mt-1 text-xs text-muted-foreground">{t("admin.banks.emptyBody")}</p>
        </Card>
      ) : (
        <ul className="space-y-2">
          {state.banks.map((bank) => (
            <li key={bank.id}>
              <Card className="flex flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-2.5">
                <div className="min-w-0 flex-1 basis-48">
                  <p className="truncate text-sm font-semibold">{bank.name}</p>
                  <p className="truncate text-2xs text-muted-foreground" dir="ltr">
                    {bank.slug} · {bank.dbBinding} · {bank.tableName}
                  </p>
                </div>
                <span className="whitespace-nowrap text-2xs tabular-nums text-muted-foreground">
                  {t(questionCountKey(bank.questionCount ?? 0, lang), { n: String(bank.questionCount ?? 0) })}
                </span>
                <span className="rounded border border-border px-1.5 py-px text-2xs uppercase tracking-wide text-muted-foreground">
                  {t(`admin.banks.status.${bank.status}`)}
                </span>
                {bank.semesterId ? (
                  <span className="rounded border border-border px-1.5 py-px text-2xs font-semibold text-foreground" dir="ltr">
                    {bank.semesterId}
                  </span>
                ) : null}
                {bank.paidPackId ? (
                  <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-px text-2xs font-semibold text-foreground" dir="ltr">
                    {t("admin.banks.paid")} · {bank.paidPackId}
                  </span>
                ) : null}
                <span className="text-2xs text-muted-foreground">
                  {t("admin.banks.updated", {
                    date: new Date(bank.updatedAt).toLocaleDateString(dateLocale(lang)),
                  })}
                </span>
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setQuestionsFor(bank)}>
                  {t("admin.banks.questions.open")}
                </Button>
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setBackfillFor(bank)}>
                  {t("admin.banks.backfill.open")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  disabled={busyId === bank.id}
                  onClick={() => void setStatus(bank, bank.status === "open" ? "closed" : "open")}
                >
                  {t(bank.status === "open" ? "admin.banks.close" : "admin.banks.open")}
                </Button>
                <SemesterEditor bank={bank} busy={busyId === bank.id} semesters={semesterOptions(state.registry, bank.cohortId ?? state.cohort)} onSave={async (semesterId) => {
                  setBusyId(bank.id);
                  try {
                    await adminApi.updateQuestionBank(bank.id, { semesterId });
                    haptic("success");
                    toast({ title: t("admin.banks.semesterUpdated", { name: bank.name }) });
                    await load();
                  } catch (err) {
                    haptic("error");
                    toast({ title: t("admin.banks.updateFailed"), description: err instanceof Error ? err.message : String(err), variant: "destructive" });
                  } finally {
                    setBusyId(null);
                  }
                }} />
                <PaidPackEditor bank={bank} busy={busyId === bank.id} onSave={async (paidPackId) => {
                  setBusyId(bank.id);
                  try {
                    await adminApi.updateQuestionBank(bank.id, { paidPackId });
                    haptic("success");
                    toast({ title: t("admin.banks.paidUpdated", { name: bank.name }) });
                    await load();
                  } catch (err) {
                    haptic("error");
                    toast({ title: t("admin.banks.updateFailed"), description: err instanceof Error ? err.message : String(err), variant: "destructive" });
                  } finally {
                    setBusyId(null);
                  }
                }} />
              </Card>
            </li>
          ))}
        </ul>
      )}

      <QuestionBankQuestionsDialog
        bank={questionsFor}
        open={questionsFor != null}
        onOpenChange={(open) => {
          if (!open) {
            setQuestionsFor(null);
            void load();
          }
        }}
      />

      <QuestionBankBackfillDialog
        bank={backfillFor}
        banks={state.kind === "ready" ? state.banks : undefined}
        open={backfillFor != null}
        onOpenChange={(open) => {
          if (!open) setBackfillFor(null);
        }}
        onApplied={() => void load()}
      />
    </div>
  );
}

function semesterOptions(registry: AdminCohort[], cohortId: string) {
  return (registry.find((row) => row.id === cohortId)?.semesters ?? []).filter((semester) => semester.status === "active");
}

function NewBankForm({
  bindings,
  creating,
  onCreate,
  semesters,
}: {
  bindings: string[];
  creating: boolean;
  onCreate: (input: { slug: string; name: string; tableName: string; dbBinding: string; paidPackId?: string | null; semesterId?: string | null }) => Promise<boolean>;
  semesters: ReturnType<typeof semesterOptions>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const [name, setName] = React.useState("");
  const [slug, setSlug] = React.useState("");
  const [tableName, setTableName] = React.useState("");
  const [binding, setBinding] = React.useState(bindings[0] ?? "DB");
  const [paidPackId, setPaidPackId] = React.useState("");
  const [semesterId, setSemesterId] = React.useState("");

  React.useEffect(() => {
    if (!bindings.includes(binding)) setBinding(bindings[0] ?? "DB");
  }, [bindings, binding]);

  if (!open) {
    return (
      <Button size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setOpen(true)}>
        <Plus className="size-3.5" /> {t("admin.banks.new")}
      </Button>
    );
  }

  const tableFromSlug = `bank_${slug.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "new"}`;
  const table = tableName || tableFromSlug;

  return (
    <Card className="w-full p-3">
      <p className="mb-2 text-xs font-semibold">{t("admin.banks.newTitle")}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-2xs text-muted-foreground">
          {t("admin.banks.fieldName")}
          <Input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 h-8 text-sm" />
        </label>
        <label className="text-2xs text-muted-foreground">
          {t("admin.banks.fieldSlug")}
          <Input
            value={slug}
            onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
            className="mt-1 h-8 text-sm"
            dir="ltr"
          />
        </label>
        <label className="text-2xs text-muted-foreground">
          {t("admin.banks.fieldTable")}
          <Input
            value={table}
            onChange={(e) => setTableName(e.target.value)}
            className="mt-1 h-8 font-mono text-xs"
            dir="ltr"
          />
        </label>
        <label className="text-2xs text-muted-foreground">
          {t("admin.banks.fieldBinding")}
          <select
            value={binding}
            onChange={(e) => setBinding(e.target.value)}
            className="mt-1 h-8 w-full rounded-md border border-border bg-background px-2 text-sm"
            dir="ltr"
          >
            {bindings.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </label>
        {semesters.length > 0 ? (
          <label className="text-2xs text-muted-foreground">
            {t("admin.banks.fieldSemester")}
            <select
              value={semesterId}
              onChange={(e) => setSemesterId(e.target.value)}
              className="mt-1 h-8 w-full rounded-md border border-border bg-background px-2 text-sm"
            >
              <option value="">{t("admin.banks.semesterWholeBatch")}</option>
              {semesters.map((semester) => (
                <option key={semester.id} value={semester.id}>{semester.label} ({semester.slug})</option>
              ))}
            </select>
          </label>
        ) : null}
        <label className="text-2xs text-muted-foreground sm:col-span-2">
          {t("admin.banks.fieldPaidPack")}
          <Input value={paidPackId} onChange={(e) => setPaidPackId(e.target.value)} className="mt-1 h-8 font-mono text-xs" dir="ltr" placeholder="qbank/cardio" />
        </label>
      </div>
      {semesters.length > 0 ? <p className="mt-2 text-2xs text-muted-foreground">{t("admin.banks.semesterHint")}</p> : null}
      <p className="mt-2 text-2xs text-muted-foreground">{t("admin.banks.paidPackHint")}</p>
      <p className="mt-2 text-2xs text-muted-foreground">{t("admin.banks.bindingHint")}</p>
      <div className="mt-3 flex gap-2">
        <Button
          size="sm"
          className="h-7 text-xs"
          disabled={creating || name.trim().length < 2 || slug.length < 2}
          onClick={async () => {
            const ok = await onCreate({ name: name.trim(), slug, tableName: table, dbBinding: binding, paidPackId: paidPackId.trim() || null, semesterId: semesterId || null });
            if (ok) {
              setOpen(false);
              setName("");
              setSlug("");
              setTableName("");
              setPaidPackId("");
              setSemesterId("");
            }
          }}
        >
          {creating ? <Loader2 className="size-3.5 animate-spin" /> : t("admin.banks.create")}
        </Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setOpen(false)} disabled={creating}>
          {t("admin.banks.cancel")}
        </Button>
      </div>
    </Card>
  );
}

/** The bank's semester, edited in place: whole batch, or one semester of
 *  its batch — the same narrowing content and announcements already have. */
function SemesterEditor({
  bank,
  busy,
  semesters,
  onSave,
}: {
  bank: QuestionBankSummary;
  busy: boolean;
  semesters: ReturnType<typeof semesterOptions>;
  onSave: (semesterId: string | null) => Promise<void>;
}) {
  const { t } = useI18n();
  const [value, setValue] = React.useState(bank.semesterId ?? "");
  React.useEffect(() => setValue(bank.semesterId ?? ""), [bank.semesterId]);
  if (semesters.length === 0 && !bank.semesterId) return null;
  const changed = value !== (bank.semesterId ?? "");
  return (
    <span className="flex w-full items-center gap-1.5">
      <label className="sr-only" htmlFor={`bank-semester-${bank.id}`}>{t("admin.banks.fieldSemester")}</label>
      <select
        id={`bank-semester-${bank.id}`}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="h-7 max-w-56 rounded-md border border-border bg-background px-2 text-xs"
      >
        <option value="">{t("admin.banks.semesterWholeBatch")}</option>
        {semesters.map((semester) => (
          <option key={semester.id} value={semester.id}>{semester.label} ({semester.slug})</option>
        ))}
        {bank.semesterId && !semesters.some((semester) => semester.id === bank.semesterId) ? (
          <option value={bank.semesterId}>{bank.semesterId}</option>
        ) : null}
      </select>
      <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy || !changed} onClick={() => void onSave(value || null)}>
        {t("admin.banks.saveSemester")}
      </Button>
    </span>
  );
}

/** The bank's paid flag, edited in place: a pack id gates the bank behind
 *  that pack's entitlement; clearing it reopens the bank to its cohort. */
function PaidPackEditor({
  bank,
  busy,
  onSave,
}: {
  bank: QuestionBankSummary;
  busy: boolean;
  onSave: (paidPackId: string | null) => Promise<void>;
}) {
  const { t } = useI18n();
  const [value, setValue] = React.useState(bank.paidPackId ?? "");
  React.useEffect(() => setValue(bank.paidPackId ?? ""), [bank.paidPackId]);
  const changed = value.trim() !== (bank.paidPackId ?? "");
  return (
    <span className="flex w-full items-center gap-1.5">
      <label className="sr-only" htmlFor={`paid-pack-${bank.id}`}>{t("admin.banks.fieldPaidPack")}</label>
      <Input
        id={`paid-pack-${bank.id}`}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="h-7 max-w-56 font-mono text-xs"
        dir="ltr"
        placeholder="qbank/cardio"
      />
      <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy || !changed} onClick={() => void onSave(value.trim() || null)}>
        {t("admin.banks.savePaidPack")}
      </Button>
    </span>
  );
}
