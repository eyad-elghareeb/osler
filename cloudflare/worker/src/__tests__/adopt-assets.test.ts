/**
 * Adoption has to hand the managed object its own assets.
 *
 * The failure this pins is not cosmetic. `adopt` created a content_object from a
 * loose `content-files/<category>/<path>/<name>.json` and copied ONLY the body,
 * leaving the pack's `images/` and `media/` folders behind in the raw tree. Two
 * things then broke, both of them masked while the raw tree happened to still
 * hold the files at the same location:
 *
 *   1. The admin editor resolves a card's image through
 *      `<r2_key_base>/images/<name>`, which the object did not have — so every
 *      image in an adopted pack rendered broken in the editor while the very
 *      same image loaded fine for a student reading the published copy.
 *   2. `hybridPublish` copies assets out of that same folder, so re-publishing
 *      an adopted pack to a DIFFERENT target path published a pack containing
 *      no images at all.
 *
 * Mirrors the worker's logic rather than importing it: `index.ts` is the whole
 * Worker, and the Worker tsconfig sets `rootDir: "src"`, so importing it here
 * would fail TS6059.
 */

import { describe, it, expect } from "vitest";

const PACK_ASSET_FOLDERS = ["images", "media"] as const;

/** The folder an origin key sits in — everything up to and including the last
 *  slash. `content-files/flashcard/a/b/cards.json` -> `content-files/flashcard/a/b/` */
function originFolder(originKey: string): string {
  return (originKey || "").replace(/[^/]*$/, "");
}

/** Which asset folders an adopt copies into the object's own base. */
function adoptAssetFolders(originKey: string, r2Base: string): string[] {
  if (!originFolder(originKey)) return [];
  return PACK_ASSET_FOLDERS.map((f) => `${r2Base}/${f}/`);
}

/** Where a GET asset request resolves, in order: the object's own copy first,
 *  then the raw pack it was adopted from. Returns the first key that exists. */
function resolveAssetKey(
  rel: string,
  r2KeyBase: string,
  originKey: string | null,
  exists: (key: string) => boolean,
): string | null {
  const own = `${r2KeyBase}/${rel}`;
  if (exists(own)) return own;
  if (!originKey) return null;
  const fallback = `${originFolder(originKey)}${rel}`;
  return exists(fallback) ? fallback : null;
}

describe("origin folder derivation", () => {
  it("keeps the directory and drops the filename", () => {
    expect(originFolder("content-files/flashcard/Ear/card1/cards.json"))
      .toBe("content-files/flashcard/Ear/card1/");
  });
  it("handles a pack at the category root", () => {
    expect(originFolder("content-files/qbank/cards.json")).toBe("content-files/qbank/");
  });
  it("never returns a folder for an empty origin", () => {
    expect(originFolder("")).toBe("");
    expect(originFolder(null as unknown as string)).toBe("");
  });
});

describe("adopt gives the object its own asset folders", () => {
  it("copies both images/ and media/ under the object's own base", () => {
    expect(adoptAssetFolders("content-files/flashcard/Ear/card1/cards.json", "content/flashcard/uuid-1")).toEqual([
      "content/flashcard/uuid-1/images/",
      "content/flashcard/uuid-1/media/",
    ]);
  });
  it("copies nothing when there is no origin folder to copy from", () => {
    expect(adoptAssetFolders("", "content/flashcard/uuid-1")).toEqual([]);
  });
});

describe("GET asset resolution order", () => {
  const rel = "images/paste-abc123.jpg";
  const base = "content/flashcard/uuid-1";

  it("prefers the object's own copy", () => {
    const key = resolveAssetKey(rel, base, "content-files/flashcard/Ear/c1/cards.json", () => true);
    expect(key).toBe(`${base}/${rel}`);
  });

  it("falls back to the raw pack it was adopted from", () => {
    // The pre-fix shape: the object owns no assets, the raw tree still has them.
    const stored = new Set(["content-files/flashcard/Ear/c1/" + rel]);
    const key = resolveAssetKey(rel, base, "content-files/flashcard/Ear/c1/cards.json", (k) => stored.has(k));
    expect(key).toBe("content-files/flashcard/Ear/c1/" + rel);
  });

  it("still 404s when the image exists in neither place", () => {
    const key = resolveAssetKey(rel, base, "content-files/flashcard/Ear/c1/cards.json", () => false);
    expect(key).toBeNull();
  });

  it("does not guess a location when there is no origin key", () => {
    const key = resolveAssetKey(rel, base, null, () => false);
    expect(key).toBeNull();
  });

  it("serves audio from media/ the same way", () => {
    const media = "media/clip.mp3";
    const stored = new Set(["content/flashcard/uuid-1/" + media]);
    expect(resolveAssetKey(media, base, null, (k) => stored.has(k))).toBe(`${base}/${media}`);
  });
});
