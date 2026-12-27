/**
 * Round 115: a publish must claim the row before it writes student bytes.
 *
 * Rounds 109/112/113 guarded the deciding UPDATE of approve / submit /
 * unpublish / scheduled publish, but every publish door still ran
 * hybridPublish FIRST — student file, asset copies and the manifest
 * rewrite — and only then flipped the row with the guarded UPDATE.
 * The guard therefore decided the row, not the bytes:
 *
 *   * a reject landing during the approve's pending-snapshot read (or
 *     the asset copy) won the row, the approve answered 409, and the
 *     refused pack was already live in content-files/ and the
 *     manifest — exactly the leak the reject guard's comment claims
 *     to prevent;
 *   * a submit landing during the scheduled sweep's draft read left
 *     the pack 'pending' with its unreviewed bytes in front of
 *     students;
 *   * direct publish (HTTP + the shared helper) had no guard at all:
 *     an unpublish landing during the draft read was overwritten and
 *     the retracted pack went back up;
 *   * an unpublish landing during the copy itself claimed 'draft'
 *     and deleted the old key, after which the publish wrote the
 *     file again under a draft row.
 *
 * Publish now claims the row first — guarded on the status (and
 * updated_at) it read, plus the schedule stamp for the sweep — so a
 * transition that landed first refuses before any byte is written.
 * A hybrid failure reverts the claim to the status it came from. An
 * unpublish/delete that lands during the copy is caught by a final
 * claim check, and the bytes just written are rolled back (file and
 * written assets deleted, manifest refreshed, published key cleared)
 * unless a newer publish owns the key.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { publishContentObject } from "../content";

const origin = "https://worker.test";
const log = { requestId: "r115", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;
const ID = "11111111-1111-4111-8111-111111111115";
const BASE = "content/quiz/obj-r115";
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
  await env.DB.prepare("DROP TABLE IF EXISTS admin_audit").run();
  await env.DB.prepare(
    `CREATE TABLE admin_audit (
       id TEXT, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT,
       prev_hash TEXT, row_hash TEXT, created_at INTEGER)`,
  ).run();
});

async function seed(status: string, opts: { publishAt?: number | null; publishedKey?: string | null } = {}) {
  await env.DB.prepare(
    "INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, published_r2_key, cohort_id, scheduled_publish_at) VALUES (?, ?, 'quiz', 'Pack', ?, 'admin-1', 1000, 1000, ?, 'default', ?)",
  ).bind(ID, BASE, status, opts.publishedKey ?? null, opts.publishAt ?? null).run();
}

const row = async () =>
  env.DB.prepare("SELECT status, published_r2_key, reviewed_at FROM content_objects WHERE id = ?").bind(ID).first<any>();

const flip = (status: string) =>
  env.DB.prepare("UPDATE content_objects SET status = ?, updated_at = 2000 WHERE id = ?").bind(status, ID).run();

function bucketStub(opts: {
  onSlotGet?: (key: string) => Promise<void>;
  onPut?: (key: string) => Promise<void>;
} = {}) {
  const puts: string[] = [];
  const deletes: string[] = [];
  return {
    puts,
    deletes,
    bucket: {
      get: async (key: string) => {
        if (key.endsWith("/draft.json") || key.endsWith("/pending.json")) {
          await opts.onSlotGet?.(key);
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

const studentPuts = (puts: string[]) => puts.filter((k) => k.startsWith("content-files/"));

async function adminPost(action: string, bucket: unknown) {
  const url = new URL(`${origin}/v1/admin/content/${ID}/${action}`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ silent: true }),
    }),
    { DB: env.DB, CONTENT: bucket } as any,
    session, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

describe("shared publishContentObject claims before writing bytes", () => {
  it("approve (requireStatus) loses to a reject during the snapshot read and writes nothing", async () => {
    await seed("pending");
    const { bucket, puts } = bucketStub({ onSlotGet: async () => { await flip("rejected"); } });
    await expect(
      publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { requireStatus: "pending", silent: true }),
    ).rejects.toThrow(/already|no longer|changed/i);
    expect((await row()).status).toBe("rejected");
    expect(studentPuts(puts)).toEqual([]);
    expect(puts).not.toContain(`${BASE}/published.json`);
  });

  it("scheduled publish loses to a submit during the draft read and writes nothing", async () => {
    const stamp = Date.now() - 60_000;
    await seed("draft", { publishAt: stamp });
    const { bucket, puts } = bucketStub({ onSlotGet: async () => { await flip("pending"); } });
    await expect(
      publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { scheduledPublishAt: stamp, silent: true }),
    ).rejects.toThrow(/already|no longer|changed/i);
    expect((await row()).status).toBe("pending");
    expect(studentPuts(puts)).toEqual([]);
    expect(puts).not.toContain(`${BASE}/published.json`);
  });

  it("direct publish loses to an unpublish during the draft read and writes nothing", async () => {
    await seed("published", { publishedKey: "content-files/qbank/pack/questions.json" });
    const { bucket, puts } = bucketStub({
      onSlotGet: async () => {
        await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = 2000 WHERE id = ?").bind(ID).run();
      },
    });
    await expect(
      publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { silent: true }),
    ).rejects.toThrow(/already|no longer|changed/i);
    expect((await row()).status).toBe("draft");
    expect(studentPuts(puts)).toEqual([]);
  });

  it("an unpublish landing during the copy rolls the written file back", async () => {
    await seed("pending");
    let flipped = false;
    const { bucket, puts, deletes } = bucketStub({
      onPut: async (key) => {
        if (!flipped && key.startsWith("content-files/")) {
          flipped = true;
          await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = 2000 WHERE id = ?").bind(ID).run();
        }
      },
    });
    await expect(
      publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { requireStatus: "pending", silent: true }),
    ).rejects.toThrow(/already|no longer|changed/i);
    expect((await row()).status).toBe("draft");
    const written = studentPuts(puts).filter((k) => !k.endsWith("qid-index.json"));
    expect(written.length).toBeGreaterThan(0);
    for (const key of written) expect(deletes).toContain(key);
    expect((await row()).published_r2_key).toBeNull();
    expect(puts).not.toContain(`${BASE}/published.json`);
  });

  it("a refused hybrid publish reverts the claim to pending", async () => {
    // A stored key elsewhere + no allowMove = the move guard refuses
    // inside hybridPublish, before any byte is written.
    await seed("pending", { publishedKey: "content-files/qbank/elsewhere/questions.json" });
    const { bucket, puts } = bucketStub();
    await expect(
      publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { requireStatus: "pending", silent: true }),
    ).rejects.toThrow(/Refusing to/);
    expect((await row()).status).toBe("pending");
    expect(studentPuts(puts)).toEqual([]);
  });

  it("approve of a still-pending pack still publishes", async () => {
    await seed("pending");
    const { bucket, puts } = bucketStub();
    const res = await publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { requireStatus: "pending", silent: true });
    expect(res.ok).toBe(true);
    expect((await row()).status).toBe("published");
    expect(studentPuts(puts).length).toBeGreaterThan(0);
    expect(puts).toContain(`${BASE}/published.json`);
  });

  it("direct publish of a rejected pack (deliberate override) still lands", async () => {
    await seed("rejected");
    const { bucket } = bucketStub();
    const res = await publishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1", null, { silent: true });
    expect(res.ok).toBe(true);
    expect((await row()).status).toBe("published");
  });
});

describe("HTTP approve/publish claim before writing bytes", () => {
  it("approve loses to a reject during the snapshot read: 409, nothing written", async () => {
    await seed("pending");
    const { bucket, puts } = bucketStub({ onSlotGet: async () => { await flip("rejected"); } });
    const res = await adminPost("approve", bucket);
    expect(res.status).toBe(409);
    expect((await row()).status).toBe("rejected");
    expect(studentPuts(puts)).toEqual([]);
    expect(puts).not.toContain(`${BASE}/published.json`);
  });

  it("direct publish loses to an unpublish during the draft read: 409, nothing written", async () => {
    await seed("published", { publishedKey: "content-files/qbank/pack/questions.json" });
    const { bucket, puts } = bucketStub({
      onSlotGet: async () => {
        await env.DB.prepare("UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = 2000 WHERE id = ?").bind(ID).run();
      },
    });
    const res = await adminPost("publish", bucket);
    expect(res.status).toBe(409);
    expect((await row()).status).toBe("draft");
    expect(studentPuts(puts)).toEqual([]);
  });

  it("approve of a still-pending pack still publishes", async () => {
    await seed("pending");
    const { bucket, puts } = bucketStub();
    const res = await adminPost("approve", bucket);
    expect(res.status).toBe(200);
    expect((await row()).status).toBe("published");
    expect(studentPuts(puts).length).toBeGreaterThan(0);
  });

  it("direct publish of a draft still publishes", async () => {
    await seed("draft");
    const { bucket, puts } = bucketStub();
    const res = await adminPost("publish", bucket);
    expect(res.status).toBe(200);
    expect((await row()).status).toBe("published");
    expect(studentPuts(puts).length).toBeGreaterThan(0);
  });
});
