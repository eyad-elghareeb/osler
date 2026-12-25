"use client";

/**
 * EmbedPDF spike — the candidate reader, dressed as Osler.
 *
 * Why this file exists: Eyad approved evaluating EmbedPDF v3
 * (@embedpdf/viewer-react, Apache-2.0) as a possible replacement for the
 * pdf.js reader, on the condition that it reads as part of Osler rather
 * than a foreign embed dropped into the page. So the integration here is
 * the point of the spike, not an afterthought:
 *
 * - Colours, radius and font come from Osler's own tokens. EmbedPDF's
 *   theme tokens are CSS variables (`--epdf-*`) that inherit through its
 *   shadow root from the host, so each one is aliased to the matching
 *   Osler variable below. A custom palette therefore recolours the
 *   viewer with no code here, and dark/light follows the app's own
 *   `<html>` class instead of the OS preference.
 * - Features a student reader has no business offering (signatures,
 *   form building, stamps, shapes, opening other documents, tabs) are
 *   switched off, so their buttons and mode tabs never appear.
 * - The viewer sits in an Osler card (border, radius, shadow) under an
 *   Osler page header, inside the app shell — same chrome as every
 *   other page.
 *
 * Loaded only from the flag-gated /pdf-spike route via a dynamic import,
 * so the engine's WebAssembly is never paid for by a student who does
 * not open the experiment. Nothing here writes annotations anywhere:
 * marks made in the spike live in the viewer's memory and die with the
 * tab, which is exactly what a spike should do until the migration
 * plan in docs/embedpdf-spike.md is approved.
 */

import * as React from "react";
import { PDFViewer } from "@embedpdf/viewer-react";
import { useI18n } from "@/components/osler/i18n-provider";

/** Osler token -> EmbedPDF token, aliased so palettes flow through. */
const OSLER_TOKENS: Record<string, string> = {
  "--epdf-accent": "var(--primary)",
  "--epdf-background": "var(--background)",
  "--epdf-surface": "var(--card)",
  "--epdf-surface-raised": "var(--popover)",
  "--epdf-text": "var(--foreground)",
  "--epdf-text-muted": "var(--muted-foreground)",
  "--epdf-border": "var(--border)",
  "--epdf-hover": "var(--accent)",
  "--epdf-canvas": "var(--muted)",
  "--epdf-page-background": "var(--card)",
  "--epdf-tooltip": "var(--popover)",
  "--epdf-tooltip-text": "var(--popover-foreground)",
  "--epdf-radius": "var(--radius)",
  // Cairo carries Arabic and Latin; Google Sans is the English UI face.
  // Listing both keeps the viewer's bars in the same faces as the shell
  // in either direction.
  "--epdf-font":
    "var(--font-cairo-arabic), var(--font-cairo-latin), var(--font-google-sans), system-ui, sans-serif",
};

/** What a student reader offers: read, search, thumbnails, outline, mark.
 *  Everything that turns it into a document editor stays off. */
const FEATURES = {
  signatures: false,
  forms: false,
  stamps: false,
  shapes: false,
  redaction: false,
  measurement: false,
  snapshots: false,
  pages: false,
  "attachments.adding": false,
  "documents.open": false,
  "documents.tabs": false,
  "documents.print": false,
  "outline.editing": false,
} as const;

/** Timing marks for the spike measurements (first paint of the viewer,
 *  document open). Read by the measurement harness; harmless otherwise. */
interface SpikeMarks {
  mountedAt: number;
  readyAt?: number;
  documentAt?: number;
}

declare global {
  interface Window {
    __embedpdfSpike?: SpikeMarks;
  }
}

export function EmbedPdfSpike({ src }: { src: string }) {
  const { lang } = useI18n();
  const [mode, setMode] = React.useState<"dark" | "light">("dark");

  // Follow the app's theme, not the OS: Osler's provider stamps the
  // variant on <html>, and a custom palette keeps that class too.
  React.useEffect(() => {
    const root = document.documentElement;
    const read = () => setMode(root.classList.contains("light") ? "light" : "dark");
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => {
    window.__embedpdfSpike = { mountedAt: performance.now() };
  }, []);

  return (
    <div
      data-testid="embedpdf-spike"
      className="h-full min-h-0 w-full overflow-hidden rounded-xl border border-border bg-card shadow-e1"
      style={OSLER_TOKENS as React.CSSProperties}
    >
      <PDFViewer
        src={src}
        locale={lang === "ar" ? "ar" : "en"}
        theme={{ preference: mode }}
        features={FEATURES}
        warnBeforeLeaving={false}
        style={{ height: "100%", width: "100%" }}
        onReady={() => {
          if (window.__embedpdfSpike) window.__embedpdfSpike.readyAt = performance.now();
        }}
        onDocumentChange={(id) => {
          if (id && window.__embedpdfSpike) {
            window.__embedpdfSpike.documentAt = performance.now();
          }
        }}
      />
    </div>
  );
}
