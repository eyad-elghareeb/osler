"use client";

/**
 * `FlashcardCardPreview` — one card, rendered the way a student sees it.
 *
 * Used by the ADMIN flashcard editor (per-card "preview" and inline under the
 * fields) and by the admin ticket triage dialog (the flashcard counterpart of
 * `ReportedQuestion`). It exists because a card is authored as a MIX of markdown,
 * cloze braces and raw inline `<img src="…">`, and none of that is visible when
 * the card is only ever shown as four raw text fields: live packs embed 16-31
 * images per pack as bare `<img>` tags inside `back` / `extra`, so an
 * image-invisible editor cannot tell a working card from a broken one.
 *
 * Every surface shares this component and the renderers in
 * `@/lib/osler/flashcard-render`, so the editor, the ticket dialog and the
 * student session cannot drift — the only variable is the asset base.
 */

import * as React from "react";
import { Lightbulb, Sparkles } from "lucide-react";
import { useI18n } from "@/components/osler/i18n-provider";
import { cn } from "@/lib/utils";
import type { Flashcard, FlashcardImage } from "@/lib/osler/types";
import { isClozeCard } from "@/lib/osler/flashcard-card";
import {
  asImageList,
  renderCardMarkdown,
  renderCloze,
  type CardAssetBase,
} from "@/lib/osler/flashcard-render";

/** One labelled face of a card. */
function CardFace({
  label,
  icon: Icon,
  html,
  images,
  base,
  muted,
  onImageClick,
}: {
  label: string;
  icon: typeof Lightbulb;
  html: string;
  images: FlashcardImage[];
  base: CardAssetBase;
  muted?: boolean;
  onImageClick?: (src: string) => void;
}) {
  const resolve = base.resolveAsset;
  if (!html && images.length === 0) return null;
  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon className="size-3" />
        {label}
      </div>
      {/* `osler-prose` is the one rich-text system (AGENTS: never add a fourth).
          `osler-card-prose` gives it the card's own measure. */}
      {html && (
        <div
          className={cn("osler-prose osler-card-prose text-sm", muted && "text-muted-foreground")}
          // The HTML comes from `renderRichText`, which escapes authored text
          // first and scheme-checks every image src.
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
      {images.length > 0 && (
        <div className="flex flex-wrap items-start gap-3">
          {images.map((img, i) => {
            if (!img || typeof img.src !== "string" || !img.src.trim()) return null;
            // No resolver configured → this surface has no base for the pack's
            // images, so it shows the images as unresolvable rather than
            // rendering them against a URL that does not exist.
            const src = resolve ? resolve(img.src) : img.src;
            if (!src) return null;
            const body = (
              <img
                src={src}
                alt={img.alt ?? ""}
                loading="lazy"
                decoding="async"
                className="max-h-56 w-auto rounded-lg border border-border bg-muted/40 object-contain"
              />
            );
            return (
              <figure key={`${img.src}-${i}`} className="flex max-w-full flex-col items-center">
                {onImageClick ? (
                  <button type="button" onClick={() => onImageClick(img.src)} className="cursor-zoom-in">
                    {body}
                  </button>
                ) : (
                  body
                )}
                {img.caption && (
                  <figcaption className="mt-1 text-center text-xs text-muted-foreground">
                    {img.caption}
                  </figcaption>
                )}
              </figure>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Render one card's visible content.
 *
 * `clozeIdx` selects which deletion is hidden (null = a basic card, or a cloze
 * card shown with every answer visible). `reveal` is the flip state for a cloze
 * card — hidden shows `[…]`, revealed shows the answer highlighted.
 */
export function FlashcardCardPreview({
  card,
  base,
  clozeIdx = null,
  reveal = true,
  onImageClick,
  className,
}: {
  card: Flashcard | null | undefined;
  base: CardAssetBase;
  /** Which cloze deletion to hide, or null for a basic card. */
  clozeIdx?: number | null;
  /** Cloze flip state. Ignored for basic cards. */
  reveal?: boolean;
  onImageClick?: (src: string) => void;
  className?: string;
}) {
  const { t } = useI18n();
  if (!card) return null;
  const frontImages = asImageList(card.image);
  const backImages = asImageList(card.backImage);

  // ── Cloze card ────────────────────────────────────────────────────────
  if (card.text && (clozeIdx !== null || isClozeCard(card))) {
    const html =
      clozeIdx !== null
        ? renderCloze(card.text, clozeIdx, reveal, base)
        : renderCardMarkdown(card.text, base);
    return (
      <div className={cn("grid gap-3", className)}>
        <CardFace
          label={t("flash.cloze")}
          icon={Sparkles}
          html={html}
          images={frontImages}
          base={base}
          onImageClick={onImageClick}
        />
        {(card.extra || backImages.length > 0) && (
          <div className="grid gap-2 border-t border-border pt-3">
            <CardFace
              label={t("flash.answer")}
              icon={Lightbulb}
              html={card.extra ? renderCardMarkdown(card.extra, base) : ""}
              images={backImages}
              base={base}
              muted
              onImageClick={onImageClick}
            />
          </div>
        )}
      </div>
    );
  }

  // ── Basic card ────────────────────────────────────────────────────────
  return (
    <div className={cn("grid gap-3", className)}>
      <CardFace
        label={t("flash.question")}
        icon={Lightbulb}
        html={renderCardMarkdown(card.front ?? "", base)}
        images={frontImages}
        base={base}
        onImageClick={onImageClick}
      />
      <div className="grid gap-2 border-t border-border pt-3">
        <CardFace
          label={t("flash.answer")}
          icon={Sparkles}
          html={renderCardMarkdown(card.back ?? "", base)}
          images={backImages}
          base={base}
          onImageClick={onImageClick}
        />
      </div>
    </div>
  );
}
