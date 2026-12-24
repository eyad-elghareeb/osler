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
 * Three lists, not one number: what will be inserted, what is already there
 * (with the reason - by source id or by content), and what cannot be inserted
 * (with the reason). An admin who runs the same import twice should see "412
 * already there", not a smaller number and no explanation.
 */

import * as React from "react";
import { AlertTriangle, CheckCircle2, CopyX, Loader2 } from "lucide-react";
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

type SourceKind = "pack" | "questions";

export function QuestionBankBackfillDialog({
  bank,
  open,
  onOpenChange,
  onApplied,
}: {
  bank: QuestionBankSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApplied: () => void;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const [kind, setKind] = React.useState<SourceKind>("pack");
  const [packKey, setPackKey] = React.useState("");
  const [questionsJson, setQuestionsJson] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [preview, setPreview] = React.useState<BackfillPreview | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [parseError, setParseError] = React.useState<string | null>(null);

  // A new bank means a new plan: never carry a signature across banks.
  React.useEffect(() => {
    setPreview(null);
    setError(null);
    setParseError(null);
  }, [bank?.id]);

  if (!bank) return null;

  const buildRequest = (): BackfillRequest | null => {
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
    try {
      const res = await adminApi.questionBankBackfillApply(bank.id, { ...body, signature: preview.signature });
      haptic("success");
      if (!res.applied.complete) {
        // The pass stopped at the D1 write budget with questions left.
        // Stay open on a fresh preview of exactly the remaining delta, so
        // continuing is one more confirm — never a silent half-import
        // behind a success toast.
        toast({
          title: t("admin.banks.backfill.appliedPartial", {
            n: String(res.applied.inserted),
            remaining: String(res.applied.remaining),
          }),
          description: t("admin.banks.backfill.appliedPartialBody"),
        });
        const again = await adminApi.questionBankBackfillPreview(bank.id, body);
        setPreview(again.preview);
        onApplied();
        return;
      }
      toast({
        title: t("admin.banks.backfill.applied", { n: String(res.applied.inserted) }),
        description: t("admin.banks.backfill.appliedBody", {
          skipped: String(res.applied.skipped),
          failed: String(res.applied.failed),
        }),
      });
      setPreview(null);
      onOpenChange(false);
      onApplied();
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
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.banks.backfill.title", { name: bank.name })}</DialogTitle>
          <DialogDescription>{t("admin.banks.backfill.subtitle")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div role="radiogroup" aria-label={t("admin.banks.backfill.source")} onKeyDown={rovingKeyDown('[role="radio"]')} className="flex flex-wrap gap-2">
            {(["pack", "questions"] as SourceKind[]).map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                tabIndex={kind === k ? 0 : -1}
                onClick={() => {
                  setKind(k);
                  setPreview(null);
                }}
                className={`rounded-md border px-2.5 py-1.5 text-xs ${
                  kind === k ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground"
                }`}
              >
                {t(k === "pack" ? "admin.banks.backfill.sourcePack" : "admin.banks.backfill.sourceQuestions")}
              </button>
            ))}
          </div>

          {kind === "pack" ? (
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
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => void runPreview()} disabled={busy}>
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : t("admin.banks.backfill.preview")}
            </Button>
            {preview && (
              <span className="text-2xs text-muted-foreground">
                {t("admin.banks.backfill.currentCount", { n: String(preview.target.currentCount) })}
              </span>
            )}
          </div>

          {error && (
            <p role="alert" className="rounded border border-destructive/40 bg-destructive/10 p-2 text-2xs text-destructive">
              {error}
            </p>
          )}

          {preview && (
            <div className="space-y-2">
              <div className="grid grid-cols-3 gap-2">
                <CountCard icon={CheckCircle2} tone="text-emerald-500" label={t("admin.banks.backfill.willInsert")} value={preview.insert} />
                <CountCard icon={CopyX} tone="text-muted-foreground" label={t("admin.banks.backfill.alreadyThere")} value={preview.skipped} />
                <CountCard icon={AlertTriangle} tone="text-amber-500" label={t("admin.banks.backfill.cannotInsert")} value={preview.failed} />
              </div>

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
                      <li key={`f-${i}`} className="text-2xs text-amber-600 dark:text-amber-500">
                        <span className="me-1 font-mono" dir="ltr" style={{ unicodeBidi: "isolate" }}>{f.id ?? "-"}</span>
                        {reasonLabel(t, f.reason)}
                      </li>
                    ))}
                  </ul>
                </Card>
              )}

              {preview.insert === 0 ? (
                // Nothing to insert is an outcome, not a disabled button: say
                // what happened instead of leaving a dead control.
                <p className="rounded border border-border bg-muted/40 p-2 text-2xs text-muted-foreground">
                  {t("admin.banks.backfill.nothingToInsert")}
                </p>
              ) : (
                <div className="flex items-center gap-2">
                  <Button size="sm" className="h-7 text-xs" onClick={() => void apply()} disabled={busy}>
                    {t("admin.banks.backfill.confirm", { n: String(preview.insert) })}
                  </Button>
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
      <span className="text-[10px] text-muted-foreground">{label}</span>
    </Card>
  );
}
