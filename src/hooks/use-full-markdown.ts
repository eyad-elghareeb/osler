"use client";

/**
 * useFullMarkdown — the complete GFM render of some authored markdown, with
 * the fast synchronous subset available immediately.
 *
 * Question stems, options and explanations are authored markdown, so they need
 * the same parser articles get: remark-gfm handles tables, strikethrough,
 * autolinks, task lists and nested lists. Rendering them through a hand-rolled
 * subset meant a table in a question came out as raw pipe text.
 *
 * Two values come back so nothing waits on a pipeline fetch:
 *   • `immediate` — the synchronous subset, available on first render.
 *   • `html` — the full parse, once it lands. Identical to `immediate` until
 *     then, so a caller can pass `html` straight to `dangerouslySetInnerHTML`
 *     (or to `HighlightedContent`) without special-casing the first frame.
 *
 * The pipeline module is dynamically imported and cached process-wide, and each
 * distinct string is rendered once.
 */

import * as React from "react";
import { renderFullMarkdown } from "@/lib/osler/markdown-render";
import { renderRichText } from "@/lib/osler/richtext";

export interface FullMarkdown {
  /** Synchronous subset — always available, never stale for the current text. */
  immediate: string;
  /** Full GFM render; equals `immediate` until the pipeline finishes. */
  html: string;
  /** True once the pipeline render for the CURRENT text has landed. */
  ready: boolean;
}

export function useFullMarkdown(
  markdown: string,
  category: string,
  packPath: string,
): FullMarkdown {
  const immediate = React.useMemo(
    () => renderRichText(markdown, category, packPath),
    [markdown, category, packPath],
  );
  const [full, setFull] = React.useState<string | null>(null);

  React.useEffect(() => {
    // Already rendered in full for this exact text — nothing to wait for.
    if (full === immediate) return;
    let cancelled = false;
    void renderFullMarkdown(markdown, category, packPath).then((result) => {
      if (!cancelled) setFull(result);
    });
    return () => {
      cancelled = true;
    };
  }, [markdown, category, packPath, immediate, full]);

  // Never show the previous question's markup while the new one renders.
  const settled = full !== null && full !== immediate;
  const html = settled ? (full as string) : immediate;
  return { immediate, html, ready: settled };
}