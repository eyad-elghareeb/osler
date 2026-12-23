"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { BookOpen, FileText, Upload } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { Button } from "@/components/ui/button";
import { LoadingState } from "@/components/osler/ui-primitives";
import {
  ArticleMetaForm,
  cleanMetaDraft,
  metaDraftFrom,
  type ArticleMetaDraft,
} from "./shared";

// epubjs only loads when a book preview actually opens — same split the
// review queue and studio detail panel use.
const EpubReader = dynamic(
  () => import("@/components/osler/epub-reader").then((m) => ({ default: m.EpubReader })),
  { ssr: false, loading: () => null },
);

export type ArtifactKind = "epub" | "pdf";

export interface ArtifactEditorProps {
  kind: ArtifactKind;
  /** Blob URL of the archive for the reader. Null while loading / unavailable.
   *  The parent owns its lifecycle (fetch + revoke) — this component never
   *  sees the bytes, so a 100MB book can't freeze the editor. */
  previewUrl: string | null;
  previewLoading: boolean;
  /** The archive is too large to materialize for preview — metadata only. */
  previewTooLarge: boolean;
  /** The preview fetch/decode failed (distinct from "too large"). */
  previewFailed: boolean;
  /** Stable key scoping the reader's saved position. */
  previewKey: string;
  /** Fallback title until the reader parses the OPF. */
  title: string;
  /** Library sidecar metadata (`.meta.json` merged view). */
  meta: Record<string, unknown> | null;
  onChange: (next: { body: string; contentType: ArtifactKind; meta: Record<string, unknown> }) => void;
  /** Persist the replacement file straight to storage (no editor state). */
  onReplace: (file: File) => Promise<void>;
  replacing: boolean;
  readOnly?: boolean;
}

/**
 * Binary artifact editor (EPUB/PDF) — explore like the client reader, edit
 * the metadata sidecar. The archive bytes are NEVER held in editor state:
 * the reader streams from a parent-owned blob URL, metadata edits emit only
 * the sidecar draft, and Replace uploads straight to storage.
 */
export function ArtifactEditor({
  kind,
  previewUrl,
  previewLoading,
  previewTooLarge,
  previewFailed,
  previewKey,
  title,
  meta,
  onChange,
  onReplace,
  replacing,
  readOnly,
}: ArtifactEditorProps) {
  const { t } = useI18n();
  const fileRef = React.useRef<HTMLInputElement>(null);
  const [metaDraft, setMetaDraft] = React.useState<ArticleMetaDraft>(() => metaDraftFrom({}, meta));
  // Re-seed when the parent loads a different file's sidecar.
  React.useEffect(() => {
    setMetaDraft(metaDraftFrom({}, meta));
  }, [meta]);

  function patchMeta(patch: Partial<ArticleMetaDraft>) {
    const next = { ...metaDraft, ...patch };
    setMetaDraft(next);
    // Body stays empty by contract — the parent persists only the sidecar.
    onChange({ body: "", contentType: kind, meta: cleanMetaDraft(next) });
  }

  const accept = kind === "pdf" ? "application/pdf,.pdf" : "application/epub+zip,.epub";

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto osler-scroll-y">
      <div className="rounded-xl border border-info/30 bg-info/10 p-3">
        <div className="flex items-start gap-2 text-xs">
          {kind === "pdf" ? (
            <FileText className="size-3.5 shrink-0 text-warning" />
          ) : (
            <BookOpen className="size-3.5 shrink-0 text-info" />
          )}
          <p className="leading-relaxed text-muted-foreground">{t("admin.content.editor.artifactNote")}</p>
        </div>
      </div>

      {kind === "epub" ? (
        <div className="flex h-[55vh] min-h-[320px] shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-card">
          {previewLoading ? (
            <LoadingState label={t("common.loading")} />
          ) : previewUrl ? (
            // The book owns its scroller — never nest overflow around it.
            <EpubReader
              fileUrl={previewUrl}
              fileKey={previewKey}
              title={title}
              fontSize={15}
              lineHeight={1.7}
              maxWidth={640}
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
              <BookOpen className="size-10 text-muted-foreground/40" />
              <p className="text-xs text-muted-foreground">
                {previewTooLarge
                  ? t("admin.content.editor.artifactTooLargePreview")
                  : previewFailed
                    ? t("admin.content.previewFailedR2")
                    : t("admin.content.previewUnavailableR2")}
              </p>
            </div>
          )}
        </div>
      ) : (
        <div className="flex shrink-0 flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed border-border bg-muted/20 p-8">
          <FileText className="size-12 text-warning" />
          <p className="text-sm text-muted-foreground">{t("admin.content.editor.pdfDropHint")}</p>
        </div>
      )}

      {!readOnly && (
        <div className="flex shrink-0">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              haptic("selection");
              fileRef.current?.click();
            }}
            disabled={replacing}
          >
            <Upload className="size-3.5 me-1.5" />
            {replacing
              ? t("common.loading")
              : kind === "pdf"
                ? t("admin.content.editor.replacePdf")
                : t("admin.content.editor.replaceEpub")}
          </Button>
          <input aria-label={kind === "pdf" ? t("admin.content.editor.replacePdf") : t("admin.content.editor.replaceEpub")}
            ref={fileRef}
            type="file"
            accept={accept}
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onReplace(f);
              e.target.value = "";
            }}
          />
        </div>
      )}

      <ArticleMetaForm draft={metaDraft} onPatch={patchMeta} readOnly={readOnly} defaultOpen />
    </div>
  );
}
