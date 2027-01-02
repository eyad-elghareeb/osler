/**
 * Anki text-import helpers. Pure functions extracted from the studio so the
 * export path can be reasoned about (and tested) on its own.
 */
import type { FlashcardImage } from "@/lib/osler/types";
import { renderRichText, resolveContentAsset } from "@/lib/osler/richtext";
import { downloadBlob } from "@/lib/osler/download";

/** Bare filename Anki uses to reference a media file in collection.media. */
function ankiMediaRef(resolved: string): string {
  if (/^https?:\/\//.test(resolved) || resolved.startsWith("data:")) return resolved;
  const clean = resolved.split(/[?#]/)[0];
  const parts = clean.split("/");
  return parts[parts.length - 1] || clean;
}

/** Convert card markdown to an Anki field, rewriting image refs to filenames. */
export function markdownToAnkiHtml(text: string, packPath: string): string {
  return renderRichText(text ?? "", "flashcard", packPath, { imageSrc: ankiMediaRef });
}

/** Escape a string for safe use inside a double-quoted HTML attribute. */
function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Only allow http(s), mailto and image data: URIs in authored URLs. */
function safeContentUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^(https?:|mailto:)/i.test(trimmed)
    || /^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp);/i.test(trimmed);
}

/**
 * Convert Anki cloze source to an importable HTML field. The `{{cN::..}}`
 * braces MUST survive, so markdown is applied only outside/inside them.
 */
export function clozeToAnkiHtml(text: string, packPath: string): string {
  if (!text) return "";
  const clozeTokens: string[] = [];
  // A forged `\u0000CLZ0\u0000` in the card text would duplicate the
  // deletion in the exported field; strip token-shaped source first.
  text = text.replace(/\u0000CLZ\d+\u0000/g, "");
  const withoutCloze = text.replace(
    /\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g,
    (_full, idx: string, answer: string, hint?: string) => {
      const ans = markdownToAnkiHtml(answer, packPath);
      // The hint is authored text like the answer: render it through the
      // same markdown/escaping path (flashcard-render does), never splice
      // it raw into the exported HTML field.
      const token = hint
        ? `{{c${idx}::${ans}::${markdownToAnkiHtml(hint, packPath)}}}`
        : `{{c${idx}::${ans}}}`;
      clozeTokens.push(token);
      return `\u0000CLZ${clozeTokens.length - 1}\u0000`;
    },
  );
  let h = markdownToAnkiHtml(withoutCloze, packPath);
  h = h.replace(/\u0000CLZ(\d+)\u0000/g, (_m, i: string) => clozeTokens[Number(i)] ?? "");
  return h;
}

/** Escape a field for a tab-separated import (tabs and newlines are structural). */
export function ankiField(html: string): string {
  return html.replace(/\t/g, " ").replace(/\r?\n/g, "<br>");
}

/** Append `<img>` tags for a card's structured images to a field's HTML. */
export function appendImagesHtml(html: string, images: FlashcardImage[], packPath: string): string {
  if (images.length === 0) return html;
  const imgs = images
    .map((img) => {
      if (!safeContentUrl(img.src)) return "";
      const ref = escapeHtmlAttr(ankiMediaRef(resolveContentAsset(img.src, "flashcard", packPath)));
      const alt = (img.alt ?? "").replace(/"/g, "&quot;");
      const caption = img.caption
        ? `<div>${markdownToAnkiHtml(img.caption, packPath)}</div>`
        : "";
      return `<img src="${ref}" alt="${alt}" loading="lazy" decoding="async">${caption}`;
    })
    .join("");
  return html ? `${html}<br>${imgs}` : imgs;
}

/** Trigger a browser download for a text blob. */
export function downloadTextFile(filename: string, content: string, mime: string) {
  downloadBlob(new Blob([content], { type: mime }), filename);
}
