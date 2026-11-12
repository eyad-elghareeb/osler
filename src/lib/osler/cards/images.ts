import type { CardSpec } from "./types";

/**
 * The image cache the painters read from.
 *
 * Screenshots come from two places - the press-kit capture library (same
 * origin, so the canvas stays untainted) and an admin's own upload (a data
 * URL). Both are safe to draw; a remote URL would taint the canvas and break
 * the export, so the studio warns about that instead of failing silently.
 */
const cache = new Map<string, HTMLImageElement>();

/** Load one image, reusing the cached element when it is already there. */
export function loadCardImage(src: string): Promise<HTMLImageElement> {
  const cached = cache.get(src);
  if (cached?.complete && cached.naturalWidth > 0) return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => {
      cache.set(src, image);
      resolve(image);
    };
    image.onerror = () => reject(new Error(`card-image-failed:${src}`));
    image.src = src;
  });
}

/** The already-loaded image for a src, if there is one. */
export function getCardImage(src: string) {
  const cached = cache.get(src);
  return cached?.complete && cached.naturalWidth > 0 ? cached : null;
}

/** Load every screenshot the spec references, keyed by its src. */
export async function loadSpecImages(spec: CardSpec): Promise<Map<string, HTMLImageElement>> {
  const images = new Map<string, HTMLImageElement>();
  await Promise.all(
    spec.devices.map(async (device) => {
      if (!device.src) return;
      try {
        images.set(device.src, await loadCardImage(device.src));
      } catch {
        // A missing screenshot leaves the frame empty - the card still renders.
      }
    }),
  );
  return images;
}
