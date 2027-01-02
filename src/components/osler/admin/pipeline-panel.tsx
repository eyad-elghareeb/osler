"use client";

import * as React from "react";
import { AlertTriangle, CheckCircle2, CloudUpload, Loader2, RotateCcw, ScanSearch } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/osler/i18n-provider";
import { dateLocale } from "@/lib/osler/i18n";
import { EmptyState, LoadingState, SectionHeading } from "@/components/osler/ui-primitives";
import { useToast } from "@/hooks/use-toast";
import {
  adminApi,
  errText,
  type AdminDryRun,
  type AdminDryRunItem,
  type AdminPublishBatch,
  type AdminPublishBatchResult,
  type AdminUndoResult,
} from "@/components/osler/admin/admin-api";

/**
 * The content pipeline: look before publishing, then publish, then be able to
 * take it back.
 *
 * The dry run is the whole point. It reports what a publish would change, what
 * it would refuse and why, and how many files it would move — so a tree of
 * forty files is checked before one of them reaches a student. Everything the
 * worker sends back is a code, never a sentence, because this screen is
 * translated and English prose from the server would appear verbatim inside an
 * Arabic panel.
 *
 * Undo is deliberately not a "revert everything" button: files that someone
 * else has published over since are reported as conflicts and left alone.
 */

const KIND_TONE: Record<NonNullable<AdminDryRunItem["kind"]>, string> = {
  new: "bg-success-soft text-success border-success/30",
  changed: "bg-warning-soft text-warning border-warning/30",
  unchanged: "bg-muted text-muted-foreground border-border",
};

function formatDate(ts: number, lang: Parameters<typeof dateLocale>[0]): string {
  return new Date(ts).toLocaleString(dateLocale(lang), { dateStyle: "medium", timeStyle: "short" });
}

/** R2 keys are Latin script: isolate them so an Arabic page keeps their order. */
function KeyText({ value }: { value: string }) {
  return (
    <span className="font-mono text-xs break-all" dir="ltr" style={{ unicodeBidi: "isolate" }}>
      {value}
    </span>
  );
}

export function PipelinePanel() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const [report, setReport] = React.useState<AdminDryRun | null>(null);
  const [batches, setBatches] = React.useState<AdminPublishBatch[]>([]);
  const [loading, setLoading] = React.useState(true);
  // A failed load is not an empty history. Without this the panel told an admin
  // "No batches yet" when the request had actually failed, which reads as "you
  // have never published anything" — a different and wrong claim.
  const [batchesFailed, setBatchesFailed] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [undoResult, setUndoResult] = React.useState<AdminUndoResult | null>(null);
  // The whole result, not two counts: a publish that failed or skipped
  // files used to read as a clean success with some files "left to send",
  // and clearing the report threw away the only list of which ones.
  const [publishResult, setPublishResult] = React.useState<AdminPublishBatchResult | null>(null);

  const loadBatches = React.useCallback(async () => {
    try {
      const result = await adminApi.listBatches();
      setBatches(result.batches ?? []);
      setBatchesFailed(false);
    } catch (e) {
      setBatchesFailed(true);
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadBatches();
  }, [loadBatches]);

  const runDryRun = React.useCallback(async () => {
    setBusy("dry-run");
    setError(null);
    setPublishResult(null);
    setUndoResult(null);
    try {
      const result = await adminApi.pipelineDryRun();
      setReport(result);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }, []);

  const publish = React.useCallback(async () => {
    if (!report) return;
    const keys = report.items.filter((i) => i.block === null && i.kind !== "unchanged").map((i) => i.key);
    if (!keys.length) return;
    setBusy("publish");
    try {
      const result = await adminApi.publishBatch(keys);
      setPublishResult(result);
      const troubled = result.failed > 0 || result.remaining > 0 || result.manifestStale === true;
      toast({
        title: troubled
          ? t("admin.pipeline.publishPartial", { n: result.published.length })
          : t("admin.pipeline.published", { n: result.published.length }),
        variant: troubled ? "destructive" : undefined,
      });
      setReport(null);
      await loadBatches();
    } catch (e) {
      // Same as the undo path: keep the reason after the toast is gone.
      console.error("pipeline publish failed", e);
      toast({ title: errText(e), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }, [report, loadBatches, t, toast]);

  const undo = React.useCallback(async (batchId: string) => {
    setBusy(batchId);
    try {
      const result = await adminApi.undoBatch(batchId);
      setUndoResult(result);
      await loadBatches();
    } catch (e) {
      // The toast carries the worker's reason while it is on screen; the
      // console line keeps it afterwards and feeds the js_error series.
      console.error("pipeline undo failed", e);
      toast({ title: errText(e), variant: "destructive" });
    } finally {
      setBusy(null);
    }
  }, [loadBatches, toast]);

  if (loading) return <LoadingState label={t("admin.pipeline.loading")} />;

  const publishableKeys = report ? report.items.filter((i) => i.block === null && i.kind !== "unchanged") : [];

  return (
    <div className="space-y-5">
      {error ? (
        <div role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-3.5 text-sm text-foreground">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
          <span>{error}</span>
        </div>
      ) : null}

      {/* Dry run */}
      <section className="space-y-3">
        <SectionHeading icon={ScanSearch}>{t("admin.pipeline.dryRunTitle")}</SectionHeading>
        <div className="flex flex-wrap items-center gap-2">
          {/* One primary per state: the dry run leads until a report
              exists, then publishing is the primary and re-checking
              steps back to outline. */}
          <Button onClick={() => void runDryRun()} disabled={busy === "dry-run"} variant={report ? "outline" : "default"} className="min-h-11 gap-2 sm:min-h-9">
            {busy === "dry-run" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <ScanSearch className="h-4 w-4" aria-hidden />}
            {t("admin.pipeline.dryRun")}
          </Button>
          {report ? (
            <Button
              onClick={() => void publish()}
              disabled={busy === "publish" || publishableKeys.length === 0}
              variant="default"
              className="min-h-11 gap-2 sm:min-h-9"
            >
              {busy === "publish" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <CloudUpload className="h-4 w-4" aria-hidden />}
              {t("admin.pipeline.publishCount", { n: publishableKeys.length })}
            </Button>
          ) : null}
        </div>

        {publishResult ? (
          <div className="rounded-xl border border-border bg-card p-3.5 text-sm">
            <p className="font-medium">
              {t("admin.pipeline.publishResult", {
                published: publishResult.published.length,
                failed: publishResult.failed,
                skipped: publishResult.skippedKeys.length,
                remaining: publishResult.remaining,
              })}
            </p>
            {publishResult.failedKeys.length ? (
              <div className="mt-2">
                <p className="text-xs font-medium text-destructive">{t("admin.pipeline.publishFailedKeys")}</p>
                <ul className="mt-1 space-y-0.5">
                  {publishResult.failedKeys.map((key) => (
                    <li key={key} className="text-xs text-destructive">
                      <KeyText value={key.replace(/^content-staging\//, "")} />
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {publishResult.skippedKeys.length ? (
              <div className="mt-2">
                <p className="text-xs font-medium text-muted-foreground">{t("admin.pipeline.publishSkippedKeys")}</p>
                <ul className="mt-1 space-y-0.5">
                  {publishResult.skippedKeys.map((key) => (
                    <li key={key} className="text-xs text-muted-foreground">
                      <KeyText value={key.replace(/^content-staging\//, "")} />
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {publishResult.manifestStale ? (
              <p className="mt-2 flex items-start gap-2 text-xs text-warning">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{t("admin.pipeline.manifestStale")}</span>
              </p>
            ) : null}
            {publishResult.remaining > 0 ? (
              <p className="mt-2 text-xs text-muted-foreground">{t("admin.pipeline.publishRemainingHint")}</p>
            ) : null}
          </div>
        ) : null}

        {report ? (
          <>
            <p className="text-sm font-medium">{t(`admin.pipeline.verdict.${report.verdict}` as "admin.pipeline.verdict.ready")}</p>
            <p className="text-sm text-muted-foreground">
              {t("admin.pipeline.counts", {
                checked: report.checked,
                new: report.counts.new,
                changed: report.counts.changed,
                unchanged: report.counts.unchanged,
                blocked: report.counts.blocked,
              })}
            </p>
            {report.partial ? <p className="text-xs text-warning">{t("admin.pipeline.partial")}</p> : null}
            {report.blocks.length ? (
              <ul className="space-y-1">
                {report.blocks.map((code) => (
                  <li key={code} className="flex items-start gap-2 text-sm text-warning">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span>{t(`admin.pipeline.block.${code}` as "admin.pipeline.block.invalid_key")}</span>
                  </li>
                ))}
              </ul>
            ) : null}

            {report.items.length === 0 ? (
              <EmptyState icon={CheckCircle2} title={t("admin.pipeline.empty")} description={t("admin.pipeline.emptyHint")} />
            ) : (
              <div className="overflow-x-auto osler-scroll-x rounded-xl border border-border bg-card">
                <table className="w-full min-w-[30rem] text-sm">
                  <thead className="bg-muted/40 text-start">
                    <tr className="text-xs uppercase tracking-wider text-muted-foreground">
                      <th scope="col" className="px-3 py-2.5 text-start font-medium">{t("admin.pipeline.col.file")}</th>
                      <th scope="col" className="px-3 py-2.5 text-start font-medium">{t("admin.pipeline.col.category")}</th>
                      <th scope="col" className="px-3 py-2.5 text-start font-medium">{t("admin.pipeline.col.change")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.items.map((item) => (
                      <tr key={item.key} className="border-t border-border align-top">
                        <td className="px-3 py-2.5">
                          <KeyText value={item.key.replace(/^content-staging\//, "")} />
                          {item.errors.length ? (
                            <ul className="mt-1 space-y-0.5">
                              {item.errors.map((message) => (
                                <li key={message} className="text-xs text-destructive" dir="auto">{message}</li>
                              ))}
                            </ul>
                          ) : null}
                        </td>
                        <td className="px-3 py-2.5">
                          <KeyText value={item.category || "—"} />
                        </td>
                        <td className="px-3 py-2.5">
                          {item.block ? (
                            <Badge variant="outline" className="border-destructive/30 text-destructive">
                              {t(`admin.pipeline.block.${item.block}` as "admin.pipeline.block.invalid_key")}
                            </Badge>
                          ) : item.kind ? (
                            <Badge variant="outline" className={KIND_TONE[item.kind]}>
                              {t(`admin.pipeline.kind.${item.kind}` as "admin.pipeline.kind.new")}
                            </Badge>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {report.truncated ? <p className="text-xs text-muted-foreground">{t("admin.pipeline.truncated")}</p> : null}
          </>
        ) : null}
      </section>

      {/* Undo result */}
      {undoResult ? (
        <section className="rounded-xl border border-border bg-card p-3.5 text-sm">
          <p className="font-medium">{t(`admin.pipeline.undoVerdict.${undoResult.verdict}` as "admin.pipeline.undoVerdict.clean")}</p>
          <p className="mt-1 text-muted-foreground">
            {t("admin.pipeline.undoCounts", {
              restored: undoResult.restored.length,
              deleted: undoResult.deleted.length,
              conflicts: undoResult.conflicts.length,
              skipped: undoResult.skipped.length,
            })}
          </p>
          {undoResult.conflicts.length ? (
            <ul className="mt-2 space-y-1">
              {undoResult.conflicts.map((c) => (
                <li key={c.dstKey} className="text-xs text-warning">
                  <KeyText value={c.dstKey} /> —{" "}
                  {c.reason === "missing_now" ? t("admin.pipeline.undoConflictMissing") : t("admin.pipeline.undoConflict")}
                </li>
              ))}
            </ul>
          ) : null}
          {undoResult.skipped.length ? (
            <ul className="mt-2 space-y-1">
              {undoResult.skipped.map((entry) => (
                <li key={entry.dstKey} className="text-xs text-muted-foreground">
                  <KeyText value={entry.dstKey} /> —{" "}
                  {entry.reason === "already_undone"
                    ? t("admin.pipeline.undoSkipped.already_undone")
                    : t("admin.pipeline.undoSkipped.nothing_published")}
                </li>
              ))}
            </ul>
          ) : null}
          {undoResult.manifestStale ? (
            <p className="mt-2 flex items-start gap-2 text-xs text-warning">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>{t("admin.pipeline.manifestStale")}</span>
            </p>
          ) : null}
          {undoResult.remaining > 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {t("admin.pipeline.undoRemaining", { n: undoResult.remaining })}
            </p>
          ) : null}
        </section>
      ) : null}

      {/* Batches */}
      <section className="space-y-3">
        <SectionHeading icon={RotateCcw}>{t("admin.pipeline.batches.title")}</SectionHeading>
        {batches.length === 0 ? (
          batchesFailed ? (
            <EmptyState icon={RotateCcw} title={t("admin.pipeline.batches.loadFailed")} description={t("admin.pipeline.batches.loadFailedHint")} />
          ) : (
            <EmptyState icon={RotateCcw} title={t("admin.pipeline.batches.empty")} description={t("admin.pipeline.batches.emptyHint")} />
          )
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {batches.map((batch) => (
              <li key={batch.id} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3">
                <div className="min-w-0">
                  <p className="text-sm">
                    {t("admin.pipeline.batches.line", { files: batch.files, published: batch.published, failed: batch.failed })}
                  </p>
                  <p className="text-xs text-muted-foreground">{formatDate(batch.created_at, lang)}</p>
                </div>
                {batch.status === "undone" ? (
                  <Badge variant="outline">{t("admin.pipeline.batches.undone")}</Badge>
                ) : (
                  <Button size="sm" variant="outline" onClick={() => void undo(batch.id)} disabled={busy === batch.id} className="h-11 gap-1.5 sm:h-8">
                    {busy === batch.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden />}
                    {t("admin.pipeline.batches.undo")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
