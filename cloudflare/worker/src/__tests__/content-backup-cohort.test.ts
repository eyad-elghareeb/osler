/**
 * A content backup belongs to the cohort it was taken on.
 *
 * The content bucket is prefixed per cohort (`tenants/<cohort>/…`) and the
 * prefix is stripped on the way in, so a manifest is a list of unprefixed keys
 * — the same keys that mean a different pack on every host. Before the guard,
 * restoring a 2027 backup on the default host wrote 2027's tree over the
 * default cohort's, silently, and the response said it had restored N objects.
 *
 * These cases drive the real module against stub buckets.
 */
import { describe, expect, it } from "vitest";
import {
  backupChunk,
  listContentBackups,
  restoreContentBackup,
  startContentBackup,
  verifyContentBackup,
  type ContentBackupManifest,
} from "../content-backup";
import { scopedBucket } from "../tenant";

const enc = new TextEncoder();

interface StubObject {
  bytes: Uint8Array;
  contentType?: string;
  customMetadata?: Record<string, string>;
}

function bucket(initial: Record<string, string> = {}) {
  const store = new Map<string, StubObject>();
  for (const [key, value] of Object.entries(initial)) store.set(key, { bytes: enc.encode(value), contentType: "application/json" });
  return {
    store,
    async get(key: string) {
      const found = store.get(key);
      if (!found) return null;
      return {
        key,
        body: new Response(found.bytes).body,
        httpMetadata: { contentType: found.contentType },
        customMetadata: found.customMetadata ?? {},
        arrayBuffer: async () => found.bytes.buffer.slice(found.bytes.byteOffset, found.bytes.byteOffset + found.bytes.byteLength),
        text: async () => new TextDecoder().decode(found.bytes),
        size: found.bytes.byteLength,
      };
    },
    async head(key: string) {
      const found = store.get(key);
      if (!found) return null;
      return { key, size: found.bytes.byteLength, customMetadata: found.customMetadata ?? {}, etag: "e" };
    },
    async put(key: string, value: any, options: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> } = {}) {
      const bytes =
        value instanceof Uint8Array
          ? value
          : typeof value === "string"
            ? enc.encode(value)
            : new Uint8Array(await new Response(value).arrayBuffer());
      store.set(key, { bytes, contentType: options.httpMetadata?.contentType, customMetadata: options.customMetadata });
      return { key };
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(options: { prefix?: string; limit?: number; cursor?: string } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(options.prefix ?? "")).sort();
      const start = options.cursor ? Number.parseInt(options.cursor, 10) || 0 : 0;
      const end = Math.min(start + (options.limit ?? keys.length), keys.length);
      return {
        objects: keys.slice(start, end).map((key) => ({ key })),
        truncated: end < keys.length,
        cursor: end < keys.length ? String(end) : undefined,
        delimitedPrefixes: [],
      };
    },
  };
}

function envFor(cohort: string, content = bucket(), backup = bucket()) {
  return { CONTENT: content, CONTENT_BACKUP: backup, COHORT: cohort } as any;
}

/** Run a backup to completion and hand back the environment it ran in. */
async function takenBackup(cohort: string) {
  const content = bucket({ "content-files/qbank/cardio.json": '{"questions":[]}', "_osler.config.json": "{}" });
  const backup = bucket();
  const env = envFor(cohort, content, backup);
  const started = await startContentBackup(env, { runId: "run-1", now: 1 });
  if (!started.ok) throw new Error("backup did not start");
  let cursor: string | null = null;
  for (let i = 0; i < 5; i++) {
    const chunk = await backupChunk(env, { runId: "run-1", cursor, now: 2 });
    if (!chunk.ok) throw new Error(`chunk refused: ${chunk.reason}`);
    if (chunk.done) break;
    cursor = chunk.nextCursor;
  }
  return { env, content, backup };
}

describe("a content backup and the cohort it belongs to", () => {
  it("records the cohort it was taken on", async () => {
    const { backup } = await takenBackup("2027");
    const manifest = JSON.parse(await (await backup.get("content-backup/run-1/manifest.json"))!.text()) as ContentBackupManifest;
    expect(manifest.cohort).toBe("2027");
  });

  it("refuses to restore onto a different cohort", async () => {
    const { backup } = await takenBackup("2027");
    const elsewhere = envFor("default", bucket(), backup);
    const result = await restoreContentBackup(elsewhere, { runId: "run-1" });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe("cohort_mismatch");
  });

  it("refuses a dry run and a verify on the wrong cohort too", async () => {
    const { backup } = await takenBackup("2027");
    const elsewhere = envFor("default", bucket(), backup);
    const dry = await restoreContentBackup(elsewhere, { runId: "run-1", dryRun: true });
    expect(dry.ok).toBe(false);
    const verified = await verifyContentBackup(elsewhere, "run-1");
    expect(verified.ok).toBe(false);
    const chunk = await backupChunk(elsewhere, { runId: "run-1", now: 3 });
    expect(chunk.ok).toBe(false);
  });

  it("restores on the cohort it was taken on", async () => {
    const { backup } = await takenBackup("2027");
    const target = bucket();
    const same = envFor("2027", target, backup);
    const result = await restoreContentBackup(same, { runId: "run-1" });
    expect(result.ok).toBe(true);
    expect(result.ok === true && result.restored).toBeGreaterThan(0);
    expect([...target.store.keys()]).toContain("content-files/qbank/cardio.json");
  });

  it("treats a manifest written before the field as the default cohort", async () => {
    // A backup taken before this guard existed has no cohort. It can only have
    // come from the default cohort, so it still restores there — and is refused
    // anywhere else, which is the case that used to overwrite a batch.
    const { backup } = await takenBackup("default");
    const manifestKey = "content-backup/run-1/manifest.json";
    const raw = JSON.parse(await (await backup.get(manifestKey))!.text());
    delete raw.cohort;
    await backup.put(manifestKey, JSON.stringify(raw));

    const onDefault = await restoreContentBackup(envFor("default", bucket(), backup), { runId: "run-1" });
    expect(onDefault.ok).toBe(true);

    const onCohort = await restoreContentBackup(envFor("2027", bucket(), backup), { runId: "run-1" });
    expect(onCohort.ok).toBe(false);
    expect(onCohort.ok === false && onCohort.reason).toBe("cohort_mismatch");
  });

  it("names the cohort in the run listing so a restore is a decision", async () => {
    const { backup } = await takenBackup("2027");
    const listed = await listContentBackups(envFor("2027", bucket(), backup));
    expect(listed.ok).toBe(true);
    expect(listed.ok === true && listed.runs[0].cohort).toBe("2027");
  });
});

/**
 * The bucket the admin route actually hands this module is cohort-scoped
 * (`withScope` in request-scope.ts): listings walk `tenants/<cohort>/` and
 * come back unprefixed, and the one instance document,
 * `_osler.config.json`, lives at the bucket root outside that prefix. A
 * backup that only walks the listing therefore copies every pack and the
 * qid index but never the instance config — and a restore of it brings
 * back content for an instance whose name, engines and cohort map have
 * silently reverted to defaults. These cases drive the module through
 * the real `scopedBucket`, which the cases above never did.
 */
describe("a content backup through the cohort-scoped bucket", () => {
  function scopedEnv(raw: ReturnType<typeof bucket>, backup: ReturnType<typeof bucket>) {
    return {
      CONTENT: scopedBucket(raw as any, "tenants/default/"),
      CONTENT_BACKUP: backup,
      COHORT: "default",
    } as any;
  }

  async function runBackup(env: any, runId = "run-scoped") {
    const started = await startContentBackup(env, { runId, now: 1 });
    if (!started.ok) throw new Error("backup did not start");
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      // A page size of two, so the run is several chunks and the config
      // has to be recorded exactly once across them.
      const chunk = await backupChunk(env, { runId, cursor, limit: 2, now: 2 });
      if (!chunk.ok) throw new Error(`chunk refused: ${chunk.reason}`);
      if (chunk.done) return chunk.manifest;
      cursor = chunk.nextCursor;
    }
    throw new Error("backup never finished");
  }

  it("copies the instance config beside the packs and the qid index, and nothing of another cohort", async () => {
    const raw = bucket({
      "_osler.config.json": JSON.stringify({ site: { name: "Trial Instance" } }),
      "tenants/default/content-files/qbank/cardiology/questions.json": '{"questions":[{"qid":"1042"}]}',
      "tenants/default/content-files/qbank/qid-index.json": '{"version":1,"entries":{"1042":["cardiology","q1"]}}',
      "tenants/default/content-files/qbank/manifest.json": '{"packs":["cardiology"]}',
      "tenants/2027/content-files/qbank/other/questions.json": '{"questions":[]}',
    });
    const backup = bucket();
    const manifest = await runBackup(scopedEnv(raw, backup));

    const keys = manifest.entries.map((entry) => entry.key);
    expect(keys).toContain("_osler.config.json");
    expect(keys.filter((key) => key === "_osler.config.json")).toHaveLength(1);
    expect(keys).toContain("content-files/qbank/cardiology/questions.json");
    expect(keys).toContain("content-files/qbank/qid-index.json");
    expect(keys.some((key) => key.includes("2027") || key.includes("other"))).toBe(false);
    expect(manifest.objects).toBe(manifest.entries.length);

    const verified = await verifyContentBackup(scopedEnv(raw, backup), "run-scoped");
    expect(verified.ok).toBe(true);
    expect(verified.ok === true && verified.missing).toEqual([]);
    expect(verified.ok === true && verified.mismatched).toEqual([]);
    expect(verified.ok === true && verified.checked).toBe(manifest.entries.length);
  });

  it("restores the config to the bucket root, not under the cohort prefix", async () => {
    const raw = bucket({
      "_osler.config.json": JSON.stringify({ site: { name: "Trial Instance" } }),
      "tenants/default/content-files/qbank/cardiology/questions.json": '{"questions":[{"qid":"1042"}]}',
      "tenants/default/content-files/qbank/qid-index.json": '{"version":1,"entries":{"1042":["cardiology","q1"]}}',
    });
    const backup = bucket();
    await runBackup(scopedEnv(raw, backup));

    const target = bucket();
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const restored = await restoreContentBackup(scopedEnv(target, backup), {
        runId: "run-scoped",
        cursor,
        limit: 2,
      });
      if (!restored.ok) throw new Error(`restore refused: ${restored.reason}`);
      if (restored.done) break;
      cursor = restored.nextCursor;
    }

    expect([...target.store.keys()].sort()).toEqual([
      "_osler.config.json",
      "tenants/default/content-files/qbank/cardiology/questions.json",
      "tenants/default/content-files/qbank/qid-index.json",
    ]);
    const config = await (await target.get("_osler.config.json"))!.text();
    expect(config).toContain("Trial Instance");
  });

  it("still completes when the instance has never written a config", async () => {
    const raw = bucket({
      "tenants/default/content-files/qbank/cardiology/questions.json": '{"questions":[]}',
    });
    const backup = bucket();
    const manifest = await runBackup(scopedEnv(raw, backup));
    expect(manifest.complete).toBe(true);
    expect(manifest.entries.map((entry) => entry.key)).toEqual([
      "content-files/qbank/cardiology/questions.json",
    ]);
  });
});
