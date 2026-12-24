import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import {
  backupChunk,
  listContentBackups,
  readManifest,
  refusalMessage,
  restoreContentBackup,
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

    const copied = await backup().get("content-backup-objects/run-1/qbank/a.json");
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

    await backup().delete("content-backup-objects/run-3/qbank/a.json");
    await backup().put("content-backup-objects/run-3/qbank/b.json", "beta but longer");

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

describe("content restore, as a drill rather than a paragraph", () => {
  /** The whole point: lose the bucket, put it back, compare what came back. */
  it("restores every object byte for byte after the content bucket is emptied", async () => {
    const originals = new Map([
      ["qbank/pack-1.json", "{\"questions\":[1,2,3]}"],
      ["library/article.md", "# A heading and some prose"],
      ["pdf/exam.pdf", "pretend this is a pdf"],
    ]);
    for (const [key, body] of originals) await content().put(key, body);

    await startContentBackup(env(), { runId: "drill-1", now: 1_000 });
    await drain("drill-1");

    // The loss.
    for (const key of originals.keys()) await content().delete(key);
    expect((await content().list({ limit: 100 })).objects).toHaveLength(0);

    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const step = await restoreContentBackup(env(), { runId: "drill-1", cursor, limit: 2 });
      expect(step.ok).toBe(true);
      if (!step.ok) return;
      if (step.done) break;
      cursor = step.nextCursor;
    }

    for (const [key, body] of originals) {
      const restored = await content().get(key);
      expect(restored, key).not.toBeNull();
      expect(await restored!.text()).toBe(body);
    }
    // And the restored copy verifies against the manifest it came from.
    const verified = await verifyContentBackup(env(), "drill-1");
    expect(verified.ok && verified.missing).toEqual([]);
  });

  it("a dry run says what it would write and writes nothing", async () => {
    await content().put("qbank/a.json", "alpha");
    await startContentBackup(env(), { runId: "drill-2", now: 1_000 });
    await drain("drill-2");
    await content().delete("qbank/a.json");

    const dry = await restoreContentBackup(env(), { runId: "drill-2", dryRun: true });
    expect(dry.ok).toBe(true);
    if (!dry.ok) return;
    expect(dry.wouldRestore).toEqual(["qbank/a.json"]);
    expect(dry.restored).toBe(0);
    expect(await content().get("qbank/a.json")).toBeNull();
  });

  it("refuses to write a corrupted object over a live one", async () => {
    await content().put("qbank/a.json", "alpha");
    await startContentBackup(env(), { runId: "drill-3", now: 1_000 });
    await drain("drill-3");
    // The backup copy rots.
    await backup().put("content-backup-objects/drill-3/qbank/a.json", "alpha but not the same bytes");

    const step = await restoreContentBackup(env(), { runId: "drill-3" });
    // A page that had work to do and wrote nothing is a refusal, not a
    // success: `ok: true, restored: 0` read as "restore complete" to any
    // caller that branched on ok. The detail rides the refusal.
    expect(step.ok).toBe(false);
    if (step.ok) return;
    expect(step.reason).toBe("nothing_restored");
    expect(step.corrupted).toEqual(["qbank/a.json"]);
    expect(step.restored).toBe(0);
  });

  it("lists runs, including one that never finished", async () => {
    await content().put("qbank/a.json", "alpha");
    await startContentBackup(env(), { runId: "drill-4", now: 2_000 });
    const listed = await listContentBackups(env());
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.runs.map((run) => [run.runId, run.complete])).toEqual([["drill-4", false]]);
  });

  it("tells the admin the command to run when no backup bucket is bound", async () => {
    const started = await startContentBackup({ CONTENT: content() }, { runId: "drill-5", now: 1_000 });
    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.message).toContain("wrangler r2 bucket create");
    expect(started.message).toContain("CONTENT_BACKUP");
  });
});

describe("bounded content backup verification", () => {
  it("rejects legacy partial verification and bounds what one page reads", async () => {
    const entries = Array.from({ length: 130 }, (_, i) => ({ key: `key-${i}`, size: 1, sha256: "ok", at: 1 }));
    await backup().put("content-backup/verify-pages/manifest.json", JSON.stringify({ runId: "verify-pages", complete: true, entries }));
    // Verification now READS a sample back and hashes it (a HEAD compares two
    // numbers the backup itself wrote, which cannot detect a corrupted body).
    // The page budget still holds: at most 128 objects touched, of which the
    // sample is fetched in full.
    let heads = 0;
    let gets = 0;
    const bindings = { ...env(), CONTENT_BACKUP: {
      get: async (key: string) => {
        if (key.startsWith("content-backup/")) return backup().get(key);
        gets++;
        return { arrayBuffer: async () => new ArrayBuffer(1), size: 1 };
      },
      head: async () => { heads++; return { size: 1, customMetadata: { sha256: "ok" } }; },
    } };
    expect(await verifyContentBackup(bindings, "verify-pages")).toMatchObject({ ok: false, reason: "verification_requires_paging" });
    expect(heads).toBe(0);
    expect(await verifyContentBackup(bindings, "verify-pages", { cursor: "not-a-cursor" })).toMatchObject({ ok: false, reason: "invalid_cursor" });
    expect(heads).toBe(0);
    expect(await verifyContentBackup(bindings, "verify-pages", { cursor: null, limit: 1e6 })).toMatchObject({ ok: true, checked: 128, done: false, nextCursor: "128" });
    expect(heads + gets).toBe(128);
    expect(gets).toBeGreaterThan(0);
    expect(gets).toBeLessThan(128);
    expect(await verifyContentBackup(bindings, "verify-pages", { cursor: "128" })).toMatchObject({ ok: true, checked: 2, done: true, nextCursor: null });
    expect(heads + gets).toBe(130);
  });

  it("does not accept an equal-length object without the recorded checksum", async () => {
    await content().put("qbank/a.json", "alpha");
    await startContentBackup(env(), { runId: "missing-digest", now: 1_000 });
    await drain("missing-digest");
    await backup().put("content-backup-objects/missing-digest/qbank/a.json", "omega");
    expect(await verifyContentBackup(env(), "missing-digest")).toMatchObject({ mismatched: ["qbank/a.json"] });
  });
});
