"use client";

/**
 * PDF import dialog — turn a past paper or lecture PDF into a draft pack.
 *
 * Flow: pick (or drop) a PDF → it is read and parsed **in the browser** (the
 * same parsers the MCP tools use, see `@/lib/osler/pdf-import/parsers`) → a
 * review table of one row per question → fix a missing answer key, edit a stem,
 * or drop a row → import. Import hands the built pack to the same
 * preview/upload callbacks the bundle dialog uses, so it goes through the
 * endpoint that already validates and writes drafts. Publishing stays the
 * separate step it is everywhere else in the studio.
 *
 * The file never leaves the device until the admin imports: only the parsed
 * questions travel.
 */

import * as React from "react";
import { AlertTriangle, CheckCircle2, FileText, FileUp, Loader2, Pencil, Trash2, Undo2 } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/osler/ui-primitives";
import { errText } from "@/components/osler/admin/admin-api";
import type { BundleImportResult } from "@/components/osler/admin/admin-api";
import { extractPdfPages, PdfTextError } from "@/lib/osler/pdf-import/pdf-text";
import { extractPdfTextRemote } from "@/lib/osler/pdf-import/remote-extract";
import { cloudEnabled, resolvedApiUrl } from "@/lib/osler/cloud";
import { readCloudSession } from "@/lib/osler/cloud/session-store";
import { getConfig } from "@/lib/osler/config";
import { parseMcqText, parseWrittenText } from "@/lib/osler/pdf-import/parsers";
import {
  buildPackBody,
  buildQuizReview,
  buildWrittenReview,
  packTitleFromFile,
  readyRows,
  suggestLanguage,
  type PdfImportMode,
  type PdfReview,
  type ReviewRow,
} from "@/lib/osler/pdf-import/review";
import type { BundlePack } from "./bundle";

type Phase = "pick" | "review" | "done";

const PDF_ERROR_KEY: Record<string, string> = {
  notPdf: "admin.studio.pdfErrNotPdf",
  tooLarge: "admin.studio.pdfErrTooLarge",
  encrypted: "admin.studio.pdfErrEncrypted",
  corrupt: "admin.studio.pdfErrCorrupt",
  noTextLayer: "admin.studio.pdfErrNoTextLayer",
};

const LETTERS = "ABCDEFGH";

export function PdfImportDialog({
  open,
  onClose,
  preview,
  runImport,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  /** Dry-run preview (writes nothing) — same callback the bundle dialog uses. */
  preview: (packs: BundlePack[]) => Promise<BundleImportResult>;
  /** Apply the import (toasts + refreshes inside). */
  runImport: (packs: BundlePack[]) => Promise<BundleImportResult>;
  /** Called with the new pack's id when the admin opens it. */
  onImported?: (id: string) => void;
}) {
  const { t } = useI18n();
  const fileRef = React.useRef<HTMLInputElement | null>(null);
  const [phase, setPhase] = React.useState<Phase>("pick");
  const [fileName, setFileName] = React.useState("");
  const [mode, setMode] = React.useState<PdfImportMode>("quiz");
  const [language, setLanguage] = React.useState("en");
  const [title, setTitle] = React.useState("");
  const [pages, setPages] = React.useState<string[]>([]);
  const [review, setReview] = React.useState<PdfReview | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>({});
  const [createdId, setCreatedId] = React.useState<string | null>(null);

  function reset() {
    setPhase("pick");
    setFileName("");
    setMode("quiz");
    setLanguage("en");
    setTitle("");
    setPages([]);
    setReview(null);
    setBusy(false);
    setError(null);
    setNotice(null);
    setExpanded({});
    setCreatedId(null);
    if (fileRef.current) fileRef.current.value = "";
  }

  /** Parses already-extracted page text for the current mode. */
  const parsePages = React.useCallback(
    (next: string[], nextMode: PdfImportMode) => {
      const parsed = nextMode === "quiz" ? buildQuizReview(parseMcqText(next)) : buildWrittenReview(parseWrittenText(next));
      setReview(parsed);
      setExpanded({});
      if (parsed.rows.length === 0) {
        setError(t("admin.studio.pdfEmpty"));
        setNotice(parsed.general[0] ?? null);
      } else {
        setError(null);
        setNotice(parsed.general[0] ?? null);
      }
      setPhase("review");
    },
    [t],
  );

  async function handleFile(file: File | undefined) {
    if (!file || busy) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
      setError(t("admin.studio.pdfErrNotPdf"));
      return;
    }
    haptic("light");
    setBusy(true);
    setError(null);
    setNotice(null);
    setFileName(file.name);
    setTitle(packTitleFromFile(file.name));
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      // The Worker parses first when the instance has one: the same PDF.js text
      // layer the MCP tools use, so an import does not depend on the 1,400-line
      // reader in this browser. Anything short of a clean answer falls back to
      // that reader — a slower import beats a broken one.
      const apiUrl = resolvedApiUrl();
      const remote = apiUrl
        ? await extractPdfTextRemote({
            bytes,
            cloudEnabled: await cloudEnabled().catch(() => false),
            flag: (getConfig() as { pdf?: { workerPdfExtraction?: unknown } }).pdf?.workerPdfExtraction,
            maxBytes: 20_000_000,
            fetchImpl: fetch,
            endpoint: apiUrl,
            token: readCloudSession()?.token ?? null,
          })
        : { ok: false as const, reason: "no-cloud" as const };
      const result = remote.ok && remote.result
        ? {
            pageCount: remote.result.pageCount,
            pages: remote.result.pages,
            truncated: remote.result.truncated,
            likelyScanned: !remote.result.pages.some((page: string) => page.trim().length > 0),
            warnings: [] as string[],
          }
        : await extractPdfPages(bytes);
      if (result.likelyScanned) {
        setPages([]);
        setReview(null);
        setPhase("pick");
        setError(t("admin.studio.pdfErrNoTextLayer"));
        return;
      }
      // Arabic past papers are the common case here; the pack's language has
      // to match the content or the quiz chrome renders it the wrong way.
      setLanguage(suggestLanguage(result.pages));
      setPages(result.pages);
      if (result.warnings.length) setNotice(result.warnings[0]);
      parsePages(result.pages, mode);
    } catch (err) {
      setPhase("pick");
      setReview(null);
      setPages([]);
      if (err instanceof PdfTextError) {
        const key = (PDF_ERROR_KEY[err.code] ?? "admin.studio.pdfErrCorrupt") as Parameters<typeof t>[0];
        setError(t(key));
      } else setError(errText(err));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function changeMode(next: PdfImportMode) {
    setMode(next);
    if (pages.length) parsePages(pages, next);
  }

  function patchRow(key: string, patch: Partial<ReviewRow>) {
    setReview((current) => {
      if (!current) return current;
      const rows = current.rows.map((row) => (row.key === key ? { ...row, ...patch } : row));
      return { ...current, rows };
    });
  }

  const rows = review?.rows ?? [];
  const ready = review ? readyRows(review.mode, rows) : [];
  const readyCount = ready.length;
  const droppedCount = rows.filter((row) => row.dropped).length;
  const missingKeys = rows.filter((row) => !row.dropped && review?.mode === "quiz" && row.correct === null).length;

  async function importPack() {
    if (!review || readyCount === 0 || busy) return;
    haptic("light");
    setBusy(true);
    setError(null);
    try {
      const body = buildPackBody(review.mode, review.rows);
      const pack: BundlePack = {
        id: "",
        contentType: review.mode,
        title: title.trim() || packTitleFromFile(fileName),
        language,
        // No target path: a new pack lands unfiled, and the admin sets the
        // publish path explicitly. Import never moves or re-paths a pack.
        targetPath: null,
        publishedKey: null,
        status: "draft",
        updatedAt: null,
        body,
      };
      // Dry run first: the endpoint validates the body before anything is
      // written, so a bad key or an empty stem is caught here, not on publish.
      const check = await preview([pack]);
      const row = check.results[0];
      if (!row || row.ok === false) {
        setError(row?.error ?? t("admin.studio.pdfRejected"));
        haptic("error");
        return;
      }
      const result = await runImport([pack]);
      const applied = result.results[0];
      if (!applied || applied.ok === false) {
        setError(applied?.error ?? t("admin.studio.pdfRejected"));
        haptic("error");
        return;
      }
      setCreatedId(applied.id ?? null);
      setPhase("done");
      haptic("success");
    } catch (err) {
      setError(errText(err));
      haptic("error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
          setTimeout(reset, 150);
        }
      }}
    >
      <DialogContent className="sm:max-w-2xl p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>{t("admin.studio.pdfTitle")}</DialogTitle>
          <DialogDescription>{t("admin.studio.pdfHint")}</DialogDescription>
        </DialogHeader>

        <input aria-label={t("admin.studio.pdfTitle")}
          ref={fileRef}
          type="file"
          accept=".pdf,application/pdf"
          className="hidden"
          aria-hidden
          tabIndex={-1}
          onChange={(event) => void handleFile(event.target.files?.[0])}
        />

        {phase === "pick" && (
          <div className="space-y-3">
            <div
              onDragOver={(event) => {
                event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                void handleFile(event.dataTransfer.files?.[0]);
              }}
              className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-4 py-8 text-center"
            >
              <span className="flex size-14 items-center justify-center rounded-full bg-muted/40">
                {busy ? <Loader2 className="size-6 animate-spin text-muted-foreground" /> : <FileText className="size-6 text-muted-foreground" />}
              </span>
              <p className="text-sm text-muted-foreground">{busy ? t("admin.studio.pdfParsing") : t("admin.studio.pdfDrop")}</p>
              <Button variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
                {busy ? <Loader2 className="me-1.5 size-4 animate-spin" /> : <FileUp className="me-1.5 size-4" />}
                {t("admin.studio.pdfPick")}
              </Button>
              {fileName !== "" && <p className="text-xs text-muted-foreground">{fileName}</p>}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  {t("admin.studio.pdfMode")}
                </label>
                <SegmentedControl
                  value={mode}
                  onChange={(next) => changeMode(next as PdfImportMode)}
                  fullWidth
                  options={[
                    { value: "quiz", label: t("admin.studio.pdfModeQuiz") },
                    { value: "written", label: t("admin.studio.pdfModeWritten") },
                  ]}
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  {t("admin.studio.pdfLanguage")}
                </label>
                <Select aria-label={t("admin.studio.pdfLanguage")} value={language} onValueChange={setLanguage}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="en">English</SelectItem>
                    <SelectItem value="ar">العربية</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
        )}

        {phase === "review" && review && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{fileName}</span>
              <span aria-hidden>·</span>
              <span>
                {review.mode === "quiz"
                  ? t("admin.studio.pdfFound", { count: String(rows.length) })
                  : t("admin.studio.pdfFoundPrompts", { count: String(rows.length) })}
              </span>
              <span aria-hidden>·</span>
              <span className="text-success">{t("admin.studio.pdfReady", { count: String(readyCount) })}</span>
              {missingKeys > 0 && (
                <span className="inline-flex items-center gap-1 text-warning">
                  <AlertTriangle className="size-3.5" />
                  {t("admin.studio.pdfMissingKeys", { count: String(missingKeys) })}
                </span>
              )}
              {droppedCount > 0 && <span>{t("admin.studio.pdfDropped", { count: String(droppedCount) })}</span>}
            </div>

            {notice && <p className="rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning">{notice}</p>}

            <div className="max-h-80 space-y-2 overflow-y-auto pe-1">
              {rows.map((row) => (
                <ReviewCard
                  key={row.key}
                  row={row}
                  mode={review.mode}
                  open={!!expanded[row.key]}
                  onToggleOpen={() => setExpanded((current) => ({ ...current, [row.key]: !current[row.key] }))}
                  onPatch={(patch) => patchRow(row.key, patch)}
                />
              ))}
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {t("admin.studio.pdfTitleField")}
              </label>
              <Input aria-label={t("admin.studio.pdfTitleField")} value={title} onChange={(event) => setTitle(event.target.value)} />
            </div>
          </div>
        )}

        {phase === "done" && (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <span className="flex size-14 items-center justify-center rounded-full bg-success-soft">
              <CheckCircle2 className="size-6 text-success" />
            </span>
            <p className="text-sm text-muted-foreground">{t("admin.studio.pdfDone")}</p>
          </div>
        )}

        {error && (
          <p role="alert" className="rounded-lg bg-destructive-soft px-3 py-2 text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          {phase === "review" && (
            <>
              <Button variant="outline" disabled={busy} onClick={() => setPhase("pick")}>
                {t("admin.studio.pdfBack")}
              </Button>
              <Button disabled={busy || readyCount === 0} loading={busy} onClick={() => void importPack()}>
                {busy ? t("admin.studio.pdfImporting") : t("admin.studio.pdfImportGo", { count: String(readyCount) })}
              </Button>
            </>
          )}
          {phase === "done" && (
            <>
              <Button variant="outline" onClick={onClose}>
                {t("admin.studio.pdfClose")}
              </Button>
              {createdId && onImported && (
                <Button
                  onClick={() => {
                    onImported(createdId);
                    onClose();
                  }}
                >
                  {t("admin.studio.pdfOpen")}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * One question in the review table.
 *
 * Collapsed it shows the stem and what is wrong with it; expanded it becomes
 * editable, so a truncated stem or a mis-split option can be fixed without
 * retyping the question into a fresh pack.
 */
function ReviewCard({
  row,
  mode,
  open,
  onToggleOpen,
  onPatch,
}: {
  row: ReviewRow;
  mode: PdfImportMode;
  open: boolean;
  onToggleOpen: () => void;
  onPatch: (patch: Partial<ReviewRow>) => void;
}) {
  const { t } = useI18n();
  const needsKey = mode === "quiz" && row.correct === null;
  const editorId = `pdf-import-row-${row.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const flagged = row.warnings.length > 0;

  return (
    <div
      className={cn(
        "rounded-xl border border-border bg-card/60 px-3 py-2",
        row.dropped && "opacity-60",
        !row.dropped && needsKey && "border-warning/50",
      )}
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0 rounded-md bg-muted/50 px-1.5 py-0.5 text-2xs font-medium tabular-nums text-muted-foreground">
          {row.number}
        </span>
        <p className={cn("min-w-0 flex-1 text-sm text-start line-clamp-2", row.dropped && "line-through")}>{row.stem || t("admin.studio.pdfEmptyStem")}</p>
        {mode === "quiz" && (
          <Select
            value={row.correct === null ? "none" : String(row.correct)}
            onValueChange={(value) => onPatch({ correct: value === "none" ? null : Number(value) })}
          >
            <SelectTrigger
              className={cn("h-7 w-24 shrink-0 text-xs", needsKey && "border-warning text-warning")}
              aria-label={t("admin.studio.pdfSetKey")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">{t("admin.studio.pdfNoKey")}</SelectItem>
              {row.options.map((_, index) => (
                <SelectItem key={index} value={String(index)}>
                  {LETTERS[index] ?? index + 1}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {flagged && (
          <span
            className="mt-1 inline-flex shrink-0 items-center gap-1 text-2xs text-warning"
            title={row.warnings.join("\n")}
          >
            <AlertTriangle className="size-3.5" />
            {row.warnings.length}
          </span>
        )}
        <button
          type="button"
          onClick={onToggleOpen}
          aria-label={t("admin.studio.pdfEdit")}
          aria-expanded={open}
          aria-controls={open ? editorId : undefined}
          className="mt-0.5 shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted/50 active:bg-muted/70 hover:text-foreground"
        >
          <Pencil className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={() => onPatch({ dropped: !row.dropped })}
          aria-label={row.dropped ? t("admin.studio.pdfRestore") : t("admin.studio.pdfDropRow")}
          className={cn(
            "mt-0.5 shrink-0 rounded-md p-1 hover:bg-muted/50 active:bg-muted/70",
            row.dropped ? "text-muted-foreground hover:text-foreground" : "text-muted-foreground hover:text-destructive",
          )}
        >
          {row.dropped ? <Undo2 className="size-3.5" /> : <Trash2 className="size-3.5" />}
        </button>
      </div>

      {open && (
        <div id={editorId} className="mt-2 space-y-2 ps-7">
          <div>
            <label className="mb-1 block text-2xs uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.pdfStem")}
            </label>
            <Textarea aria-label={t("admin.studio.pdfStem")}
              value={row.stem}
              rows={2}
              className="text-sm"
              onChange={(event) => onPatch({ stem: event.target.value })}
            />
          </div>
          {mode === "quiz" && row.options.length > 0 && (
            <div className="space-y-1">
              <label className="block text-2xs uppercase tracking-wider text-muted-foreground">
                {t("admin.studio.pdfOptions")}
              </label>
              {row.options.map((option, index) => (
                <div key={index} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name={`pdf-answer-${row.key}`}
                    checked={row.correct === index}
                    onChange={() => onPatch({ correct: index })}
                    aria-label={`${LETTERS[index] ?? index + 1}`}
                    className="size-3.5 shrink-0 accent-primary"
                  />
                  <span className="w-4 shrink-0 text-xs text-muted-foreground">{LETTERS[index] ?? index + 1}</span>
                  <Input aria-label={`${t("admin.studio.pdfOptions")} ${LETTERS[index] ?? index + 1}`}
                    value={option}
                    className="h-7 text-sm"
                    onChange={(event) => {
                      const options = row.options.map((item, i) => (i === index ? event.target.value : item));
                      onPatch({ options });
                    }}
                  />
                </div>
              ))}
            </div>
          )}
          {mode === "written" && (
            <>
              <div>
                <label className="mb-1 block text-2xs uppercase tracking-wider text-muted-foreground">
                  {t("admin.studio.pdfModelAnswer")}
                </label>
                <Textarea aria-label={t("admin.studio.pdfModelAnswer")}
                  value={row.sampleAnswer}
                  rows={2}
                  className="text-sm"
                  onChange={(event) => onPatch({ sampleAnswer: event.target.value })}
                />
              </div>
              {row.rubric.length > 0 && (
                <div>
                  <label className="block text-2xs uppercase tracking-wider text-muted-foreground">
                    {t("admin.studio.pdfRubric")}
                  </label>
                  <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                    {row.rubric.map((item) => (
                      <li key={item.id} className="flex items-start justify-between gap-2">
                        <span className="min-w-0 flex-1">{item.criterion}</span>
                        <span className="shrink-0 tabular-nums">{item.maxPoints}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
          {row.warnings.length > 0 && (
            <ul className="space-y-0.5 rounded-lg bg-warning-soft px-2 py-1.5 text-2xs text-warning">
              {row.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
