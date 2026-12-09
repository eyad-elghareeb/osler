/**
 * Publish-time asset copy: what the pack's object store holds is what students
 * get, and anything that does not make it across is reported, not dropped.
 *
 * The failure this pins is the one that shipped the ENT packs half-empty. A
 * publish listed the pack's `images/` folder, copied what it could, and:
 *
 *   1. `return`ed away any object whose get came back empty or threw, so the
 *      publish reported success and the image 404'd for students later;
 *   2. let one rejected copy reject its Promise.all chunk, which aborted the
 *      rest of the copy inside hybridPublish's catch — every asset after the
 *      bad one was left behind, again behind a successful publish.
 *
 * The copy is exercised through the real module (index.ts cannot be imported:
 * the Worker tsconfig sets rootDir to src and excludes this folder), with a
 * fake bucket that lists, gets and puts.
 */

import { describe, it, expect } from "vitest";
import {
  copyPackAssets,
  missingReferencedAssets,
  referencedAssetNames,
} from "../pack-assets";

const SRC = "content/osce/pack-1/";
const DST = "content-files/osce/ent/nose/01-visual-diagnosis/";

type Bucket = Record<string, string | null>;

function fakeBucket(objects: Bucket, opts: { throwOn?: string[]; pageSize?: number } = {}) {
  const puts: { key: string; body: unknown; contentType?: string }[] = [];
  const keys = Object.keys(objects).sort();
  return {
    puts,
    async list({ prefix, cursor, limit }: { prefix: string; cursor?: string; limit?: number }) {
      const pageSize = Math.min(opts.pageSize ?? 1000, limit ?? 1000);
      const all = keys.filter((k) => k.startsWith(prefix));
      const start = cursor ? Number(cursor) : 0;
      const slice = all.slice(start, start + pageSize);
      const truncated = start + pageSize < all.length;
      return {
        objects: slice.map((key) => ({ key })),
        truncated,
        cursor: truncated ? String(start + pageSize) : undefined,
      };
    },
    async get(key: string) {
      if (opts.throwOn?.includes(key)) throw new Error("R2 get failed");
      const body = objects[key];
      return body === null || body === undefined ? null : { body };
    },
    async put(key: string, body: unknown, o?: { httpMetadata?: { contentType?: string } }) {
      puts.push({ key, body, contentType: o?.httpMetadata?.contentType });
      return {};
    },
  };
}

const FIVE = {
  [`${SRC}images/nose-septum-anatomy.jpg`]: "A",
  [`${SRC}images/walsham-forceps.jpg`]: "B",
  [`${SRC}images/oroantral-fistula-1.jpg`]: "C",
  [`${SRC}images/oroantral-fistula-2.jpg`]: "D",
  [`${SRC}images/septal-haematoma.jpg`]: "E",
};

describe("copyPackAssets", () => {
  it("copies every object the store lists under the pack's asset folder", async () => {
    const bucket = fakeBucket(FIVE);
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"]);

    expect(result.scanned).toBe(5);
    expect(result.failed).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.written.sort()).toEqual(
      [
        "nose-septum-anatomy.jpg",
        "walsham-forceps.jpg",
        "oroantral-fistula-1.jpg",
        "oroantral-fistula-2.jpg",
        "septal-haematoma.jpg",
      ].map((n) => `${DST}images/${n}`).sort(),
    );
    expect(bucket.puts).toHaveLength(5);
    expect(bucket.puts.every((p) => p.contentType === "image/jpeg")).toBe(true);
  });

  it("reports a get that throws and still copies the rest of the pack", async () => {
    const failing = `${SRC}images/oroantral-fistula-1.jpg`;
    const bucket = fakeBucket(FIVE, { throwOn: [failing] });
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"]);

    expect(result.failed.map((f) => f.key)).toEqual([failing]);
    expect(result.failed[0].reason).toContain("R2 get failed");
    expect(result.written).toHaveLength(4);
    expect(result.written).not.toContain(`${DST}images/oroantral-fistula-1.jpg`);
  });

  it("treats an object with no body as a failure instead of skipping it", async () => {
    const empty = `${SRC}images/walsham-forceps.jpg`;
    const bucket = fakeBucket({ ...FIVE, [empty]: null });
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"]);

    expect(result.failed).toEqual([
      { key: empty, reason: "object missing or has no body" },
    ]);
    expect(result.written).toHaveLength(4);
  });

  it("walks every listing page", async () => {
    const bucket = fakeBucket(FIVE, { pageSize: 2 });
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"]);

    expect(result.scanned).toBe(5);
    expect(result.written).toHaveLength(5);
    expect(result.failed).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("reports truncation when the invocation budget is spent", async () => {
    const bucket = fakeBucket(FIVE);
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], { used: 33, cap: 40 });

    expect(result.truncated).toBe(true);
    expect(result.written).toEqual([]);
  });

  it("reports a missing bucket instead of claiming a clean copy", async () => {
    const result = await copyPackAssets({}, SRC, DST, ["images"]);
    expect(result.failed).toEqual([
      { key: SRC, reason: "content storage not configured" },
    ]);
    expect(result.written).toEqual([]);
  });

  // The budget, not the pack, decides how much of a big pack lands in one
  // publish: 1 op to list plus 2 per object (get + put). A 21-image pack needs
  // 43 ops, and the free-safe default is 40 with 8 reserved for the manifest
  // work that runs after the copy, so the copy stops part way and the publish
  // still succeeds. That is the shape of the ENT pack that published with 16 of
  // its 21 images: the body and 16 files went live, 5 images 404'd.
  const many = (n: number) => {
    const objs: Record<string, string> = {};
    for (let i = 1; i <= n; i++) objs[`${SRC}images/img-${String(i).padStart(2, "0")}.jpg`] = `body-${i}`;
    return objs;
  };

  it("stops at the free-safe budget and says the copy is incomplete", async () => {
    const bucket = fakeBucket(many(21));
    const log = { used: 0, cap: 40 };
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], log);

    expect(result.scanned).toBe(21);
    expect(result.truncated).toBe(true);
    expect(result.written.length).toBeLessThan(21);
    expect(result.failed).toEqual([]);
    // The invariant that matters: the copy never walks past the ledger wall.
    expect(log.used).toBeLessThanOrEqual(log.cap);
  });

  it("copies a 21-image pack in one pass when the budget allows it", async () => {
    const bucket = fakeBucket(many(21));
    const log = { used: 0, cap: 900 };
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], log);

    expect(result.written).toHaveLength(21);
    expect(result.truncated).toBe(false);
    expect(result.failed).toEqual([]);
    expect(log.used).toBe(43);
  });
});

describe("missingReferencedAssets", () => {
  const body = JSON.stringify({
    stations: [
      {
        dataPresented: {
          images: [
            { src: "images/nose-septum-anatomy.jpg" },
            { src: "images/walsham-forceps.jpg" },
            { src: "https://example.test/elsewhere.jpg" },
          ],
        },
        notes: "![instruments](images/oroantral-fistula-1.jpg)",
      },
    ],
  });

  it("reads relative references and ignores absolute URLs", () => {
    expect(referencedAssetNames(body, "images").sort()).toEqual([
      "nose-septum-anatomy.jpg",
      "oroantral-fistula-1.jpg",
      "walsham-forceps.jpg",
    ]);
  });

  it("names the references the copy did not produce", async () => {
    const bucket = fakeBucket(FIVE);
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"]);
    expect(missingReferencedAssets(body, result.written, DST, "images")).toEqual([]);

    const partial = fakeBucket(FIVE, { throwOn: [`${SRC}images/walsham-forceps.jpg`] });
    const partialResult = await copyPackAssets({ CONTENT: partial }, SRC, DST, ["images"]);
    expect(missingReferencedAssets(body, partialResult.written, DST, "images")).toEqual([
      "walsham-forceps.jpg",
    ]);
  });

  it("ignores references from another folder", () => {
    expect(missingReferencedAssets('{"a":"media/clip.mp4"}', [], DST, "images")).toEqual([]);
  });
});
