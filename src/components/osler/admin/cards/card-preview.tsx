"use client";

import * as React from "react";
import { CARD_SIZES, ensureCardFonts, renderCard, type CardSpec } from "@/lib/osler/cards";
import { cn } from "@/lib/utils";

interface CardPreviewProps {
  spec: CardSpec;
  className?: string;
  /** Accessible name for the canvas. */
  label?: string;
}

/**
 * The live preview.
 *
 * It IS the painter - the same code that renders the export - so the admin
 * never sees one thing and downloads another. The canvas carries the card's
 * own pixels and is scaled down by CSS, which keeps it sharp on a retina
 * screen without re-rendering on every resize.
 */
export function CardPreview({ spec, className, label }: CardPreviewProps) {
  const canvasRef = React.useRef<HTMLCanvasElement>(null);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    (async () => {
      await ensureCardFonts();
      if (cancelled) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      await renderCard(spec, { scale: dpr, canvas });
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [spec]);

  const { width, height } = CARD_SIZES[spec.size];
  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label={label}
      className={cn(
        "h-auto w-auto max-h-[68vh] max-w-full rounded-xl border border-border shadow-e2",
        className,
      )}
      style={{ aspectRatio: `${width} / ${height}` }}
    />
  );
}
