import { describe, it, expect } from "vitest";
import { manifestEscalationFolder } from "../content";

/**
 * Regression tests for the manifest escalation decision.
 *
 * The bug: `updateManifestIncremental` gained a post-condition that rebuilt
 * the whole category whenever a touched file was absent from its manifest
 * node. But "absent from the node" is exactly what a successful DELETE looks
 * like — the object is gone from R2 and the node correctly stopped listing it.
 * So the check fired on *every* delete, converting an O(folder) incremental
 * update into a full O(category) rebuild (a paged list() plus one get() per
 * JSON file in the category). Past roughly 48 JSON files that exceeds the
 * Workers free-tier subrequest cap, at which point the handler's fallback
 * re-runs the same doomed rebuild, the error is swallowed, and the endpoint
 * returns ok with a manifest that still advertises the deleted file.
 *
 * The fix only escalates when the object is still in R2. These tests pin that
 * decision, since it is the one thing that separates "correct" from "silently
 * wrong" here.
 */

interface Node {
  files?: string[];
  images?: string[];
}

/**
 * The decision under test is `manifestEscalationFolder`, the function
 * `updateManifestIncremental` itself calls. It used to be mirrored here as a
 * `shouldEscalate` copy, which is how a copy and its original drift apart
 * without either looking wrong: this file's copy of `manifestFolderFor` was
 * already missing the asset-folder handling the shipped one had grown.
 */
const escalate = (
  category: string,
  raw: string,
  nodes: Map<string, Node>,
  existsInR2: (key: string) => boolean,
) => manifestEscalationFolder(category, raw, nodes, async (key) => existsInR2(key));

describe("manifest escalation decision", async () => {
  it("does NOT escalate for a delete — the object is gone from R2", async () => {
    // The regression. The file is correctly absent from the node, and R2 says
    // it no longer exists, so the incremental result is already right.
    const nodes = new Map<string, Node>([["cardiology", { files: ["chd.md"] }]]);
    expect(
      (await escalate("library", "library/cardiology/stemi.md", nodes, () => false)).escalate,
    ).toBe(false);
  });

  it("escalates for the real bug — present in R2, missing from the manifest", async () => {
    // The root-level-article case: folder "" has no direct files, so the
    // incremental pass produced no node at all and wrote nothing.
    const nodes = new Map<string, Node>([["", { files: [] }]]);
    expect(
      await escalate("library", "library/my-article.md", nodes, () => true),
    ).toEqual({ escalate: true, folder: "" });
  });

  it("does not escalate for the common case — file already represented", async () => {
    // Critically, the R2 probe must not even be consulted here, which is what
    // keeps the happy path free of extra subrequests.
    let probed = false;
    const nodes = new Map<string, Node>([["cardiology", { files: ["questions.json"] }]]);
    expect(
      (await escalate("qbank", "qbank/cardiology/questions.json", nodes, () => {
        probed = true;
        return true;
      })).escalate,
    ).toBe(false);
    expect(probed).toBe(false);
  });

  it("does not escalate when a whole folder node was removed by the delete", async () => {
    // Deleting the last file in a folder drops the node entirely, so
    // flatNodes.get() is undefined. That is a correct outcome, not a miss.
    const nodes = new Map<string, Node>();
    expect(
      (await escalate("library", "library/empty-folder/only.md", nodes, () => false)).escalate,
    ).toBe(false);
  });

  it("escalates when a branch folder's files were lost but R2 still has them", async () => {
    const nodes = new Map<string, Node>([["cardiology", { files: [] }]]);
    expect(
      (await escalate("qbank", "qbank/cardiology/questions.json", nodes, () => true)).escalate,
    ).toBe(true);
  });

  it("ignores sidecar metadata, which never appears in a node", async () => {
    const nodes = new Map<string, Node>();
    expect(
      (await escalate("library", "library/my-article.meta.json", nodes, () => true)).escalate,
    ).toBe(false);
  });

  it("ignores a folder-only touched path", async () => {
    const nodes = new Map<string, Node>();
    expect(
      (await escalate("qbank", "qbank/cardiology", nodes, () => true)).escalate,
    ).toBe(false);
  });

  it("probes the category-relative key, so a bare touched path resolves", async () => {
    // hybridPublish passes a category-relative segment with no category
    // prefix. The probe must still build the full content-files key.
    let probedKey = "";
    const nodes = new Map<string, Node>([["", { files: [] }]]);
    await escalate("library", "my-article.md", nodes, (k) => {
      probedKey = k;
      return true;
    });
    expect(probedKey).toBe("content-files/library/my-article.md");
  });

  it("probes a nested key under its own folder", async () => {
    let probedKey = "";
    const nodes = new Map<string, Node>([["cardiology", { files: [] }]]);
    await escalate("qbank", "content-files/qbank/cardiology/questions.json", nodes, (k) => {
      probedKey = k;
      return true;
    });
    expect(probedKey).toBe("content-files/qbank/cardiology/questions.json");
  });

  it("does not conflate a deleted image with a missing one", async () => {
    // Images are listed in node.images, so a surviving image that lost its
    // listing is a real miss; a deleted one is not.
    const surviving = new Map<string, Node>([["cardiology", { images: [] }]]);
    expect((await escalate("qbank", "qbank/cardiology/images/a.png", surviving, () => true)).escalate).toBe(true);
    const deleted = new Map<string, Node>([["cardiology", { images: [] }]]);
    expect((await escalate("qbank", "qbank/cardiology/images/a.png", deleted, () => false)).escalate).toBe(false);
  });
});
