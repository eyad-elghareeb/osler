/**
 * Round 112: submit and unpublish must land on the status they claim.
 *
 * Round 109 guarded the review decisions (approve/reject land only on a
 * pending pack), but the two transitions beside them were still bare:
 *
 *   * Submit checked "not published" on the row it read, then flipped
 *     the row with an unguarded UPDATE. A publish landing between the
 *     read and the write (the draft read from R2 is the window) was
 *     flipped back to 'pending' while its student file and manifest
 *     entry stayed live — the panel said "in review", students kept
 *     reading it, and the next approve would publish the snapshot over
 *     the live pack. Both doors (HTTP submit, MCP submit_for_review,
 *     which bulk_submit_for_review shares) now guard the UPDATE on
 *     status != 'published' and lose honestly with 409 / a tool error.
 *
 *   * Unpublish had no status check at any door. "Retract a published
 *     object" (its own tool description) on a pending pack cancelled
 *     the review and answered ok; on a draft/rejected pack it deleted
 *     whatever published_r2_key the row still named and answered ok.
 *     The scheduled sweep filters status = 'published' when it selects,
 *     but unpublishContentObject re-read only the schedule stamp, so a
 *     pack manually unpublished and resubmitted during the publish
 *     batch was flipped out of review by the sweep. Unpublish now
 *     refuses a non-published pack at every door (409 HTTP, tool error
 *     MCP, ok:false for the sweep), claims the row with a guarded
 *     UPDATE before deleting the student file, and writes/deletes
 *     nothing when it refuses.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { unpublishContentObject } from "../content";
import { findTool, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";

const origin = "https://worker.test";
const log = { requestId: "r112", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;
const ID = "11111111-1111-4111-8111-111111111112";
const BASE = "content/quiz/obj-r112";
const LIVE_KEY = "content-files/qbank/pack/questions.json";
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
       scheduled_publish_at INTEGER, scheduled_unpublish_at INTEGER)`,
  ).run();
});

async function seed(status: string) {
  await env.DB.prepare(
    "INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by, created_at, updated_at, published_r2_key, cohort_id) VALUES (?, ?, 'quiz', 'Pack', ?, 'admin-1', 1000, 1000, ?, 'default')",
  ).bind(ID, BASE, status, LIVE_KEY).run();
}

const row = async () =>
  env.DB.prepare("SELECT status, published_r2_key FROM content_objects WHERE id = ?").bind(ID).first<any>();

function bucketStub(opts: { onDraftGet?: () => Promise<void> } = {}) {
  const puts: string[] = [];
  const deletes: string[] = [];
  return {
    puts,
    deletes,
    bucket: {
      get: async (key: string) => {
        if (key === `${BASE}/draft.json`) {
          await opts.onDraftGet?.();
          return { text: async () => DRAFT, httpMetadata: {} };
        }
        return null;
      },
      put: async (key: string) => { puts.push(key); },
      delete: async (key: string) => { deletes.push(key); },
      list: async () => ({ objects: [], truncated: false }),
    },
  };
}

async function adminPost(action: string, bucket: unknown) {
  const url = new URL(`${origin}/v1/admin/content/${ID}/${action}`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
    { DB: env.DB, CONTENT: bucket } as any,
    session, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

describe("HTTP unpublish refuses a non-published pack", () => {
  it.each(["draft", "pending", "rejected"])("unpublish of a %s pack is a 409 and changes/deletes nothing", async (status) => {
    await seed(status);
    const { bucket, deletes } = bucketStub();
    const res = await adminPost("unpublish", bucket);
    expect(res.status).toBe(409);
    expect(res.json.error).toContain("published");
    expect((await row()).status).toBe(status);
    expect((await row()).published_r2_key).toBe(LIVE_KEY);
    expect(deletes).toEqual([]);
  });

  it("unpublish of a published pack still lands", async () => {
    await seed("published");
    const { bucket, deletes } = bucketStub();
    const res = await adminPost("unpublish", bucket);
    expect(res.status).toBe(200);
    expect((await row()).status).toBe("draft");
    expect((await row()).published_r2_key).toBeNull();
    expect(deletes).toContain(LIVE_KEY);
  });
});

describe("HTTP submit loses to a publish that lands first", () => {
  it("a publish landing during the draft read is not flipped back to pending", async () => {
    await seed("draft");
    const { bucket } = bucketStub({
      onDraftGet: async () => {
        await env.DB.prepare("UPDATE content_objects SET status = 'published' WHERE id = ?").bind(ID).run();
      },
    });
    const res = await adminPost("submit", bucket);
    expect(res.status).toBe(409);
    expect((await row()).status).toBe("published");
  });

  it("submit of a draft still lands", async () => {
    await seed("draft");
    const { bucket, puts } = bucketStub();
    const res = await adminPost("submit", bucket);
    expect(res.status).toBe(200);
    expect((await row()).status).toBe("pending");
    expect(puts).toContain(`${BASE}/pending.json`);
  });

  it("submit of a published pack is still refused up front", async () => {
    await seed("published");
    const { bucket } = bucketStub();
    const res = await adminPost("submit", bucket);
    expect(res.status).toBe(400);
    expect((await row()).status).toBe("published");
  });
});

describe("shared unpublishContentObject (scheduled sweep + MCP host)", () => {
  it.each(["draft", "pending", "rejected"])("refuses a %s pack with ok:false and deletes nothing", async (status) => {
    await seed(status);
    const { bucket, deletes } = bucketStub();
    const res = await unpublishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1");
    expect(res.ok).toBe(false);
    expect((await row()).status).toBe(status);
    expect(deletes).toEqual([]);
  });

  it("still unpublishes a published pack", async () => {
    await seed("published");
    const { bucket, deletes } = bucketStub();
    const res = await unpublishContentObject({ DB: env.DB, CONTENT: bucket } as any, ID, "admin-1");
    expect(res.ok).toBe(true);
    expect((await row()).status).toBe("draft");
    expect(deletes).toContain(LIVE_KEY);
  });
});

describe("MCP doors", () => {
  function ctx(overrides: Partial<McpCtx> = {}): McpCtx {
    return {
      env: { DB: env.DB, CONTENT: {} },
      userId: "admin-1",
      username: "admin-1",
      tokenId: "tok-1",
      scope: "admin",
      log: { info() {}, warn() {}, error() {} },
      audit: async () => {},
      r2Get: async () => DRAFT,
      r2GetBinary: async () => null,
      r2Put: async () => {},
      r2Delete: async () => {},
      ledger: ledgerFrom({}),
      draftKey: (b: string) => `${b}/draft.json`,
      pendingKey: (b: string) => `${b}/pending.json`,
      publishedKey: (b: string) => `${b}/published.json`,
      validateContent: () => [],
      uuid: () => "uuid-1",
      ...overrides,
    } as unknown as McpCtx;
  }

  it.each(["draft", "pending", "rejected"])("unpublish_content on a %s pack throws and changes nothing", async (status) => {
    await seed(status);
    const tool = findTool("unpublish_content")!;
    await expect(tool.run(ctx(), { id: ID })).rejects.toThrow(/published/);
    expect((await row()).status).toBe(status);
  });

  it("unpublish_content on a published pack still lands (fallback path)", async () => {
    await seed("published");
    const tool = findTool("unpublish_content")!;
    // Unpublish parks for human approval; approve as the panel would.
    let approvalId = "";
    try { await tool.run(ctx(), { id: ID }); } catch (e: any) { approvalId = approvalIdFrom(String(e?.message ?? e)) ?? ""; }
    expect(approvalId).not.toBe("");
    await approveInDb(env.DB, approvalId);
    const res: any = await tool.run(ctx(), { id: ID, approvalId });
    expect(res.status).toBe("draft");
    expect((await row()).status).toBe("draft");
  });

  it("submit_for_review loses to a publish that lands during the draft read", async () => {
    await seed("draft");
    const tool = findTool("submit_for_review")!;
    const racing = ctx({
      r2Get: async () => {
        await env.DB.prepare("UPDATE content_objects SET status = 'published' WHERE id = ?").bind(ID).run();
        return DRAFT;
      },
    } as Partial<McpCtx>);
    await expect(tool.run(racing, { id: ID })).rejects.toThrow(/published/);
    expect((await row()).status).toBe("published");
  });

  it("submit_for_review of a draft still lands", async () => {
    await seed("draft");
    const tool = findTool("submit_for_review")!;
    const res: any = await tool.run(ctx(), { id: ID });
    expect(res.status).toBe("pending");
    expect((await row()).status).toBe("pending");
  });
});
