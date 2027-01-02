"use client";

/**
 * A bank's questions: the list, and the editor.
 *
 * The editor saves through the API, which applies the same validation the
 * backfill uses - so a question that cannot be imported cannot be typed in
 * either, and the refusal names the reason instead of a generic failure.
 *
 * Nothing is saved until Save: there is no autosave here, because a half-filled
 * question is not a draft worth keeping and a silent save of an invalid row
 * would have to fail somewhere the admin is not looking.
 *
 * The source fields on an imported question are shown, never edited: the pass
 * rate and difficulty belong to the bank they came from.
 */

import * as React from "react";
import { Loader2, Plus, Save, Search, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  adminApi,
  type BankQuestion,
  type BankQuestionInput,
  type QuestionBankSummary,
} from "@/components/osler/admin/admin-api";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";

const PAGE = 20;

type LoadState =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; questions: BankQuestion[]; total: number; page: number };

export function QuestionBankQuestionsDialog({
  bank,
  open,
  onOpenChange,
}: {
  bank: QuestionBankSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [state, setState] = React.useState<LoadState>({ kind: "loading" });
  const [query, setQuery] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [editing, setEditing] = React.useState<BankQuestion | "new" | null>(null);

  const load = React.useCallback(
    async (nextPage = page, nextQuery = query) => {
      if (!bank) return;
      setState({ kind: "loading" });
      try {
        const res = await adminApi.questionBankQuestions(bank.id, { page: nextPage, limit: PAGE, q: nextQuery });
        setState({ kind: "ready", questions: res.questions ?? [], total: res.total ?? 0, page: res.page ?? nextPage });
      } catch (err) {
        setState({ kind: "failed", message: err instanceof Error ? err.message : String(err) });
      }
    },
    [bank, page, query],
  );

  React.useEffect(() => {
    if (!open || !bank) return;
    setEditing(null);
    void load(1, query);
  }, [open, bank?.id]);

  if (!bank) return null;

  const total = state.kind === "ready" ? state.total : 0;
  const pages = Math.max(1, Math.ceil(total / PAGE));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] sm:max-w-4xl overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.banks.questions.title", { name: bank.name })}</DialogTitle>
          <DialogDescription>{t("admin.banks.questions.subtitle")}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <Search className="pointer-events-none absolute inset-y-0 start-2 my-auto size-3.5 text-muted-foreground" />
            <Input aria-label={t("admin.banks.questions.search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  setPage(1);
                  void load(1, query);
                }
              }}
              placeholder={t("admin.banks.questions.search")}
              className="h-8 ps-7 text-xs"
            />
          </div>
          <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => { setPage(1); void load(1, query); }}>
            {t("admin.banks.questions.searchAction")}
          </Button>
          <Button size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setEditing("new")}>
            <Plus className="size-3.5" /> {t("admin.banks.questions.new")}
          </Button>
        </div>

        {editing && (
          <QuestionEditor
            bankId={bank.id}
            question={editing === "new" ? null : editing}
            onCancel={() => setEditing(null)}
            onSaved={async () => {
              setEditing(null);
              await load();
            }}
          />
        )}

        {state.kind === "loading" && (
          <div className="grid place-items-center py-10" aria-busy="true">
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          </div>
        )}

        {state.kind === "failed" && (
          <div role="alert" className="py-8 text-center">
            <p className="text-sm font-semibold">{t("admin.banks.questions.loadFailedTitle")}</p>
            <p className="mt-1 break-words text-xs text-muted-foreground">{state.message}</p>
            <Button size="sm" variant="outline" className="mt-3 h-7 text-xs" onClick={() => void load()}>
              {t("admin.banks.retry")}
            </Button>
          </div>
        )}

        {state.kind === "ready" && state.questions.length === 0 && (
          <Card className="px-3 py-8 text-center">
            <p className="text-sm font-medium">{query ? t("admin.banks.questions.noMatches") : t("admin.banks.questions.empty")}</p>
            <p className="mt-1 text-xs text-muted-foreground">{t("admin.banks.questions.emptyBody")}</p>
          </Card>
        )}

        {state.kind === "ready" && state.questions.length > 0 && (
          <ul className="max-h-72 space-y-1.5 overflow-y-auto">
            {state.questions.map((q) => (
              <li key={q.id}>
                <Card className="flex flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
                  <div className="min-w-0 flex-1 basis-64">
                    <p className="truncate text-xs" dir="auto" style={{ unicodeBidi: "isolate" }}>
                      {q.stem}
                    </p>
                    <p className="truncate text-2xs text-muted-foreground">
                      {q.sourceBank ? (
                        <span>
                          {t("admin.banks.questions.fromSource", { bank: q.sourceBank })}
                          {q.sourcePassRate != null ? ` · ${t("admin.banks.questions.sourcePassRate", { n: String(q.sourcePassRate) })}` : ""}
                        </span>
                      ) : (
                        t("admin.banks.questions.authoredHere")
                      )}
                    </p>
                  </div>
                  <span className="rounded-xs border border-border px-1.5 py-px text-2xs uppercase tracking-wide text-muted-foreground">
                    {t(q.status === "published" ? "admin.banks.questions.published" : "admin.banks.questions.draft")}
                  </span>
                  <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setEditing(q)}>
                    {t("admin.banks.questions.edit")}
                  </Button>
                </Card>
              </li>
            ))}
          </ul>
        )}

        {state.kind === "ready" && pages > 1 && (
          <div className="flex items-center justify-between text-2xs text-muted-foreground">
            <span>{t("admin.banks.questions.pageOf", { page: String(state.page), pages: String(pages), total: String(total) })}</span>
            <div className="flex gap-1.5">
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                disabled={state.page <= 1}
                onClick={() => { const p = state.page - 1; setPage(p); void load(p, query); }}
              >
                {t("admin.banks.questions.prev")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                disabled={state.page >= pages}
                onClick={() => { const p = state.page + 1; setPage(p); void load(p, query); }}
              >
                {t("admin.banks.questions.next")}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function QuestionEditor({
  bankId,
  question,
  onCancel,
  onSaved,
}: {
  bankId: string;
  question: BankQuestion | null;
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [stem, setStem] = React.useState(question?.stem ?? "");
  const [options, setOptions] = React.useState<string[]>(question?.options?.length ? question.options : ["", ""]);
  const [correct, setCorrect] = React.useState<number[]>(question?.correct ?? []);
  const [explanation, setExplanation] = React.useState(question?.explanation ?? "");
  const [tags, setTags] = React.useState((question?.tags ?? []).join(", "));
  const [difficulty, setDifficulty] = React.useState(question?.difficulty ?? "");
  const [chapter, setChapter] = React.useState(question?.chapter ?? "");
  const [status, setStatus] = React.useState(question?.status ?? "draft");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const toggleCorrect = (index: number) => {
    setCorrect((prev) => (prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index].sort((a, b) => a - b)));
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    const body: BankQuestionInput = {
      stem: stem.trim(),
      options: options.map((o) => o.trim()),
      correct,
      explanation: explanation.trim() || null,
      tags: tags.split(",").map((s) => s.trim()).filter(Boolean),
      difficulty: difficulty.trim() || null,
      chapter: chapter.trim() || null,
      status,
    };
    try {
      if (question) await adminApi.questionBankUpdateQuestion(bankId, question.id, body);
      else await adminApi.questionBankCreateQuestion(bankId, body);
      haptic("success");
      toast({ title: t(question ? "admin.banks.questions.updated" : "admin.banks.questions.created") });
      await onSaved();
    } catch (err) {
      haptic("error");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="gap-2 border-primary/30 px-3 py-3">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold">{t(question ? "admin.banks.questions.editTitle" : "admin.banks.questions.newTitle")}</p>
        <button type="button" onClick={onCancel} aria-label={t("admin.banks.questions.cancel")} className="text-muted-foreground">
          <X className="size-3.5" />
        </button>
      </div>

      <label className="block text-2xs text-muted-foreground">
        {t("admin.banks.questions.stem")}
        <textarea
          value={stem}
          onChange={(e) => setStem(e.target.value)}
          rows={3}
          className="mt-1 w-full rounded-md border border-border bg-background p-2 text-xs"
        />
      </label>

      <div className="space-y-1">
        <p className="text-2xs text-muted-foreground">{t("admin.banks.questions.options")}</p>
        {options.map((opt, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => toggleCorrect(i)}
              aria-pressed={correct.includes(i)}
              aria-label={t("admin.banks.questions.markCorrect", { n: String(i + 1) })}
              className={`grid size-7 shrink-0 place-items-center rounded-md border text-2xs font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 ${
                correct.includes(i) ? "border-success/50 bg-success-soft text-success" : "border-border text-muted-foreground hover:text-foreground"
              }`}
            >
              {String.fromCharCode(65 + i)}
            </button>
            <Input aria-label={`${t("admin.banks.questions.options")} ${String.fromCharCode(65 + i)}`} value={opt} onChange={(e) => setOptions((prev) => prev.map((o, j) => (j === i ? e.target.value : o)))} className="h-7 text-xs" />
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-1.5"
              aria-label={t("admin.banks.questions.removeOption")}
              onClick={() => {
                setOptions((prev) => prev.filter((_, j) => j !== i));
                setCorrect((prev) => prev.filter((c) => c !== i).map((c) => (c > i ? c - 1 : c)));
              }}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        ))}
        <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" onClick={() => setOptions((prev) => [...prev, ""])}>
          <Plus className="size-3" /> {t("admin.banks.questions.addOption")}
        </Button>
      </div>

      <label className="block text-2xs text-muted-foreground">
        {t("admin.banks.questions.explanation")}
        <textarea
          value={explanation}
          onChange={(e) => setExplanation(e.target.value)}
          rows={2}
          className="mt-1 w-full rounded-md border border-border bg-background p-2 text-xs"
        />
      </label>

      <div className="grid gap-2 sm:grid-cols-3">
        <label className="text-2xs text-muted-foreground">
          {t("admin.banks.questions.tags")}
          <Input value={tags} onChange={(e) => setTags(e.target.value)} className="mt-1 h-7 text-xs" />
        </label>
        <label className="text-2xs text-muted-foreground">
          {t("admin.banks.questions.difficulty")}
          <Input value={difficulty} onChange={(e) => setDifficulty(e.target.value)} className="mt-1 h-7 text-xs" />
        </label>
        <label className="text-2xs text-muted-foreground">
          {t("admin.banks.questions.chapter")}
          <Input value={chapter} onChange={(e) => setChapter(e.target.value)} className="mt-1 h-7 text-xs" />
        </label>
      </div>

      <label className="block text-2xs text-muted-foreground">
        {t("admin.banks.questions.status")}
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="mt-1 h-7 w-full rounded-md border border-border bg-background px-2 text-xs"
        >
          <option value="draft">{t("admin.banks.questions.draft")}</option>
          <option value="published">{t("admin.banks.questions.published")}</option>
        </select>
      </label>

      {question?.sourceBank && (
        <p className="rounded-xs border border-border bg-muted/40 p-2 text-2xs text-muted-foreground">
          {t("admin.banks.questions.sourceReadOnly", { bank: question.sourceBank })}
        </p>
      )}

      {error && (
        <p role="alert" className="rounded-xs border border-destructive/40 bg-destructive/10 p-2 text-2xs text-destructive">
          {error}
        </p>
      )}

      <div className="flex gap-2">
        <Button size="sm" className="h-7 gap-1.5 text-xs" onClick={() => void save()} disabled={busy}>
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
          {t("admin.banks.questions.save")}
        </Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onCancel} disabled={busy}>
          {t("admin.banks.questions.cancel")}
        </Button>
      </div>
    </Card>
  );
}
