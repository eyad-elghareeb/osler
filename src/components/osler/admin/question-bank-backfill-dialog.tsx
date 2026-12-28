"use client";

/**
 * Backfilling a bank from a source that already exists.
 *
 * The rule the screen is built around: nothing is written until the admin has
 * seen what would be written. So the flow is source -> preview -> confirm, and
 * the confirm sends back the signature the preview was issued with. If the
 * bank changed in between, the server refuses and this screen says so and
 * re-previews, rather than writing a plan nobody looked at.
 *
 * The first source is a file: a resource bundle as it came (the zipped
 * manifest + SQLite database, the bare database, or a questions JSON),
 * parsed here in the browser - see lib/osler/banks/bundle-file.ts. The
 * file's own refusals (rows with no stem, no answer marker) are shown
 * before the preview, and the preview then partitions what mapped into
 * insert / already there / cannot insert, each with its reason. An admin
 * who runs the same import twice should see "412 already there", not a
 * smaller number and no explanation.
 *
 * Apply runs pass after pass under the server's per-pass write budget,
 * showing progress, until the plan is complete or the admin stops it;
 * stopping leaves a fresh preview of exactly the remaining delta.
 */

import * as React from "react";
import { AlertTriangle, CheckCircle2, CopyX, FileUp, Loader2 } from "lucide-react";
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
import { adminApi, type BackfillPreview, type BackfillRequest, type QuestionBankSummary } from "@/components/osler/admin/admin-api";
import { useI18n } from "@/components/osler/i18n-provider";
import { useToast } from "@/hooks/use-toast";
import { haptic } from "@/lib/osler/native";
import { rovingKeyDown } from "@/lib/osler/roving-focus";
import type { ParsedBundleFile } from "@/lib/osler/banks/bundle-file";

type SourceKind = "file" | "pack" | "questions";

export function QuestionBankBackfillDialog({
  bank: initialBank,
  banks,
  open,
  onOpenChange,
  onApplied,
}: {
  bank: QuestionBankSummary | null;
  /** Every bank the admin may target; the dialog can retarget before a preview. */
  banks?: QuestionBankSummary[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApplied: () => void;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [kind, setKind] = React.useState<SourceKind>("file");
  const [targetId, setTargetId] = React.useState<string | null>(null);
  const [packKey, setPackKey] = React.useState("");
  const [questionsJson, setQuestionsJson] = React.useState("");
  const [file, setFile] = React.useState<ParsedBundleFile | null>(null);
  const [reading, setReading] = React.useState(false);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [preview, setPreview] = React.useState<BackfillPreview | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [parseError, setParseError] = React.useState<string | null>(null);
  const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);
  const [report, setReport] = React.useState<{ inserted: number; skipped: number; failed: number; refused: number } | null>(null);
  const cancelRef = React.useRef(false);

  // A new bank means a new plan: never carry a signature across banks.
  React.useEffect(() => {
    setTargetId(initialBank?.id ?? null);
    setPreview(null);
    setError(null);
    setParseError(null);
    setReport(null);
    setProgress(null);
  }, [initialBank?.id]);

  if (!initialBank) return null;
  const bank = banks?.find((b) => b.id === targetId) ?? initialBank;
  const targets = banks && banks.length ? banks : [initialBank];

  const scopeLabel = (b: QuestionBankSummary) =>
    t("admin.banks.backfill.targetScope", {
      cohort: b.cohortId ?? "default",
      semester: b.semesterId
        ? t("admin.banks.backfill.semester", { id: b.semesterId })
        : t("admin.banks.backfill.wholeBatch"),
    });

  const readFiles = async (list: FileList | File[]) => {
    const picked = Array.from(list);
    if (!picked.length) return;
    setReading(true);
    setFileError(null);
    setPreview(null);
    setReport(null);
    try {
      // The parser (and the zip reader) load only when a file is picked.
      const { parseBundleFiles, BundleFileError } = await import("@/lib/osler/banks/bundle-file");
      const inputs = await Promise.all(
        picked.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })),
      );
      try {
        const parsed = await parseBundleFiles(inputs);
        setFile(parsed);
        haptic("success");
      } catch (err) {
        setFile(null);
        const code = err instanceof BundleFileError ? err.code : "corrupt";
        setFileError(t(`admin.banks.backfill.fileError.${code}` as never));
        haptic("error");
      }
    } finally {
      setReading(false);
    }
  };

  const downloadSample = async () => {
    const { SAMPLE_BUNDLE_JSON } = await import("@/lib/osler/banks/bundle-file");
    const url = URL.createObjectURL(new Blob([SAMPLE_BUNDLE_JSON], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "osler-bundle-sample.json";
    a.click();
    URL.revokeObjectURL(url);
  };

  const buildRequest = (): BackfillRequest | null => {
    if (kind === "file") {
      if (!file) return null;
      return {
        source: {
          kind: "questions",
          label: file.label,
          platform: file.platform,
          fileName: file.fileName,
          format: file.format,
          questions: file.questions,
        },
      };
    }
    if (kind === "pack") {
      if (!packKey.trim()) return null;
      return { source: { kind: "pack", key: packKey.trim() } };
    }
    try {
      const parsed = JSON.parse(questionsJson);
      const questions = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.questions) ? parsed.questions : null;
      if (!questions) {
        setParseError(t("admin.banks.backfill.questionsShape"));
        return null;
      }
      setParseError(null);
      return { source: { kind: "questions", label: t("admin.banks.backfill.pdfReviewLabel"), questions } };
    } catch {
      setParseError(t("admin.banks.backfill.questionsInvalid"));
      return null;
    }
  };

  const runPreview = async () => {
    const body = buildRequest();
    if (!body) return;
    setBusy(true);
    setError(null);
    setReport(null);
    try {
      const res = await adminApi.questionBankBackfillPreview(bank.id, body);
      setPreview(res.preview);
      haptic("success");
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    const body = buildRequest();
    if (!body || !preview) return;
    setBusy(true);
    setError(null);
    cancelRef.current = false;
    const total = preview.insert;
    let signature = preview.signature;
    let inserted = 0;
    let lastSkipped = preview.skipped;
    let lastFailed = preview.failed;
    setProgress({ done: 0, total });
    try {
      // Pass after pass under the server's write budget. Each pass
      // re-previews the remaining delta and confirms that signature, so
      // what lands is always a plan that was shown.
      for (;;) {
        const res = await adminApi.questionBankBackfillApply(bank.id, { ...body, signature });
        inserted += res.applied.inserted;
        lastSkipped = res.applied.skipped;
        lastFailed = res.applied.failed;
        setProgress({ done: inserted, total });
        onApplied();
        if (res.applied.complete) break;
        if (cancelRef.current || res.applied.inserted === 0) {
          toast({
            title: t("admin.banks.backfill.appliedPartial", {
              n: String(inserted),
              remaining: String(res.applied.remaining),
            }),
            description: t("admin.banks.backfill.appliedPartialBody"),
          });
          const again = await adminApi.questionBankBackfillPreview(bank.id, body);
          setPreview(again.preview);
          return;
        }
        const again = await adminApi.questionBankBackfillPreview(bank.id, body);
        setPreview(again.preview);
        signature = again.preview.signature;
      }
      haptic("success");
      setReport({
        inserted,
        skipped: lastSkipped,
        failed: lastFailed,
        refused: kind === "file" ? (file?.counts.refused ?? 0) : 0,
      });
      toast({
        title: t("admin.banks.backfill.applied", { n: String(inserted) }),
        description: t("admin.banks.backfill.appliedBody", {
          skipped: String(lastSkipped),
          failed: String(lastFailed),
        }),
      });
      setPreview(null);
    } catch (err) {
      // A plan that changed under us is not an error to swallow: re-preview and
      // show the new numbers, because the old ones no longer describe anything.
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      haptic("error");
      try {
        const again = await adminApi.questionBankBackfillPreview(bank.id, body);
        setPreview(again.preview);
      } catch {
        setPreview(null);
      }
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl max-h-[90vh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.banks.backfill.title", { name: bank.name })}</DialogTitle>
          <DialogDescription>{t("admin.banks.backfill.subtitle")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <label className="block text-2xs text-muted-foreground">
            {t("admin.banks.backfill.targetBank")}
            <select
              value={bank.id}
              disabled={busy}
              onChange={(e) => {
                setTargetId(e.target.value);
                setPreview(null);
                setReport(null);
              }}
              className="mt-1 h-9 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
            >
              {targets.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} — {scopeLabel(b)}
                  {typeof b.questionCount === "number" ? ` (${b.questionCount})` : ""}
                </option>
              ))}
            </select>
            <span className="mt-1 block">{scopeLabel(bank)}</span>
          </label>

          <div role="radiogroup" aria-label={t("admin.banks.backfill.source")} onKeyDown={rovingKeyDown('[role="radio"]')} className="flex flex-wrap gap-2">
            {(["file", "pack", "questions"] as SourceKind[]).map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                tabIndex={kind === k ? 0 : -1}
                onClick={() => {
                  setKind(k);
                  setPreview(null);
                  setReport(null);
                }}
                className={`rounded-md border px-2.5 py-1.5 text-xs ${
                  kind === k ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground"
                }`}
              >
                {t(
                  k === "file"
                    ? "admin.banks.backfill.sourceFile"
                    : k === "pack"
                      ? "admin.banks.backfill.sourcePack"
                      : "admin.banks.backfill.sourceQuestions",
                )}
              </button>
            ))}
          </div>

          {kind === "file" ? (
            <div className="space-y-2">
              <p className="text-2xs text-muted-foreground">{t("admin.banks.backfill.fileHint")}</p>
              <div
                className="flex flex-wrap items-center gap-2 rounded-md border border-dashed border-border p-3"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  void readFiles(e.dataTransfer.files);
                }}
              >
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs">
                  {reading ? <Loader2 className="size-3.5 animate-spin" /> : <FileUp className="size-3.5" />}
                  {reading ? t("admin.banks.backfill.fileReading") : t("admin.banks.backfill.filePick")}
                  <input
                    type="file"
                    multiple
                    accept=".zip,.db,.sqlite,.sqlite3,.json"
                    className="sr-only"
                    onChange={(e) => {
                      if (e.target.files) void readFiles(e.target.files);
                      e.target.value = "";
                    }}
                  />
                </label>
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => void downloadSample()}>
                  {t("admin.banks.backfill.sampleDownload")}
                </Button>
                {file && (
                  <span className="text-2xs text-muted-foreground" dir="auto" style={{ unicodeBidi: "isolate" }}>
                    {file.fileName}
                  </span>
                )}
              </div>
              {fileError && (
                <p role="alert" className="rounded-xs border border-destructive/40 bg-destructive/10 p-2 text-2xs text-destructive">
                  {fileError}
                </p>
              )}
              {file && (
                <Card className="gap-1 px-3 py-2">
                  <p className="text-xs font-semibold">
                    {t("admin.banks.backfill.fileSource", { label: file.source?.displayName || file.label })}
                  </p>
                  <p className="text-2xs text-muted-foreground">
                    {t("admin.banks.backfill.fileSummary", {
                      inFile: String(file.counts.inFile),
                      mapped: String(file.counts.mapped),
                      refused: String(file.counts.refused),
                      answers: String(file.counts.answers),
                    })}
                  </p>
                  {file.counts.media > 0 && (
                    <p className="text-2xs text-warning">
                      {t("admin.banks.backfill.fileMedia", { n: String(file.counts.media) })}
                    </p>
                  )}
                  {file.absent?.passRate && (
                    <p className="text-2xs text-muted-foreground">{t("admin.banks.backfill.fileAbsent")}</p>
                  )}
                  {file.refused.length > 0 && (
                    <div className="max-h-28 overflow-y-auto">
                      <p className="text-2xs font-semibold">{t("admin.banks.backfill.fileRefused")}</p>
                      <ul className="space-y-0.5">
                        {file.refused.slice(0, 20).map((r, i) => (
                          <li key={`r-${i}`} className="text-2xs text-warning">
                            <span className="me-1 font-mono" dir="ltr" style={{ unicodeBidi: "isolate" }}>{r.id}</span>
                            {reasonLabel(t, r.reason)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </Card>
              )}
            </div>
          ) : kind === "pack" ? (
            <label className="block text-2xs text-muted-foreground">
              {t("admin.banks.backfill.packKey")}
              <Input
                value={packKey}
                onChange={(e) => {
                  setPackKey(e.target.value);
                  setPreview(null);
                }}
                placeholder="content/pack/…/draft.json"
                className="mt-1 h-8 font-mono text-xs"
                dir="ltr"
              />
            </label>
          ) : (
            <label className="block text-2xs text-muted-foreground">
              {t("admin.banks.backfill.questionsJson")}
              <textarea
                value={questionsJson}
                onChange={(e) => {
                  setQuestionsJson(e.target.value);
                  setPreview(null);
                }}
                rows={4}
                className="mt-1 w-full rounded-md border border-border bg-background p-2 font-mono text-xs"
                dir="ltr"
              />
            </label>
          )}
          {parseError && <p className="text-2xs text-destructive">{parseError}</p>}

          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => void runPreview()}
              disabled={busy || reading || (kind === "file" && !file)}
            >
              {busy && !progress ? <Loader2 className="size-3.5 animate-spin" /> : t("admin.banks.backfill.preview")}
            </Button>
            {preview && (
              <span className="text-2xs text-muted-foreground">
                {t("admin.banks.backfill.currentCount", { n: String(preview.target.currentCount) })}
              </span>
            )}
          </div>

          {error && (
            <p role="alert" className="rounded-xs border border-destructive/40 bg-destructive/10 p-2 text-2xs text-destructive">
              {error}
            </p>
          )}

          {report && (
            <Card className="gap-1 border-success/40 px-3 py-2" role="status">
              <p className="flex items-center gap-1.5 text-xs font-semibold">
                <CheckCircle2 className="size-3.5 text-success" />
                {t("admin.banks.backfill.reportTitle")}
              </p>
              <p className="text-2xs text-muted-foreground">
                {t("admin.banks.backfill.reportBody", {
                  inserted: String(report.inserted),
                  skipped: String(report.skipped),
                  failed: String(report.failed),
                  refused: String(report.refused),
                })}
              </p>
              <div>
                <Button size="sm" className="h-7 text-xs" onClick={() => onOpenChange(false)}>
                  {t("admin.banks.backfill.done")}
                </Button>
              </div>
            </Card>
          )}

          {preview && (
            <div className="space-y-2">
              <div className="grid grid-cols-3 gap-2">
                <CountCard icon={CheckCircle2} tone="text-success" label={t("admin.banks.backfill.willInsert")} value={preview.insert} />
                <CountCard icon={CopyX} tone="text-muted-foreground" label={t("admin.banks.backfill.alreadyThere")} value={preview.skipped} />
                <CountCard icon={AlertTriangle} tone="text-warning" label={t("admin.banks.backfill.cannotInsert")} value={preview.failed} />
              </div>

              {(Object.keys(preview.skippedByReason).length > 0 || Object.keys(preview.failedByReason).length > 0) && (
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries({ ...preview.skippedByReason, ...preview.failedByReason }).map(([reason, n]) => (
                    <span key={reason} className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-2xs text-muted-foreground">
                      {reasonLabel(t, reason)}: {n}
                    </span>
                  ))}
                </div>
              )}

              {preview.sample.length > 0 && (
                <Card className="max-h-40 gap-1 overflow-y-auto px-2 py-2">
                  <p className="text-2xs font-semibold">{t("admin.banks.backfill.willInsert")}</p>
                  <ul className="space-y-0.5">
                    {preview.sample.slice(0, 20).map((s, i) => (
                      <li key={`${s.id ?? "x"}-${i}`} className="truncate text-2xs text-muted-foreground">
                        {s.id ? <span className="me-1 font-mono" dir="ltr">{s.id}</span> : null}
                        {/* A stem is often Latin inside an Arabic dialog; it keeps
                            its own direction so the sentence does not reorder. */}
                        <span dir="auto" style={{ unicodeBidi: "isolate" }}>
                          {s.stem}
                        </span>
                      </li>
                    ))}
                  </ul>
                </Card>
              )}

              {(preview.skippedSample.length > 0 || preview.failedSample.length > 0) && (
                <Card className="max-h-40 gap-1 overflow-y-auto px-2 py-2">
                  <ul className="space-y-0.5">
                    {preview.skippedSample.slice(0, 10).map((s, i) => (
                      <li key={`s-${i}`} className="text-2xs text-muted-foreground">
                        <span className="me-1 font-mono" dir="ltr" style={{ unicodeBidi: "isolate" }}>{s.id ?? "-"}</span>
                        {t("admin.banks.backfill.alreadyThere")} · {reasonLabel(t, s.reason)}
                      </li>
                    ))}
                    {preview.failedSample.slice(0, 10).map((f, i) => (
                      <li key={`f-${i}`} className="text-2xs text-warning">
                        <span className="me-1 font-mono" dir="ltr" style={{ unicodeBidi: "isolate" }}>{f.id ?? "-"}</span>
                        {reasonLabel(t, f.reason)}
                      </li>
                    ))}
                  </ul>
                </Card>
              )}

              {progress && (
                <div className="space-y-1">
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={progress.total}
                    aria-valuenow={progress.done}
                    className="h-2 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full bg-primary transition-[width]"
                      style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 100}%` }}
                    />
                  </div>
                  <p className="text-2xs text-muted-foreground" role="status">
                    {t("admin.banks.backfill.applying", { done: String(progress.done), total: String(progress.total) })}
                  </p>
                </div>
              )}

              {preview.insert === 0 ? (
                // Nothing to insert is an outcome, not a disabled button: say
                // what happened instead of leaving a dead control.
                <p className="rounded-xs border border-border bg-muted/40 p-2 text-2xs text-muted-foreground">
                  {t("admin.banks.backfill.nothingToInsert")}
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" className="h-7 text-xs" onClick={() => void apply()} disabled={busy}>
                    {busy ? <Loader2 className="size-3.5 animate-spin" /> : t("admin.banks.backfill.confirm", { n: String(preview.insert) })}
                  </Button>
                  {busy && progress && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => {
                        cancelRef.current = true;
                      }}
                    >
                      {t("admin.banks.backfill.cancelApply")}
                    </Button>
                  )}
                  <p className="text-2xs text-muted-foreground">{t("admin.banks.backfill.confirmHint")}</p>
                </div>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Reason keys are a closed set from the server; an unknown one still renders
 *  as itself rather than as a raw key. */
function reasonLabel(t: (k: any) => string, reason: string): string {
  const known = [
    "source_id",
    "fingerprint",
    "duplicate_in_source",
    "empty_stem",
    "no_options",
    "no_correct_answer",
    "answer_out_of_range",
    "missing_parent",
  ];
  return known.includes(reason) ? t(`admin.banks.backfill.reason.${reason}`) : reason;
}

function CountCard({
  icon: Icon,
  tone,
  label,
  value,
}: {
  icon: React.ComponentType<{ className?: string }>;
  tone: string;
  label: string;
  value: number;
}) {
  return (
    <Card className="flex flex-col items-start gap-0.5 px-2 py-2">
      <Icon className={`size-3.5 ${tone}`} />
      <span className="text-lg font-semibold tabular-nums leading-none">{value}</span>
      <span className="text-2xs text-muted-foreground">{label}</span>
    </Card>
  );
}
