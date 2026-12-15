import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import {
  backupChunk,
  readManifest,
  refusalMessage,
  sha256Hex,
  startContentBackup,
  verifyContentBackup,
} from "../content-backup";

// The content bucket has no Time Travel and no export. This is its second copy,
// and the point of the tests is that the copy is checked rather than trusted:
// every object carries the sha256 it was copied with, and verification reads it
// back.

const content = () => (testEnv as any).CONTENT as R2Bucket;
const backup = () => (testEnv as any).CONTENT_BACKUP as R2Bucket;
const env = () => ({ CONTENT: content(), CONTENT_BACKUP: backup() });

beforeEach(async () => {
  for (const bucket of [content(), backup()]) {
    const listed = await bucket.list({ limit: 1000 });
    for (const object of listed.objects ?? []) await bucket.delete(object.key);
  }
});

async function drain(runId: string): Promise<{ objects: number; bytes: number }> {
  let cursor: string | null = null;
  let objects = 0;
  let bytes = 0;
  for (let guard = 0; guard < 20; guard += 1) {
    const chunk = await backupChunk(env(), { runId, cursor, limit: 2, now: 1_000 });
    if (!chunk.ok) throw new Error(chunk.message);
    objects = chunk.manifest.objects;
    bytes = chunk.manifest.bytes;
    if (chunk.done) return { objects, bytes };
    cursor = chunk.nextCursor;
  }
  throw new Error("backup did not finish");
}

describe("content backup", () => {
  it("copies every object, with the sha it was copied with, and a complete manifest", async () => {
    await content().put("qbank/a.json", "alpha");
    await content().put("library/b.md", "beta");
    await content().put("pdf/c.pdf", "gamma");

    const started = await startContentBackup(env(), { runId: "run-1", now: 1_000 });
    expect(started.ok).toBe(true);
    const drained = await drain("run-1");
    expect(drained.objects).toBe(3);
    expect(drained.bytes).toBe("alpha".length + "beta".length + "gamma".length);

    const copied = await backup().get("qbank/a.json");
    expect(await copied!.text()).toBe("alpha");
    const expected = await sha256Hex(new TextEncoder().encode("alpha").buffer as ArrayBuffer);
    expect(copied!.customMetadata?.sha256).toBe(expected);

    const manifest = await readManifest(backup(), "run-1");
    expect(manifest?.complete).toBe(true);
    expect(manifest?.entries.map((entry) => entry.key).sort()).toEqual(["library/b.md", "pdf/c.pdf", "qbank/a.json"]);
    expect(manifest?.finishedAt).toBe(1_000);
  });

  it("verifies a good copy", async () => {
    await content().put("qbank/a.json", "alpha");
    await startContentBackup(env(), { runId: "run-2", now: 1_000 });
    await drain("run-2");

    const verified = await verifyContentBackup(env(), "run-2");
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified).toMatchObject({ checked: 1, missing: [], mismatched: [], complete: true });
  });

  it("reports a missing object and a mismatched one rather than a green result", async () => {
    await content().put("qbank/a.json", "alpha");
    await content().put("qbank/b.json", "beta");
    await startContentBackup(env(), { runId: "run-3", now: 1_000 });
    await drain("run-3");

    await backup().delete("qbank/a.json");
    await backup().put("qbank/b.json", "beta but longer");

    const verified = await verifyContentBackup(env(), "run-3");
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.missing).toEqual(["qbank/a.json"]);
    expect(verified.mismatched).toEqual(["qbank/b.json"]);
  });

  it("refuses with a reason a person can act on when there is no backup bucket", async () => {
    const started = await startContentBackup({ CONTENT: content() }, { runId: "run-4", now: 1_000 });
    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.reason).toBe("no_backup_bucket");
    expect(started.message).toMatch(/CONTENT_BACKUP/);
    expect(refusalMessage("missing_manifest")).toMatch(/manifest/);
  });

  it("continues from a cursor instead of starting over", async () => {
    for (let i = 0; i < 5; i += 1) await content().put(`pack/${i}.json`, `body-${i}`);
    await startContentBackup(env(), { runId: "run-5", now: 1_000 });

    const first = await backupChunk(env(), { runId: "run-5", limit: 2, now: 1_000 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.processed).toBe(2);
    expect(first.done).toBe(false);

    const second = await backupChunk(env(), { runId: "run-5", cursor: first.nextCursor, limit: 2, now: 1_000 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    // The second chunk adds to the first, it does not replace it.
    expect(second.manifest.objects).toBe(4);
  });
});
