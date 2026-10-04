"use client";

/**
 * Verify Folder — read-only preflight for the rclone-first import.
 *
 * `verify-prefix` reports what is physically under a `content-files/` folder
 * before anything is adopted: total keys, data files (the packs a backfill
 * would adopt), image files, how many are already registered, and a sample of
 * the data file names.
 *
 * It exists because `adopt-folder` is destructive-ish and budgeted: on a free
 * plan a single call adopts a handful of packs, so an operator who points it at
 * the wrong folder finds out several runs later, after the damage. Preflight
 * first, adopt second.
 */

import * as React from "react";
import { FolderSearch, Loader2, Search, TriangleAlert } from "lucide-react";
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
import { parseContentPrefix, type PrefixResult } from "./folder-prefix";

type Report = Awaited<ReturnType<typeof adminApi.verifyPrefix>>;

export function VerifyFolderDialog({
  open,
  onOpenChange,
  initialPrefix,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** Prefilled from the explorer selection, so the common case is one click. */
  initialPrefix?: string;
}) {
  const { t } = useI18n();
  const [raw, setRaw] = React.useState(initialPrefix ?? "");
  const [busy, setBusy] = React.useState(false);
  const [report, setReport] = React.useState<Report | null>(null);
  const [failure, setFailure] = React.useState<string | null>(null);

  // Re-prefill on open: the dialog is mounted per-use, and an operator who
  // selects a different folder must not be handed the last one they verified.
  React.useEffect(() => {
    if (open) {
      setRaw(initialPrefix ?? "");
      setReport(null);
      setFailure(null);
    }
  }, [open, initialPrefix]);

  const parsed: PrefixResult = parseContentPrefix(raw);
  const errorKey = !parsed.ok ? (parsed.error === "empty" ? null : `admin.studio.verify.error.${parsed.error}`) : null;

  async function run() {
    if (!parsed.ok) return;
    setBusy(true);
    setReport(null);
    setFailure(null);
    try {
      const res = await adminApi.verifyPrefix(parsed.value.prefix);
      setReport(res);
      haptic(res.truncated ? "warning" : "success");
    } catch (err) {
      // Shown inline, not as a toast: this is a modal, and a toast behind it
      // is both easy to miss and lost the moment the dialog closes.
      setFailure(err instanceof Error ? err.message : String(err));
      haptic("error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderSearch className="size-4" />
            {t("admin.studio.verify.title")}
          </DialogTitle>
          <DialogDescription>{t("admin.studio.verify.description")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="verify-prefix" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.verify.prefixLabel")}
            </Label>
            <Input
              id="verify-prefix"
              value={raw}
              onChange={(e) => {
                setRaw(e.target.value);
                setReport(null);
                setFailure(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void run();
              }}
              placeholder="content-files/qbank/cardiology/"
              spellCheck={false}
              autoComplete="off"
              dir="ltr"
              className="font-[var(--font-code)] text-xs"
              aria-invalid={!!errorKey}
            />
            {errorKey && (
              <p className="text-xs text-destructive">{t(errorKey as never)}</p>
            )}
          </div>

          {failure && (
            <p className="rounded-lg border border-destructive/30 bg-destructive-soft px-3 py-2 text-xs text-destructive">
              {failure}
            </p>
          )}

          <Button onClick={() => void run()} disabled={!parsed.ok || busy} className="w-full">
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Search className="size-4" />}
            {t("admin.studio.verify.run")}
          </Button>

          {report && (
            <div className="space-y-3 rounded-xl border border-border bg-card p-3">
              {report.truncated && (
                <p className="flex items-start gap-2 text-xs text-warning">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                  {t("admin.studio.verify.truncated")}
                </p>
              )}
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                <Stat label={t("admin.studio.verify.keys")} value={report.keys} />
                <Stat label={t("admin.studio.verify.adopted")} value={report.adopted} />
                <Stat label={t("admin.studio.verify.dataFiles")} value={report.dataFiles} />
                <Stat label={t("admin.studio.verify.imageFiles")} value={report.imageFiles} />
              </dl>
              {report.sample.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    {t("admin.studio.verify.sample")}
                  </p>
                  <ul className="max-h-32 space-y-0.5 overflow-y-auto" dir="ltr">
                    {report.sample.map((k) => (
                      <li key={k} className="truncate font-[var(--font-code)] text-[11px] text-muted-foreground">
                        {k}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-semibold tabular-nums">{value.toLocaleString()}</dd>
    </div>
  );
}
