/**
 * Round 124: a schedule edit must land on the window it read.
 *
 * PATCH /v1/admin/content/:id/schedule writes only the named stamps,
 * but a patch naming one end of the window is validated against the
 * stored other end — and that validation read was never repeated by
 * the write. Two admins moving opposite ends each validated against
 * the old window and together stored an inverted one (unpublish at
 * or before publish) answering ok: a pack the cron can never publish
 * into a window that has already closed. The write also ignored its
 * own row count, so an object deleted between the read and the write
 * answered ok with an audit row for an edit that landed nowhere.
 *
 * The UPDATE now guards on the window it read
 * (scheduled_publish_at/scheduled_unpublish_at, IS-compared so a
 * cleared end compares); a row that moved under it changes zero rows
 * and refuses 409 schedule_changed — nothing written, no audit. A
 * zero-row write is re-read to tell gone (the 404 the initial read
 * would have answered) from changed. Only the window is guarded, so
 * a racing rename still lands beside the schedule edit.
 *
 * No new user-facing strings, so no Arabic translation is owed.
 * Webhook dispatcher remains deferred; main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";
import { adoptCohortSchema } from "./helpers/schema";

const origin = "https://worker.test";
const log = { requestId: "r124", info() {}, warn() {}, error() {} } as any;
const session = { user: { id: "admin-124", username: "admin-124", role: "admin" } } as any;
const OBJ = "obj-124";
const PUBLISH = 1_800_000_000_000;
const UNPUBLISH = 1_900_000_000_000;

beforeEach(async () => {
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
       created_at, updated_at, cohort_id, scheduled_publish_at, scheduled_unpublish_at)
     VALUES (?, 'content/quiz/obj-124', 'quiz', 'Pack', 'draft', 'admin-124', 1000, 1000, 'default', ?, ?)`,
  ).bind(OBJ, PUBLISH, UNPUBLISH).run();
});

/** Real D1, except the schedule UPDATE first lets the racing edit
 *  land — the exact interleaving the guard must survive. */
function racedDb(race: () => Promise<void>) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (!raced && /^UPDATE content_objects SET scheduled_/i.test(sql.trim())) {
        raced = true;
        await race();
      }
      return stmt.run();
    },
  });
  return {
    prepare: (sql: string) => wrap(env.DB.prepare(sql), sql),
    batch: (stmts: unknown[]) => (env.DB as any).batch(stmts),
  } as any;
}

async function patch(body: unknown, db: unknown) {
  const url = new URL(`${origin}/v1/admin/content/${OBJ}/schedule`);
  const res = await handleAdmin(
    new Request(url.toString(), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { DB: db, JWT_SECRET: "test-secret" } as any,
    session, url, origin, log, { waitUntil() {} } as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const row = () =>
  env.DB.prepare("SELECT title, scheduled_publish_at, scheduled_unpublish_at FROM content_objects WHERE id = ?")
    .bind(OBJ).first<any>();
const auditActions = async () =>
  ((await env.DB.prepare("SELECT action FROM admin_audit").all<any>()).results ?? []).map((r: any) => r.action);

describe("content schedule PATCH must land on the window it read", () => {
  it("moving publishAt racing a moved unpublishAt does not store an inverted window", async () => {
    const db = racedDb(async () => {
      // Valid against the stored publishAt; the patch below was valid
      // against the stored unpublishAt. Together they invert the window.
      await env.DB.prepare("UPDATE content_objects SET scheduled_unpublish_at = 1820000000000, updated_at = 2000 WHERE id = ?")
        .bind(OBJ).run();
    });
    const res = await patch({ publishAt: 1_850_000_000_000 }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("schedule_changed");
    const stored = await row();
    expect(stored.scheduled_publish_at).toBe(PUBLISH);
    expect(stored.scheduled_unpublish_at).toBe(1_820_000_000_000);
    expect(await auditActions()).toEqual([]);
  });

  it("moving unpublishAt racing a moved publishAt does not store an inverted window", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare("UPDATE content_objects SET scheduled_publish_at = 1870000000000, updated_at = 2000 WHERE id = ?")
        .bind(OBJ).run();
    });
    const res = await patch({ unpublishAt: 1_850_000_000_000 }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("schedule_changed");
    const stored = await row();
    expect(stored.scheduled_publish_at).toBe(1_870_000_000_000);
    expect(stored.scheduled_unpublish_at).toBe(UNPUBLISH);
    expect(await auditActions()).toEqual([]);
  });

  it("naming both ends racing a reschedule refuses instead of overwriting it", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare(
        "UPDATE content_objects SET scheduled_publish_at = 1810000000000, scheduled_unpublish_at = 1910000000000, updated_at = 2000 WHERE id = ?",
      ).bind(OBJ).run();
    });
    const res = await patch({ publishAt: 1_820_000_000_000, unpublishAt: 1_920_000_000_000 }, db);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("schedule_changed");
    const stored = await row();
    expect(stored.scheduled_publish_at).toBe(1_810_000_000_000);
    expect(stored.scheduled_unpublish_at).toBe(1_910_000_000_000);
    expect(await auditActions()).toEqual([]);
  });

  it("a schedule edit racing a delete answers the 404, not ok", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare("DELETE FROM content_objects WHERE id = ?").bind(OBJ).run();
    });
    const res = await patch({ publishAt: 1_850_000_000_000 }, db);
    expect(res.status).toBe(404);
    expect(res.json.error).toBe("Content not found");
    expect(await auditActions()).toEqual([]);
  });

  it("a schedule edit racing a rename still lands beside it", async () => {
    const db = racedDb(async () => {
      await env.DB.prepare("UPDATE content_objects SET title = 'Renamed', updated_at = 2000 WHERE id = ?")
        .bind(OBJ).run();
    });
    const res = await patch({ publishAt: 1_850_000_000_000 }, db);
    expect(res.status).toBe(200);
    const stored = await row();
    expect(stored.title).toBe("Renamed");
    expect(stored.scheduled_publish_at).toBe(1_850_000_000_000);
    expect(await auditActions()).toEqual(["schedule_content"]);
  });

  it("an unraced edit and an explicit clear land, NULL ends included", async () => {
    expect((await patch({ publishAt: 1_850_000_000_000 }, env.DB)).status).toBe(200);
    expect((await row()).scheduled_publish_at).toBe(1_850_000_000_000);
    expect((await patch({ publishAt: null, unpublishAt: null }, env.DB)).status).toBe(200);
    const cleared = await row();
    expect(cleared.scheduled_publish_at).toBeNull();
    expect(cleared.scheduled_unpublish_at).toBeNull();
    // From the cleared window a fresh stamp still lands: the guard
    // compares NULL with IS, it does not refuse every later edit.
    expect((await patch({ publishAt: PUBLISH }, env.DB)).status).toBe(200);
    expect((await row()).scheduled_publish_at).toBe(PUBLISH);
    expect(await auditActions()).toEqual(["schedule_content", "schedule_content", "schedule_content"]);
  });
});
