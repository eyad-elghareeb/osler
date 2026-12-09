"use client";

/**
 * MarkdownContent — authored question text rendered with the full GFM pipeline
 * and still highlightable.
 *
 * `HighlightedContent` takes an HTML string and paints saved highlights onto it
 * by DOM offset, so the markup has to arrive as a string rather than as React
 * children. This component is the seam: it runs `useFullMarkdown` (full parse
 * when it lands, synchronous subset immediately) and hands the resulting HTML
 * to `HighlightedContent`, so a question keeps its highlight/strikethrough
 * features while gaining tables, task lists, autolinks and the rest of GFM.
 *
 * Used as a component rather than a hook call inside a `.map` because React
 * forbids hooks in loops — each option needs its own hook state.
 */

import * as React from "react";
import { useFullMarkdown } from "@/hooks/use-full-markdown";
import { HighlightedContent } from "@/components/osler/highlighted-content";
import type { HighlightItem } from "@/lib/osler/storage";

export interface MarkdownContentProps {
  markdown: string;
  /** Content category, used to resolve images against the pack folder. */
  category: string;
  /** Pack path, so a bare `image.png` resolves in its `images/` subfolder. */
  packPath: string;
  highlights: HighlightItem[];
  target: string;
  onHighlightClick?: (id: string) => void;
  className?: string;
  style?: React.CSSProperties;
  dir?: "ltr" | "rtl";
  lang?: string;
}

export function MarkdownContent({
  markdown,
  category,
  packPath,
  highlights,
  target,
  onHighlightClick,
  className,
  style,
  dir,
  lang,
}: MarkdownContentProps) {
  const { html } = useFullMarkdown(markdown, category, packPath);
  return (
    <HighlightedContent
      html={html}
      highlights={highlights}
      target={target}
      onHighlightClick={onHighlightClick}
      className={className}
      style={style}
    />
  );
}
