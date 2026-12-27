/**
 * The two manifest writers must agree, and they must be tested as shipped.
 *
 * There are two ways a category manifest is written: `regenerateManifestForCategory`
 * rebuilds the whole tree from an R2 listing, and `updateManifestIncremental`
 * rescans only the folders a write touched and merges the result into the
 * previous tree. They have to produce the same tree for the same content, or a
 * pack's place in the app depends on which path happened to run last.
 *
 * This file drives both real functions over a fake R2 + D1. It replaces the
 * earlier tests that kept mirrored copies of the module-private helpers: those
 * copies kept passing while the shipped functions drifted, and the two copies
 * had already drifted from each other (one still lacked the asset-folder
 * handling the real `manifestFolderFor` grew). A test that runs a copy proves
 * nothing about the code that ships.
 *
 * The failure this would have caught: a manifest that omits a file, a folder
 * ordered differently between the two paths, or an incremental pass that
 * silently rebuilds the whole category on every delete. None of those throw.
 */
import { describe, expect, it, vi } from "vitest";
import {
  manifestEscalationFolder,
  manifestFileNameFor,
  manifestFolderFor,
  regenerateManifestForCategory,
  updateManifestIncremental,
} from "../content";
import type { Env } from "../env";
import { withCohort } from "../tenant";

/* ────────────────────────────── harness ─────────────────────────────────── */

interface FakeBucket {
  store: Map<string, string>;
  stats: { listCalls: string[]; heads: string[] };
  get(key: string): Promise<any>;
  head(key: string): Promise<any>;
  put(key: string, value: any): Promise<any>;
  delete(key: string | string[]): Promise<void>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<any>;
}

function fakeBucket(initial: Record<string, string> = {}): FakeBucket {
  const store = new Map<string, string>(Object.entries(initial));
  const stats = { listCalls: [] as string[], heads: [] as string[] };
  const meta = (key: string) => ({ key, size: store.get(key)!.length, etag: `"${key.length}"` });
  return {
    store,
    stats,
    async get(key: string) {
      const value = store.get(key);
      if (value === undefined) return null;
      return {
        ...meta(key),
        httpMetadata: {},
        customMetadata: {},
        text: async () => value,
        arrayBuffer: async () => new TextEncoder().encode(value).buffer,
        body: new Response(value).body,
      };
    },
    async head(key: string) {
      stats.heads.push(key);
      return store.has(key) ? meta(key) : null;
    },
    async put(key: string, value: any) {
      store.set(key, typeof value === "string" ? value : new TextDecoder().decode(value));
      return meta(key);
    },
    async delete(key: string | string[]) {
      for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
    },
    async list(options: { prefix?: string; limit?: number; cursor?: string } = {}) {
      const prefix = options.prefix ?? "";
      stats.listCalls.push(prefix);
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = options.cursor ? Number(options.cursor) : 0;
      const limit = options.limit ?? 1000;
      const page = keys.slice(start, start + limit);
      const truncated = start + limit < keys.length;
      return {
        objects: page.map((k) => meta(k)),
        truncated,
        ...(truncated ? { cursor: String(start + limit) } : {}),
        delimitedPrefixes: [],
      };
    },
  };
}

/** A database that answers "nothing" and records no rows: the manifest path
 *  only hands its result to the search index, which swallows its own errors. */
function fakeDb(): any {
  const statement = {
    bind: () => statement,
    first: async () => null,
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 0 }, results: [] }),
  };
  return {
    prepare: () => statement,
    batch: async (statements: any[]) => statements.map(() => ({ meta: { changes: 0 }, results: [] })),
    exec: async () => ({ count: 0 }),
  };
}

function envFor(bucket: FakeBucket, config?: Record<string, unknown>): Env {
  if (config) bucket.store.set("_osler.config.json", JSON.stringify(config));
  return { CONTENT: bucket, DB: fakeDb(), JWT_SECRET: "test-secret", ALLOWED_ORIGIN: "https://osler.test", WORKER_URL: "https://osler.test" } as unknown as Env;
}

/* ────────────────────────────── fixtures ────────────────────────────────── */

const ARTICLE = "---\ntitle: Alpha\nspecialty: Cardiology\n---\n\n# Alpha\n";
const NOTES = "---\ntitle: Beta\n---\n\n# Beta\n";
const DEEP = "---\ntitle: Gamma\n---\n\n# Gamma\n";
const PACK = JSON.stringify({ questions: [
  { id: "q1", stem: "First?", options: ["A", "B"], answer: "A" },
  { id: "q2", stem: "Second?", options: ["A", "B"], answer: "B" },
] });

/** A library category with a root-level article (the shape that used to
 *  vanish), a nested folder, a deeper folder, a sidecar and an image; plus a
 *  qbank category with one pack in one folder. */
function tree(): Record<string, string> {
  return {
    "content-files/library/alpha.md": ARTICLE,
    "content-files/library/notes/beta.md": NOTES,
    "content-files/library/notes/beta.meta.json": JSON.stringify({ title: "Beta", specialty: "Renal" }),
    "content-files/library/notes/deep/gamma.md": DEEP,
    "content-files/library/notes/images/pic.png": "png-bytes",
    "content-files/qbank/cardio/01.json": PACK,
    "content-files/qbank/cardio/02.json": PACK,
  };
}

/** The manifest without its version stamp, which is a clock value and differs
 *  between two runs by design. Everything else must match. */
function stable(manifest: any): any {
  const { version, ...rest } = manifest ?? {};
  return JSON.parse(JSON.stringify(rest));
}

async function fullRebuild(bucket: FakeBucket, category: string) {
  return regenerateManifestForCategory(envFor(bucket), category);
}

/** Depth-first node lookup: a category's root node holds its folders as
 *  `items`, so a top-level scan finds nothing but the root. */
function findNode(manifest: any, path: string): any {
  const walk = (nodes: any[]): any => {
    for (const node of nodes ?? []) {
      if ((node?.path ?? "").replace(/\/$/, "") === path) return node;
      const hit = walk(node?.items);
      if (hit) return hit;
    }
    return undefined;
  };
  return walk(manifest?.items);
}

/* ─────────────────────────────── tests ──────────────────────────────────── */

describe("manifest writers agree", () => {
  it("writes the same tree twice for the same content", async () => {
    const bucket = fakeBucket(tree());
    const first = await fullRebuild(bucket, "library");
    const second = await fullRebuild(bucket, "library");
    expect(stable(second)).toEqual(stable(first));
  });

  it("an incremental touch produces the tree a full rebuild would", async () => {
    const incrementalBucket = fakeBucket(tree());
    await fullRebuild(incrementalBucket, "library");
    const touched = await updateManifestIncremental(envFor(incrementalBucket), "library", ["content-files/library/notes/beta.md"]);

    const fullBucket = fakeBucket(tree());
    const rebuilt = await fullRebuild(fullBucket, "library");

    expect(stable(touched)).toEqual(stable(rebuilt));
  });

  it("an incremental add of a root-level article appears in the manifest", async () => {
    // The historical bug: a root-level article normalizes to folder "" and,
    // when every other article lives in a subfolder, the incremental pass had
    // no node to write it into and dropped it without a word.
    const bucket = fakeBucket(tree());
    await fullRebuild(bucket, "library");
    bucket.store.set("content-files/library/alpha-two.md", ARTICLE);

    const manifest = await updateManifestIncremental(envFor(bucket), "library", ["content-files/library/alpha-two.md"]);
    const root = (manifest.items ?? []).find((node: any) => !node.path);
    expect(root?.files).toContain("alpha-two.md");
  });

  // Regression, found by this test on 2026-12-19: deleting the last direct
  // file of a folder that still has subfolders used to leave the deleted file
  // listed, because the incremental pass kept the old node when the folder had
  // no direct files left and the post-condition then read the stale name as
  // "represented".
  it("a delete removes the file and does not rebuild the category", async () => {
    const bucket = fakeBucket(tree());
    await fullRebuild(bucket, "library");
    bucket.store.delete("content-files/library/notes/beta.md");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    bucket.stats.listCalls.length = 0;
    const manifest = await updateManifestIncremental(envFor(bucket), "library", ["content-files/library/notes/beta.md"]);
    const escalated = warn.mock.calls.some((call) => String(call[0]).includes("rebuilding its folder subtree"));
    warn.mockRestore();

    const notes = findNode(manifest, "notes");
    // The node must exist for this assertion to mean anything: a missing node
    // would also "not contain" the deleted file.
    expect(notes).toBeTruthy();
    expect(notes.files).not.toContain("beta.md");
    expect(notes.images).toContain("pic.png");
    expect(escalated).toBe(false);
    // An escalation would list the whole category; the incremental pass only
    // lists the touched folder.
    expect(bucket.stats.listCalls.every((prefix) => prefix === "content-files/library/notes/")).toBe(true);
  });

  it("carries the admin's display order through both paths", async () => {
    const config = { contentOrder: { "library/notes": 1 } };
    // Full rebuild with the order configured.
    const fullBucket = fakeBucket(tree());
    const full = await regenerateManifestForCategory(envFor(fullBucket, config), "library");
    expect(findNode(full, "notes")?.order).toBe(1);

    // Incremental, starting from a tree built without it: the rank must be
    // picked up from config on the incremental pass too.
    const incrementalBucket = fakeBucket(tree());
    await fullRebuild(incrementalBucket, "library");
    const incremental = await updateManifestIncremental(envFor(incrementalBucket, config), "library", ["content-files/library/notes/beta.md"]);
    expect(findNode(incremental, "notes")?.order).toBe(1);

    // And with no order configured, neither path invents one.
    const plain = fakeBucket(tree());
    const unranked = await fullRebuild(plain, "library");
    expect(findNode(unranked, "notes")?.order).toBeUndefined();
  });

  // Regression, same tree, second symptom: a full rebuild used to drop the
  // folder's images once its last data file was deleted, because the asset
  // roll-up looked the parent up in the folder map and the parent was no
  // longer there. Both writers now keep them.
  it("a full rebuild keeps a folder's images after its last direct file is deleted", async () => {
    // The sidecar goes too: while any object sits directly under the folder,
    // the folder stays in the rebuild's map and the roll-up has a parent to
    // attach to. It is the empty-folder-with-images case that loses them.
    const without: Record<string, string> = tree();
    delete without["content-files/library/notes/beta.md"];
    delete without["content-files/library/notes/beta.meta.json"];
    const manifest = await fullRebuild(fakeBucket(without), "library");
    const notes = findNode(manifest, "notes");
    expect(notes).toBeTruthy();
    expect(notes.images).toContain("pic.png");
  });

  it("both writers agree after the folder is emptied", async () => {
    // The property that matters: whichever writer runs last, a student sees
    // the same tree. This is the delete case end to end, not one assertion per
    // writer, so making one match the other by weakening it cannot pass.
    const bucket = fakeBucket(tree());
    await fullRebuild(bucket, "library");
    bucket.store.delete("content-files/library/notes/beta.md");
    bucket.store.delete("content-files/library/notes/beta.meta.json");
    const incremental = await updateManifestIncremental(envFor(bucket), "library", ["content-files/library/notes/beta.md"]);

    const without: Record<string, string> = tree();
    delete without["content-files/library/notes/beta.md"];
    delete without["content-files/library/notes/beta.meta.json"];
    const full = await fullRebuild(fakeBucket(without), "library");

    expect(stable(incremental)).toEqual(stable(full));
  });

  // Regression (TEST, 2026-12-27): a rename left orphan image-only folders
  // beside the real packs (ENT/Extra wahba-*/araby-*/oxford-*). Both writers
  // emitted them as leaf packs with files: [], so the QBank hub listed 19
  // packs that could never load and tapping one toasted "Could not load
  // this pack — check your connection". A leaf with no data files is not a
  // pack; only a branch may carry images without files of its own.
  it("neither writer lists an image-only folder as a pack", async () => {
    const withOrphan = (): Record<string, string> => ({
      "content-files/qbank/ent/part-1/passages.json": PACK,
      "content-files/qbank/ent/part-1/images/fig1.png": "png-bytes",
      "content-files/qbank/ent/wahba-part-1/images/fig1.png": "png-bytes",
      "content-files/qbank/ent/only-orphan/images/fig1.png": "png-bytes",
      "content-files/qbank/solo/orphan/images/fig1.png": "png-bytes",
    });

    const full = await fullRebuild(fakeBucket(withOrphan()), "qbank");
    expect(findNode(full, "ent/part-1")?.files).toContain("passages.json");
    expect(findNode(full, "ent/wahba-part-1")).toBeUndefined();
    expect(findNode(full, "ent/only-orphan")).toBeUndefined();
    // A branch whose only descendant was an orphan goes with it.
    expect(findNode(full, "solo")).toBeUndefined();

    const incrementalBucket = fakeBucket(withOrphan());
    await fullRebuild(incrementalBucket, "qbank");
    const incremental = await updateManifestIncremental(envFor(incrementalBucket), "qbank", [
      "content-files/qbank/ent/wahba-part-1/images/fig1.png",
    ]);
    expect(findNode(incremental, "ent/part-1")?.files).toContain("passages.json");
    expect(findNode(incremental, "ent/wahba-part-1")).toBeUndefined();
    expect(stable(incremental)).toEqual(stable(full));
  });

  it("stamps a version on both paths", async () => {
    const bucket = fakeBucket(tree());
    const full = await fullRebuild(bucket, "library");
    const incremental = await updateManifestIncremental(envFor(bucket), "library", ["content-files/library/notes/beta.md"]);
    expect(String(full.version)).toMatch(/^\d+$/);
    expect(String(incremental.version)).toMatch(/^\d+$/);
  });
});

describe("cohorts never share a manifest", () => {
  it("each cohort reads and writes only its own tree", async () => {
    const bucket = fakeBucket({
      "tenants/a/content-files/library/alpha.md": ARTICLE,
      "tenants/b/content-files/library/bravo.md": NOTES,
    });
    const settings = { defaultCohort: "default", hosts: {}, ids: ["default", "a", "b"] };
    const a = withCohort(envFor(bucket), "a", settings);
    const b = withCohort(envFor(bucket), "b", settings);

    const manifestA = await regenerateManifestForCategory(a, "library");
    const manifestB = await regenerateManifestForCategory(b, "library");

    const filesIn = (manifest: any) => JSON.stringify(manifest?.items ?? []);
    expect(filesIn(manifestA)).toContain("alpha.md");
    expect(filesIn(manifestA)).not.toContain("bravo.md");
    expect(filesIn(manifestB)).toContain("bravo.md");
    expect(filesIn(manifestB)).not.toContain("alpha.md");
    expect(bucket.store.has("tenants/a/content-manifests/library/manifest.json")).toBe(true);
    expect(bucket.store.has("tenants/b/content-manifests/library/manifest.json")).toBe(true);
  });
});

describe("the escalation rule, as shipped", () => {
  it("does not escalate for a delete", async () => {
    const nodes = new Map([["cardiology", { files: ["chd.md"] }]]);
    expect(await manifestEscalationFolder("library", "library/cardiology/stemi.md", nodes, async () => false)).toEqual({ escalate: false });
  });

  it("escalates to the category root when a root-level article is missing", async () => {
    // The category root is folder "", which a folder-or-null return would make
    // indistinguishable from "no escalation".
    const nodes = new Map([["", { files: [] }]]);
    expect(await manifestEscalationFolder("library", "library/my-article.md", nodes, async () => true)).toEqual({ escalate: true, folder: "" });
  });

  it("does not probe R2 for a file the tree already lists", async () => {
    let probed = false;
    const nodes = new Map([["cardiology", { files: ["questions.json"] }]]);
    const verdict = await manifestEscalationFolder("qbank", "qbank/cardiology/questions.json", nodes, async () => {
      probed = true;
      return true;
    });
    expect(verdict.escalate).toBe(false);
    expect(probed).toBe(false);
  });

  it("maps an image touch to its pack folder", () => {
    expect(manifestFolderFor("qbank", "content-files/qbank/cardiology/images/a.png")).toBe("cardiology");
  });

  it("resolves a staged key to the folder it will occupy", () => {
    expect(manifestFolderFor("qbank", "content-staging/qbank/cardiology/questions.json")).toBe("cardiology");
  });

  it("returns the file name for a file and null for a folder", () => {
    expect(manifestFileNameFor("content-files/library/my-article.md")).toBe("my-article.md");
    expect(manifestFileNameFor("content-files/qbank/cardiology")).toBeNull();
  });
});

describe("folder icons ride the manifest", () => {
  it("stamps the configured icon onto the matching node", async () => {
    const bucket = fakeBucket(tree());
    const manifest = await regenerateManifestForCategory(
      envFor(bucket, { folderIcons: { "library/notes": "notebook", "qbank/cardio": "heart-pulse" } }),
      "library",
    );
    expect(findNode(manifest, "notes")?.icon).toBe("notebook");
    // A folder with no entry keeps no icon field at all (not an empty string).
    expect(findNode(manifest, "notes/deep")?.icon).toBeUndefined();
  });

  it("drops an icon the config no longer has, and ignores unknown names", async () => {
    const bucket = fakeBucket(tree());
    await regenerateManifestForCategory(envFor(bucket, { folderIcons: { "library/notes": "notebook" } }), "library");
    // Same bucket, next deploy: the admin cleared the icon and (hypothetically)
    // a hand-edited config carries a name outside the curated set.
    const rebuilt = await regenerateManifestForCategory(
      envFor(bucket, { folderIcons: { "library/notes/deep": "icon-17" } }),
      "library",
    );
    expect(findNode(rebuilt, "notes")?.icon).toBeUndefined();
    expect(findNode(rebuilt, "notes/deep")?.icon).toBeUndefined();
  });

  it("an incremental touch carries the icon too", async () => {
    const bucket = fakeBucket(tree());
    await regenerateManifestForCategory(envFor(bucket, { folderIcons: { "library/notes": "notebook" } }), "library");
    const touched = await updateManifestIncremental(
      envFor(bucket, { folderIcons: { "library/notes": "notebook" } }),
      "library",
      ["content-files/library/notes/beta.md"],
    );
    expect(findNode(touched, "notes")?.icon).toBe("notebook");
  });
});

describe("folder review weights", () => {
  const weightedTree = () => ({
    "content-files/qbank/ENT/Past Exams/folder.json": JSON.stringify({ reviewWeight: 80 }),
    "content-files/qbank/ENT/Past Exams/Final 60th/questions.json": PACK,
    "content-files/qbank/ENT/Past Exams/Final 61st/questions.json": JSON.stringify({
      reviewWeight: 10,
      questions: [{ id: "q1", stem: "Own weight?", options: ["A", "B"], answer: "A" }],
    }),
    "content-files/qbank/ENT/Per Lecture/01/questions.json": PACK,
  });

  it("inherits the folder weight onto packs without their own, on a full rebuild", async () => {
    const manifest = await fullRebuild(fakeBucket(weightedTree()), "qbank");
    const folder = findNode(manifest, "ENT/Past Exams");
    expect(folder?.folderWeight).toBe(80);
    expect(folder?.files).not.toContain("folder.json");
    expect(folder?.reviewWeight).toBeUndefined();
    expect(findNode(manifest, "ENT/Past Exams/Final 60th")?.reviewWeight).toBe(80);
    // A pack's own number is a deliberate exception and wins over the folder.
    expect(findNode(manifest, "ENT/Past Exams/Final 61st")?.reviewWeight).toBe(10);
    expect(findNode(manifest, "ENT/Per Lecture/01")?.reviewWeight).toBeUndefined();
  });

  it("applies and clears the weight through the incremental writer too", async () => {
    const bucket = fakeBucket(weightedTree());
    await fullRebuild(bucket, "qbank");
    bucket.store.set("content-files/qbank/ENT/Past Exams/folder.json", JSON.stringify({}));
    const cleared = await updateManifestIncremental(envFor(bucket), "qbank", [
      "content-files/qbank/ENT/Past Exams/folder.json",
    ]);
    expect(findNode(cleared, "ENT/Past Exams")?.folderWeight).toBeUndefined();
    expect(findNode(cleared, "ENT/Past Exams/Final 60th")?.reviewWeight).toBeUndefined();
    expect(findNode(cleared, "ENT/Past Exams/Final 61st")?.reviewWeight).toBe(10);
  });
});
