import { describe, it, expect } from "vitest";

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

function manifestFileNameFor(raw: string): string | null {
  let clean = raw.trim().replace(/^\/+|\/+$/g, "");
  for (const p of ["content-files/", "content-staging/"]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  const name = clean.split("/").pop();
  if (!name || !name.includes(".")) return null;
  return name;
}

function manifestFolderFor(category: string, raw: string): string {
  let clean = raw.trim().replace(/^\/+|\/+$/g, "");
  for (const p of [`content-files/${category}/`, `content-staging/${category}/`]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  for (const p of ["content-files/", "content-staging/"]) {
    if (clean.startsWith(p)) { clean = clean.slice(p.length); break; }
  }
  if (clean.startsWith(`${category}/`)) clean = clean.slice(`${category}/`.length);
  if (clean.includes(".")) {
    const slash = clean.lastIndexOf("/");
    clean = slash >= 0 ? clean.slice(0, slash) : "";
  }
  return clean;
}

const isArticleMetaFileName = (name: string) => name.endsWith(".meta.json");

/**
 * The escalation decision. `existsInR2` stands in for `CONTENT.head()`.
 * Returns true when the category should be rebuilt wholesale.
 */
function shouldEscalate(
  category: string,
  raw: string,
  nodes: Map<string, Node>,
  existsInR2: (key: string) => boolean,
): boolean {
  const name = manifestFileNameFor(raw);
  if (!name || isArticleMetaFileName(name)) return false;
  const folder = manifestFolderFor(category, raw);
  const node = nodes.get(folder);
  if (node && ((node.files || []).includes(name) || (node.images || []).includes(name))) {
    return false;
  }
  // Unrepresented. The only question that matters is whether the object is
  // still on disk.
  return existsInR2(`content-files/${category}/${folder ? `${folder}/` : ""}${name}`);
}

describe("manifest escalation decision", () => {
  it("does NOT escalate for a delete — the object is gone from R2", () => {
    // The regression. The file is correctly absent from the node, and R2 says
    // it no longer exists, so the incremental result is already right.
    const nodes = new Map<string, Node>([["cardiology", { files: ["chd.md"] }]]);
    expect(
      shouldEscalate("library", "library/cardiology/stemi.md", nodes, () => false),
    ).toBe(false);
  });

  it("escalates for the real bug — present in R2, missing from the manifest", () => {
    // The root-level-article case: folder "" has no direct files, so the
    // incremental pass produced no node at all and wrote nothing.
    const nodes = new Map<string, Node>([["", { files: [] }]]);
    expect(
      shouldEscalate("library", "library/my-article.md", nodes, () => true),
    ).toBe(true);
  });

  it("does not escalate for the common case — file already represented", () => {
    // Critically, the R2 probe must not even be consulted here, which is what
    // keeps the happy path free of extra subrequests.
    let probed = false;
    const nodes = new Map<string, Node>([["cardiology", { files: ["questions.json"] }]]);
    expect(
      shouldEscalate("qbank", "qbank/cardiology/questions.json", nodes, () => {
        probed = true;
        return true;
      }),
    ).toBe(false);
    expect(probed).toBe(false);
  });

  it("does not escalate when a whole folder node was removed by the delete", () => {
    // Deleting the last file in a folder drops the node entirely, so
    // flatNodes.get() is undefined. That is a correct outcome, not a miss.
    const nodes = new Map<string, Node>();
    expect(
      shouldEscalate("library", "library/empty-folder/only.md", nodes, () => false),
    ).toBe(false);
  });

  it("escalates when a branch folder's files were lost but R2 still has them", () => {
    const nodes = new Map<string, Node>([["cardiology", { files: [] }]]);
    expect(
      shouldEscalate("qbank", "qbank/cardiology/questions.json", nodes, () => true),
    ).toBe(true);
  });

  it("ignores sidecar metadata, which never appears in a node", () => {
    const nodes = new Map<string, Node>();
    expect(
      shouldEscalate("library", "library/my-article.meta.json", nodes, () => true),
    ).toBe(false);
  });

  it("ignores a folder-only touched path", () => {
    const nodes = new Map<string, Node>();
    expect(
      shouldEscalate("qbank", "qbank/cardiology", nodes, () => true),
    ).toBe(false);
  });

  it("probes the category-relative key, so a bare touched path resolves", () => {
    // hybridPublish passes a category-relative segment with no category
    // prefix. The probe must still build the full content-files key.
    let probedKey = "";
    const nodes = new Map<string, Node>([["", { files: [] }]]);
    shouldEscalate("library", "my-article.md", nodes, (k) => {
      probedKey = k;
      return true;
    });
    expect(probedKey).toBe("content-files/library/my-article.md");
  });

  it("probes a nested key under its own folder", () => {
    let probedKey = "";
    const nodes = new Map<string, Node>([["cardiology", { files: [] }]]);
    shouldEscalate("qbank", "content-files/qbank/cardiology/questions.json", nodes, (k) => {
      probedKey = k;
      return true;
    });
    expect(probedKey).toBe("content-files/qbank/cardiology/questions.json");
  });

  it("does not conflate a deleted image with a missing one", () => {
    // Images are listed in node.images, so a surviving image that lost its
    // listing is a real miss; a deleted one is not.
    const surviving = new Map<string, Node>([["cardiology", { images: [] }]]);
    expect(shouldEscalate("qbank", "qbank/cardiology/images/a.png", surviving, () => true)).toBe(true);
    const deleted = new Map<string, Node>([["cardiology", { images: [] }]]);
    expect(shouldEscalate("qbank", "qbank/cardiology/images/a.png", deleted, () => false)).toBe(false);
  });
});
