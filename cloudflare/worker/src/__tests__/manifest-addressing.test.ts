import { describe, it, expect } from "vitest";
import { manifestEscalationFolder, manifestFileNameFor, manifestFolderFor } from "../content";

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
 * The functions under test are the ones the Worker ships, imported from
 * content.ts. They used to be mirrored copies here, which meant these tests kept
 * passing while the shipped functions drifted — and the two copies had already
 * drifted from each other.
 */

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
  /** The shipped rule: escalate when the file is missing from its node AND
   *  still in R2. `onDisk` stands in for the R2 HEAD. */
  const escalate = (category: string, raw: string, nodes: Map<string, { files: string[]; images: string[] }>, onDisk: boolean) =>
    manifestEscalationFolder(category, raw, nodes, async () => onDisk);

  it("flags a root-level article when the root node lists no direct files", async () => {
    // The regression: this used to be silently dropped, and the post-condition
    // is what turns it into a full rebuild.
    const nodes = new Map([["", { files: [], images: [] }]]);
    expect(await escalate("library", "content-files/library/my-article.md", nodes, true)).toEqual({ escalate: true, folder: "" });
  });

  it("passes once the root node records the article", async () => {
    const nodes = new Map([["", { files: ["my-article.md"], images: [] }]]);
    expect((await escalate("library", "content-files/library/my-article.md", nodes, true)).escalate).toBe(false);
  });

  it("passes for a nested pack already listed under its folder", async () => {
    const nodes = new Map([["cardiology", { files: ["questions.json"], images: [] }]]);
    expect((await escalate("qbank", "content-files/qbank/cardiology/questions.json", nodes, true)).escalate).toBe(false);
  });

  it("ignores sidecar metadata files, which never appear in a node", async () => {
    const nodes = new Map<string, { files: string[]; images: string[] }>();
    expect((await escalate("library", "content-files/library/my-article.meta.json", nodes, true)).escalate).toBe(false);
  });

  it("does not escalate for a file that is gone from R2", async () => {
    // A delete looks exactly like a miss until R2 is asked.
    const nodes = new Map<string, { files: string[]; images: string[] }>();
    expect((await escalate("library", "content-files/library/notes/beta.md", nodes, false)).escalate).toBe(false);
  });
});
