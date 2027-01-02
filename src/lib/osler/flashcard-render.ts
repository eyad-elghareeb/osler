/**
 * Card-face rendering, shared by every surface that shows a flashcard.
 *
 * Extracted from `flashcard-studio.tsx` so the ADMIN editor can render a card
 * exactly the way a student will see it. Before this module the renderers were
 * private to the studio, which meant the editor had no way to show a card as it
 * actually appears — and since the admin resolves images from a different base
 * (the R2 key being edited, not the published URL), "close enough" was not an
 * option: a card whose images 404 in the editor is indistinguishable from a card
 * whose images are genuinely broken.
 *
 * All pure. Every function takes the card's asset base explicitly so a caller
 * can render a published card (packPath) or a draft in the editor (R2 key).
 */

import { renderRichText } from "./richtext";
import type { Flashcard, FlashcardImage } from "./types";

/** How a card's relative asset references (`images/foo.png`, `foo.png`) become
 *  URLs. A student surface sets `packPath`; an admin surface sets the R2 base so
 *  a DRAFT's images resolve to what is actually stored. */
export interface CardAssetBase {
  /** Pack folder path, e.g. `ent/ear/1-anatomy-and-physiology/`. Resolves to
   *  the student-facing published URL. */
  packPath?: string;
  /** Injected asset resolver (the admin's `resolveImageForPreview`). Set this
   *  instead of `packPath` when the images are not published yet. Return null
   *  to drop an image whose base is not known. */
  resolveAsset?: (src: string) => string | null;
}

/** A bare pack path is accepted wherever a base is, because the student studio
 *  — where every call site already holds one — should not have to wrap it. */
export type CardAssetBaseInput = CardAssetBase | string;

function toBase(base: CardAssetBaseInput): CardAssetBase {
  return typeof base === "string" ? { packPath: base } : base;
}

/** Normalize the `image` / `backImage` field to an array of image objects.
 *  Accepts the canonical `{ src }` shape plus legacy string forms (`"ecg.png"`
 *  or `["a.png", { src: "b.png" }]`) that older packs and API payloads still
 *  carry — without this a bare string lands in a renderer as an object with
 *  `src === undefined` and the face renders a broken `<img>`. Entries without a
 *  usable `src` are dropped. */
export function asImageList(field: unknown): FlashcardImage[] {
  if (!field) return [];
  const raw = Array.isArray(field) ? field : [field];
  const out: FlashcardImage[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry.trim()) out.push({ src: entry });
    } else if (entry && typeof entry === "object") {
      const src = (entry as FlashcardImage).src;
      if (typeof src === "string" && src.trim()) out.push(entry as FlashcardImage);
    }
  }
  return out;
}

/**
 * Card markdown goes through the same safe subset renderer as QBank/OSCE
 * (`renderRichText`): bold / italic / inline-code / links / line-breaks plus
 * inline `![alt](src)` AND inline `<img src="…">` images resolved against the
 * pack's `images/` folder.
 *
 * `base.resolveAsset` (the admin's R2 resolver) replaces the student pack
 * resolution when present; everything else about the rendering is identical, so
 * a card can never look different in the editor for a reason other than its base.
 */
export function renderCardMarkdown(text: string, base: CardAssetBaseInput): string {
  const b = toBase(base);
  return renderRichText(text ?? "", "flashcard", b.packPath ?? "", {
    resolveAsset: b.resolveAsset,
  });
}

/**
 * Render cloze text for a given active index.
 *  - reveal=false → the active deletion shows `[...]` (or `[hint]`), all other
 *    deletions show their answer text.
 *  - reveal=true  → the active deletion shows its highlighted answer, others
 *    show plain answer text.
 */
export function renderCloze(
  text: string,
  activeIdx: number,
  reveal: boolean,
  base: CardAssetBaseInput,
): string {
  // Extract each cloze so its braces survive markdown escaping/rendering,
  // then render markdown on the surrounding (non-cloze) text too. Cloze
  // braces MUST survive untouched — they are not markdown.
  const clozeTokens: string[] = [];
  // A forged `\u0000CLZ0\u0000` in the card text would duplicate the
  // rendered deletion at restore time; strip token-shaped source first.
  text = text.replace(/\u0000CLZ\d+\u0000/g, "");
  const withoutCloze = text.replace(
    /\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g,
    (_full, idxStr: string, answer: string, hint?: string) => {
      const idx = parseInt(idxStr, 10);
      const inner = renderCardMarkdown(answer, base);
      const token = hint
        ? `{{c${idx}::${inner}::${renderCardMarkdown(hint, base)}}}`
        : `{{c${idx}::${inner}}}`;
      clozeTokens.push(token);
      return `\u0000CLZ${clozeTokens.length - 1}\u0000`;
    },
  );
  let h = renderCardMarkdown(withoutCloze, base);
  h = h.replace(/\u0000CLZ(\d+)\u0000/g, (_m, i: string) => {
    const token = clozeTokens[Number(i)] ?? "";
    const m = token.match(/\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/);
    if (!m) return token;
    const idx = parseInt(m[1], 10);
    const inner = m[2];
    if (idx !== activeIdx) return inner;
    if (reveal) return `<span class="cloze-answer">${inner}</span>`;
    const label = m[3] ? `[${m[3]}]` : "[&hellip;]";
    return `<span class="cloze-blank">${label}</span>`;
  });
  return h;
}

/** Every relative/absolute image reference a card body embeds, in document
 *  order, deduplicated. The admin editor uses it to show what a card actually
 *  carries: live packs embed images as raw inline `<img src="…">` inside
 *  `back` / `extra`, not in the structured `image` field, so a field-only view
 *  reports a 30-image card as having no images at all. */
export function collectInlineImageSrcs(card: Flashcard): string[] {
  const out: string[] = [];
  const push = (src: string) => {
    const s = String(src ?? "").trim();
    if (s && !out.includes(s)) out.push(s);
  };
  for (const [field, value] of [
    ["front", card.front],
    ["back", card.back],
    ["text", card.text],
    ["extra", card.extra],
  ] as const) {
    const body = String(value ?? "");
    if (!body) continue;
    for (const m of body.matchAll(/!\[[^\]]*\]\(([^\s)]+)\)/g)) push(m[1]);
    for (const m of body.matchAll(/<img\s[^>]*?src=["']([^"']+)["']/gi)) push(m[1]);
  }
  for (const img of [...asImageList(card.image), ...asImageList(card.backImage)]) {
    push(img.src);
  }
  return out;
}
