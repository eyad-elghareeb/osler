"use client";

/**
 * Copy Folder — server-side `rclone copy` for `content-files/` subtrees.
 *
 * The copy runs entirely in the worker: keys are listed and re-put server-side,
 * so a 4 GB folder costs the operator no client bandwidth. Each invocation is
 * bounded by the subrequest ledger, so this drives the loop client-side and
 * shows progress rather than leaving a button that appears to hang for a
 * minute on a free plan.
 *
 * Two things it deliberately does NOT do:
 *  - delete the source (that is `r2-delete-prefix`, behind its own
 *    confirmation);
 *  - touch manifests itself. The worker regenerates both categories' manifests
 *    when the copy completes; if that was cut short by the budget it reports
 *    `manifestStale` and the operator is told to rebuild, rather than the
 *    studio silently serving a stale tree.
 */

import * as React from "react";
import { Copy, Loader2, TriangleAlert, X } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { adminApi } from "@/components/osler/admin/admin-api";
import { copyConflict, parseContentPrefix } from "./folder-prefix";

export function CopyFolderDialog({
  open,
  onOpenChange,
  initialFrom,
  onCopied,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  initialFrom?: string;
  /** Called after a completed copy so the studio refreshes its tree. */
  onCopied?: () => void;
}) {
  const { t } = useI18n();
  const [from, setFrom] = React.useState(initialFrom ?? "");
  const [to, setTo] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [progress, setProgress] = React.useState<{ copied: number; runs: number } | null>(null);
  const [result, setResult] = React.useState<{ complete: boolean; manifestStale: boolean; cancelled: boolean } | null>(null);
  const [failure, setFailure] = React.useState<string | null>(null);
  const cancelRef = React.useRef(false);

  React.useEffect(() => {
    if (open) {
      setFrom(initialFrom ?? "");
      setTo("");
      setProgress(null);
      setResult(null);
      setFailure(null);
      cancelRef.current = false;
    }
  }, [open, initialFrom]);

  const fromParsed = parseContentPrefix(from);
  const toParsed = parseContentPrefix(to);
  // A category root is not a useful copy source and produces a whole-category
  // storm; require at least one folder level.
  const fromError = !fromParsed.ok ? (fromParsed.error === "empty" ? null : `admin.studio.copy.error.${fromParsed.error}`) : null;
  const fromTooShallow = fromParsed.ok && !fromParsed.value.folder ? "admin.studio.copy.error.tooShallow" : null;
  const toError = !toParsed.ok ? (toParsed.error === "empty" ? null : `admin.studio.copy.error.${toParsed.error}`) : null;
  const conflict = fromParsed.ok && toParsed.ok ? copyConflict(fromParsed.value.prefix, toParsed.value.prefix) : null;
  const canCopy = !!fromParsed.ok && !!toParsed.ok && !fromTooShallow && !conflict && !busy;

  async function run() {
    if (!canCopy || !fromParsed.ok || !toParsed.ok) return;
    setBusy(true);
    setResult(null);
    setFailure(null);
    cancelRef.current = false;
    try {
      const res = await adminApi.copyR2Folder(fromParsed.value.prefix, toParsed.value.prefix, () => cancelRef.current);
      setProgress({ copied: res.copied, runs: res.runs });
      // A cancelled run is not a failed one: report what was copied so far and
      // say it stopped, rather than implying the copy broke.
      setResult({ complete: res.complete, manifestStale: res.manifestStale, cancelled: res.cancelled });
      if (res.complete && !res.manifestStale) {
        haptic("success");
        onCopied?.();
      } else {
        haptic("warning");
      }
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
      haptic("error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !busy) onOpenChange(false); }}>
      <DialogContent className="sm:max-w-lg" dir="ltr">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Copy className="size-4" />
            {t("admin.studio.copy.title")}
          </DialogTitle>
          <DialogDescription>{t("admin.studio.copy.description")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <PrefixField
            id="copy-from"
            label={t("admin.studio.copy.from")}
            value={from}
            onChange={(v) => { setFrom(v); setResult(null); setFailure(null); }}
            placeholder="content-files/qbank/cardiology/"
            error={fromError ?? fromTooShallow}
            disabled={busy}
          />
          <PrefixField
            id="copy-to"
            label={t("admin.studio.copy.to")}
            value={to}
            onChange={(v) => { setTo(v); setResult(null); setFailure(null); }}
            placeholder="content-files/qbank/cardiology-2/"
            error={toError ?? (conflict ? `admin.studio.copy.error.${conflict}` : null)}
            disabled={busy}
          />

          {busy && (
            <div className="flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              {t("admin.studio.copy.running", {
                copied: String(progress?.copied ?? 0),
                runs: String(progress?.runs ?? 0),
              })}
            </div>
          )}

          {failure && (
            <p className="rounded-lg border border-destructive/30 bg-destructive-soft px-3 py-2 text-xs text-destructive">
              {failure}
            </p>
          )}

          {result && (
            <div className="space-y-2 rounded-xl border border-border bg-card p-3 text-xs">
              <p className={result.complete ? "text-success" : "text-warning"}>
                {result.cancelled
                  ? t("admin.studio.copy.cancelled", { copied: String(progress?.copied ?? 0) })
                  : result.complete
                    ? t("admin.studio.copy.complete")
                    : t("admin.studio.copy.incomplete")}
              </p>
              {result.manifestStale && (
                <p className="flex items-start gap-2 text-warning">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                  {t("admin.studio.copy.manifestStale")}
                </p>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          {busy ? (
            <Button variant="outline" onClick={() => { cancelRef.current = true; }}>
              <X className="size-4" />
              {t("admin.studio.copy.stop")}
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button onClick={() => void run()} disabled={!canCopy}>
                <Copy className="size-4" />
                {t("admin.studio.copy.run")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PrefixField({
  id,
  label,
  value,
  onChange,
  placeholder,
  error,
  disabled,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  error: string | null;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        disabled={disabled}
        aria-invalid={!!error}
        className="font-[var(--font-code)] text-xs"
      />
      {error && <p className="text-xs text-destructive">{t(error as never)}</p>}
    </div>
  );
}
