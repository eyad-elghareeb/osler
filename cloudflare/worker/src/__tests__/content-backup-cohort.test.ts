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
  CONTENT_BACKUP_STALE_AFTER_MS,
  backupChunk,
  contentBackupPlan,
  contentBackupWarnings,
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

  it("still verifies and restores a run whose objects sit at the bucket root", async () => {
    // A run taken before runs were separated recorded no objectsPrefix
    // and copied to the backup bucket root. Those runs are the only copy
    // an instance that backed up before the change has, so the old layout
    // keeps reading exactly where it was written.
    const { backup } = await takenBackup("default");
    const manifestKey = "content-backup/run-1/manifest.json";
    const raw = JSON.parse(await (await backup.get(manifestKey))!.text());
    // Move the copy back to the root layout and drop the prefix record.
    for (const entry of raw.entries) {
      const object = await backup.get(`content-backup-objects/run-1/${entry.key}`);
      await backup.put(entry.key, await object!.text(), { customMetadata: object!.customMetadata });
      await backup.delete(`content-backup-objects/run-1/${entry.key}`);
    }
    delete raw.objectsPrefix;
    await backup.put(manifestKey, JSON.stringify(raw));

    const verified = await verifyContentBackup(envFor("default", bucket(), backup), "run-1");
    expect(verified.ok === true && verified.missing).toEqual([]);
    expect(verified.ok === true && verified.mismatched).toEqual([]);

    const target = bucket();
    const restored = await restoreContentBackup(envFor("default", target, backup), { runId: "run-1" });
    expect(restored.ok).toBe(true);
    expect([...target.store.keys()]).toContain("content-files/qbank/cardio.json");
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
  function scopedEnv(raw: ReturnType<typeof bucket>, backup: ReturnType<typeof bucket>, cohort = "default") {
    return {
      CONTENT: scopedBucket(raw as any, `tenants/${cohort}/`),
      CONTENT_BACKUP: backup,
      COHORT: cohort,
    } as any;
  }

  async function runRestore(env: any, runId: string) {
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const restored = await restoreContentBackup(env, { runId, cursor, limit: 2 });
      if (!restored.ok) throw new Error(`restore refused: ${restored.reason}`);
      if (restored.done) return restored;
      cursor = restored.nextCursor;
    }
    throw new Error("restore never finished");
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

  it("keeps two cohorts' runs apart in one backup bucket, same relative keys and all", async () => {
    // Every cohort has a qbank manifest and a qid index at the SAME
    // unprefixed key, and two batches can hold a pack at the same path
    // with different questions. If a run's objects land in the backup
    // bucket at those unprefixed keys, the second cohort's run overwrites
    // the first's copy: the first run then fails verification against its
    // own manifest and its restore refuses the other batch's bytes as
    // corrupted. A run per cohort is the documented procedure, so the
    // runs have to survive each other in the one backup bucket.
    const raw = bucket({
      "_osler.config.json": JSON.stringify({ site: { name: "Trial Instance" } }),
      "tenants/default/content-files/qbank/cardiology/questions.json": '{"questions":[{"qid":"1042"}]}',
      "tenants/default/content-files/qbank/qid-index.json": '{"entries":{"1042":["cardiology"]}}',
      "tenants/default/content-files/qbank/manifest.json": '{"packs":["cardiology"]}',
      "tenants/2027/content-files/qbank/cardiology/questions.json": '{"questions":[{"qid":"2042"}]}',
      "tenants/2027/content-files/qbank/qid-index.json": '{"entries":{"2042":["cardiology"]}}',
      "tenants/2027/content-files/qbank/manifest.json": '{"packs":["cardiology-2027"]}',
    });
    const backup = bucket();
    await runBackup(scopedEnv(raw, backup, "default"), "run-default");
    await runBackup(scopedEnv(raw, backup, "2027"), "run-2027");

    // Both runs verify AFTER both were taken, not just the newer one.
    for (const [cohort, runId] of [["default", "run-default"], ["2027", "run-2027"]] as const) {
      const verified = await verifyContentBackup(scopedEnv(raw, backup, cohort), runId);
      expect(verified.ok, runId).toBe(true);
      expect(verified.ok === true && verified.missing, runId).toEqual([]);
      expect(verified.ok === true && verified.mismatched, runId).toEqual([]);
    }

    // And each restores its own batch's bytes into an empty bucket.
    const target = bucket();
    await runRestore(scopedEnv(target, backup, "default"), "run-default");
    expect(await (await target.get("tenants/default/content-files/qbank/cardiology/questions.json"))!.text())
      .toContain("1042");
    expect(target.store.has("tenants/2027/content-files/qbank/cardiology/questions.json")).toBe(false);
    await runRestore(scopedEnv(target, backup, "2027"), "run-2027");
    expect(await (await target.get("tenants/2027/content-files/qbank/cardiology/questions.json"))!.text())
      .toContain("2042");
    expect(await (await target.get("tenants/default/content-files/qbank/qid-index.json"))!.text())
      .toContain("1042");
    expect(await (await target.get("_osler.config.json"))!.text()).toContain("Trial Instance");
  });

  it("keeps an earlier run restorable after a later run of the same cohort", async () => {
    // The same collision within one cohort: a newer run overwriting the
    // objects at their content keys leaves the older manifest pointing at
    // bytes it never recorded, so the older run — the one an operator
    // reaches for when the newer content is the problem — cannot restore.
    const raw = bucket({
      "tenants/default/content-files/qbank/cardiology/questions.json": '{"questions":[{"qid":"1042"}]}',
    });
    const backup = bucket();
    await runBackup(scopedEnv(raw, backup), "run-first");
    await raw.put("tenants/default/content-files/qbank/cardiology/questions.json", '{"questions":[{"qid":"9999"}]}');
    await runBackup(scopedEnv(raw, backup), "run-second");

    const verified = await verifyContentBackup(scopedEnv(raw, backup), "run-first");
    expect(verified.ok === true && verified.mismatched).toEqual([]);

    const target = bucket();
    await runRestore(scopedEnv(target, backup), "run-first");
    expect(await (await target.get("tenants/default/content-files/qbank/cardiology/questions.json"))!.text())
      .toContain("1042");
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

/**
 * The listing's blind spots, named: a cohort nobody ran, and a run that
 * names a cohort nobody knows. Both used to look like coverage — the
 * first by absence, the second by listing as complete with only the
 * instance config in it.
 */
describe("content backup coverage warnings", () => {
  const NOW = 1_800_000_000_000;
  const run = (cohort: string, complete = true, objects = 5, finishedAt = NOW - 60_000) => ({
    runId: `run-${cohort}`,
    cohort,
    startedAt: finishedAt - 1000,
    finishedAt: complete ? finishedAt : null,
    complete,
    objects,
    bytes: 10,
  });

  it("warns for every known cohort with no complete run", () => {
    const warnings = contentBackupWarnings({
      knownCohorts: ["default", "2027", "shared"],
      sharedHasContent: true,
      runs: [run("default")],
      now: NOW,
    });
    expect(warnings.map((w) => [w.code, w.cohort])).toEqual([
      ["cohort_without_complete_run", "2027"],
      ["cohort_without_complete_run", "shared"],
    ]);
  });

  it("does not warn for an empty shared tree, and does once it holds content", () => {
    const empty = contentBackupWarnings({
      knownCohorts: ["default", "shared"],
      sharedHasContent: false,
      runs: [run("default")],
      now: NOW,
    });
    expect(empty).toEqual([]);
    const holding = contentBackupWarnings({
      knownCohorts: ["default", "shared"],
      sharedHasContent: true,
      runs: [run("default")],
      now: NOW,
    });
    expect(holding.map((w) => w.cohort)).toEqual(["shared"]);
    expect(holding[0].message).toContain("/c/shared/");
  });

  it("an incomplete run is not coverage", () => {
    const warnings = contentBackupWarnings({
      knownCohorts: ["default", "2027"],
      runs: [run("default"), run("2027", false)],
      now: NOW,
    });
    expect(warnings.map((w) => w.cohort)).toEqual(["2027"]);
  });

  it("names a run for an unknown cohort as the typo it probably is", () => {
    const warnings = contentBackupWarnings({
      knownCohorts: ["default", "2027"],
      runs: [run("default"), run("2027"), run("2029", true, 1)],
      now: NOW,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0].code).toBe("unknown_cohort_run");
    expect(warnings[0].cohort).toBe("2029");
    expect(warnings[0].runId).toBe("run-2029");
    expect(warnings[0].message).toContain("mistyped");
    expect(warnings[0].message).toContain("1 object");
  });

  it("a typo run does not cover the cohort it missed", () => {
    const warnings = contentBackupWarnings({
      knownCohorts: ["default", "2027"],
      runs: [run("default"), run("2029", true, 1)],
      now: NOW,
    });
    expect(warnings.map((w) => [w.code, w.cohort])).toEqual([
      ["cohort_without_complete_run", "2027"],
      ["unknown_cohort_run", "2029"],
    ]);
  });

  it("warns cohort_backup_stale when the newest complete run is past the weekly cadence", () => {
    const staleAt = NOW - CONTENT_BACKUP_STALE_AFTER_MS - 24 * 60 * 60 * 1000;
    const warnings = contentBackupWarnings({
      knownCohorts: ["default", "2027"],
      runs: [run("default"), run("2027", true, 5, staleAt)],
      now: NOW,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0].code).toBe("cohort_backup_stale");
    expect(warnings[0].cohort).toBe("2027");
    expect(warnings[0].runId).toBe("run-2027");
    expect(warnings[0].finishedAt).toBe(staleAt);
    expect(warnings[0].ageDays).toBe(8);
    expect(warnings[0].message).toContain("8 day(s) old");
  });

  it("a run exactly at the freshness boundary is not stale, and a fresh run clears an old one", () => {
    const boundary = contentBackupWarnings({
      knownCohorts: ["2027"],
      runs: [run("2027", true, 5, NOW - CONTENT_BACKUP_STALE_AFTER_MS)],
      now: NOW,
    });
    expect(boundary).toEqual([]);
    const renewed = contentBackupWarnings({
      knownCohorts: ["2027"],
      runs: [
        { ...run("2027", true, 5, NOW - 30 * 24 * 60 * 60 * 1000), runId: "run-old" },
        run("2027"),
      ],
      now: NOW,
    });
    expect(renewed).toEqual([]);
  });

  it("a fresh incomplete run does not clear staleness", () => {
    const warnings = contentBackupWarnings({
      knownCohorts: ["2027"],
      runs: [
        run("2027", true, 5, NOW - 9 * 24 * 60 * 60 * 1000),
        { ...run("2027", false), runId: "run-partial" },
      ],
      now: NOW,
    });
    expect(warnings.map((w) => w.code)).toEqual(["cohort_backup_stale"]);
  });

  it("the shared tree warns stale only when it holds content", () => {
    const old = run("shared", true, 5, NOW - 10 * 24 * 60 * 60 * 1000);
    expect(contentBackupWarnings({
      knownCohorts: ["default", "shared"], sharedHasContent: false,
      runs: [run("default"), old], now: NOW,
    })).toEqual([]);
    const holding = contentBackupWarnings({
      knownCohorts: ["default", "shared"], sharedHasContent: true,
      runs: [run("default"), old], now: NOW,
    });
    expect(holding.map((w) => [w.code, w.cohort])).toEqual([["cohort_backup_stale", "shared"]]);
    expect(holding[0].message).toContain("/c/shared/");
  });

  it("the all-cohorts plan lists missing and stale cohorts, never fresh or unknown ones", () => {
    const staleAt = NOW - 8 * 24 * 60 * 60 * 1000;
    const plan = contentBackupPlan({
      knownCohorts: ["default", "2027", "2028", "shared"],
      sharedHasContent: true,
      runs: [run("default"), run("2027", true, 5, staleAt), run("2029", true, 1)],
      now: NOW,
    });
    expect(plan).toEqual([
      {
        cohort: "2027", reason: "stale",
        path: "/c/2027/v1/admin/instance/content-backup",
        lastCompleteAt: staleAt, ageDays: 8,
      },
      {
        cohort: "2028", reason: "missing",
        path: "/c/2028/v1/admin/instance/content-backup",
        lastCompleteAt: null,
      },
      {
        cohort: "shared", reason: "missing",
        path: "/c/shared/v1/admin/instance/content-backup",
        lastCompleteAt: null,
      },
    ]);
  });

  it("the plan is empty when every cohort is fresh and the shared tree is empty", () => {
    expect(contentBackupPlan({
      knownCohorts: ["default", "2027", "shared"],
      sharedHasContent: false,
      runs: [run("default"), run("2027")],
      now: NOW,
    })).toEqual([]);
  });
});
