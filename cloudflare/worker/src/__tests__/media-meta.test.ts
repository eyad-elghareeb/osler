import { describe, it, expect, beforeEach } from "vitest";
import {
  MEDIA_META_MAX_ENTRIES,
  MEDIA_META_TTL_MS,
  clearObjectMetaCache,
  getObjectMeta,
  rangeMetadata,
  setObjectMeta,
} from "../media-meta";

describe("object metadata cache", () => {
  beforeEach(() => clearObjectMetaCache());

  it("returns null for an unknown key", () => {
    expect(getObjectMeta("content-files/videos/a/lecture.mp4", 1000)).toBeNull();
  });

  it("round-trips size and a pre-quoted etag", () => {
    setObjectMeta("k", 4096, '"abc"', 1000);
    const hit = getObjectMeta("k", 1000);
    expect(hit).not.toBeNull();
    expect(hit!.size).toBe(4096);
    expect(hit!.etag).toBe('"abc"');
  });

  it("keeps a null etag as null rather than inventing one", () => {
    setObjectMeta("k", 10, null, 0);
    expect(getObjectMeta("k", 0)!.etag).toBeNull();
  });

  it("serves within the TTL and expires at the boundary", () => {
    setObjectMeta("k", 100, null, 0);
    expect(getObjectMeta("k", MEDIA_META_TTL_MS - 1)).not.toBeNull();
    expect(getObjectMeta("k", MEDIA_META_TTL_MS)).toBeNull();
  });

  it("drops an expired entry so it leaves no tombstone", () => {
    setObjectMeta("k", 100, null, 0);
    getObjectMeta("k", MEDIA_META_TTL_MS + 1);
    // A re-read must miss (no stale value) and a re-set must be a fresh TTL.
    expect(getObjectMeta("k", MEDIA_META_TTL_MS + 1)).toBeNull();
    setObjectMeta("k", 200, null, MEDIA_META_TTL_MS + 1);
    expect(getObjectMeta("k", MEDIA_META_TTL_MS + 1)!.size).toBe(200);
  });

  it("bounds the entry count and evicts the oldest key", () => {
    for (let i = 0; i < MEDIA_META_MAX_ENTRIES; i++) setObjectMeta(`k${i}`, i, null, 0);
    expect(getObjectMeta("k0", 0)).not.toBeNull();
    setObjectMeta("overflow", 1, null, 0);
    expect(getObjectMeta("k0", 0)).toBeNull();
    expect(getObjectMeta("overflow", 0)).not.toBeNull();
  });

  it("refreshes insertion order on re-set so a hot key is not the eviction victim", () => {
    // Fill to the cap, then touch the oldest key so it becomes newest.
    for (let i = 0; i < MEDIA_META_MAX_ENTRIES; i++) setObjectMeta(`k${i}`, i, null, 0);
    setObjectMeta("k0", 999, null, 0);
    setObjectMeta("overflow", 1, null, 0);
    // k1 is now the oldest, not k0.
    expect(getObjectMeta("k0", 0)!.size).toBe(999);
    expect(getObjectMeta("k1", 0)).toBeNull();
  });
});

describe("range metadata economy", () => {
  it("never sends a cold HEAD once the media budget is spent", async () => {
    let reads = 0;
    const head = async () => { reads++; return null; };
    const lookup = await rangeMetadata({ bucket: { head }, key: "file", cohort: "default", at: 0, allowMiss: () => false });
    expect(lookup).toEqual({ kind: "throttled" });
    expect(reads).toBe(0);
  });

  it("debits one cold read and keeps warm metadata separate by cohort", async () => {
    clearObjectMetaCache();
    let reads = 0, charges = 0;
    const base = {
      key: "shared-path", at: 0,
      bucket: { head: async () => ({ size: ++reads, etag: "v1" }) as R2Object },
      allowMiss: () => { charges++; return true; },
    };
    expect(await rangeMetadata({ ...base, cohort: "first" })).toMatchObject({ kind: "ready", charged: true, meta: { size: 1, etag: '"v1"' } });
    expect(await rangeMetadata({ ...base, cohort: "first" })).toMatchObject({ kind: "ready", charged: false, meta: { size: 1 } });
    expect(await rangeMetadata({ ...base, cohort: "second" })).toMatchObject({ kind: "ready", charged: true, meta: { size: 2 } });
    expect([reads, charges]).toEqual([2, 2]);
  });
});
