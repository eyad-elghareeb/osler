/**
 * Round 125: a content delete must claim the row it read before it
 * deletes any bytes.
 *
 * Every delete door — admin HTTP DELETE, MCP delete_content_object and
 * bulk_delete_content_objects (host-wired and fallback) — authorized
 * against a row snapshot, then deleted the managed base and the
 * student-facing file, and only then deleted the row, unguarded and
 * ignoring its row count:
 *
 *  - an author (no publish rights) deleting their own draft while a
 *    publisher published it deleted the now-published pack, student
 *    file included — a delete the same author is forbidden a moment
 *    later;
 *  - a publisher deleting while the pack was republished to a new
 *    student key deleted the row and the old key, leaving the new
 *    student file live with no row and no manifest prune;
 *  - a delete racing another delete answered ok with a second audit
 *    row for a delete that landed nowhere.
 *
 * The row is now claimed first, guarded on the snapshot the caller
 * authorized against (status / owner / cohort / managed base /
 * published key, IS-compared); bytes are deleted only after the claim
 * lands. A row that moved refuses 409 content_changed (MCP: a tool
 * error, or a skipped bulk item), a row already gone answers the 404
 * the read would have answered, and neither writes an audit row. A
 * racing rename still lands beside the delete — only the fields the
 * authorization and the byte cleanup depend on are guarded.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { deleteContentObject } from "../content";
import { findTool, type McpCtx } from "../mcp/tools";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";
import { ledgerFrom } from "../backfill-scope";
import { adoptCohortSchema } from "./helpers/schema";

const origin = "https://worker.test";
const log = { requestId: "r125", info() {}, warn() {}, error() {} } as any;
const author = { user: { id: "author-125", username: "author-125", role: "content_admin" } } as any;
const publisher = { user: { id: "admin-125", username: "admin-125", role: "admin" } } as any;
const OBJ = "11111111-1111-4111-8111-111111111125";
const OBJ2 = "22222222-2222-4222-8222-222222222125";
const BASE = "content/quiz/obj-125";
const BASE2 = "content/quiz/obj2-125";
const PUB_KEY = "content-files/quiz/pack-125/questions.json";
const NEW_PUB_KEY = "content-files/quiz/pack-125-moved/questions.json";

let stored: Map<string, string>;

function bucket() {
  return {
    get: async (key: string) =>
      stored.has(key)
        ? { text: async () => stored.get(key)!, arrayBuffer: async () => new TextEncoder().encode(stored.get(key)!).buffer, httpMetadata: {} }
        : null,
    head: async (key: string) => (stored.has(key) ? { key } : null),
    put: async (key: string, value: unknown) => void stored.set(key, String(value)),
    delete: async (key: string) => void stored.delete(key),
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...stored.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
      truncated: false,
    }),
  } as any;
}

beforeEach(async () => {
  stored = new Map([
    [`${BASE}/draft.json`, "{}"],
    [`${BASE2}/draft.json`, "{}"],
    ["content-manifests/quiz/manifest.json", JSON.stringify({ items: [] })],
  ]);
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT,
       email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER,
       has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER,
       created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`,
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
       detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`,
  ).run();
  await adoptCohortSchema(env.DB);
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
  await env.DB.prepare("DELETE FROM admin_audit").run();
  await env.DB.prepare(
    `INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by,
       created_at, updated_at, cohort_id)
     VALUES (?, ?, 'quiz', 'Pack', 'draft', 'author-125', 1000, 1000, 'default')`,
  ).bind(OBJ, BASE).run();
});

/** Real D1 + bucket, except the first destructive step — the row
 *  DELETE in the fixed code, the byte deletion in the old — first lets
 *  the racing write land: the exact interleaving the claim must
 *  survive. */
function racedEnv(race: () => Promise<void>) {
  let raced = false;
  const maybeRace = async () => {
    if (!raced) {
      raced = true;
      await race();
    }
  };
  const wrap = (stmt: any, sql: string): any => ({
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (/^DELETE FROM content_objects/i.test(sql.trim())) await maybeRace();
      return stmt.run();
    },
  });
  const db = {
    prepare: (sql: string) => wrap(env.DB.prepare(sql), sql),
    batch: (stmts: unknown[]) => (env.DB as any).batch(stmts),
  } as any;
  const real = bucket();
  const content = {
    ...real,
    delete: async (key: string) => {
      await maybeRace();
      return real.delete(key);
    },
    list: async (opts: { prefix: string }) => {
      if (opts.prefix.startsWith("content/")) await maybeRace();
      return real.list(opts);
    },
  };
  return { DB: db, CONTENT: content, JWT_SECRET: "test-secret" } as any;
}

const plainEnv = () => ({ DB: env.DB, CONTENT: bucket(), JWT_SECRET: "test-secret" }) as any;

async function httpDelete(session: any, e: any, id = OBJ) {
  const url = new URL(`${origin}/v1/admin/content/${id}`);
  const res = await handleAdmin(
    new Request(url.toString(), { method: "DELETE" }),
    e, session, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const row = (id = OBJ) =>
  env.DB.prepare("SELECT title, status, created_by, published_r2_key FROM content_objects WHERE id = ?")
    .bind(id).first<any>();
const auditActions = async () =>
  ((await env.DB.prepare("SELECT action FROM admin_audit").all<any>()).results ?? []).map((r: any) => r.action);

const publishRace = async () => {
  stored.set(PUB_KEY, "{}");
  await env.DB.prepare(
    "UPDATE content_objects SET status = 'published', published_r2_key = ?, updated_at = 2000 WHERE id = ?",
  ).bind(PUB_KEY, OBJ).run();
};

describe("content delete must claim the row it read", () => {
  it("an author deleting a draft racing a publish does not delete the published pack", async () => {
    const res = await httpDelete(author, racedEnv(publishRace));
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("content_changed");
    const storedRow = await row();
    expect(storedRow.status).toBe("published");
    expect(storedRow.published_r2_key).toBe(PUB_KEY);
    expect(stored.has(`${BASE}/draft.json`)).toBe(true);
    expect(stored.has(PUB_KEY)).toBe(true);
    expect(await auditActions()).toEqual([]);
  });

  it("a publisher deleting racing a republish does not orphan the new student file", async () => {
    const res = await httpDelete(publisher, racedEnv(async () => {
      stored.set(NEW_PUB_KEY, "{}");
      await env.DB.prepare(
        "UPDATE content_objects SET status = 'published', published_r2_key = ?, updated_at = 2000 WHERE id = ?",
      ).bind(NEW_PUB_KEY, OBJ).run();
    }));
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("content_changed");
    expect((await row()).published_r2_key).toBe(NEW_PUB_KEY);
    expect(stored.has(NEW_PUB_KEY)).toBe(true);
    expect(stored.has(`${BASE}/draft.json`)).toBe(true);
    expect(await auditActions()).toEqual([]);
  });

  it("a delete racing another delete answers the 404, not ok with a second audit", async () => {
    const res = await httpDelete(publisher, racedEnv(async () => {
      await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(OBJ).run();
    }));
    expect(res.status).toBe(404);
    expect(res.json.error).toBe("Content not found");
    expect(stored.has(`${BASE}/draft.json`)).toBe(true);
    expect(await auditActions()).toEqual([]);
  });

  it("an author still deletes their own unraced draft", async () => {
    const res = await httpDelete(author, plainEnv());
    expect(res.status).toBe(200);
    expect(await row()).toBeNull();
    expect(stored.has(`${BASE}/draft.json`)).toBe(false);
    expect(await auditActions()).toEqual(["delete_content"]);
  });

  it("a publisher still deletes an unraced published pack, student file included", async () => {
    stored.set(PUB_KEY, "{}");
    await env.DB.prepare(
      "UPDATE content_objects SET status = 'published', published_r2_key = ? WHERE id = ?",
    ).bind(PUB_KEY, OBJ).run();
    const res = await httpDelete(publisher, plainEnv());
    expect(res.status).toBe(200);
    expect(await row()).toBeNull();
    expect(stored.has(PUB_KEY)).toBe(false);
    expect(stored.has(`${BASE}/draft.json`)).toBe(false);
    expect(await auditActions()).toEqual(["delete_content"]);
  });

  it("a delete racing a rename still lands beside it", async () => {
    const res = await httpDelete(author, racedEnv(async () => {
      await env.DB.prepare("UPDATE content_objects SET title = 'Renamed', updated_at = 2000 WHERE id = ?")
        .bind(OBJ).run();
    }));
    expect(res.status).toBe(200);
    expect(await row()).toBeNull();
    expect(await auditActions()).toEqual(["delete_content"]);
  });
});

function mcpCtx(e: any, audits: string[], wired: boolean): McpCtx {
  return {
    env: e,
    userId: "author-125",
    username: "author-125",
    tokenId: "tok-125",
    scope: "content_admin",
    log: { info() {}, warn() {}, error() {} },
    audit: async (action: string) => void audits.push(action),
    r2Get: async (key: string) => stored.get(key) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (key: string, text: unknown) => void stored.set(key, String(text)),
    r2Delete: async (key: string) => void stored.delete(key),
    ledger: ledgerFrom({}),
    draftKey: (base: string) => `${base}/draft.json`,
    pendingKey: (base: string) => `${base}/pending.json`,
    publishedKey: (base: string) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => "uuid-125",
    ...(wired
      ? { deleteObject: (id: string, claim?: unknown) => deleteContentObject(e, id, "author-125", claim as any) }
      : {}),
  } as unknown as McpCtx;
}

async function confirmed(ctx: McpCtx, tool: string, args: Record<string, unknown>) {
  const def = findTool(tool)!;
  let approvalId = "";
  try {
    await def.run(ctx, args);
  } catch (err: any) {
    approvalId = approvalIdFrom(String(err?.message ?? err)) ?? "";
  }
  expect(approvalId).not.toBe("");
  await approveInDb((ctx.env as any).DB, approvalId);
  return def.run(ctx, { ...args, approvalId });
}

describe("MCP content delete must claim the row it read", () => {
  it("delete_content_object racing a publish refuses and deletes nothing", async () => {
    const audits: string[] = [];
    const ctx = mcpCtx(racedEnv(publishRace), audits, true);
    await expect(confirmed(ctx, "delete_content_object", { id: OBJ })).rejects.toThrow(/changed/i);
    expect((await row()).status).toBe("published");
    expect(stored.has(`${BASE}/draft.json`)).toBe(true);
    expect(stored.has(PUB_KEY)).toBe(true);
    expect(audits).toEqual(["mcp_approval_requested", "mcp_approval_consumed"]);
  });

  it("bulk delete skips the raced item inline and still deletes the rest", async () => {
    await env.DB.prepare(
      `INSERT INTO content_objects (id, r2_key_base, content_type, title, status, created_by,
         created_at, updated_at, cohort_id)
       VALUES (?, ?, 'quiz', 'Pack 2', 'draft', 'author-125', 1000, 1000, 'default')`,
    ).bind(OBJ2, BASE2).run();
    const audits: string[] = [];
    // Fallback path (no host deleteObject): the same claim, in the tool.
    const ctx = mcpCtx(racedEnv(publishRace), audits, false);
    const out = (await confirmed(ctx, "bulk_delete_content_objects", { ids: [OBJ, OBJ2] })) as any;
    expect(out.deleted).toEqual([OBJ2]);
    expect(out.skipped).toHaveLength(1);
    expect(out.skipped[0].id).toBe(OBJ);
    expect(out.skipped[0].error).toMatch(/changed/i);
    expect((await row()).status).toBe("published");
    expect(stored.has(PUB_KEY)).toBe(true);
    expect(await row(OBJ2)).toBeNull();
    expect(audits).toEqual(["mcp_approval_requested", "mcp_approval_consumed", "mcp_delete_object"]);
  });
});
