// The backup path told an operator things that were not true. Each case here is
// driven against the real R2 binding, not reasoned about:
//
//   * "verified" compared two numbers that the same backup run had written, so
//     a corrupted body verified green;
//   * a restore that wrote nothing still answered ok;
//   * two chunks of one run could both record their page, and the last writer
//     won — the loser's objects stayed in the bucket with no entry in the
//     manifest, so nothing would ever verify them;
//   * an interrupted restore left no trace of being interrupted.

import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import {
  abandonContentRestore,
  backupChunk,
  readManifest,
  restoreContentBackup,
  sha256Hex,
  startContentBackup,
  verifyContentBackup,
} from "../content-backup";

const content = () => (testEnv as any).CONTENT as R2Bucket;
const backup = () => (testEnv as any).CONTENT_BACKUP as R2Bucket;
const env = () => ({ CONTENT: content(), CONTENT_BACKUP: backup() });

beforeEach(async () => {
  for (const bucket of [content(), backup()]) {
    const listed = await bucket.list({ limit: 1000 });
    for (const object of listed.objects ?? []) await bucket.delete(object.key);
  }
});

async function drain(runId: string, limit = 2): Promise<void> {
  let cursor: string | null = null;
  for (let guard = 0; guard < 20; guard += 1) {
    const chunk = await backupChunk(env(), { runId, cursor, limit, now: 1_000 });
    if (!chunk.ok) throw new Error(chunk.message);
    if (chunk.done) return;
    cursor = chunk.nextCursor;
  }
  throw new Error("backup did not finish");
}

describe("verify reads the bytes back", () => {
  it("catches a corrupted body whose size and recorded hash still match", async () => {
    await content().put("qbank/a.json", "alpha");
    await startContentBackup(env(), { runId: "run-c", now: 1_000 });
    await drain("run-c");

    // Rewrite the COPY with different bytes of the same length, leaving the
    // recorded sha256 metadata in place. This is what a partial write or bit
    // rot looks like: size unchanged, metadata unchanged, content wrong.
    const original = await backup().get("content-backup-objects/run-c/qbank/a.json");
    const originalMeta = original!.customMetadata ?? {};
    await backup().put("content-backup-objects/run-c/qbank/a.json", "ALPHA", { customMetadata: originalMeta });

    const verified = await verifyContentBackup(env(), "run-c");
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.mismatched).toContain("qbank/a.json");
  });

  it("says how many objects it hashed and how many it only size-checked", async () => {
    for (let i = 0; i < 12; i += 1) await content().put(`pack/${i}.json`, `body-${i}`);
    await startContentBackup(env(), { runId: "run-h", now: 1_000 });
    await drain("run-h", 12);

    const verified = await verifyContentBackup(env(), "run-h");
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.checked).toBe(12);
    expect(verified.hashed).toBeGreaterThan(0);
    expect(verified.hashed).toBeLessThan(12);
    expect(verified.hashed + verified.sizeChecked).toBe(verified.checked);
  });
});

describe("a restore that wrote nothing does not report success", () => {
  it("refuses with the detail instead of ok", async () => {
    await content().put("qbank/a.json", "alpha");
    await startContentBackup(env(), { runId: "run-r", now: 1_000 });
    await drain("run-r");

    // Corrupt every backed-up object so the hash check refuses each one.
    await backup().put("content-backup-objects/run-r/qbank/a.json", "tampered", { customMetadata: { sha256: "0".repeat(64) } });
    const restored = await restoreContentBackup(env(), { runId: "run-r" });

    expect(restored.ok).toBe(false);
    if (restored.ok) return;
    expect(restored.reason).toBe("nothing_restored");
    expect(restored.restored).toBe(0);
    expect(restored.corrupted).toContain("qbank/a.json");
    // The live object is untouched: a failed restore must not overwrite.
    expect(await (await content().get("qbank/a.json"))!.text()).toBe("alpha");
  });

  it("still succeeds when there was nothing to restore", async () => {
    await startContentBackup(env(), { runId: "run-empty", now: 1_000 });
    const chunk = await backupChunk(env(), { runId: "run-empty", limit: 5, now: 1_000 });
    expect(chunk.ok).toBe(true);
    const restored = await restoreContentBackup(env(), { runId: "run-empty" });
    expect(restored.ok).toBe(true);
  });
});

describe("an interrupted restore is visible and blocks a silent restart", () => {
  it("writes a marker mid-run, refuses a fresh start, and clears it when done", async () => {
    for (let i = 0; i < 3; i += 1) await content().put(`pack/${i}.json`, `body-${i}`);
    await startContentBackup(env(), { runId: "run-m", now: 1_000 });
    await drain("run-m", 3);

    // First page only: the restore is now unfinished.
    const first = await restoreContentBackup(env(), { runId: "run-m", limit: 1 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.done).toBe(false);
    expect(await backup().get("content-backup/restore-in-progress/default.json")).not.toBeNull();

    // Starting over while it is unfinished is refused.
    const restart = await restoreContentBackup(env(), { runId: "run-m", limit: 1 });
    expect(restart.ok).toBe(false);
    if (restart.ok) return;
    expect(restart.reason).toBe("restore_unfinished");
    expect(restart.cursor).toBe("1");
    expect(restart.unfinishedRunId).toBe("run-m");

    // Finishing from the cursor clears the marker.
    let cursor = first.nextCursor;
    for (let guard = 0; guard < 10 && cursor; guard += 1) {
      const page = await restoreContentBackup(env(), { runId: "run-m", limit: 1, cursor });
      if (!page.ok) throw new Error(page.message);
      cursor = page.done ? null : page.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(await backup().get("content-backup/restore-in-progress/default.json")).toBeNull();
  });

  it("can be abandoned on purpose, so the marker is never a dead end", async () => {
    await content().put("qbank/a.json", "alpha");
    await content().put("qbank/b.json", "beta");
    await startContentBackup(env(), { runId: "run-ab", now: 1_000 });
    await drain("run-ab", 2);
    const first = await restoreContentBackup(env(), { runId: "run-ab", limit: 1 });
    expect(first.ok).toBe(true);
    expect(await backup().get("content-backup/restore-in-progress/default.json")).not.toBeNull();

    const abandoned = await abandonContentRestore(env());
    expect(abandoned.ok).toBe(true);
    if (!abandoned.ok) return;
    expect(abandoned.abandoned?.runId).toBe("run-ab");
    expect(await backup().get("content-backup/restore-in-progress/default.json")).toBeNull();

    const again = await restoreContentBackup(env(), { runId: "run-ab" });
    expect(again.ok).toBe(true);
  });

  it("a dry run neither writes the marker nor is blocked by one", async () => {
    await content().put("qbank/a.json", "alpha");
    await startContentBackup(env(), { runId: "run-d", now: 1_000 });
    await drain("run-d");
    await backup().put("content-backup/restore-in-progress/default.json", JSON.stringify({ runId: "old" }));
    const dry = await restoreContentBackup(env(), { runId: "run-d", dryRun: true });
    expect(dry.ok).toBe(true);
  });
});

describe("two chunks of one run cannot both record their page", () => {
  it("refuses the second write instead of letting the last writer win", async () => {
    await content().put("qbank/a.json", "alpha");
    await content().put("qbank/b.json", "beta");
    await content().put("qbank/c.json", "gamma");
    await content().put("qbank/d.json", "delta");
    await startContentBackup(env(), { runId: "run-x", now: 1_000 });

    // Two callers read the same manifest (same ETag) and both copy their page.
    const [one, two] = await Promise.all([
      backupChunk(env(), { runId: "run-x", cursor: null, limit: 2, now: 1_000 }),
      backupChunk(env(), { runId: "run-x", cursor: null, limit: 2, now: 1_000 }),
    ]);
    const refused = [one, two].filter((result) => !result.ok);
    expect(refused).toHaveLength(1);
    expect(refused[0].ok === false && refused[0].reason).toBe("manifest_conflict");

    // The page that did land is recorded; nothing was silently overwritten.
    const manifest = await readManifest(backup(), "run-x");
    expect(manifest!.entries.length).toBe(2);
  });
});
