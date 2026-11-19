import { loadSpecImages } from "./images";
import { paintCard } from "./painters";
import { CARD_SIZES } from "./tokens";
import type { CardSpec } from "./types";
import { downloadBlob } from "@/lib/osler/download";

export interface RenderCardOptions {
  /** 1 = the card's native size, 2 = the retina/print size. */
  scale?: number;
  /** Draw into an existing canvas (the studio's preview). */
  canvas?: HTMLCanvasElement;
}

/**
 * Paint a card onto a canvas.
 *
 * The same painter draws the preview and the export, so the PNG is the card
 * the admin was looking at - there is no second renderer to drift.
 */
export async function renderCard(spec: CardSpec, options: RenderCardOptions = {}) {
  const scale = options.scale ?? 1;
  const { width, height } = CARD_SIZES[spec.size];
  const canvas = options.canvas ?? document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);

  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("card-canvas-unavailable");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);

  const images = await loadSpecImages(spec);
  paintCard(ctx, spec, images);
  return canvas;
}

/** Render the card and hand back a PNG blob. */
export async function exportCardPng(spec: CardSpec, options: RenderCardOptions = {}) {
  const canvas = await renderCard(spec, options);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      // A tainted canvas (a screenshot from another origin) throws here.
      if (blob) resolve(blob);
      else reject(new Error("card-export-failed"));
    }, "image/png");
  });
}

/** A file name that says what the card is. */
export function cardFileName(spec: CardSpec, stamp = new Date()) {
  const slug = spec.brand.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const date = stamp.toISOString().slice(0, 10);
  return `${slug || "card"}-${spec.size}-${date}.png`;
}

/** Save a blob to the user's downloads. */
export function downloadCard(blob: Blob, filename: string) {
  // Delegates to the shared helper: WebKit needs the object URL alive after
  // the click, which the old same-tick revoke broke on Safari/iPadOS.
  downloadBlob(blob, filename);
}

/** Copy the rendered card to the clipboard, ready to paste into a post. */
export async function copyCardToClipboard(spec: CardSpec, options: RenderCardOptions = {}) {
  const canvas = await renderCard(spec, options);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("card-export-failed");
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
    throw new Error("card-clipboard-unsupported");
  }
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}
