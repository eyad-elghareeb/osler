"use client";

/**
 * Upload-bundle dialog — the re-upload half of the offline round-trip.
 *
 * Pick a bundle file (as produced by Download bundle) → it is parsed
 * locally, then dry-run through the import endpoint for a match + validation
 * preview → Upload applies it in chunks. Failed entries fail inline; the
 * results table says what landed. Importing only ever writes drafts —
 * publishing stays an explicit separate step.
 *
 * Controlled like the other studio dialogs: the parent owns `open`, the
 * hook owns the side effects (preview/run callbacks in props).
 */

import * as React from "react";
import { Upload, Loader2, CheckCircle2, AlertTriangle, FileJson } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { errText } from "@/components/osler/admin/admin-api";
import type { BundleImportResult } from "@/components/osler/admin/admin-api";
import {
  parseBundleFile,
  BundleParseError,
  type BundlePack,
  type BundleParseCode,
} from "./bundle";

type Phase = "pick" | "preview" | "done";

const PARSE_KEY: Record<BundleParseCode, string> = {
  notBundle: "admin.studio.bundleErr.notBundle",
  badVersion: "admin.studio.bundleErr.badVersion",
  empty: "admin.studio.bundleErr.empty",
  tooMany: "admin.studio.bundleErr.tooMany",
  brokenEntry: "admin.studio.bundleErr.brokenEntry",
  noBody: "admin.studio.bundleErr.noBody",
  tooLarge: "admin.studio.bundleErr.tooLarge",
};

export function ImportBundleDialog({
  open,
  onClose,
  preview,
  runImport,
}: {
  open: boolean;
  onClose: () => void;
  /** Dry-run preview (writes nothing). */
  preview: (packs: BundlePack[]) => Promise<BundleImportResult>;
  /** Apply the upload (toasts + refreshes inside). */
  runImport: (packs: BundlePack[]) => Promise<BundleImportResult>;
}) {
  const { t } = useI18n();
  const { toast } = useToast();
  const fileRef = React.useRef<HTMLInputElement | null>(null);
  const [phase, setPhase] = React.useState<Phase>("pick");
  const [fileName, setFileName] = React.useState("");
  const [packs, setPacks] = React.useState<BundlePack[]>([]);
  const [previewRows, setPreviewRows] = React.useState<BundleImportResult["results"]>([]);
  const [results, setResults] = React.useState<BundleImportResult["results"]>([]);
  const [counts, setCounts] = React.useState({ updated: 0, created: 0, failed: 0 });
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  function reset() {
    setPhase("pick");
    setFileName("");
    setPacks([]);
    setPreviewRows([]);
    setResults([]);
    setCounts({ updated: 0, created: 0, failed: 0 });
    setBusy(false);
    setError(null);
    if (fileRef.current) fileRef.current.value = "";
  }

  async function handleFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      const text = await file.text();
      const bundle = parseBundleFile(text);
      setFileName(file.name);
      setPacks(bundle.packs);
      const res = await preview(bundle.packs);
      setPreviewRows(res.results);
      setPhase("preview");
    } catch (err) {
      if (err instanceof BundleParseError) {
        setError(t(PARSE_KEY[err.code] as any, err.params));
      } else {
        setError(errText(err));
        toast({ title: t("admin.toast.importFailed", { error: errText(err) }), variant: "destructive" });
      }
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function handleUpload() {
    if (!packs.length || busy) return;
    haptic("light");
    setBusy(true);
    setError(null);
    try {
      const res = await runImport(packs);
      setResults(res.results);
      setCounts({
        updated: res.results.filter((r) => r.ok && r.action === "updated").length,
        created: res.results.filter((r) => r.ok && r.action === "created").length,
        failed: res.results.filter((r) => !r.ok).length,
      });
      setPhase("done");
      if (res.results.some((r) => !r.ok)) haptic("error");
      else haptic("success");
    } catch (err) {
      // runImport already toasted the failure — keep it inline too.
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  const invalid = previewRows.filter((r) => !r.ok).length;

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) {
          onClose();
          // Reset after close so reopening starts clean.
          setTimeout(reset, 150);
        }
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("admin.studio.importTitle")}</DialogTitle>
          <DialogDescription>{t("admin.studio.importHint")}</DialogDescription>
        </DialogHeader>

        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          aria-hidden
          tabIndex={-1}
          onChange={(e) => void handleFile(e.target.files?.[0])}
        />

        {phase === "pick" && (
          <div className="flex flex-col items-center gap-3 py-6">
            <span className="flex size-14 items-center justify-center rounded-full bg-muted/40">
              <FileJson className="size-6 text-muted-foreground" />
            </span>
            <Button variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
              {busy ? <Loader2 className="me-1.5 size-4 animate-spin" /> : <Upload className="me-1.5 size-4" />}
              {t("admin.studio.importPick")}
            </Button>
            {fileName !== "" && <p className="text-xs text-muted-foreground">{fileName}</p>}
          </div>
        )}

        {phase !== "pick" && (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              {fileName} · {t("admin.studio.importCount", { count: String(packs.length) })}
            </p>
            <div className="max-h-64 overflow-y-auto rounded-xl border border-border">
              <table className="osler-table w-full text-sm">
                <thead>
                  <tr>
                    <th className="text-start">{t("admin.studio.importColPack")}</th>
                    <th className="text-start">{t("admin.studio.importColAction")}</th>
                    <th className="text-start">{t("admin.studio.importColStatus")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(phase === "preview" ? previewRows : results).map((row, i) => {
                    const pack = packs[i];
                    const ok = !!row.ok;
                    return (
                      <tr key={`${pack?.id ?? pack?.title ?? i}-${i}`}>
                        <td className="max-w-44 truncate text-start" title={pack?.title}>
                          {pack?.title || t("admin.studio.importUntitled")}
                        </td>
                        <td className="text-start text-muted-foreground">
                          {row.action === "created" ? t("admin.studio.importNew") : t("admin.studio.importUpdate")}
                        </td>
                        <td className="text-start">
                          {ok ? (
                            <span className="inline-flex items-center gap-1 text-success">
                              <CheckCircle2 className="size-3.5" />
                              {phase === "preview" ? t("admin.studio.importReady") : t("admin.studio.importApplied")}
                            </span>
                          ) : (
                            <span className="inline-flex items-start gap-1 text-destructive">
                              <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
                              <span className="text-xs">{row.error ?? "?"}</span>
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {phase === "done" && (
              <p className={cn("text-sm font-medium", counts.failed ? "text-destructive" : "text-success")}>
                {t("admin.studio.importResults", {
                  updated: String(counts.updated),
                  created: String(counts.created),
                  failed: String(counts.failed),
                })}
              </p>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          {phase === "preview" && (
            <>
              <Button variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
                {t("admin.studio.importPickDifferent")}
              </Button>
              <Button disabled={busy || packs.length === 0} loading={busy} onClick={() => void handleUpload()}>
                {busy ? t("admin.studio.importing") : t("admin.studio.importGo", { count: String(packs.length - invalid) })}
              </Button>
            </>
          )}
          {phase === "done" && <Button onClick={onClose}>{t("admin.studio.importDone")}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
