"use client";

/**
 * Question-bank analysis — the admin screen.
 *
 * Pick a bank, see what the run will cost, confirm, then work through the flags.
 * The screen never shows a model-authored sentence: every reason comes from the
 * server already composed in code, and the probability and threshold travel with
 * it so an admin can disagree with the cut-off instead of having to trust it.
 *
 * Two behaviours make it usable on an iPad:
 *   - the run advances one batch per call, so closing the tab pauses nothing and
 *     loses nothing: reopening the run continues where the server got to;
 *   - a status (agreed / ignored) is a single tap on the row and is stored
 *     server-side immediately, so the list can be worked through in sittings.
 *
 * The confirm card sits above the list rather than replacing it: an admin who is
 * about to spend money should still see which banks exist and what each costs.
 */

import * as React from "react";
import { AlertTriangle, Check, Loader2, Play, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { adminApi, type QbankAnalysisBank, type QbankAnalysisFlag, type QbankAnalysisRun } from "@/components/osler/admin/admin-api";
import { useI18n } from "@/components/osler/i18n-provider";
import type { StringKey } from "@/lib/osler/i18n";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";

const CLASS_ORDER = ["answer_key", "lecture_misfit", "near_duplicate", "item_defect", "no_explanation", "duplicate_option"];

const classLabel = (code: string) => `admin.analysis.class.${code}` as StringKey;

/** Counts stay in Latin digits in both locales: these are quantities next to
 *  Latin ids, and Arabic-Indic digits inside an LTR run read as a different
 *  number to anyone scanning the list. */
const count = (n: number) => n.toLocaleString("en-US");

const money = (usd: number | null | undefined) =>
  usd == null ? "—" : usd > 0 && usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`;

/** A Latin run inside an Arabic sentence: its own direction, isolated from the
 *  surrounding RTL paragraph so ids and English reasons keep their order. */
function Ltr({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span dir="ltr" className={cn("inline-block", className)} style={{ unicodeBidi: "isolate" }}>
      {children}
    </span>
  );
}

export function QbankAnalysisPanel() {
  const { t } = useI18n();
  const [banks, setBanks] = React.useState<QbankAnalysisBank[] | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState<QbankAnalysisBank | null>(null);
  const [run, setRun] = React.useState<QbankAnalysisRun | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [stepError, setStepError] = React.useState<string | null>(null);
  const [flags, setFlags] = React.useState<QbankAnalysisFlag[]>([]);
  const [cursor, setCursor] = React.useState<string | null>(null);
  const [classFilter, setClassFilter] = React.useState<string>("");
  const [statusFilter, setStatusFilter] = React.useState<string>("open");
  const stepping = React.useRef(false);

  const loadBanks = React.useCallback(async () => {
    setLoadError(null);
    try {
      const res = await adminApi.qbankAnalysisBanks();
      setBanks(res.banks ?? []);
    } catch (err) {
      setBanks([]);
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  React.useEffect(() => {
    void loadBanks();
  }, [loadBanks]);

  const loadFlags = React.useCallback(
    async (runId: string, opts: { reset?: boolean } = {}) => {
      const next = await adminApi.qbankAnalysisFlags(runId, {
        class: classFilter || undefined,
        status: statusFilter || undefined,
        cursor: opts.reset ? undefined : cursor ?? undefined,
        limit: 50,
      });
      setFlags((prev) => (opts.reset ? next.flags : [...prev, ...next.flags]));
      setCursor(next.nextCursor);
    },
    [classFilter, statusFilter, cursor],
  );

  React.useEffect(() => {
    if (!run) return;
    void loadFlags(run.id, { reset: true });
    // Filters are the trigger; the run id alone must not refetch the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run?.id, classFilter, statusFilter]);

  /** One batch. The server decides how many items and refuses when the minute's
   *  token budget is spent, so the client never hammers the upstream. */
  const step = React.useCallback(async (runId: string) => {
    if (stepping.current) return;
    stepping.current = true;
    setStepError(null);
    try {
      const res = await adminApi.qbankAnalysisStep(runId);
      if (res.run) setRun(res.run);
      if (res.remaining === 0) haptic("success");
    } catch (err) {
      setStepError(err instanceof Error ? err.message : String(err));
      // A refused step (pacing budget spent, or another tab holds the
      // claim) must not spin the drive loop: it would hammer the run row
      // until the other step lands. Wait, then let the loop re-read.
      const retry = (err as { retryAfterSec?: number })?.retryAfterSec;
      const status = (err as { status?: number })?.status;
      const waitSec = retry ?? (status === 409 || status === 429 ? 5 : 0);
      if (waitSec) await new Promise((r) => setTimeout(r, waitSec * 1000));
    } finally {
      stepping.current = false;
    }
  }, []);

  // Drive the run while it is running and the tab is open. Closing the tab is
  // safe: the server keeps what it has already checked.
  React.useEffect(() => {
    if (!run || run.status !== "running" || run.itemDone >= run.itemTotal) return;
    let cancelled = false;
    const loop = async () => {
      while (!cancelled) {
        await step(run.id);
        const current = await adminApi.qbankAnalysisRun(run.id).catch(() => null);
        if (!current) return;
        setRun(current.run);
        if (current.run.status !== "running" || current.run.itemDone >= current.run.itemTotal) break;
      }
    };
    void loop();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run?.id, run?.status]);

  const start = async (bank: QbankAnalysisBank) => {
    setBusy(true);
    try {
      const res = await adminApi.qbankAnalysisStart(bank.id, true);
      if (res.run) {
        setRun(res.run);
        setPending(null);
        haptic("success");
      }
    } catch (err) {
      setStepError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const setFlagStatus = async (flag: QbankAnalysisFlag, status: "open" | "agreed" | "ignored") => {
    if (!run) return;
    const next = flag.status === status ? "open" : status;
    setFlags((prev) => prev.map((f) => (f.question_id === flag.question_id && f.code === flag.code ? { ...f, status: next } : f)));
    try {
      await adminApi.qbankAnalysisSetFlag(run.id, flag.question_id, flag.code, next);
      haptic("light");
    } catch {
      setFlags((prev) => prev.map((f) => (f.question_id === flag.question_id && f.code === flag.code ? { ...f, status: flag.status } : f)));
    }
  };

  const statusLabel = (s: string) =>
    s === "running" ? t("admin.analysis.running") : s === "paused" ? t("admin.analysis.paused") : s === "done" ? t("admin.analysis.done") : t("admin.analysis.failed");

  return (
    <div className="space-y-4">
      {pending && (
        <Card className="border-primary/40 p-5">
          <h3 className="text-base font-semibold">{t("admin.analysis.cost", { count: count(pending.estimate.itemTotal) })}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            <Ltr>{count(pending.estimate.estTokens)}</Ltr> {t("admin.analysis.tokens")} · <Ltr>{money(pending.estimate.estUsd)}</Ltr> {t("admin.analysis.rate")}
          </p>
          <p className="mt-3 text-xs text-muted-foreground">{t("admin.analysis.pacing")}</p>
          <div className="mt-4 flex gap-2">
            <Button onClick={() => void start(pending)} disabled={busy}>
              {busy ? <Loader2 className="me-2 h-4 w-4 animate-spin" /> : <Play className="me-2 h-4 w-4" />}
              {t("admin.analysis.confirm")}
            </Button>
            <Button variant="ghost" onClick={() => setPending(null)} disabled={busy}>
              {t("admin.analysis.cancel")}
            </Button>
          </div>
        </Card>
      )}

      <Card className="p-5">
        <h3 className="text-base font-semibold">{t("admin.analysis.title")}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t("admin.analysis.blurb")}</p>

        {loadError && (
          <p className="mt-3 flex items-center gap-2 text-sm text-destructive">
            <AlertTriangle className="h-4 w-4" /> {loadError}
            <Button size="sm" variant="ghost" onClick={() => void loadBanks()}>
              <RefreshCw className="me-1 h-3 w-3" /> {t("admin.analysis.loadMore")}
            </Button>
          </p>
        )}

        {banks && banks.length === 0 && !loadError && <p className="mt-3 text-sm text-muted-foreground">{t("admin.analysis.noBanks")}</p>}

        {banks && banks.length > 0 && (
          <ul className="mt-4 divide-y">
            {banks.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div>
                  <p className="font-medium">{b.name}</p>
                  <p className="text-xs text-muted-foreground">
                    <Ltr>{count(b.questions)}</Ltr> {t("admin.analysis.questions")} · <Ltr>{money(b.estimate.estUsd)}</Ltr> {t("admin.analysis.rate")}
                  </p>
                </div>
                <Button size="sm" onClick={() => setPending(b)} disabled={!b.questions}>
                  {t("admin.analysis.analyse")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {run && (
        <Card className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-medium">{run.bankName}</p>
              <p className="text-xs text-muted-foreground">
                {statusLabel(run.status)} ·{" "}
                {t("admin.analysis.progress", {
                  done: count(run.itemDone),
                  total: count(run.itemTotal),
                  tokens: count(run.tokensUsed),
                })}
              </p>
            </div>
            <div className="flex gap-2">
              {run.status === "running" && (
                <Button size="sm" variant="ghost" onClick={() => void adminApi.qbankAnalysisPause(run.id, "pause").then((r) => setRun(r.run))}>
                  {t("admin.analysis.pause")}
                </Button>
              )}
              {run.status === "paused" && (
                <Button size="sm" variant="ghost" onClick={() => void adminApi.qbankAnalysisPause(run.id, "resume").then((r) => setRun(r.run))}>
                  {t("admin.analysis.resume")}
                </Button>
              )}
              {run.status === "running" && (
                <Button size="sm" variant="ghost" onClick={() => void step(run.id)}>
                  {t("admin.analysis.step")}
                </Button>
              )}
            </div>
          </div>

          <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all"
              style={{ width: `${Math.min(100, (run.itemDone / Math.max(1, run.itemTotal)) * 100)}%` }}
            />
          </div>
          {run.lastError && <p className="mt-2 text-xs text-destructive">{run.lastError}</p>}
          {stepError && <p className="mt-2 text-xs text-destructive">{stepError}</p>}

          <div className="mt-4 flex flex-wrap gap-2">
            {["", ...CLASS_ORDER].map((code) => (
              <button
                key={code || "all"}
                onClick={() => setClassFilter(code)}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs",
                  classFilter === code ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground",
                )}
              >
                {code ? t(classLabel(code)) : t("admin.analysis.all")}
              </button>
            ))}
            <span className="mx-1 w-px bg-border" />
            {["open", "agreed", "ignored", ""].map((s) => (
              <button
                key={s || "any"}
                onClick={() => setStatusFilter(s)}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs",
                  statusFilter === s ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground",
                )}
              >
                {s ? t(`admin.analysis.${s}` as StringKey) : t("admin.analysis.all")}
              </button>
            ))}
          </div>

          <p className="mt-3 text-xs text-muted-foreground">{t("admin.analysis.reasonNote")}</p>

          <ul className="mt-3 space-y-2">
            {flags.length === 0 && <li className="py-6 text-center text-sm text-muted-foreground">{t("admin.analysis.noFlags")}</li>}
            {flags.map((f) => (
              <li key={`${f.question_id}-${f.code}`} className="rounded-lg border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-xs bg-muted px-2 py-0.5 text-[11px] uppercase tracking-wide">{t(classLabel(f.code))}</span>
                  <Ltr className="text-[11px] text-muted-foreground">
                    <code>{f.question_id}</code>
                  </Ltr>
                  {f.probability != null && (
                    <Ltr className="text-[11px] text-muted-foreground">{t("admin.analysis.probability", { value: f.probability.toFixed(2) })}</Ltr>
                  )}
                  {f.margin != null && (
                    <Ltr className="text-[11px] text-muted-foreground">{t("admin.analysis.margin", { value: f.margin.toFixed(2) })}</Ltr>
                  )}
                </div>
                <p className="mt-1 text-sm">
                  <Ltr>{f.reason}</Ltr>
                </p>
                <div className="mt-2 flex gap-2">
                  <Button size="sm" variant={f.status === "agreed" ? "default" : "outline"} onClick={() => void setFlagStatus(f, "agreed")}>
                    <Check className="me-1 h-3 w-3" /> {t("admin.analysis.agreed")}
                  </Button>
                  <Button size="sm" variant={f.status === "ignored" ? "default" : "outline"} onClick={() => void setFlagStatus(f, "ignored")}>
                    <X className="me-1 h-3 w-3" /> {t("admin.analysis.ignored")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>

          {cursor && (
            <Button variant="ghost" size="sm" className="mt-3" onClick={() => void loadFlags(run.id)}>
              {t("admin.analysis.loadMore")}
            </Button>
          )}
        </Card>
      )}
    </div>
  );
}
