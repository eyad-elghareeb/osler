"use client";

/**
 * Upload-bundle dialog — the re-upload half of the offline round-trip.
 *
 * Pick a bundle file (JSON as produced by Download bundle, or a zip with
 * bundle.json plus per-pack images) → it is parsed locally, then dry-run
 * through the import endpoint for a match + validation preview → Upload
 * applies it in chunks. Failed entries fail inline; the results table says
 * what landed. Importing only ever writes drafts — publishing stays an
 * explicit separate step.
 *
 * Controlled like the other studio dialogs: the parent owns `open` (and an
 * the hook owns the side effects (preview/run callbacks in props).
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
  assertZipArchiveSize,
  assertZipBudget,
  type BundlePack,
  type BundleParseCode,
} from "./bundle";
import { inflateZipEntryCapped, parseZipCentralDirectory } from "@plugins/_host/local-package";

type Phase = "pick" | "preview" | "done";

const PARSE_KEY: Record<BundleParseCode, string> = {
  notBundle: "admin.studio.bundleErr.notBundle",
  badVersion: "admin.studio.bundleErr.badVersion",
  empty: "admin.studio.bundleErr.empty",
  tooMany: "admin.studio.bundleErr.tooMany",
  tooManyAssets: "admin.studio.bundleErr.tooManyAssets",
  brokenEntry: "admin.studio.bundleErr.brokenEntry",
  noBody: "admin.studio.bundleErr.noBody",
  tooLarge: "admin.studio.bundleErr.tooLarge",
  badAssetPath: "admin.studio.bundleErr.badAssetPath",
  zipTooLarge: "admin.studio.bundleErr.zipTooLarge",
  zipTooManyEntries: "admin.studio.bundleErr.zipTooManyEntries",
  zipUnpacksTooLarge: "admin.studio.bundleErr.zipUnpacksTooLarge",
};

const ZIP_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  pdf: "application/pdf",
};

function mimeForAsset(rel: string): string {
  const ext = rel.split(".").pop()?.toLowerCase() ?? "";
  return ZIP_MIME[ext] ?? "application/octet-stream";
}

function blobToDataUri(blob: Blob, mime: string): Promise<string> {
  const typed = blob.type ? blob : new Blob([blob], { type: mime });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("read failed"));
    reader.readAsDataURL(typed);
  });
}

/** Unpack a zip bundle: bundle.json plus assets/<packId>/<rel> files. */
async function readZipBundle(file: File): Promise<{ packs: BundlePack[]; assetsSkipped: number }> {
  // Budget first, from the central directory, before anything inflates.
  // Declared sizes are only a pre-check, though: an archive can declare
  // a small entry and inflate to gigabytes, so every entry actually
  // read goes through the capped inflater with its own declared size
  // as the cap — actual output past the declaration aborts mid-stream,
  // and the inflated size must match the declaration exactly. (JSZip's
  // async() inflates whole entries before any check can run, which is
  // why this reader does not use it.)
  assertZipArchiveSize(file.size);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const entries = parseZipCentralDirectory(bytes);
  if (!entries) throw new BundleParseError("notBundle");
  const seenPaths = new Set<string>();
  let uncompressedBytes = 0;
  for (const entry of entries) {
    // Duplicate names are ambiguous about which copy the admin
    // reviewed; a files-map reader would silently keep one.
    if (seenPaths.has(entry.path)) throw new BundleParseError("notBundle");
    seenPaths.add(entry.path);
    uncompressedBytes += entry.uncompressed;
  }
  assertZipBudget({ entryCount: entries.length, uncompressedBytes });
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const manifestEntry = byPath.get("bundle.json");
  if (!manifestEntry || manifestEntry.path.endsWith("/")) throw new BundleParseError("notBundle");
  let manifestText: string;
  try {
    manifestText = new TextDecoder().decode(
      await inflateZipEntryCapped(bytes, manifestEntry, manifestEntry.uncompressed),
    );
  } catch {
    throw new BundleParseError("notBundle");
  }
  const bundle = parseBundleFile(manifestText);
  let assetsSkipped = 0;
  const attributed = new Set<string>();
  const packs: BundlePack[] = [];
  // Sequential, not Promise.all: inflating every pack's assets at once
  // multiplies the tab's peak memory by the pack count.
  for (const p of bundle.packs) {
    if (!p.id) { packs.push(p); continue; }
    const prefix = `assets/${p.id}/`;
    const assetEntries = entries
      .filter((entry) => entry.path.startsWith(prefix) && !entry.path.endsWith("/"))
      .slice(0, 50);
    if (!assetEntries.length) { packs.push(p); continue; }
    const seen = new Set<string>();
    const assets: { path: string; dataUri: string }[] = [];
    for (const entry of assetEntries) {
      attributed.add(entry.path);
      const rel = entry.path.slice(prefix.length);
      if (!rel || rel.includes("..") || rel.includes("\\") || seen.has(rel)) {
        assetsSkipped += 1;
        continue;
      }
      seen.add(rel);
      // The server's per-asset cap, decided on the declaration first so
      // an oversized asset is never inflated at all; the capped inflate
      // then verifies the actual bytes match that declaration.
      if (entry.uncompressed > 5_000_000) {
        assetsSkipped += 1;
        continue;
      }
      let assetBytes: Uint8Array;
      try {
        assetBytes = await inflateZipEntryCapped(bytes, entry, entry.uncompressed);
      } catch {
        throw new BundleParseError("notBundle");
      }
      if (assetBytes.byteLength > 5_000_000) {
        assetsSkipped += 1;
        continue;
      }
      assets.push({
        path: rel,
        dataUri: await blobToDataUri(new Blob([assetBytes as BlobPart]), mimeForAsset(rel)),
      });
    }
    packs.push(assets.length ? { ...p, assets } : p);
  }
  // Asset files matching no pack id would otherwise vanish without a trace.
  for (const entry of entries) {
    if (entry.path.startsWith("assets/") && !entry.path.endsWith("/") && !attributed.has(entry.path)) {
      assetsSkipped += 1;
    }
  }
  return { packs, assetsSkipped };
}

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
  const [notice, setNotice] = React.useState<string | null>(null);

  function reset() {
    setPhase("pick");
    setFileName("");
    setPacks([]);
    setPreviewRows([]);
    setResults([]);
    setCounts({ updated: 0, created: 0, failed: 0 });
    setBusy(false);
    setError(null);
    setNotice(null);
    if (fileRef.current) fileRef.current.value = "";
  }

  async function startPreview(next: BundlePack[], label: string, skippedAssets = 0) {
    setFileName(label);
    setPacks(next);
    if (skippedAssets > 0) setNotice(t("admin.studio.assetsSkipped", { count: String(skippedAssets) }));
    const res = await preview(next);
    setPreviewRows(res.results);
    setPhase("preview");
  }

  async function handleFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      if (/\.zip$/i.test(file.name)) {
        const { packs: next, assetsSkipped } = await readZipBundle(file);
        await startPreview(next, file.name, assetsSkipped);
      } else {
        const bundle = parseBundleFile(await file.text());
        await startPreview(bundle.packs, file.name);
      }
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
      <DialogContent className="sm:max-w-lg p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.studio.importTitle")}</DialogTitle>
          <DialogDescription>{t("admin.studio.importHint")}</DialogDescription>
        </DialogHeader>

        <input aria-label={t("admin.studio.importTitle")}
          ref={fileRef}
          type="file"
          accept=".json,.zip,application/json,application/zip"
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
            {notice && (
              <p className="rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning">{notice}</p>
            )}
            <div className="max-h-64 overflow-y-auto overflow-x-auto rounded-xl border border-border osler-scroll-x">
              <table className="osler-table w-full min-w-[28rem] table-fixed text-sm">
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
                    const assetFails = ok ? (row.failedAssets?.length ?? 0) : 0;
                    return (
                      <tr key={`${pack?.id ?? pack?.title ?? i}-${i}`}>
                        <td className="max-w-44 truncate text-start" title={pack?.title}>
                          {pack?.title || t("admin.studio.importUntitled")}
                        </td>
                        <td className="text-start text-muted-foreground">
                          {row.action === "created" ? t("admin.studio.importNew") : t("admin.studio.importUpdate")}
                        </td>
                        <td className="text-start">
                          {!ok ? (
                            <span className="inline-flex items-start gap-1 text-destructive">
                              <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
                              <span className="text-xs">{row.error ?? "?"}</span>
                            </span>
                          ) : assetFails > 0 ? (
                            <span className="inline-flex items-start gap-1 text-warning">
                              <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
                              <span className="text-xs">
                                {phase === "preview" ? t("admin.studio.importReady") : t("admin.studio.importApplied")}
                                {` · ${t("admin.studio.importAssetsFailed", { count: String(assetFails) })}`}
                              </span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-success">
                              <CheckCircle2 className="size-3.5" />
                              {phase === "preview" ? t("admin.studio.importReady") : t("admin.studio.importApplied")}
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
