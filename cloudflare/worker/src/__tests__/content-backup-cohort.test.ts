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
    async list(options: { prefix?: string } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(options.prefix ?? "")).sort();
      return { objects: keys.map((key) => ({ key })), truncated: false, delimitedPrefixes: [] };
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
