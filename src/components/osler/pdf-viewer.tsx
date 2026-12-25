"use client";

/**
 * PdfViewer — shared PDF surface for every article reader (library reader,
 * floating article modal).
 *
 * The EmbedPDF reader is the surface now, on every device, integrated into
 * Osler's design and wired to the same annotation store. Behind it sits the
 * pdf.js reader, kept as the fallback for a document EmbedPDF will not open
 * (its whole-file download and WASM engine have failure modes pdf.js does
 * not), and behind that the browser's own viewer in an iframe on a desktop
 * and an open/download pair on a phone, which cannot render a PDF in an
 * iframe at all. A student should always reach their file.
 */

import * as React from "react";
import dynamic from "next/dynamic";
import { FileText, ExternalLink, Download } from "lucide-react";
import { useI18n } from "./i18n-provider";
import { useIsMobile } from "@/hooks/use-mobile";
import { haptic } from "@/lib/osler/native";

/** Each reader is a chunk of its own: the EmbedPDF engine is ~8 MB of WASM
 *  and worker on first open (runtime-cached after that), pdf.js and its
 *  worker are heavy too, and no article should download either unless a PDF
 *  is actually open. */
const EmbedPdfReader = dynamic(
  () => import("./pdf-reader/embedpdf-reader").then((m) => m.EmbedPdfReader),
  { ssr: false }
);
const PdfReader = dynamic(
  () => import("./pdf-reader/pdf-reader").then((m) => m.PdfReader),
  { ssr: false }
);

export function PdfViewer({
  url,
  title,
  startPage,
  sourcePath,
  onDrawingChange,
}: {
  url: string;
  title: string;
  startPage?: number;
  sourcePath?: string;
  onDrawingChange?: (drawing: boolean) => void;
}) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  // A document a reader could not open drops to the next surface rather
  // than leaving the student on an error screen with no way to their file.
  // Each failure is remembered against the document it belongs to, so
  // opening a different document in the same surface starts at the top.
  const [embedFailedFor, setEmbedFailedFor] = React.useState<string | null>(null);
  const [failedFor, setFailedFor] = React.useState<string | null>(null);
  const failed = failedFor === url;

  if (embedFailedFor !== url) {
    return (
      <EmbedPdfReader
        url={url}
        title={title}
        startPage={startPage}
        sourcePath={sourcePath}
        onFailed={() => setEmbedFailedFor(url)}
        onDrawingChange={onDrawingChange}
      />
    );
  }

  if (!failed) {
    return (
      <PdfReader
        url={url}
        title={title}
        startPage={startPage}
        sourcePath={sourcePath}
        onFailed={() => setFailedFor(url)}
        onDrawingChange={onDrawingChange}
      />
    );
  }

  if (isMobile) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center px-6 py-16 gap-6 bg-muted/20">
        <div className="w-20 h-20 rounded-xl bg-warning-soft text-warning flex items-center justify-center">
          <FileText className="size-10" />
        </div>
        <div className="text-center max-w-xs">
          <h2 className="text-base font-semibold mb-1">{title}</h2>
          <p className="text-sm text-muted-foreground">{t("library.pdfOpenDesc")}</p>
        </div>
        <div className="flex flex-col gap-3 w-full max-w-xs">
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="flex items-center justify-center gap-2 h-11 rounded-xl bg-primary text-primary-foreground text-sm font-medium transition-colors hover:bg-primary/90"
            onClick={() => haptic("light")}
          >
            <ExternalLink className="size-4" />
            {t("library.pdfOpen")}
          </a>
          <a
            href={url}
            download
            className="flex items-center justify-center gap-2 h-11 rounded-xl bg-muted text-foreground text-sm font-medium transition-colors hover:bg-muted/70"
            onClick={() => haptic("light")}
          >
            <Download className="size-4" />
            {t("library.pdfDownload")}
          </a>
        </div>
      </div>
    );
  }

  // Desktop: native browser PDF rendering via iframe
  return (
    <div className="flex-1 flex flex-col">
      <div className="flex items-center justify-between px-6 py-2.5 border-b border-border bg-card/60 backdrop-blur-md shrink-0">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <FileText className="size-3.5 text-warning" />
          <span className="font-medium">{t("library.pdfViewer")}</span>
        </div>
        <div className="flex items-center gap-2">
          <a
            href={url}
            download
            className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1 transition-colors"
            title={t("library.pdfDownload")}
          >
            <Download className="size-3" />
            {t("library.pdfDownload")}
          </a>
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="text-xs text-primary hover:underline flex items-center gap-1 font-medium"
          >
            <ExternalLink className="size-3" />
            {t("library.pdfOpen")}
          </a>
        </div>
      </div>
      {/* frame-sandbox-exempt: the browser's built-in PDF viewer does not render inside a sandboxed frame; url is a PDF, not authored HTML */}
      <iframe
        src={url}
        className="w-full flex-1 border-0 bg-background"
        title={title}
      />
    </div>
  );
}
