"use client";

/**
 * The EmbedPDF reader — Osler's default PDF surface, dressed as Osler.
 *
 * Eyad approved the ~8 MB first-open cost (WASM + worker, runtime-cached by
 * the service worker under `/_next/static/` after that) and asked for it
 * integrated into our design, not dropped in as a foreign embed. So:
 *
 * - Colours, radius and font come from Osler's own tokens. EmbedPDF's theme
 *   tokens are CSS variables (`--epdf-*`) that inherit through its shadow
 *   root from the host, so each one is aliased to the matching Osler
 *   variable below. A custom palette recolours the viewer with no code here,
 *   and dark/light follows the app's own `<html>` class, not the OS.
 * - Features a student reader has no business offering (signatures, form
 *   building, stamps, shapes, opening other documents, tabs, print, page
 *   editing, underline/strikeout markup, sticky notes, link creation) are
 *   switched off, so only View / Annotate remain and every mark a student
 *   can make is one the annotation bridge can store.
 * - Marks are Osler records, projected on open and written back on edit
 *   (`@/lib/osler/embedpdf-bridge`): the store stays canonical for sync,
 *   backup and the marks panel, and a document that will not open here
 *   reports `onFailed` so the caller can fall back to the pdf.js reader.
 *
 * Loaded only when a PDF is actually open (dynamic import in pdf-viewer),
 * so no article page pays for the engine.
 */

import * as React from "react";
import { PDFViewer } from "@embedpdf/viewer-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { annotationsStore } from "@/lib/osler/annotations-store";
import { canonicalSourcePath, noteIdFor, type Annotation } from "@/lib/osler/annotations";
import {
  OSLER_NEW_NM_PREFIX,
  draftFromRecord,
  recordChanged,
  recordIdFromNm,
  recordsFromAnnotation,
  type EmbedAnnotation,
} from "@/lib/osler/embedpdf-bridge";
import { notes as notesStore } from "@/lib/osler/storage";
import type { PdfReaderProps } from "./pdf-reader";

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
  "--epdf-font":
    "var(--font-cairo-arabic), var(--font-cairo-latin), var(--font-google-sans), system-ui, sans-serif",
};

/** What a student reader offers: read, search, thumbnails, outline, mark.
 *  Everything that turns it into a document editor stays off, and so does
 *  every mark kind the bridge cannot store (markup, sticky notes, links). */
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
  "annotations.markup": false,
  "annotations.notes": false,
  "annotations.links": false,
} as const;

/** Tools that put ink on the page: the host holds its swipe-back gesture
 *  off while one is in hand. */
const DRAWING_TOOLS = new Set(["ink", "ink-highlight", "highlight", "free-text"]);

/** The slice of the EmbedPDF viewer this component drives, structural so
 *  the bridge does not depend on transitive plugin types. */
interface ViewerLike {
  documents: {
    onOpened: (listener: (e: { documentId: string }) => void) => () => void;
    onOpenFailed: (listener: (e: { documentId: string }) => void) => () => void;
    listPages: (id?: string) => ReadonlyArray<{
      size?: { width: number; height: number };
      width?: number;
      height?: number;
    }>;
  };
  forDocument: (id: string) => {
    tryGet: (name: string) => unknown;
  };
}

interface AnnotationApi {
  list: () => ReadonlyArray<EmbedAnnotation & { page?: unknown }>;
  create: (page: number, draft: unknown) => Promise<unknown>;
  getStatus: () => string;
  onCreated: (listener: () => void) => () => void;
  onUpdated: (listener: () => void) => () => void;
  onDeleted: (listener: () => void) => () => void;
}

interface StageApi {
  goToPage: (page: number, options?: { behavior?: "instant" | "smooth" }) => void;
  getPageCount: () => number;
}

interface InteractionApi {
  getActiveToolId: () => string;
  onToolChanged: (listener: (e: { toolId: string }) => void) => () => void;
}

export function EmbedPdfReader({ url, title, startPage, sourcePath, onFailed, onDrawingChange }: PdfReaderProps) {
  const { lang } = useI18n();
  const [mode, setMode] = React.useState<"dark" | "light">("dark");
  const source = React.useMemo(
    () => canonicalSourcePath(sourcePath ?? url) || url,
    [sourcePath, url],
  );
  const onFailedRef = React.useRef(onFailed);
  onFailedRef.current = onFailed;
  const onDrawingRef = React.useRef(onDrawingChange);
  onDrawingRef.current = onDrawingChange;
  const startPageRef = React.useRef(startPage);
  startPageRef.current = startPage;

  // Follow the app's theme, not the OS: Osler's provider stamps the variant
  // on <html>, and a custom palette keeps that class too.
  React.useEffect(() => {
    const root = document.documentElement;
    const read = () => setMode(root.classList.contains("light") ? "light" : "dark");
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  const wire = React.useCallback(
    (viewerRaw: unknown) => {
      const viewer = viewerRaw as ViewerLike;
      let disposed = false;
      const unsubscribes: Array<() => void> = [];
      // Records projected into this document, by id. Only these may be
      // deleted by a write-back; anything else in the store is not ours to
      // reconcile away.
      const projected = new Map<string, Annotation>();
      let saveTimer: ReturnType<typeof setTimeout> | null = null;
      let projecting = false;

      const pageSize = (documentId: string, page: number) => {
        const info = viewer.documents.listPages(documentId)[page];
        return {
          widthPt: info?.size?.width ?? info?.width ?? 612,
          heightPt: info?.size?.height ?? info?.height ?? 792,
        };
      };

      unsubscribes.push(
        viewer.documents.onOpenFailed((event) => {
          // Never silent: a default reader that cannot open (the CSP once
          // refused its WASM on every deployed instance) must leave a trace,
          // not just quietly show the old surface.
          console.error("[osler/embedpdf-reader] could not open the document", event);
          if (!disposed) onFailedRef.current?.();
        }),
      );

      unsubscribes.push(
        viewer.documents.onOpened(async ({ documentId }) => {
          const scoped = viewer.forDocument(documentId);
          const annotation = scoped.tryGet("annotation") as AnnotationApi | null;
          const stage = scoped.tryGet("stage") as StageApi | null;
          const interaction = scoped.tryGet("interaction") as InteractionApi | null;
          if (!annotation) return;

          if (interaction) {
            onDrawingRef.current?.(DRAWING_TOOLS.has(interaction.getActiveToolId()));
            unsubscribes.push(
              interaction.onToolChanged(({ toolId }) =>
                onDrawingRef.current?.(DRAWING_TOOLS.has(toolId)),
              ),
            );
          }

          // Land on the page the link named, not the top of the document.
          const wanted = startPageRef.current;
          if (stage && wanted && wanted > 1) {
            stage.goToPage(Math.min(wanted - 1, Math.max(0, stage.getPageCount() - 1)), {
              behavior: "instant",
            });
          }

          // Project the student's marks. `projecting` only suppresses the
          // reconcile the creates themselves trigger; the round-trip check
          // in recordChanged is the real guard against churn.
          projecting = true;
          try {
            const records = await annotationsStore.listForSource(source);
            for (const record of records) {
              if (disposed) return;
              if (record.source.type !== "pdf") continue;
              const made = draftFromRecord(record);
              if (!made) continue;
              try {
                await annotation.create(made.page, made.draft);
                projected.set(record.id, record);
              } catch {
                // One unprojectable mark must not keep the rest off the page.
              }
            }
          } catch {
            // Marks failing to load must not keep the document closed.
          } finally {
            projecting = false;
          }

          const reconcile = async () => {
            if (disposed || projecting) return;
            const seen = new Set<string>();
            for (const item of annotation.list()) {
              const page = pageIndexOf(item, viewer, documentId);
              if (page === null) continue;
              const existingId = recordIdFromNm(item.nm);
              const existing = existingId ? projected.get(existingId) : undefined;
              const records = recordsFromAnnotation(
                item,
                page,
                pageSize(documentId, page),
                { path: source, title },
                existing,
              );
              if (!records) continue;
              for (const record of records) {
                seen.add(record.id);
                const before = projected.get(record.id);
                if (!recordChanged(record, before)) continue;
                try {
                  const saved = await annotationsStore.save({
                    id: record.id,
                    kind: record.kind,
                    source: record.source,
                    anchor: record.anchor,
                    color: record.color,
                    // undefined keeps a stored note; a cleared comment in
                    // the reader arrives as no contents and clears it.
                    note: record.note ?? "",
                  });
                  projected.set(record.id, saved);
                } catch {
                  // A failed write leaves the mark on the page; the next
                  // edit reconciles again.
                }
              }
            }
            // A projected mark that is gone from the page was deleted in
            // the reader. Tombstone it and drop its converted note, the
            // same pair the pdf.js reader's removeMark performs.
            for (const id of [...projected.keys()]) {
              if (seen.has(id)) continue;
              projected.delete(id);
              try {
                await annotationsStore.remove(id);
                await notesStore.delete(noteIdFor(id));
              } catch {
                // Already gone is fine.
              }
            }
          };

          const schedule = () => {
            if (saveTimer) clearTimeout(saveTimer);
            saveTimer = setTimeout(() => void reconcile(), 600);
          };
          unsubscribes.push(annotation.onCreated(schedule));
          unsubscribes.push(annotation.onUpdated(schedule));
          unsubscribes.push(annotation.onDeleted(schedule));
        }),
      );

      return () => {
        disposed = true;
        if (saveTimer) clearTimeout(saveTimer);
        for (const unsubscribe of unsubscribes) unsubscribe();
        onDrawingRef.current?.(false);
      };
    },
    [source, title],
  );

  const cleanupRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => cleanupRef.current?.(), []);

  return (
    <div
      data-testid="embedpdf-reader"
      className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-muted/40 dark:bg-black/30"
      style={OSLER_TOKENS as React.CSSProperties}
    >
      <PDFViewer
        src={url}
        locale={lang === "ar" ? "ar" : "en"}
        theme={{ preference: mode }}
        features={FEATURES}
        annotationNamePrefix={OSLER_NEW_NM_PREFIX}
        warnBeforeLeaving={false}
        style={{ height: "100%", width: "100%" }}
        onReady={(viewer) => {
          cleanupRef.current?.();
          cleanupRef.current = wire(viewer);
        }}
      />
    </div>
  );
}

/** Which page an annotation sits on, as an index. The engine names pages by
 *  object number; the document's page list is the Rosetta stone. */
function pageIndexOf(
  item: EmbedAnnotation & { page?: unknown },
  viewer: ViewerLike,
  documentId: string,
): number | null {
  const page = item.page as { objectNumber?: number } | number | undefined;
  if (typeof page === "number") return page;
  const pages = viewer.documents.listPages(documentId) as ReadonlyArray<{
    ref?: { objectNumber?: number };
    objectNumber?: number;
  }>;
  const objectNumber = page?.objectNumber;
  if (objectNumber === undefined) return null;
  const index = pages.findIndex(
    (info) => (info.ref?.objectNumber ?? info.objectNumber) === objectNumber,
  );
  return index >= 0 ? index : null;
}
