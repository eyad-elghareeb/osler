import { describe, it, expect } from "vitest";
import {
  isStagedKey,
  dedupeStagedKeys,
  stagedRel,
  stagedDst,
  publishStagedBatch,
  MAX_PUBLISH_PER_RUN,
  type StagedBucket,
} from "../publish-staged";

// Regression tests for the large-folder partial-publish bug: a run moves only
// the head of the SENT list (MAX_PUBLISH_PER_RUN) and reports the rest as
// `remaining`, so the caller must re-send only its still-pending keys. The
// old client re-sent the full list every run — run 2+ re-processed the same
// (already moved, silently skipped) head, published nothing new, and broke
// out, so every manual publish moved exactly one batch.

const CATS = new Set(["qbank", "flashcard", "library"]);

function makeBucket(initial: Record<string, number[]> = {}, failPut: Set<string> = new Set()) {
  const stored = new Map<string, Uint8Array>(
    Object.entries(initial).map(([k, v]) => [k, Uint8Array.from(v)]),
  );
  const toStream = (v: Uint8Array): ReadableStream =>
    new ReadableStream({
      start(c) {
        // Two chunks on purpose: proves the copy pipes a stream rather than
        // requiring one contiguous buffer behind the interface.
        const mid = Math.max(1, Math.floor(v.length / 2));
        c.enqueue(v.slice(0, mid));
        c.enqueue(v.slice(mid));
        c.close();
      },
    });
  async function collect(s: ReadableStream): Promise<Uint8Array> {
    const out: number[] = [];
    const reader = s.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(...(value as Uint8Array));
    }
    return Uint8Array.from(out);
  }
  const bucket: StagedBucket & { stored: Map<string, Uint8Array> } = {
    stored,
    async get(key: string) {
      const v = stored.get(key);
      if (!v) return null;
      return { body: toStream(v) };
    },
    async put(key: string, body: ReadableStream) {
      if (failPut.has(key)) throw new Error("R2 put failed");
      stored.set(key, await collect(body));
    },
    async delete(key: string) {
      stored.delete(key);
    },
  };
  return bucket;
}

const opts = {
  isCategory: (c: string) => CATS.has(c),
  contentTypeFor: () => "application/octet-stream",
};

const stagedKeys = (n: number, cat = "qbank") =>
  Array.from({ length: n }, (_, i) => `content-staging/${cat}/pack${i}/questions.json`);

function seed(bucket: ReturnType<typeof makeBucket>, keys: string[]) {
  for (const k of keys) bucket.stored.set(k, Uint8Array.from([1, 2, 3]));
}

/** The fixed client loop: pending-only sends, exact outcome drops. */
async function publishAllNew(bucket: ReturnType<typeof makeBucket>, all: string[]) {
  let pending = [...new Set(all)];
  let runs = 0;
  let moved = 0;
  while (pending.length > 0 && runs < 50) {
    runs += 1;
    const dstToStaged = new Map(pending.map((k) => [stagedDst(k), k]));
    const res = await publishStagedBatch(bucket, pending, opts);
    moved += res.published.length;
    const finished = new Set<string>();
    for (const dst of res.published) {
      const s = dstToStaged.get(dst);
      if (s) finished.add(s);
    }
    for (const k of [...res.failedKeys, ...res.skippedKeys]) finished.add(k);
    pending = pending.filter((k) => !finished.has(k));
    if (res.complete || res.remaining === 0 || pending.length === 0) break;
    if (res.published.length === 0) break;
  }
  return { runs, moved, pending };
}

/** The pre-fix client loop: re-sends the full list every run. */
async function publishAllOld(bucket: ReturnType<typeof makeBucket>, all: string[]) {
  let moved = 0;
  let runs = 0;
  let last: Awaited<ReturnType<typeof publishStagedBatch>> | null = null;
  for (; runs < 50; runs += 1) {
    const res = await publishStagedBatch(bucket, all, opts);
    last = res;
    moved += res.published.length;
    if (res.complete || res.remaining === 0) break;
    if (res.published.length === 0) break;
  }
  return { runs: runs + 1, moved, last };
}

describe("staged key helpers", () => {
  it("accepts only in-keyspace traversal-free staged keys", () => {
    expect(isStagedKey("content-staging/qbank/a.json")).toBe(true);
    expect(isStagedKey("content-files/qbank/a.json")).toBe(false);
    expect(isStagedKey("content-staging/../x.json")).toBe(false);
    expect(isStagedKey("content-staging\\x.json")).toBe(false);
    expect(isStagedKey(42)).toBe(false);
    expect(isStagedKey(null)).toBe(false);
  });

  it("dedupes and drops folder placeholders", () => {
    expect(dedupeStagedKeys(["a", "a", "f/", "f/.keep", "b"])).toEqual(["a", "b"]);
  });

  it("maps staged keys to rel/dst", () => {
    expect(stagedRel("content-staging/qbank/c/q.json")).toBe("qbank/c/q.json");
    expect(stagedDst("content-staging/qbank/c/q.json")).toBe("content-files/qbank/c/q.json");
  });
});

describe("publishStagedBatch", () => {
  it("moves the head batch and reports the remainder", async () => {
    const keys = stagedKeys(20);
    const bucket = makeBucket();
    seed(bucket, keys);
    const res = await publishStagedBatch(bucket, keys, opts);
    expect(res.published).toHaveLength(MAX_PUBLISH_PER_RUN);
    expect(res.remaining).toBe(20 - MAX_PUBLISH_PER_RUN);
    expect(res.complete).toBe(false);
    expect(res.failed).toBe(0);
    // Moved keys land student-facing and leave staging.
    expect(bucket.stored.has("content-files/qbank/pack0/questions.json")).toBe(true);
    expect(bucket.stored.has("content-staging/qbank/pack0/questions.json")).toBe(false);
    expect(bucket.stored.has("content-staging/qbank/pack19/questions.json")).toBe(true);
    expect(res.categories).toEqual(["qbank"]);
  });

  it("completes a list that fits in one run", async () => {
    const keys = stagedKeys(MAX_PUBLISH_PER_RUN);
    const bucket = makeBucket();
    seed(bucket, keys);
    const res = await publishStagedBatch(bucket, keys, opts);
    expect(res.published).toHaveLength(MAX_PUBLISH_PER_RUN);
    expect(res.remaining).toBe(0);
    expect(res.complete).toBe(true);
  });

  it("refuses non-category keys without blocking the batch", async () => {
    const keys = [...stagedKeys(3), "content-staging/bogus/a.json"];
    const bucket = makeBucket();
    seed(bucket, keys);
    const res = await publishStagedBatch(bucket, keys, opts);
    expect(res.published).toHaveLength(3);
    expect(res.failed).toBe(1);
    expect(res.failedKeys).toEqual(["content-staging/bogus/a.json"]);
    // Refused keys stay staged for retry-or-discard; nothing junk is written.
    expect(bucket.stored.has("content-staging/bogus/a.json")).toBe(true);
    expect(bucket.stored.has("content-files/bogus/a.json")).toBe(false);
    expect(res.complete).toBe(false);
  });

  it("reports already-moved keys as skipped, not failed", async () => {
    const keys = stagedKeys(2);
    const bucket = makeBucket();
    seed(bucket, keys);
    await publishStagedBatch(bucket, keys, opts);
    // Retry overlapping the previous head: sources are gone.
    const retry = await publishStagedBatch(bucket, keys, opts);
    expect(retry.published).toHaveLength(0);
    expect(retry.failed).toBe(0);
    expect(retry.skippedKeys).toEqual(keys);
  });

  it("a throwing copy fails that key and continues the batch", async () => {
    const keys = stagedKeys(3);
    const bucket = makeBucket();
    seed(bucket, keys);
    const failPut = new Set(["content-files/qbank/pack1/questions.json"]);
    const failing = makeBucket({}, failPut);
    for (const [k, v] of bucket.stored) failing.stored.set(k, v);
    const res = await publishStagedBatch(failing, keys, opts);
    expect(res.published).toHaveLength(2);
    expect(res.failed).toBe(1);
    expect(res.failedKeys).toEqual(["content-staging/qbank/pack1/questions.json"]);
  });
});

describe("multi-run publish protocol", () => {
  it("the old full-resend loop stalls after exactly one batch", async () => {
    const keys = stagedKeys(30);
    const bucket = makeBucket();
    seed(bucket, keys);
    const { moved, pending } = await publishAllOld(bucket, keys).then((r) => ({
      moved: r.moved,
      pending: keys.length - r.moved,
    }));
    // One head batch moves; the second run re-processes the same (now
    // missing) head, moves nothing, and the loop gives up with most keys
    // still staged. This is the reported "publish over and over" treadmill.
    expect(moved).toBe(MAX_PUBLISH_PER_RUN);
    expect(pending).toBe(30 - MAX_PUBLISH_PER_RUN);
  });

  it("the pending-only loop publishes a 30-key folder to completion", async () => {
    const keys = stagedKeys(30);
    const bucket = makeBucket();
    seed(bucket, keys);
    const { runs, moved, pending } = await publishAllNew(bucket, keys);
    expect(moved).toBe(30);
    expect(pending).toEqual([]);
    expect(runs).toBe(3);
    for (const k of keys) {
      expect(bucket.stored.has(k)).toBe(false);
      expect(bucket.stored.has(stagedDst(k))).toBe(true);
    }
  });

  it("a 97-file folder with refused and missing keys terminates", async () => {
    const keys = [...stagedKeys(90, "library"), "content-staging/bogus/x.json", ...stagedKeys(6, "flashcard")];
    const bucket = makeBucket();
    seed(bucket, keys);
    // One key vanishes mid-loop (already moved elsewhere).
    bucket.stored.delete(keys[50]);
    const { moved, pending } = await publishAllNew(bucket, keys);
    expect(moved).toBe(95);
    // The refused key is reported (not looped on forever) and dropped from
    // pending — re-sending it could never succeed, so it must not stall the
    // loop. The admin sees the failed count and can fix or discard it.
    expect(pending).toEqual([]);
  });
});
