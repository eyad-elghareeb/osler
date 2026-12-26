/**
 * Round 60: a schedule stamp that silently unscheduled, a restore
 * cursor that reported done without restoring, and a backup chunk
 * replay that duplicated the manifest.
 *
 * 1. PATCH /v1/admin/content/:id/schedule bound `Number(body.publishAt)`
 *    unchecked. Garbage ("tomorrow", true, {}) is NaN, and D1 stores
 *    NaN as NULL — so a mistyped stamp silently cleared the schedule
 *    and answered ok. Fractional/negative/Infinity stamps landed as
 *    instants no cron comparison can ever match the way the admin
 *    meant, and an unpublish at or before the publish was accepted.
 * 2. restoreContentBackup parsed its cursor with parseInt||0, unlike
 *    verifyContentBackup's strict check beside it. A cursor past the
 *    end (or a NaN limit) sliced an empty page, reported done with
 *    nothing restored, and deleted the unfinished-restore marker —
 *    the one record that a half-restored bucket mixes two copies.
 *    A garbage cursor restarted the restore from zero instead.
 * 3. backupChunk recorded every copied object by pushing a manifest
 *    entry. Replaying a chunk (the retry after a timeout where the
 *    first attempt actually landed) re-copied its page and pushed
 *    duplicate entries, inflating objects/bytes and making restore
 *    and verify walk the same keys twice.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleAdmin } from "../admin";
import {
  backupChunk,
  readManifest,
  restoreContentBackup,
  startContentBackup,
} from "../content-backup";

const suffix = crypto.randomUUID().slice(0, 8);
const log = { warn() {}, error() {}, info() {} } as any;

/* ── 1. schedule stamps ─────────────────────────────────────────── */

function scheduleHarness(stored: { publish: number | null; unpublish: number | null }) {
  const updates: { sql: string; args: unknown[] }[] = [];
  const db = {
    prepare: (sql: string) => {
      const stmt: any = {
        bind: (...args: unknown[]) => {
          if (sql.startsWith("UPDATE content_objects SET scheduled")) updates.push({ sql, args });
          return stmt;
        },
        first: async () =>
          sql.includes("FROM content_objects")
            ? {
                id: "obj-1", title: "Pack", cohort_id: "default", created_by: "admin-1",
                r2_key_base: "content/quiz/obj-1", status: "draft",
                scheduled_publish_at: stored.publish, scheduled_unpublish_at: stored.unpublish,
              }
            : null,
        all: async () => ({ results: [] }),
        run: async () => ({ success: true, meta: { changes: 1 } }),
      };
      return stmt;
    },
    batch: async (stmts: unknown[]) => stmts.map(() => ({ success: true, results: [] })),
  };
  const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;
  async function patch(body: unknown) {
    const url = new URL("https://worker.test/v1/admin/content/obj-1/schedule");
    const res = await handleAdmin(
      new Request(url.toString(), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { DB: db } as any, session, url, "https://worker.test", log, { waitUntil() {} } as any,
    );
    return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
  }
  return { patch, updates };
}

describe("content schedule stamps are validated", () => {
  it("refuses garbage stamps instead of clearing the schedule", async () => {
    for (const publishAt of ["tomorrow", true, {}, [], 1.5, -5, 0, "1e999"]) {
      const { patch, updates } = scheduleHarness({ publish: 1_800_000_000_000, unpublish: null });
      const res = await patch({ publishAt });
      expect(res.status, JSON.stringify(publishAt)).toBe(400);
      expect(updates, JSON.stringify(publishAt)).toHaveLength(0);
    }
  });

  it("refuses an unpublish at or before the effective publish", async () => {
    const both = scheduleHarness({ publish: null, unpublish: null });
    expect((await both.patch({ publishAt: 2_000_000_000_000, unpublishAt: 2_000_000_000_000 })).status).toBe(400);
    expect(both.updates).toHaveLength(0);
    // Only one side named: the stored other side still bounds it.
    const stored = scheduleHarness({ publish: 2_000_000_000_000, unpublish: null });
    expect((await stored.patch({ unpublishAt: 1_900_000_000_000 })).status).toBe(400);
    expect(stored.updates).toHaveLength(0);
  });

  it("still accepts a valid stamp and an explicit clear", async () => {
    const { patch, updates } = scheduleHarness({ publish: null, unpublish: null });
    expect((await patch({ publishAt: 2_000_000_000_000 })).status).toBe(200);
    expect((await patch({ publishAt: null })).status).toBe(200);
    expect(updates).toHaveLength(2);
    expect(updates[0].args[0]).toBe(2_000_000_000_000);
    expect(updates[1].args[0]).toBeNull();
  });
});

/* ── 2 + 3. content backup ──────────────────────────────────────── */

const content = () => (testEnv as any).CONTENT as R2Bucket;
const backup = () => (testEnv as any).CONTENT_BACKUP as R2Bucket;
const env = () => ({ CONTENT: content(), CONTENT_BACKUP: backup() });

beforeEach(async () => {
  for (const bucket of [content(), backup()]) {
    const listed = await bucket.list({ limit: 1000 });
    for (const object of listed.objects ?? []) await bucket.delete(object.key);
  }
});

async function drainBackup(runId: string, limit = 2): Promise<void> {
  let cursor: string | null = null;
  for (let guard = 0; guard < 20; guard += 1) {
    const chunk = await backupChunk(env(), { runId, cursor, limit, now: 1_000 });
    if (!chunk.ok) throw new Error(chunk.message);
    if (chunk.done) return;
    cursor = chunk.nextCursor;
  }
  throw new Error("backup did not finish");
}

describe("restore cursor is validated like verify's", () => {
  it("a cursor past the end refuses and keeps the unfinished marker", async () => {
    await content().put("qbank/a.json", "alpha");
    await content().put("qbank/b.json", "beta");
    const runId = `run-r60-${suffix}`;
    await startContentBackup(env(), { runId, now: 1_000 });
    await drainBackup(runId);

    const first = await restoreContentBackup(env(), { runId, limit: 1 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.done).toBe(false);

    for (const cursor of ["999", "2", "1.9", "abc", "-1"]) {
      const res = await restoreContentBackup(env(), { runId, cursor, limit: 1 });
      expect(res.ok, cursor).toBe(false);
      if (!res.ok) expect(res.reason, cursor).toBe("invalid_cursor");
    }

    // The marker survived the refused pages: resuming still works and
    // only the real final page clears it.
    const resumed = await restoreContentBackup(env(), { runId, cursor: first.nextCursor, limit: 5 });
    expect(resumed.ok).toBe(true);
    if (resumed.ok) expect(resumed.done).toBe(true);
  });

  it("a NaN limit falls back instead of reporting an empty done", async () => {
    await content().put("qbank/a.json", "alpha");
    const runId = `run-r60-nan-${suffix}`;
    await startContentBackup(env(), { runId, now: 1_000 });
    await drainBackup(runId);
    const res = await restoreContentBackup(env(), { runId, limit: Number.NaN });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.done).toBe(true);
      expect(res.restored).toBeGreaterThan(0);
    }
  });
});

describe("backup chunk replay does not duplicate the manifest", () => {
  it("replaying a landed chunk records each object once", async () => {
    await content().put("qbank/a.json", "alpha");
    await content().put("qbank/b.json", "beta!");
    await content().put("qbank/c.json", "gamma");
    const runId = `run-r60-replay-${suffix}`;
    await startContentBackup(env(), { runId, now: 1_000 });

    const first = await backupChunk(env(), { runId, cursor: null, limit: 2, now: 1_000 });
    expect(first.ok).toBe(true);
    // The retry after a timeout: same cursor, first attempt had landed.
    const replay = await backupChunk(env(), { runId, cursor: null, limit: 2, now: 1_000 });
    expect(replay.ok).toBe(true);
    if (!first.ok || !replay.ok) return;
    await drainBackup(runId);

    const manifest = await readManifest(backup(), runId);
    expect(manifest).toBeTruthy();
    const keys = manifest!.entries.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(manifest!.objects).toBe(manifest!.entries.length);
    expect(manifest!.bytes).toBe(
      manifest!.entries.reduce((sum, entry) => sum + entry.size, 0),
    );
  });
});
