/**
 * Round 113: a scheduled publish must still be the schedule it claimed.
 *
 * Round 112 gave the scheduled *unpublish* sweep a re-read: the stamp
 * and the status are checked again inside unpublishContentObject, so a
 * pack rescheduled, unpublished or resubmitted during the batch is not
 * flipped by a stale selection. The scheduled *publish* sweep never
 * got the same treatment. It selects status = 'draft' rows whose
 * stamp is due, runs the elapsed-window batch, then publishes each
 * row through publishContentObject with no stamp and no status
 * requirement — and each publish copies bytes in R2 and rewrites a
 * manifest, so the window between the SELECT and the last pack in a
 * 25-pack batch is wide. In that window an admin could:
 *
 *   * submit the pack for review (pending) — the sweep published it
 *     unreviewed, bypassing the review round 109/112 guard;
 *   * reject it after a submit, or publish it manually — the sweep
 *     published the rejected bytes / republished over the manual one;
 *   * clear or move the schedule — the sweep published anyway, and
 *     its stamp-guarded clear then left the new stamp sitting on a
 *     published row;
 *   * close the window (unpublish stamp already elapsed) — the sweep
 *     published a pack the elapsed-window rule says must never go up,
 *     for the next sweep to flap back down.
 *
 * publishContentObject now takes the sweep's stamp: on the re-read it
 * refuses (ok:false, writing nothing) unless the row is still a draft
 * carrying that exact stamp with its window still open, and the
 * deciding UPDATE is guarded on draft + stamp so a transition landing
 * during the R2 copy loses honestly instead of being overwritten.
 * The cron passes the stamp and, on ok:false, clears nothing and
 * audits nothing — the newer instruction stands. A pack deleted
 * between selection and publish is likewise ok:false, not a logged
 * sweep failure. Direct publish and MCP approve are unchanged.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { publishContentObject } from "../content";
import { processScheduledContent } from "../cron";

const ID = "11111111-1111-4111-8111-111111111113";
const BASE = "content/quiz/obj-r113";
const DRAFT = JSON.stringify({ title: "Pack", questions: [] });

beforeEach(async () => {
  await env.DB.prepare("DROP TABLE IF EXISTS content_objects").run();
  await env.DB.prepare(
    `CREATE TABLE content_objects (
       id TEXT PRIMARY KEY, r2_key_base TEXT NOT NULL, content_type TEXT NOT NULL,
       title TEXT, status TEXT, created_by TEXT NOT NULL,
       created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
       published_r2_key TEXT, target_path TEXT,
       cohort_id TEXT NOT NULL DEFAULT 'default', language TEXT,
       published_body_sha1 TEXT, submitted_at INTEGER,
       reviewed_by TEXT, reviewed_at INTEGER, rejection_reason TEXT,
       semester_id TEXT,
       scheduled_publish_at INTEGER, scheduled_unpublish_at INTEGER)`,
  ).run();
  await env.DB.prepare("CREATE INDEX content_objects_scheduled_publish ON content_objects (scheduled_publish_at)").run();
  await env.DB.prepare("CREATE INDEX content_objects_scheduled_unpublish ON content_objects (scheduled_unpublish_at)").run();
  await env.DB.prepare("DROP TABLE IF EXISTS admin_audit").run();
  await env.DB.prepare(
    `CREATE TABLE admin_audit (
       id TEXT, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT,
       prev_hash TEXT, row_hash TEXT, created_at INTEGER)`,
  ).run();
});

async function seed(opts: {
  id?: string;
  base?: string;
  status?: string;
  publishAt?: number | null;
  unpublishAt?: number | null;
} = {}) {
  await env.DB.prepare(
    "INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, cohort_id, scheduled_publish_at, scheduled_unpublish_at) VALUES (?, ?, 'quiz', 'Pack', ?, 'admin-1', 1000, 1000, 'default', ?, ?)",
  ).bind(
    opts.id ?? ID,
    opts.base ?? BASE,
    opts.status ?? "draft",
    opts.publishAt === undefined ? Date.now() - 60_000 : opts.publishAt,
    opts.unpublishAt === undefined ? null : opts.unpublishAt,
  ).run();
}

const row = async (id = ID) =>
  env.DB.prepare("SELECT status, scheduled_publish_at, scheduled_unpublish_at FROM content_objects WHERE id = ?").bind(id).first<any>();

function bucketStub(opts: { onDraftGet?: (key: string) => Promise<void>; onPut?: (key: string) => Promise<void> } = {}) {
  const puts: string[] = [];
  const deletes: string[] = [];
  return {
    puts,
    deletes,
    bucket: {
      get: async (key: string) => {
        if (key.endsWith("/draft.json")) {
          await opts.onDraftGet?.(key);
          return { text: async () => DRAFT, httpMetadata: {} };
        }
        return null;
      },
      put: async (key: string) => { puts.push(key); await opts.onPut?.(key); },
      delete: async (key: string) => { deletes.push(key); },
      list: async () => ({ objects: [], truncated: false }),
    },
  };
}

describe("scheduled publish re-validates the row it claimed", () => {
  it.each(["pending", "rejected", "published"])(
    "a pack that became %s since selection is not published and nothing is written",
    async (status) => {
      const stamp = Date.now() - 60_000;
      await seed({ status, publishAt: stamp });
      const { bucket, puts, deletes } = bucketStub();
      const res = await publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { scheduledPublishAt: stamp });
      expect(res.ok).toBe(false);
      expect((await row()).status).toBe(status);
      expect((await row()).scheduled_publish_at).toBe(stamp);
      expect(puts).toEqual([]);
      expect(deletes).toEqual([]);
    },
  );

  it("a cleared schedule is not published", async () => {
    const stamp = Date.now() - 60_000;
    await seed({ publishAt: null });
    const { bucket, puts } = bucketStub();
    const res = await publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { scheduledPublishAt: stamp });
    expect(res.ok).toBe(false);
    expect((await row()).status).toBe("draft");
    expect(puts).toEqual([]);
  });

  it("a moved schedule keeps its new stamp and is not published early", async () => {
    const stamp = Date.now() - 60_000;
    const moved = Date.now() + 3_600_000;
    await seed({ publishAt: moved });
    const { bucket, puts } = bucketStub();
    const res = await publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { scheduledPublishAt: stamp });
    expect(res.ok).toBe(false);
    expect((await row()).status).toBe("draft");
    expect((await row()).scheduled_publish_at).toBe(moved);
    expect(puts).toEqual([]);
  });

  it("a window that has already closed is not published", async () => {
    const stamp = Date.now() - 60_000;
    await seed({ publishAt: stamp, unpublishAt: Date.now() - 1_000 });
    const { bucket, puts } = bucketStub();
    const res = await publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { scheduledPublishAt: stamp });
    expect(res.ok).toBe(false);
    expect((await row()).status).toBe("draft");
    expect(puts).toEqual([]);
  });

  it("a pack deleted since selection is ok:false, not a sweep failure", async () => {
    const { bucket, puts } = bucketStub();
    const res = await publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { scheduledPublishAt: Date.now() - 60_000 });
    expect(res.ok).toBe(false);
    expect(puts).toEqual([]);
  });

  it("a submit landing during the draft read is not overwritten", async () => {
    const stamp = Date.now() - 60_000;
    await seed({ publishAt: stamp });
    const { bucket } = bucketStub({
      onDraftGet: async () => {
        await env.DB.prepare("UPDATE content_objects SET status = 'pending' WHERE id = ?").bind(ID).run();
      },
    });
    await expect(
      publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { scheduledPublishAt: stamp }),
    ).rejects.toThrow(/already|no longer|changed/i);
    expect((await row()).status).toBe("pending");
  });

  it("a still-due draft still publishes", async () => {
    const stamp = Date.now() - 60_000;
    await seed({ publishAt: stamp });
    const { bucket, puts } = bucketStub();
    const res = await publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { scheduledPublishAt: stamp });
    expect(res.ok).toBe(true);
    expect((await row()).status).toBe("published");
    expect(puts).toContain(`${BASE}/published.json`);
  });

  it("direct publish without a stamp is unchanged", async () => {
    await seed({ status: "pending", publishAt: null });
    const { bucket } = bucketStub();
    const res = await publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null);
    expect(res.ok).toBe(true);
    expect((await row()).status).toBe("published");
  });
});

describe("the sweep itself", () => {
  it("publishes a due draft and clears its stamp", async () => {
    await seed({});
    const { bucket } = bucketStub();
    const log = { info() {}, warn() {}, error() {} } as any;
    await processScheduledContent({ DB: env.DB, CONTENT: bucket, JWT_SECRET: "test-secret" } as any, log);
    expect((await row()).status).toBe("published");
    expect((await row()).scheduled_publish_at).toBeNull();
  });

  it("a pack submitted while an earlier pack in the batch publishes is left in review", async () => {
    const first = "11111111-1111-4111-8111-111111111114";
    await seed({ id: first, base: "content/quiz/obj-r113-a", publishAt: Date.now() - 120_000 });
    await seed({ publishAt: Date.now() - 60_000 });
    let flipped = false;
    const { bucket } = bucketStub({
      onPut: async (key) => {
        if (!flipped && key.startsWith("content-files/")) {
          flipped = true;
          await env.DB.prepare("UPDATE content_objects SET status = 'pending' WHERE id = ?").bind(ID).run();
        }
      },
    });
    const errors: string[] = [];
    const log = { info() {}, warn() {}, error(m: string) { errors.push(m); } } as any;
    await processScheduledContent({ DB: env.DB, CONTENT: bucket, JWT_SECRET: "test-secret" } as any, log);
    expect((await row(first)).status).toBe("published");
    expect((await row()).status).toBe("pending");
    // The newer instruction stands: stamp not cleared, no publish audit
    // for the pack that never published, and no sweep error logged.
    expect((await row()).scheduled_publish_at).not.toBeNull();
    const audits = await env.DB.prepare("SELECT target_id FROM admin_audit WHERE action = 'scheduled_publish'").all<any>();
    expect((audits.results || []).map((a: any) => a.target_id)).toEqual([first]);
    expect(errors).toEqual([]);
  });
});
