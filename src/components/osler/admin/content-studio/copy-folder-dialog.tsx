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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { adminApi } from "@/components/osler/admin/admin-api";
import { copyConflict, type ContentCategory } from "./folder-prefix";
import { CategoryFolderFields, splitPrefix, useFolderFields } from "./folder-fields";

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
  const initial = React.useMemo(() => splitPrefix(initialFrom), [initialFrom]);
  const [fromFields, setFromFields] = React.useState({
    category: (initial?.category ?? "qbank") as ContentCategory,
    folder: initial?.folder ?? "",
  });
  const [toFields, setToFields] = React.useState({
    category: (initial?.category ?? "qbank") as ContentCategory,
    folder: "",
  });
  const [busy, setBusy] = React.useState(false);
  const [progress, setProgress] = React.useState<{ copied: number; runs: number } | null>(null);
  const [result, setResult] = React.useState<{ complete: boolean; manifestStale: boolean; cancelled: boolean; skippedLongKeys: number } | null>(null);
  const [failure, setFailure] = React.useState<string | null>(null);
  const cancelRef = React.useRef(false);

  React.useEffect(() => {
    if (open) {
      setFromFields({ category: initial?.category ?? "qbank", folder: initial?.folder ?? "" });
      // Destination defaults to the same section: copying between sections is
      // the rarer case, and pre-selecting it means the operator edits one field.
      setToFields({ category: initial?.category ?? "qbank", folder: "" });
      setProgress(null);
      setResult(null);
      setFailure(null);
      cancelRef.current = false;
    }
  }, [open, initial]);

  const from = useFolderFields(fromFields);
  const to = useFolderFields(toFields);
  // Copying a whole section in one go is not a useful request and produces a
  // storm, so the source must name an actual folder.
  const fromTooShallow = from.isValid && !fromFields.folder.trim() ? "admin.studio.copy.error.tooShallow" : null;
  const conflict = from.prefix && to.prefix ? copyConflict(from.prefix, to.prefix) : null;
  const canCopy = !!from.prefix && !!to.prefix && !!toFields.folder.trim() && !from.error && !to.error && !fromTooShallow && !conflict && !busy;

  const reset = () => {
    setResult(null);
    setFailure(null);
  };

  async function run() {
    if (!canCopy || !from.prefix || !to.prefix) return;
    setBusy(true);
    reset();
    cancelRef.current = false;
    try {
      const res = await adminApi.copyR2Folder(from.prefix, to.prefix, () => cancelRef.current);
      setProgress({ copied: res.copied, runs: res.runs });
      // A cancelled run is not a failed one: report what was copied so far and
      // say it stopped, rather than implying the copy broke.
      setResult({ complete: res.complete, manifestStale: res.manifestStale, cancelled: res.cancelled, skippedLongKeys: res.skippedLongKeys });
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
      <DialogContent className="sm:max-w-lg p-4 sm:p-6" dir="ltr">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Copy className="size-4" />
            {t("admin.studio.copy.title")}
          </DialogTitle>
          <DialogDescription>{t("admin.studio.copy.description")}</DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          <div className="space-y-1.5">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.copy.from")}
            </p>
            <CategoryFolderFields
              idPrefix="copy-from"
              category={fromFields.category}
              folder={fromFields.folder}
              onCategoryChange={(c) => { setFromFields((f) => ({ ...f, category: c })); reset(); }}
              onFolderChange={(v) => { setFromFields((f) => ({ ...f, folder: v })); reset(); }}
              error={from.error ?? fromTooShallow}
              disabled={busy}
            />
          </div>
          <div className="space-y-1.5">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.copy.to")}
            </p>
            <CategoryFolderFields
              idPrefix="copy-to"
              category={toFields.category}
              folder={toFields.folder}
              onCategoryChange={(c) => { setToFields((f) => ({ ...f, category: c })); reset(); }}
              onFolderChange={(v) => { setToFields((f) => ({ ...f, folder: v })); reset(); }}
              error={to.error ?? (conflict ? `admin.studio.copy.error.${conflict}` : null)}
              disabled={busy}
            />
            {/* The destination's own requirement, stated before the operator
                hits a disabled button: a copy needs a named destination. */}
            {to.isValid && !toFields.folder.trim() && !conflict && (
              <p className="text-xs text-muted-foreground">{t("admin.studio.copy.error.needDestination")}</p>
            )}
          </div>

          {busy && (
            <div className="flex min-w-0 items-center gap-2 overflow-hidden rounded-xl border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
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
            <div className="min-w-0 space-y-2 overflow-hidden rounded-xl border border-border bg-card p-3 text-xs">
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
              {result.skippedLongKeys > 0 && (
                <p className="flex items-start gap-2 text-warning">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                  {t("admin.studio.copy.skippedLongKeys", { n: String(result.skippedLongKeys) })}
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
