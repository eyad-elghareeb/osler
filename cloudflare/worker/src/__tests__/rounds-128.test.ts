/**
 * Round 128: the r2-delete-prefix managed cascade must claim the row
 * it snapshotted before it deletes any bytes.
 *
 * The cascade listed content_objects rows whose published key lived
 * under the doomed folder, deleted each row's managed base, and only
 * then deleted the row — unguarded, ignoring its row count, with an
 * unconditional audit row. A pack moved, republished, unpublished or
 * re-cohorted while its base was being deleted still lost its row and
 * its base, orphaning the file it had just been kept at.
 *
 * Each row is now claimed first, guarded on the snapshot (id /
 * published key / cohort / managed base, IS-compared); the base and
 * the audit row follow only when the claim lands. A row that moved is
 * skipped — not doomed, not audited, not counted as remaining.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { adoptCohortSchema } from "./helpers/schema";

const origin = "https://worker.test";
const log = { requestId: "r128", info() {}, warn() {}, error() {} } as any;
const publisher = { user: { id: "admin-128", username: "admin-128", role: "admin" } } as any;
const OBJ = "11111111-1111-4111-8111-111111111128";
const BASE = "content/quiz/obj-128";
const PUB_KEY = "content-files/qbank/cardio/pack-128/questions.json";
const KEPT_KEY = "content-files/qbank/kept/pack-128/questions.json";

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
    [PUB_KEY, "{}"],
    ["content-manifests/qbank/manifest.json", JSON.stringify({ items: [] })],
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
       created_at, updated_at, published_r2_key, cohort_id)
     VALUES (?, ?, 'quiz', 'Pack', 'published', 'admin-128', 1000, 1000, ?, 'default')`,
  ).bind(OBJ, BASE, PUB_KEY).run();
});

/** Real D1 + bucket, except the cascade's first destructive step —
 *  the row DELETE in the fixed code, the managed-base listing in the
 *  old — first lets the racing write land: the exact interleaving the
 *  claim must survive. The folder sweep itself (content-files/ and
 *  content-staging/ listings and deletes) runs before the snapshot,
 *  so it is deliberately not hooked. */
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
    list: async (opts: { prefix: string }) => {
      if (opts.prefix.startsWith("content/")) await maybeRace();
      return real.list(opts);
    },
  };
  return { DB: db, CONTENT: content, JWT_SECRET: "test-secret" } as any;
}

const plainEnv = () => ({ DB: env.DB, CONTENT: bucket(), JWT_SECRET: "test-secret" }) as any;

async function deletePrefix(e: any) {
  const url = new URL(`${origin}/v1/admin/content/r2-delete-prefix`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prefix: "qbank/cardio" }),
    }),
    e, publisher, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const row = () =>
  env.DB.prepare("SELECT status, published_r2_key, cohort_id, r2_key_base FROM content_objects WHERE id = ?")
    .bind(OBJ).first<any>();
const auditActions = async () =>
  ((await env.DB.prepare("SELECT action FROM admin_audit").all<any>()).results ?? []).map((r: any) => r.action);

describe("r2-delete-prefix cascade must claim the row it snapshotted", () => {
  it("a pack moved out of the folder during the cascade keeps its row, base and kept file", async () => {
    const res = await deletePrefix(racedEnv(async () => {
      stored.set(KEPT_KEY, "{}");
      await env.DB.prepare(
        "UPDATE content_objects SET published_r2_key = ?, updated_at = 2000 WHERE id = ?",
      ).bind(KEPT_KEY, OBJ).run();
    }));
    expect(res.status).toBe(200);
    expect(res.json.complete).toBe(true);
    expect(res.json.remaining).toBe(0);
    const kept = await row();
    expect(kept).not.toBeNull();
    expect(kept.published_r2_key).toBe(KEPT_KEY);
    expect(stored.has(`${BASE}/draft.json`)).toBe(true);
    expect(stored.has(KEPT_KEY)).toBe(true);
    expect(await auditActions()).not.toContain("delete_content");
  });

  it("a pack unpublished during the cascade keeps its row and base", async () => {
    const res = await deletePrefix(racedEnv(async () => {
      await env.DB.prepare(
        "UPDATE content_objects SET status = 'draft', published_r2_key = NULL, updated_at = 2000 WHERE id = ?",
      ).bind(OBJ).run();
    }));
    expect(res.status).toBe(200);
    const kept = await row();
    expect(kept).not.toBeNull();
    expect(kept.status).toBe("draft");
    expect(kept.published_r2_key).toBeNull();
    expect(stored.has(`${BASE}/draft.json`)).toBe(true);
    expect(await auditActions()).not.toContain("delete_content");
  });

  it("a pack moved to another cohort during the cascade keeps its row and base", async () => {
    const res = await deletePrefix(racedEnv(async () => {
      await env.DB.prepare(
        "UPDATE content_objects SET cohort_id = 'other-cohort', updated_at = 2000 WHERE id = ?",
      ).bind(OBJ).run();
    }));
    expect(res.status).toBe(200);
    const kept = await row();
    expect(kept).not.toBeNull();
    expect(kept.cohort_id).toBe("other-cohort");
    expect(stored.has(`${BASE}/draft.json`)).toBe(true);
    expect(await auditActions()).not.toContain("delete_content");
  });

  it("an unraced cascade still deletes the row, its base and the folder file, with audit", async () => {
    const res = await deletePrefix(plainEnv());
    expect(res.status).toBe(200);
    expect(res.json.complete).toBe(true);
    expect(res.json.remaining).toBe(0);
    expect(await row()).toBeNull();
    expect(stored.has(PUB_KEY)).toBe(false);
    expect(stored.has(`${BASE}/draft.json`)).toBe(false);
    expect(await auditActions()).toContain("delete_content");
    expect(await auditActions()).toContain("delete_r2_folder");
  });
});
