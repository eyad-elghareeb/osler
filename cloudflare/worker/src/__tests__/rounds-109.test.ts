/**
 * Round 109: review decisions must refuse a pack that is not pending.
 *
 * MCP approve_content already required status 'pending', but its HTTP
 * twin did not: a stale pending snapshot (left behind by a rejection,
 * an unpublish, or a direct publish) could be approved again, putting
 * bytes a reviewer had already refused back in front of students.
 * Reject had no status check on either door, so rejecting a published
 * pack flipped the row to 'rejected' while the student file and its
 * manifest entry stayed live — the panel said gone, students kept
 * reading it. The tool descriptions have always said "pending"; the
 * doors now enforce it, and the deciding UPDATEs are guarded on
 * status = 'pending' so a decision racing another decision loses
 * honestly (409) instead of overwriting it.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { findTool, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";

const origin = "https://worker.test";
const log = { requestId: "r109", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-1", username: "admin-1", role: "admin" } } as any;
const ID = "obj-r109";
const BASE = "content/quiz/obj-r109";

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
  ).bind(ID, BASE, status, status === "published" ? "content-files/qbank/pack/questions.json" : null).run();
}

function contentStub(pendingBody: string | null) {
  const puts: string[] = [];
  const deletes: string[] = [];
  return {
    puts,
    deletes,
    bucket: {
      get: async (key: string) =>
        key === `${BASE}/pending.json` && pendingBody !== null
          ? { text: async () => pendingBody, httpMetadata: {} }
          : null,
      put: async (key: string) => { puts.push(key); },
      delete: async (key: string) => { deletes.push(key); },
      list: async () => ({ objects: [], truncated: false }),
    },
  };
}

async function adminPost(action: string, body: unknown, bucket: unknown) {
  const url = new URL(`${origin}/v1/admin/content/${ID}/${action}`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { DB: env.DB, CONTENT: bucket } as any,
    session, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const rowStatus = async () =>
  (await env.DB.prepare("SELECT status FROM content_objects WHERE id = ?").bind(ID).first<any>())?.status;

describe("HTTP review decisions refuse a non-pending pack", () => {
  it.each(["published", "draft", "rejected"])("reject of a %s pack is a 409 and changes nothing", async (status) => {
    await seed(status);
    const { bucket, puts, deletes } = contentStub(null);
    const res = await adminPost("reject", { reason: "no" }, bucket);
    expect(res.status).toBe(409);
    expect(res.json.error).toContain("pending");
    expect(await rowStatus()).toBe(status);
    expect(puts).toEqual([]);
    expect(deletes).toEqual([]);
  });

  it.each(["rejected", "draft", "published"])(
    "approve of a %s pack with a stale pending snapshot is a 409 and writes nothing",
    async (status) => {
      await seed(status);
      const { bucket, puts } = contentStub(JSON.stringify({ title: "Pack", questions: [] }));
      const res = await adminPost("approve", {}, bucket);
      expect(res.status).toBe(409);
      expect(res.json.error).toContain("pending");
      expect(await rowStatus()).toBe(status);
      expect(puts).toEqual([]);
    },
  );

  it("reject of a pending pack still lands", async () => {
    await seed("pending");
    const { bucket } = contentStub(null);
    const res = await adminPost("reject", { reason: "Q3 has two correct answers" }, bucket);
    expect(res.status).toBe(200);
    expect(await rowStatus()).toBe("rejected");
  });

  it("approve of a pending pack still reaches the snapshot check", async () => {
    await seed("pending");
    const { bucket } = contentStub(null);
    const res = await adminPost("approve", {}, bucket);
    expect(res.status).toBe(400);
    expect(res.json.error).toContain("No pending snapshot");
    expect(await rowStatus()).toBe("pending");
  });
});

describe("MCP reject_content refuses a non-pending pack", () => {
  function ctxWithStatus(status: string, runs: string[]): McpCtx {
    const obj = { id: "11111111-1111-4111-8111-111111111111", r2_key_base: BASE, content_type: "quiz", title: "Pack", language: "en", status, created_by: "admin-1", cohort_id: "default" };
    const db = {
      prepare: (sql: string) => ({
        bind: () => ({
          first: async () => obj,
          all: async () => ({ results: [] }),
          run: async () => { runs.push(sql); return { meta: { changes: 1 } }; },
        }),
      }),
    };
    return {
      env: { DB: db, CONTENT: {} },
      userId: "admin-1",
      username: "admin-1",
      tokenId: "tok-1",
      scope: "admin",
      log: { info() {}, warn() {}, error() {} },
      audit: async () => {},
      r2Get: async () => null,
      r2GetBinary: async () => null,
      r2Put: async () => {},
      r2Delete: async () => {},
      ledger: ledgerFrom({}),
      draftKey: (b: string) => `${b}/draft.json`,
      pendingKey: (b: string) => `${b}/pending.json`,
      publishedKey: (b: string) => `${b}/published.json`,
      validateContent: () => [],
      uuid: () => "uuid-1",
    } as unknown as McpCtx;
  }

  it.each(["published", "draft", "rejected"])("reject_content on a %s pack throws and writes nothing", async (status) => {
    const runs: string[] = [];
    const tool = findTool("reject_content")!;
    await expect(tool.run(ctxWithStatus(status, runs), { id: "11111111-1111-4111-8111-111111111111", reason: "no" }))
      .rejects.toThrow(/expected 'pending'/);
    expect(runs).toEqual([]);
  });

  it("reject_content on a pending pack still lands, guarded on pending", async () => {
    const runs: string[] = [];
    const tool = findTool("reject_content")!;
    const res: any = await tool.run(ctxWithStatus("pending", runs), { id: "11111111-1111-4111-8111-111111111111", reason: "no" });
    expect(res.status).toBe("rejected");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain("status = 'pending'");
  });
});
