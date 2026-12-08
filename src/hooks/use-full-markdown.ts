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
 *   • `immediate` — the synchronous subset, available on first render, with the
 *     markup it cannot render stripped so it reads as plain text.
 *   • `html` — the full parse, once it lands. Identical to `immediate` until
 *     then, so a caller can pass `html` straight to `dangerouslySetInnerHTML`
 *     (or to `HighlightedContent`) without special-casing the first frame.
 *
 * The pipeline module is dynamically imported and cached process-wide, and each
 * distinct string is rendered once. A failed import is retried with a short
 * backoff before the plain-text subset is left in place; the loaders clear
 * themselves on rejection, so the retry makes a real new attempt.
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

/**
 * Retry delays for a failed pipeline import. A chunk fetch that fails is
 * usually transient (a dropped connection, a deploy rotating chunk names under
 * an open tab), so a second attempt is worth making and a third covers a slow
 * reconnect. After that the plain-text subset stays on screen.
 */
const RETRY_DELAYS_MS = [1000, 3000];

export function useFullMarkdown(
  markdown: string,
  category: string,
  packPath: string,
): FullMarkdown {
  const immediate = React.useMemo(
    () => renderRichText(markdown, category, packPath, { plainFallback: true }),
    [markdown, category, packPath],
  );
  const renderKey = JSON.stringify([category, packPath, markdown]);
  const [rendered, setRendered] = React.useState<{ key: string; html: string } | null>(null);

  React.useEffect(() => {
    if (rendered?.key === renderKey) return;
    let cancelled = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = () => {
      void renderFullMarkdown(markdown, category, packPath).then(
        (result) => {
          if (!cancelled) setRendered({ key: renderKey, html: result });
        },
        () => {
          if (cancelled) return;
          const delay = RETRY_DELAYS_MS[attempt];
          attempt += 1;
          // Out of attempts: `html` keeps the plain-text subset. The failure is
          // already in the console, naming the module that would not load.
          if (delay === undefined) return;
          timer = setTimeout(run, delay);
        },
      );
    };
    run();

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [markdown, category, packPath, immediate, renderKey, rendered]);

  // A previous question's completed HTML is never valid for the current key.
  const current = rendered?.key === renderKey ? rendered : null;
  return { immediate, html: current?.html ?? immediate, ready: current !== null };
}
