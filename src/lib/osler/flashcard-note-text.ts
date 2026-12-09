/**
 * Turning a flashcard into note text.
 *
 * Lives in lib rather than in the studio because these are pure text transforms
 * over card content, and because they need to be testable against the shapes
 * real packs actually use — not just the local fixture.
 *
 * That distinction matters: against the live instance, every image in the ENT
 * packs is a raw HTML `<img src="paste-….jpg">` inlined into `back`/`extra`.
 * The local fixture only ever uses the `image`/`backImage` FIELDS. A check
 * written against the fixture alone would pass while the production shape went
 * unhandled.
 */

import type { Flashcard, FlashcardImage } from "./types";
import { isClozeCard } from "./flashcard-card";

/**
 * Drop image markup from note text, keeping markdown alt text.
 *
 * Notes render as plain text with regex markdown stripping (notes-panel.tsx) —
 * there is no HTML pipeline — so any markup reaches the reader verbatim. Both
 * forms are handled because both are authored:
 *
 *  - `![alt](/osler-content/…)` — markdown. Alt is kept: it usually carries the
 *    teaching point ("right bundle branch block").
 *  - `<img src="…">` / `<picture>…</picture>` — raw HTML. No alt outside the
 *    attribute, and the tags have to go whole or the student reads the tag.
 *
 * Uses `.replace` with /g, not `replaceAll` (not polyfilled on old iOS).
 */
export function stripImages(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt.trim())
    .replace(/<picture\b[^>]*>[\s\S]*?<\/picture>/gi, "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** True when a card has images but no text a note could carry. */
export function hasOnlyImages(card: Flashcard): boolean {
  const attached = [card.image, card.backImage]
    .flat()
    .filter(Boolean) as FlashcardImage[];
  const text = isClozeCard(card)
    ? [card.text, card.extra].filter(Boolean).join(" ")
    : [card.front, card.back].filter(Boolean).join(" ");
  // Alt text / captions are the only thing a note could carry, so a card with
  // those is not textless — it just has very little.
  if (stripImages(text)) return false;
  if (attached.some((i) => (i.alt ?? i.caption ?? "").trim())) return false;
  return attached.length > 0 || /<img\b|<picture\b/i.test(text);
}

/**
 * The on-screen card as a note body, as MARKDOWN SOURCE (which is what
 * `NoteRecord.body` holds).
 *
 * A basic card is its front and back with a rule between them. A cloze card has
 * only `text`, so the `{{c1::a::h}}` markup is reduced to the answers — the
 * sentence with its blanks filled in is what the reader wants to keep, and it
 * reads as prose rather than template syntax. `extra` is kept, since for a cloze
 * it is where the elaboration lives.
 */
export function cardNoteBody(card: Flashcard, imageOnlyLabel: string): string {
  const sep = "\n\n---\n\n";
  if (isClozeCard(card) && card.text) {
    const filled = stripImages(card.text.replace(/\{\{c\d+::([\s\S]*?)(?:::[\s\S]*?)?\}\}/g, "$1"));
    const extra = stripImages(card.extra ?? "");
    if (!filled) return extra || imageOnlyLabel;
    return extra ? `${filled}${sep}${extra}` : filled;
  }
  const parts = [(card.front ?? "").trim(), (card.back ?? "").trim()].map(stripImages).filter(Boolean);
  if (parts.length === 0) return imageOnlyLabel;
  return parts.join(sep);
}

/** One line for the note title — markdown syntax stripped, then truncated. */
export function cardNoteTitle(card: Flashcard): string {
  const raw = isClozeCard(card) ? card.text ?? "" : card.front ?? card.text ?? "";
  const plain = raw
    .replace(/\{\{c\d+::([\s\S]*?)(?:::[\s\S]*?)?\}\}/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<img\b[^>]*>/gi, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > 90 ? `${plain.slice(0, 89).trimEnd()}…` : plain;
}
