/**
 * Publish-time asset copy: what the pack's object store holds is what students
 * get, anything that does not make it across is reported, and a copy that ran
 * out of budget finishes on the next publish instead of needing a manual fix.
 *
 * The failures this pins, in the order they shipped:
 *
 *   1. `return`ing away any object whose get came back empty or threw, so the
 *      publish reported success and the image 404'd for students later;
 *   2. letting one rejected copy reject its Promise.all chunk, which aborted
 *      the rest of the copy inside hybridPublish's catch — every asset after
 *      the bad one was left behind, again behind a successful publish;
 *   3. stopping at the per-invocation op budget with nothing to finish the job:
 *      a 21-image pack copied 16 files and every republish copied the same 16,
 *      so the last 5 never landed on any plan whose ledger is smaller than the
 *      pack.
 *
 * The copy is exercised through the real module (index.ts cannot be imported:
 * the Worker tsconfig sets rootDir to src and excludes this folder), with a
 * fake bucket that lists, gets and puts.
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  copyPackAssets,
  missingReferencedAssets,
  referencedAssetNames,
  withMissingReferences,
} from "../pack-assets";
import { refreshWorkerPlan, invalidateWorkerPlan } from "../worker-plan";
import { ledgerFrom } from "../backfill-scope";

const SRC = "content/osce/pack-1/";
const DST = "content-files/osce/ent/nose/01-visual-diagnosis/";

type Bucket = Record<string, string | null>;

/** Stable stand-in for an R2 etag: same bytes, same tag. */
function etagOf(body: string): string {
  let h = 0;
  for (let i = 0; i < body.length; i++) h = (Math.imul(h, 31) + body.charCodeAt(i)) | 0;
  return `"${body.length.toString(16)}-${(h >>> 0).toString(16)}"`;
}

function fakeBucket(
  objects: Bucket,
  opts: { throwOn?: string[]; pageSize?: number; now?: () => number } = {},
) {
  const puts: { key: string; body: unknown; contentType?: string }[] = [];
  const now = opts.now ?? (() => Date.now());
  const meta = new Map<string, { etag: string; uploaded: Date }>();
  const stamp = (key: string, body: string, at: number) => meta.set(key, { etag: etagOf(body), uploaded: new Date(at) });
  for (const [key, body] of Object.entries(objects)) {
    if (typeof body === "string") stamp(key, body, now() - 60_000);
  }
  return {
    puts,
    /** Replace a stored object, as an upload of a new version would. */
    replace(key: string, body: string) {
      objects[key] = body;
      stamp(key, body, now());
    },
    async list({ prefix, cursor, limit }: { prefix: string; cursor?: string; limit?: number }) {
      const pageSize = Math.min(opts.pageSize ?? 1000, limit ?? 1000);
      const all = Object.keys(objects).sort().filter((k) => k.startsWith(prefix));
      const start = cursor ? Number(cursor) : 0;
      const slice = all.slice(start, start + pageSize);
      const truncated = start + pageSize < all.length;
      return {
        objects: slice.map((key) => {
          const m = meta.get(key);
          const body = objects[key];
          return {
            key,
            size: typeof body === "string" ? body.length : 0,
            etag: m?.etag,
            uploaded: m?.uploaded,
          };
        }),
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
      if (typeof body === "string") {
        objects[key] = body;
        stamp(key, body, now());
      }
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

const many = (n: number) => {
  const objs: Record<string, string> = {};
  for (let i = 1; i <= n; i++) objs[`${SRC}images/img-${String(i).padStart(2, "0")}.jpg`] = `body-${i}`;
  return objs;
};

describe("copyPackAssets", () => {
  it("copies every object the store lists under the pack's asset folder", async () => {
    const bucket = fakeBucket({ ...FIVE });
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"]);

    expect(result.scanned).toBe(5);
    expect(result.failed).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.skipped).toEqual([]);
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
    const bucket = fakeBucket({ ...FIVE }, { throwOn: [failing] });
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
    const bucket = fakeBucket({ ...FIVE }, { pageSize: 2 });
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"]);

    expect(result.scanned).toBe(5);
    expect(result.written).toHaveLength(5);
    expect(result.failed).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("reports truncation when the invocation budget is spent", async () => {
    const bucket = fakeBucket({ ...FIVE });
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
  // publish: 1 op to list the source, 1 to list the destination, and 2 per
  // object copied (get + put). A 21-image pack needs 44 ops, and the free-safe
  // default is 40 with 8 reserved for the manifest work that runs after the
  // copy, so the copy stops part way and the publish still succeeds. That is
  // the shape of the ENT pack that published with 16 of its 21 images.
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

  it("finishes the remaining files on the next publish", async () => {
    const objects = many(21);
    const bucket = fakeBucket(objects);

    const first = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], { used: 0, cap: 40 });
    expect(first.truncated).toBe(true);
    expect(first.skipped).toEqual([]);
    expect(first.written.length).toBeLessThan(21);

    const second = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], { used: 0, cap: 40 });
    expect(second.truncated).toBe(false);
    expect(second.failed).toEqual([]);
    expect(second.skipped).toHaveLength(first.written.length);
    expect(second.written.length).toBe(21 - first.written.length);
    expect(first.written.length + second.written.length).toBe(21);

    // Nothing left to do on a third pass.
    const third = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], { used: 0, cap: 40 });
    expect(third.written).toEqual([]);
    expect(third.skipped).toHaveLength(21);
    expect(third.truncated).toBe(false);
  });

  it("copies an image again when the stored version changed", async () => {
    const objects = many(3);
    const bucket = fakeBucket(objects);
    const first = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], { used: 0, cap: 900 });
    expect(first.written).toHaveLength(3);

    bucket.replace(`${SRC}images/img-02.jpg`, "replacement bytes");
    const second = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], { used: 0, cap: 900 });
    expect(second.written).toEqual([`${DST}images/img-02.jpg`]);
    expect(second.skipped).toHaveLength(2);
    expect(objects[`${DST}images/img-02.jpg`]).toBe("replacement bytes");
  });

  // The reported bug: a republish found 16 files already in place, copied the
  // last 5, and the publish still listed 16 failures because the
  // "referenced but not produced by this copy" check only looked at what this
  // copy wrote. Files at the destination are present, whichever pass put them
  // there.
  it("counts files already in place as present, not as failures", async () => {
    const objects = many(21);
    const bucket = fakeBucket(objects);
    const body = JSON.stringify({
      stations: Object.keys(objects).map((key) => ({ images: [{ src: `images/${key.split("/").pop()}` }] })),
    });

    const first = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], { used: 0, cap: 40 });
    expect(first.truncated).toBe(true);
    // A real gap is still a gap: the first pass did miss five files.
    expect(withMissingReferences(first, body, DST, ["images"]).failed).toHaveLength(5);

    const second = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], { used: 0, cap: 40 });
    expect(second.written).toHaveLength(5);
    expect(second.skipped).toHaveLength(16);

    const report = withMissingReferences(second, body, DST, ["images"]);
    expect(report.failed).toEqual([]);
    expect(report.truncated).toBe(false);
  });

  it("still reports a referenced image that is not in the store at all", async () => {
    const bucket = fakeBucket(many(2));
    const body = JSON.stringify({ images: [{ src: "images/img-01.jpg" }, { src: "images/ghost.jpg" }] });
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], { used: 0, cap: 900 });
    const report = withMissingReferences(result, body, DST, ["images"]);
    expect(report.failed.map((f) => f.key)).toEqual([`${DST}images/ghost.jpg`]);
  });

  it("copies a 21-image pack in one pass when the budget allows it", async () => {
    const bucket = fakeBucket(many(21));
    const log = { used: 0, cap: 900 };
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], log);

    expect(result.written).toHaveLength(21);
    expect(result.truncated).toBe(false);
    expect(result.failed).toEqual([]);
    // 21 objects at 2 ops each, plus one list for each side.
    expect(log.used).toBe(44);
  });
});

// `worker.paidPlan` is the single switch for plan-dependent limits: the same
// copy that stops at 16 files on a free-safe ledger finishes a 21-image pack in
// one publish once the instance is marked paid.
describe("copyPackAssets under worker.paidPlan", () => {
  afterEach(() => invalidateWorkerPlan());

  const planEnv = (cfg: unknown) => ({
    CONTENT: { get: async () => ({ text: async () => JSON.stringify(cfg) }) },
  }) as any;

  it("stays free-safe when the flag is absent", async () => {
    await refreshWorkerPlan(planEnv({}));
    const bucket = fakeBucket(many(21));
    const log = ledgerFrom({});
    expect(log.cap).toBe(40);
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], log);
    expect(result.truncated).toBe(true);
    expect(result.written).toHaveLength(16);
  });

  it("sizes the copy at 900 when the flag is true", async () => {
    await refreshWorkerPlan(planEnv({ worker: { paidPlan: true } }));
    const bucket = fakeBucket(many(21));
    const log = ledgerFrom({});
    expect(log.cap).toBe(900);
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"], log);
    expect(result.truncated).toBe(false);
    expect(result.written).toHaveLength(21);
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
    const bucket = fakeBucket({ ...FIVE });
    const result = await copyPackAssets({ CONTENT: bucket }, SRC, DST, ["images"]);
    expect(missingReferencedAssets(body, result.written, DST, "images")).toEqual([]);

    const partial = fakeBucket({ ...FIVE }, { throwOn: [`${SRC}images/walsham-forceps.jpg`] });
    const partialResult = await copyPackAssets({ CONTENT: partial }, SRC, DST, ["images"]);
    expect(missingReferencedAssets(body, partialResult.written, DST, "images")).toEqual([
      "walsham-forceps.jpg",
    ]);
  });

  it("ignores references from another folder", () => {
    expect(missingReferencedAssets('{"a":"media/clip.mp4"}', [], DST, "images")).toEqual([]);
  });
});
