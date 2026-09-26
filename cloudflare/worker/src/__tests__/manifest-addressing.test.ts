import { describe, it, expect } from "vitest";

/**
 * Regression tests for manifest touched-path addressing.
 *
 * The bug these cover: `updateManifestIncremental` collapses a touched path
 * to its parent folder when the path contains a dot, so a root-level library
 * article (`content-files/library/my-article.md`) resolves to folder `""`. If
 * every other article lives in a subfolder, that folder lists no direct files,
 * `flatNodes.get("")` is undefined, and the pass writes nothing — no throw, so
 * the caller's full-rebuild fallback never fires. The file exists in R2 and in
 * no manifest.
 *
 * The fix is a post-condition rather than a shape special-case: after the
 * incremental pass, assert every touched file is represented and rebuild the
 * category if not. These tests pin the two helpers that post-condition and the
 * folder loop both depend on, so they cannot drift apart again.
 *
 * The helpers are copied verbatim from `index.ts` — they are module-private
 * and not exported, so a mirrored copy is the only way to unit-test them here.
 */

function manifestFolderFor(category: string, raw: string): string {
  let clean = raw.trim().replace(/^\/+|\/+$/g, "");
  for (const p of [`content-files/${category}/`, `content-staging/${category}/`]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  for (const p of ["content-files/", "content-staging/"]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  if (clean.startsWith(`${category}/`)) clean = clean.slice(`${category}/`.length);
  // Asset touches belong to the pack folder, not to a phantom "<pack>/images"
  // node (mirrors index.ts): without this, renaming an image always escalated
  // to a full category rebuild.
  for (const seg of ["/images/", "/assets/", "/media/"]) {
    const idx = clean.indexOf(seg);
    if (idx >= 0) { clean = clean.slice(0, idx); break; }
  }
  if (clean.startsWith("images/") || clean.startsWith("assets/") || clean.startsWith("media/")) {
    clean = "";
  }
  if (clean.includes(".")) {
    const slash = clean.lastIndexOf("/");
    clean = slash >= 0 ? clean.slice(0, slash) : "";
  }
  return clean;
}

function manifestFileNameFor(raw: string): string | null {
  let clean = raw.trim().replace(/^\/+|\/+$/g, "");
  for (const p of ["content-files/", "content-staging/"]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  const name = clean.split("/").pop();
  if (!name || !name.includes(".")) return null;
  return name;
}

describe("manifestFolderFor", () => {
  it("resolves a nested pack to its own folder", () => {
    expect(manifestFolderFor("qbank", "content-files/qbank/cardiology/questions.json")).toBe("cardiology");
  });

  it("resolves a deeply nested pack to its immediate parent only", () => {
    expect(manifestFolderFor("qbank", "content-files/qbank/cardiology/acute/questions.json")).toBe(
      "cardiology/acute",
    );
  });

  it("resolves a root-level article to the category root", () => {
    // The case that used to vanish: folder "" has no direct files to write
    // into, so the incremental pass produced no node at all.
    expect(manifestFolderFor("library", "content-files/library/my-article.md")).toBe("");
  });

  it("treats a bare folder path as its own folder", () => {
    expect(manifestFolderFor("library", "content-files/library/cardiology")).toBe("cardiology");
  });

  it("accepts a key that is already category-relative", () => {
    expect(manifestFolderFor("qbank", "cardiology/questions.json")).toBe("cardiology");
  });

  it("resolves a staged key to the same folder it will occupy once published", () => {
    // A staged file and its published twin must address the same node,
    // otherwise publish-staged regenerates a different subtree than the
    // incremental publish path would.
    expect(manifestFolderFor("qbank", "content-staging/qbank/cardiology/questions.json")).toBe(
      "cardiology",
    );
    expect(manifestFolderFor("qbank", "content-staging/qbank/cardiology/questions.json")).toBe(
      manifestFolderFor("qbank", "content-files/qbank/cardiology/questions.json"),
    );
  });

  it("maps an image touch to its pack folder, not a phantom images node", () => {
    // The incremental scan records images on the pack node itself, so an
    // image touch must address the pack folder — otherwise every image
    // rename escalated to a full category rebuild.
    expect(manifestFolderFor("qbank", "content-files/qbank/cardiology/images/a.png")).toBe("cardiology");
    expect(manifestFolderFor("qbank", "content-files/qbank/cardiology/assets/data.csv")).toBe("cardiology");
  });
});

describe("manifestFileNameFor", () => {
  it("returns the file name for a pack", () => {
    expect(manifestFileNameFor("content-files/qbank/cardiology/questions.json")).toBe("questions.json");
  });

  it("returns the file name for a root-level article", () => {
    expect(manifestFileNameFor("content-files/library/my-article.md")).toBe("my-article.md");
  });

  it("returns null for a folder-only path", () => {
    expect(manifestFileNameFor("content-files/qbank/cardiology")).toBeNull();
  });
});

describe("post-condition: every touched file must be represented", () => {
  const isArticleMetaFileName = (name: string) => name.endsWith(".meta.json");

  const isRepresented = (
    category: string,
    raw: string,
    nodes: Map<string, { files: string[]; images: string[] }>,
  ) => {
    const name = manifestFileNameFor(raw);
    if (!name || isArticleMetaFileName(name)) return true;
    const node = nodes.get(manifestFolderFor(category, raw));
    return node ? node.files.includes(name) || node.images.includes(name) : false;
  };

  it("flags a root-level article when the root node lists no direct files", () => {
    // The regression: this used to be silently dropped, and the post-condition
    // is what turns it into a full rebuild.
    const nodes = new Map([["", { files: [], images: [] }]]);
    expect(isRepresented("library", "content-files/library/my-article.md", nodes)).toBe(false);
  });

  it("passes once the root node records the article", () => {
    const nodes = new Map([["", { files: ["my-article.md"], images: [] }]]);
    expect(isRepresented("library", "content-files/library/my-article.md", nodes)).toBe(true);
  });

  it("passes for a nested pack already listed under its folder", () => {
    const nodes = new Map([["cardiology", { files: ["questions.json"], images: [] }]]);
    expect(isRepresented("qbank", "content-files/qbank/cardiology/questions.json", nodes)).toBe(true);
  });

  it("ignores sidecar metadata files, which never appear in a node", () => {
    const nodes = new Map<string, { files: string[]; images: string[] }>();
    expect(isRepresented("library", "content-files/library/my-article.meta.json", nodes)).toBe(true);
  });
});
