"use client";

/**
 * D1 banks a student can sit, inside the qbank area.
 *
 * A bank is not a pack: no file, no tree, no local copy, and its questions are
 * graded on the server. So this is its own small surface rather than another
 * row in the pack list - a student should be able to tell "this came from a
 * file on the instance" from "this is a bank the admin opened".
 *
 * What the screen may claim is exactly what the server returned: questions
 * arrive without answers, the verdict arrives after answering, the source
 * bank's pass rate is labelled as the source's, and the running tally is this
 * bank's own. Nothing here computes a rate.
 */

import * as React from "react";
import { Database, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/components/osler/i18n-provider";
import { answerD1Question, listD1Banks, listD1Questions, type D1AnswerResult, type D1Bank, type D1Question } from "@/lib/osler/cloud";
import { haptic } from "@/lib/osler/native";

type BanksState =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; banks: D1Bank[] };

export function D1BanksSection() {
  const { t } = useI18n();
  const [state, setState] = React.useState<BanksState>({ kind: "loading" });
  const [openBank, setOpenBank] = React.useState<D1Bank | null>(null);

  const load = React.useCallback(async () => {
    setState({ kind: "loading" });
    try {
      const res = await listD1Banks();
      setState({ kind: "ready", banks: res.banks ?? [] });
    } catch (err) {
      // A failed load is never "no banks": one means the feature is empty, the
      // other means we could not ask.
      setState({ kind: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  if (state.kind === "loading") {
    return (
      <div className="mb-3 flex items-center gap-2 px-1 text-2xs text-muted-foreground" aria-busy="true">
        <Loader2 className="size-3 animate-spin" /> {t("qbank.banks.loading")}
      </div>
    );
  }

  if (state.kind === "failed") {
    return (
      <Card role="alert" className="mb-3 flex flex-row items-center justify-between gap-2 px-3 py-2">
        <div className="min-w-0">
          <p className="text-xs font-medium">{t("qbank.banks.loadFailed")}</p>
          {/* Never the raw server message: "This route needs a session or a
              guest credential" is seam jargon, untranslated, and tells a
              student nothing they can act on. */}
          <p className="text-2xs text-muted-foreground">{t("qbank.banks.loadFailedBody")}</p>
        </div>
        <Button size="sm" variant="outline" className="h-7 shrink-0 gap-1.5 text-xs" onClick={() => { haptic("light"); void load(); }}>
          <RefreshCw className="size-3" /> {t("qbank.banks.retry")}
        </Button>
      </Card>
    );
  }

  if (state.banks.length === 0) return null;

  return (
    <section className="mb-4" aria-label={t("qbank.banks.title")}>
      <div className="mb-1.5 flex items-center gap-1.5 px-1">
        <Database className="size-3.5 text-primary" />
        <h2 className="text-xs font-semibold">{t("qbank.banks.title")}</h2>
        <span className="rounded border border-primary/40 bg-primary/10 px-1 text-[9px] font-bold uppercase leading-4 text-primary">D1</span>
      </div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {state.banks.map((bank) => (
          <button
            key={bank.id}
            type="button"
            onClick={() => setOpenBank(bank)}
            className="text-start"
            aria-describedby={bank.available ? undefined : `bank-unavailable-${bank.id}`}
          >
            <Card className="gap-1 px-3 py-2 transition-colors hover:border-primary/40">
              <p className="truncate text-xs font-semibold">{bank.name}</p>
              <p id={bank.available ? undefined : `bank-unavailable-${bank.id}`} className="text-2xs text-muted-foreground">
                {bank.available
                  ? t(bank.questions === 1 ? "qbank.banks.questionOne" : "qbank.banks.questionMany", { n: String(bank.questions) })
                  : t("qbank.banks.unavailable")}
              </p>
            </Card>
          </button>
        ))}
      </div>

      <D1BankRunner bank={openBank} onClose={() => setOpenBank(null)} />
    </section>
  );
}

type RunnerState =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "empty" }
  | { kind: "asking"; questions: D1Question[]; index: number; chosen: number[] }
  | { kind: "answered"; questions: D1Question[]; index: number; chosen: number[]; result: D1AnswerResult };

function D1BankRunner({ bank, onClose }: { bank: D1Bank | null; onClose: () => void }) {
  const { t } = useI18n();
  const [state, setState] = React.useState<RunnerState>({ kind: "loading" });
  const [busy, setBusy] = React.useState(false);
  const bankId = bank?.id;

  React.useEffect(() => {
    if (!bankId) return;
    let cancelled = false;
    setState({ kind: "loading" });
    void (async () => {
      try {
        const res = await listD1Questions(bankId, { page: 1, limit: 20 });
        if (cancelled) return;
        setState(res.questions.length === 0 ? { kind: "empty" } : { kind: "asking", questions: res.questions, index: 0, chosen: [] });
      } catch (err) {
        if (!cancelled) setState({ kind: "failed", message: err instanceof Error ? err.message : String(err) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bankId]);

  if (!bank) return null;

  const current = state.kind === "asking" || state.kind === "answered" ? state.questions[state.index] : null;
  const answered = state.kind === "answered" ? state : null;
  const chosen = state.kind === "asking" || state.kind === "answered" ? state.chosen : [];
  const position = state.kind === "asking" || state.kind === "answered" ? { index: state.index, total: state.questions.length } : null;

  const submit = async () => {
    if (state.kind !== "asking") return;
    setBusy(true);
    try {
      const result = await answerD1Question(bank.id, state.questions[state.index].id, state.chosen);
      haptic(result.correct ? "success" : "error");
      setState({ ...state, kind: "answered", result });
    } catch (err) {
      setState({ kind: "failed", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const next = () => {
    if (state.kind !== "answered") return;
    const { questions, index } = state;
    if (index + 1 >= questions.length) {
      onClose();
      return;
    }
    setState({ kind: "asking", questions, index: index + 1, chosen: [] });
  };

  return (
    <Dialog open={bank != null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            {bank.name}
            <span className="rounded border border-primary/40 bg-primary/10 px-1 text-[9px] font-bold uppercase leading-4 text-primary">D1</span>
          </DialogTitle>
        </DialogHeader>

        {state.kind === "loading" && (
          <div className="grid place-items-center py-10" aria-busy="true">
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          </div>
        )}

        {state.kind === "failed" && (
          <div role="alert" className="py-6 text-center">
            <p className="text-sm font-medium">{t("qbank.banks.runnerFailed")}</p>
            <p className="mt-1 text-xs text-muted-foreground">{t("qbank.banks.loadFailedBody")}</p>
          </div>
        )}

        {state.kind === "empty" && <p className="py-8 text-center text-sm text-muted-foreground">{t("qbank.banks.empty")}</p>}

        {current && position && (
          <div className="space-y-3">
            <p className="text-2xs text-muted-foreground">
              {t("qbank.banks.position", { i: String(position.index + 1), n: String(position.total) })}
            </p>
            <p className="text-sm" dir="auto" style={{ unicodeBidi: "isolate" }}>
              {current.stem}
            </p>
            <ul className="space-y-1.5">
              {current.options.map((opt, i) => {
                const chosenHere = chosen.includes(i);
                const isRight = answered ? answered.result.correctAnswers.includes(i) : false;
                const isWrongPick = answered ? chosenHere && !isRight : false;
                return (
                  <li key={i}>
                    <button
                      type="button"
                      disabled={answered != null}
                      onClick={() => setState((s) => (s.kind === "asking" ? { ...s, chosen: [i] } : s))}
                      className={`flex w-full items-start gap-2 rounded-md border px-2.5 py-2 text-start text-xs transition-colors ${
                        isRight
                          ? "border-emerald-500/60 bg-emerald-500/10"
                          : isWrongPick
                            ? "border-destructive/60 bg-destructive/10"
                            : chosenHere
                              ? "border-primary bg-primary/10"
                              : "border-border hover:bg-muted/40"
                      }`}
                    >
                      <span className="grid size-5 shrink-0 place-items-center rounded border border-border text-[10px]">{String.fromCharCode(65 + i)}</span>
                      <span dir="auto" style={{ unicodeBidi: "isolate" }}>{opt}</span>
                    </button>
                  </li>
                );
              })}
            </ul>

            {answered && (
              <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5">
                <p className={`text-xs font-semibold ${answered.result.correct ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}`}>
                  {t(answered.result.correct ? "qbank.banks.correct" : "qbank.banks.incorrect")}
                </p>
                {answered.result.explanation && (
                  <p className="text-xs text-muted-foreground" dir="auto" style={{ unicodeBidi: "isolate" }}>
                    {answered.result.explanation}
                  </p>
                )}
                {answered.result.source && (
                  <p className="text-2xs text-muted-foreground">
                    {t("qbank.banks.sourceRate", { n: String(answered.result.source.passRate) })}
                    {answered.result.source.sample != null ? ` · ${t("qbank.banks.sourceSample", { n: String(answered.result.source.sample) })}` : ""}
                  </p>
                )}
                <p className="text-2xs text-muted-foreground">
                  {t("qbank.banks.yourRate", {
                    correct: String(answered.result.bankStats.correct),
                    answered: String(answered.result.bankStats.answered),
                  })}
                </p>
              </div>
            )}

            <div className="flex items-center gap-2">
              {answered ? (
                <Button size="sm" className="h-7 text-xs" onClick={next}>
                  {t(answered.index + 1 >= answered.questions.length ? "qbank.banks.finish" : "qbank.banks.next")}
                </Button>
              ) : (
                <Button size="sm" className="h-7 text-xs" onClick={() => void submit()} disabled={busy || chosen.length === 0}>
                  {busy ? <Loader2 className="size-3.5 animate-spin" /> : t("qbank.banks.submit")}
                </Button>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
