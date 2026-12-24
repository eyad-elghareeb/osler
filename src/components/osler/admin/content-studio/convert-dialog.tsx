"use client";

/**
 * Convert Dialog — content-type conversion modal.
 *
 * Opens when the user picks "Convert" from the context menu or detail panel.
 * Shows:
 *   - The source content type (read-only)
 *   - A grid of target types (only the ones the source can convert to)
 *   - A live preview of the converted body (collapsed by default)
 *   - A "Convert & open" button that creates a new managed object with the
 *     converted body and routes to the editor.
 *
 * The original content is never modified — conversions always produce a new
 * managed object so admins can compare side-by-side.
 */

import * as React from "react";
import { Loader2, Repeat2, ArrowRight } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { haptic } from "@/lib/osler/native";
import { cn } from "@/lib/utils";
import { SegmentedControl } from "@/components/osler/ui-primitives";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useRouter } from "next/navigation";
import {
  adminApi,
  type ContentType,
} from "@/components/osler/admin/admin-api";
import type { ContentTreeNode } from "@/components/osler/admin/content-tree-pane";
import { r2KeyToWorkerUrl, isEpubR2Key } from "@/components/osler/admin/editors/image-upload";
import { dataUriToBytes, epubToMarkdown, hasZipMagic } from "@/components/osler/admin/editors/epub-tools";
import {
  convertOptionsFrom,
  convertContent,
  sourceHasChapters,
  type ConvertOption,
  type ChapterHandling,
} from "./converters";

interface ConvertDialogProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** The node to convert. Null when closed. Null when using direct props. */
  node: ContentTreeNode | null;
  /** Direct editor integration: bypass node loading with the live body. */
  directBody?: string;
  directType?: ContentType;
  directTitle?: string;
  directLanguage?: string;
  /** Called after a successful conversion — typically navigates to the
   *  newly-created object's editor. */
  onConverted?: (newId: string) => void;
}

export function ConvertDialog({ open, onOpenChange, node, directBody, directType, directTitle, directLanguage, onConverted }: ConvertDialogProps) {
  const { t } = useI18n();
  const { toast } = useToast();
  const router = useRouter();

  const [body, setBody] = React.useState<string>("");
  // EPUB archives can't be fetched as text — the bytes are held here so the
  // extract-to-markdown tool can run client-side without a second download.
  const [epubBytes, setEpubBytes] = React.useState<ArrayBuffer | null>(null);
  // True once a branch has established the source is an EPUB archive (R2 key
  // or managed data-URI body). Separate from epubBytes so the option grid can
  // render while the bytes are still decoding.
  const [epubSource, setEpubSource] = React.useState(false);
  const [bodyLoading, setBodyLoading] = React.useState(false);
  const [selected, setSelected] = React.useState<ConvertOption | null>(null);
  const [converted, setConverted] = React.useState<{ body: string; summary: string; itemCount?: number } | null>(null);
  const [converting, setConverting] = React.useState(false);
  // Chapters become the chapter filter in the student's session-start modal;
  // removing them merges the converted pack into one unfiltered pool.
  const [chaptersMode, setChaptersMode] = React.useState<ChapterHandling>("retain");

  // ── Load the source body when the dialog opens ────────────────────────
  React.useEffect(() => {
    if (!open) return;
    // Direct editor mode: live body passed in, no fetch needed.
    if (directBody != null && directType) {
      setBody(directBody);
      setEpubBytes(null);
      setEpubSource(false);
      setSelected(null);
      setConverted(null);
      setChaptersMode("retain");
      setBodyLoading(false);
      return;
    }
    if (!node) return;
    setBody("");
    setEpubBytes(null);
    setEpubSource(false);
    setSelected(null);
    setConverted(null);
    setChaptersMode("retain");
    setBodyLoading(true);

  const finishEpubBytes = (buf: ArrayBuffer) => {
    // Binary source — body stays empty; the extractor works from epubBytes.
    setEpubSource(true);
    setEpubBytes(buf);
  };

    (async () => {
      try {
        // Managed leaf → fetch body via adminApi.getContent. A managed EPUB
        // draft stores its archive as a data URI — decode it to bytes so the
        // extractor runs instead of the text converters. Decoded with a
        // chunked base64 pass (not `fetch(dataUri)`, which duplicates
        // multi-megabyte archives in memory), and ZIP-magic-verified so
        // legacy `octet-stream` bodies are recognised too.
        if (node.managed && node.cloudObject) {
          const obj = await adminApi.getContent(node.cloudObject.id);
          const nextBody = obj.body ?? "";
          const epubBytes = nextBody.startsWith("data:")
            ? (() => {
                const raw = dataUriToBytes(nextBody);
                return raw && hasZipMagic(raw) ? raw.buffer as ArrayBuffer : null;
              })()
            : null;
          if (epubBytes) {
            finishEpubBytes(epubBytes);
            setBodyLoading(false);
            return;
          }
          if (nextBody.startsWith("data:application/epub")) {
            toast({ title: t("admin.studio.convertLoadFailed"), variant: "destructive" });
            onOpenChange(false);
            setBodyLoading(false);
            return;
          }
          setBody(nextBody);
          return;
        }
        // Loose / staged R2 leaf → fetch via adminApi.getR2Content or the
        // public worker URL. EPUB archives travel as bytes (never text).
        if (node.r2Key) {
          if (isEpubR2Key(node.r2Key)) {
            try {
              const blob = node.r2Key.startsWith("content-staging/")
                ? await adminApi.getR2Binary(node.r2Key)
                : await fetch(r2KeyToWorkerUrl(node.r2Key) ?? "").then((r) => {
                  if (!r.ok) throw new Error(`HTTP ${r.status}`);
                  return r.blob();
                });
              finishEpubBytes(await blob.arrayBuffer());
            } catch (err) {
              toast({ title: t("admin.studio.convertLoadFailed"), description: String(err), variant: "destructive" });
              onOpenChange(false);
            } finally {
              setBodyLoading(false);
            }
            return;
          }
          if (node.r2Key.startsWith("content-staging/")) {
            const res = await adminApi.getR2Content(node.r2Key);
            setBody(res.body);
            return;
          }
          // Public key — fetch from the worker directly
          const url = r2KeyToWorkerUrl(node.r2Key);
          if (!url) throw new Error("Cloud not configured");
          const r = await fetch(url);
          if (!r.ok) throw new Error(`${r.status}`);
          setBody(await r.text());
        }
      } catch (err) {
        toast({
          title: t("admin.studio.convertFailed", { error: String(err) }),
          variant: "destructive",
        });
        onOpenChange(false);
      } finally {
        setBodyLoading(false);
      }
    })();
  }, [open, node, directBody, directType, toast, t, onOpenChange]);

  // ── Infer source content type ─────────────────────────────────────────
  const sourceType: ContentType | null = React.useMemo(() => {
    if (directType) return directType;
    if (!node) return null;
    if (node.cloudObject?.content_type) return node.cloudObject.content_type;
    // Infer from extension / category
    if (node.ext === "md") return "library";
    if (node.r2Key?.includes("/qbank/")) return "quiz";
    if (node.r2Key?.includes("/flashcard/")) return "flashcard";
    if (node.r2Key?.includes("/osce/")) return "osce";
    if (node.r2Key?.includes("/videos/")) return "video";
    return "library";
  }, [node, directType]);

  // EPUB archives are binary — the "source type" is a format, not a body to parse.
  // Managed EPUB drafts surface as data-URI bodies rather than .epub keys,
  // flagged via epubSource when the loader decoded them.
  const isEpubSource = epubSource || (!!node?.r2Key && isEpubR2Key(node.r2Key));

  // Whether the source declares chapters — controls the retain/remove toggle.
  // EPUB extraction has no chapters to handle, so it never shows the toggle.
  const hasChapters = React.useMemo(() => {
    if (isEpubSource || bodyLoading || !body) return false;
    try {
      return sourceHasChapters(body);
    } catch {
      return false;
    }
  }, [body, bodyLoading, isEpubSource]);

  // ── Compute available conversion options ──────────────────────────────
  const options = React.useMemo<ConvertOption[]>(() => {
    if (!sourceType) return [];
    // EPUB sources get a single extraction option — the markdown body only
    // exists after the spine-to-markdown extractor runs.
    if (isEpubSource) {
      return [
        {
          target: "library" as ContentType,
          // ConvertOption keys, not pre-translated strings: the option
          // grid renders t(opt.labelKey) / t(opt.descriptionKey), so a
          // literal `label` here made the card render "undefined".
          labelKey: "admin.studio.convertEpubLabel",
          descriptionKey: "admin.studio.convertEpubDesc",
        },
      ];
    }
    return convertOptionsFrom(sourceType);
  }, [sourceType, isEpubSource, t]);

  // ── Run the conversion preview when an option is selected ─────────────
  React.useEffect(() => {
    if (!selected || !sourceType || bodyLoading) {
      setConverted(null);
      return;
    }
    // EPUB path: bytes → markdown (async, cancellable on re-select).
    if (isEpubSource) {
      if (!epubBytes) {
        setConverted(null);
        return;
      }
      let cancelled = false;
      setConverted(null);
      epubToMarkdown(epubBytes)
        .then((r) => {
          if (cancelled) return;
          setConverted({
            body: r.markdown,
            summary: t("admin.studio.convertEpubSummary", { converted: String(r.chaptersConverted), total: String(r.chaptersTotal) }),
            itemCount: r.chaptersConverted,
          });
        })
        .catch((err) => {
          if (cancelled) return;
          toast({ title: t("admin.studio.convertFailed", { error: String(err) }), variant: "destructive" });
        });
      return () => {
        cancelled = true;
      };
    }
    try {
      const result = convertContent(sourceType, selected.target, body, {
        chapters: hasChapters ? chaptersMode : "retain",
      });
      setConverted({ body: result.body, summary: result.summary, itemCount: result.itemCount });
    } catch (err) {
      setConverted(null);
      toast({
        title: t("admin.studio.convertFailed", { error: String(err) }),
        variant: "destructive",
      });
    }
  }, [selected, sourceType, body, bodyLoading, epubBytes, isEpubSource, hasChapters, chaptersMode, toast, t]);

  // ── Confirm: create a new managed object with the converted body ─────
  async function handleConfirm() {
    if (!selected || !sourceType || !converted) return;
    if (!node && directBody == null) return;
    setConverting(true);
    haptic("light");
    try {
      const title = ((node?.cloudObject?.title ?? node?.name ?? directTitle ?? "pack").replace(/\.[^.]+$/, "")) + ` (${selected.target})`;
      const language = node?.cloudObject?.language ?? directLanguage ?? "en";
      const createRes = await adminApi.createContent({
        contentType: selected.target,
        title,
        language,
        content: converted.body,
      });
      toast({
        title: t("admin.studio.convertSuccess", { from: sourceType, to: selected.target }),
        description: converted.summary,
      });
      haptic("success");
      onOpenChange(false);
      if (onConverted) onConverted(createRes.id);
      else router.push(`/admin/content?id=${encodeURIComponent(createRes.id)}`);
    } catch (err: any) {
      haptic("error");
      toast({
        title: t("admin.studio.convertFailed", { error: String(err?.message ?? err) }),
        variant: "destructive",
      });
    } finally {
      setConverting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Repeat2 className="size-4" />
            {t("admin.studio.convertTitle")}
          </DialogTitle>
          <DialogDescription>{t("admin.studio.convertDesc")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          {/* Source → Target row */}
          <div className="flex items-center gap-2 text-sm">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.convertFrom")}:
            </span>
            <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-xs">
              {isEpubSource ? t("admin.studio.convertFromEpub") : (sourceType ?? "?")}
            </span>
            <ArrowRight className="size-3.5 text-muted-foreground rtl-flip-x" />
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t("admin.studio.convertTo")}:
            </span>
            <span className="rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-xs text-primary-bright">
              {selected?.target ?? "?"}
            </span>
          </div>

          {/* Target options grid */}
          {bodyLoading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              {t("common.loading")}
            </div>
          ) : options.length === 0 ? (
            <div className="space-y-1.5 rounded-xl border border-border bg-muted/30 p-4 text-center">
              <p className="text-sm text-muted-foreground">
                {t("admin.studio.convertNoOptions")}
              </p>
              {!isEpubSource && (
                <p className="text-xs text-muted-foreground/80">
                  {t("admin.studio.convertLosslessOnly")}
                </p>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {options.map((opt) => (
                <button
                  key={opt.target}
                  type="button"
                  onClick={() => {
                    haptic("selection");
                    setSelected(opt);
                  }}
                  aria-pressed={selected?.target === opt.target}
                  className={cn(
                    "w-full rounded-xl border p-3 text-start transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                    selected?.target === opt.target
                      ? "border-primary/50 bg-primary/10 ring-1 ring-primary/30"
                      : "border-border bg-card hover:bg-muted/40",
                  )}
                >
                  <span className="text-sm font-semibold">{t(opt.labelKey)}</span>
                  <p className="mt-0.5 text-xs text-muted-foreground">{t(opt.descriptionKey)}</p>
                </button>
              ))}
            </div>
          )}

          {/* Chapters: keep them as session-setup filters, or drop them into one pool */}
          {hasChapters && selected && !isEpubSource && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-border bg-card p-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold">{t("admin.studio.convertChapters")}</p>
                <p className="text-2xs text-muted-foreground">
                  {t("admin.studio.convertChaptersHint")}
                </p>
              </div>
              <SegmentedControl<ChapterHandling>
                options={[
                  { value: "retain", label: t("admin.studio.convertChaptersRetain") },
                  { value: "remove", label: t("admin.studio.convertChaptersRemove") },
                ]}
                value={chaptersMode}
                onChange={(v) => {
                  haptic("selection");
                  setChaptersMode(v);
                }}
                label={t("admin.studio.convertChapters")}
                className="ms-auto"
              />
            </div>
          )}

          {/* Conversion summary + preview */}
          {converted && (
            <div className="space-y-2">
              <div className="rounded-md border border-border bg-muted/30 px-3 py-2">
                <p className="text-xs font-medium text-foreground">{converted.summary}</p>
                {converted.itemCount != null && (
                  <p className="mt-0.5 text-2xs text-muted-foreground">
                    {t("admin.studio.convertItemsProduced", { n: String(converted.itemCount) })}
                  </p>
                )}
              </div>
              <details>
                <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                  {t("admin.studio.convertPreview")}
                </summary>
                <pre className="mt-2 max-h-60 overflow-auto osler-scroll-y rounded-md border border-border bg-card p-2 text-2xs font-mono whitespace-pre-wrap break-words">
                  {converted.body.slice(0, 4000)}
                  {converted.body.length > 4000 && `\n\n${t("admin.studio.convertMoreChars", { n: String(converted.body.length - 4000) })}`}
                </pre>
              </details>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={converting}>
            {t("common.cancel")}
          </Button>
          <Button onClick={handleConfirm} disabled={!selected || converting || !converted}>
            {converting ? (
              <Loader2 className="me-1.5 size-3.5 animate-spin" />
            ) : (
              <Repeat2 className="me-1.5 size-3.5" />
            )}
            {t("admin.studio.convertConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
