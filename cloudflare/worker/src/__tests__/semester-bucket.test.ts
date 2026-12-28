import { describe, it, expect } from "vitest";
import { semesterScopedBucket } from "../tenant";

/**
 * The semester prefix and its batch-wide fallback.
 *
 * This is the half of "this semester OR the whole batch" that lives in the
 * object key. It is tested directly because the failure it prevents is silent:
 * a semester read that quietly serves the batch-wide object, or a batch-wide
 * delete that a semester context reaches.
 */
function fakeBucket(seed: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(seed));
  const calls: string[] = [];
  const bucket = {
    store,
    calls,
    get: async (key: string) => {
      calls.push(`get:${key}`);
      const value = store.get(key);
      return value === undefined ? null : { key, text: async () => value };
    },
    head: async (key: string) => (store.has(key) ? { key } : null),
    put: async (key: string, value: string) => {
      calls.push(`put:${key}`);
      store.set(key, value);
      return { key };
    },
    delete: async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      calls.push(`delete:${list.join(",")}`);
      for (const key of list) store.delete(key);
    },
    list: async (options: { prefix?: string } = {}) => {
      const prefix = options.prefix ?? "";
      return { objects: [...store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
  };
  return bucket as unknown as R2Bucket & typeof bucket;
}

const BATCH = "tenants/b1/";
const SEMESTER = "tenants/b1/s/sem-7/";

describe("semesterScopedBucket", () => {
  it("reads a semester object from the semester prefix", async () => {
    const bucket = fakeBucket({ [`${SEMESTER}content-files/a.json`]: "semester" });
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    expect(await (await scoped.get("content-files/a.json"))?.text()).toBe("semester");
  });

  it("falls back to the batch-wide object when the semester one is missing", async () => {
    const bucket = fakeBucket({ [`${BATCH}content-files/a.json`]: "batch" });
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    expect(await (await scoped.get("content-files/a.json"))?.text()).toBe("batch");
  });

  it("prefers the semester object when both exist", async () => {
    const bucket = fakeBucket({
      [`${BATCH}content-files/a.json`]: "batch",
      [`${SEMESTER}content-files/a.json`]: "semester",
    });
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    expect(await (await scoped.get("content-files/a.json"))?.text()).toBe("semester");
  });

  it("returns null when neither exists", async () => {
    const bucket = fakeBucket();
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    expect(await scoped.get("content-files/missing.json")).toBeNull();
  });

  it("writes into the semester prefix, not the batch one", async () => {
    const bucket = fakeBucket();
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    await scoped.put("content-files/new.json", "body");
    expect(bucket.store.has(`${SEMESTER}content-files/new.json`)).toBe(true);
    expect(bucket.store.has(`${BATCH}content-files/new.json`)).toBe(false);
  });

  it("deleting from a semester never reaches the batch-wide object", async () => {
    const bucket = fakeBucket({
      [`${BATCH}content-files/a.json`]: "batch",
      [`${SEMESTER}content-files/a.json`]: "semester",
    });
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    await scoped.delete("content-files/a.json");
    expect(bucket.store.has(`${SEMESTER}content-files/a.json`)).toBe(false);
    expect(bucket.store.has(`${BATCH}content-files/a.json`)).toBe(true);
  });

  it("lists the semester prefix only, so a listing cannot imply batch-wide keys are deletable", async () => {
    const bucket = fakeBucket({
      [`${BATCH}content-files/a.json`]: "batch",
      [`${SEMESTER}content-files/b.json`]: "semester",
    });
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    const listed = await scoped.list({ prefix: "content-files/" });
    expect(listed.objects.map((o) => o.key)).toEqual(["content-files/b.json"]);
  });

  it("keeps instance-level documents unprefixed", async () => {
    const bucket = fakeBucket({ "_osler.config.json": "config" });
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    expect(await (await scoped.get("_osler.config.json"))?.text()).toBe("config");
  });

  it("never falls back into a sibling semester named in the key", async () => {
    // A caller-supplied key (the bank backfill pack source) that spells
    // the sibling prefix must not ride the batch-wide fallback there:
    // the fallback is "this semester OR the whole batch", and
    // s/sem-8/… is neither.
    const bucket = fakeBucket({ [`${BATCH}s/sem-8/content-files/a.json`]: "sibling" });
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    expect(await scoped.get("s/sem-8/content-files/a.json")).toBeNull();
    expect(await scoped.head("s/sem-8/content-files/a.json")).toBeNull();
  });

  it("still reads its own semester when the key spells it out", async () => {
    const bucket = fakeBucket({ [`${SEMESTER}content-files/a.json`]: "semester" });
    const scoped = semesterScopedBucket(bucket, BATCH, SEMESTER);
    expect(await (await scoped.get("s/sem-7/content-files/a.json"))?.text()).toBe("semester");
  });

  it("with no semester, is just the batch view", async () => {
    const bucket = fakeBucket({ [`${BATCH}content-files/a.json`]: "batch" });
    const scoped = semesterScopedBucket(bucket, BATCH, "");
    expect(await (await scoped.get("content-files/a.json"))?.text()).toBe("batch");
  });
});
