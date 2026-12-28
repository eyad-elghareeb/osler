/**
 * Round 135: an admin Gemini-key clear must claim the key it read.
 *
 * DELETE /v1/admin/users/:id/gemini-key read the account, refused when
 * no key was stored, then nulled gemini_api_key, gemini_model and
 * gemini_max_wait unguarded and audited unconditionally. The student's
 * own save door (PUT /v1/account/gemini-key) writes those same three
 * columns, so a save landing in this route's window was wiped unseen:
 *
 * - a new key saved in the window was cleared by an admin who had only
 *   ever seen the old one, with an audit saying the clear was theirs;
 * - a model / max-wait-only save in the window (key kept) lost its
 *   settings the same way;
 * - a racing clear answered ok with a second audit for a clear that
 *   never happened.
 *
 * The clear is now the claim: one UPDATE guarded on the snapshot (same
 * key, same model, same max-wait, IS-compared so NULLs match). Only a
 * landed claim audits; a claim landing nowhere re-reads and answers
 * gone 404 (already cleared) or moved 409 user_changed, writing
 * nothing. The email-verification flip beside it claimed its snapshot
 * in round 133; this was the neighbouring admin write that did not.
 *
 * No new user-facing strings (both refusals already exist on this
 * route and the admin user-edit door), so no Arabic translation is
 * owed. Webhook dispatcher remains deferred; main/osler-mu61
 * untouched.
 */
import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";

const origin = "https://worker.test";
const log = { requestId: "rounds135", info() {}, warn() {}, error() {} } as any;
const session = {
  sessionId: "rounds135-session",
  user: {
    id: "rounds135-admin", username: "rounds135", display_name: "Rounds135",
    email: null, role: "admin", cohort_id: null, created_at: 0, updated_at: 0,
  },
} as any;

const suffix = crypto.randomUUID();
let userId = "";

async function seed(key: string | null, model: string | null, maxWait: number | null) {
  userId = `user-${suffix}-${crypto.randomUUID()}`;
  await env.DB.prepare(
    "INSERT INTO users (id, username, gemini_api_key, gemini_model, gemini_max_wait, updated_at) VALUES (?, 'amy', ?, ?, ?, 2)",
  ).bind(userId, key, model, maxWait).run();
}

/** DELETE with `race` landing in the window before the route's clear
 *  write — exactly between its read and its update. */
async function clear(race: (() => Promise<void>) | null = null) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (race && !raced && /^UPDATE users SET gemini_api_key = NULL/i.test(sql.trim())) {
        raced = true;
        await race();
      }
      return stmt.run();
    },
  });
  const db = {
    prepare: (sql: string) => wrap((env.DB as any).prepare(sql), sql),
    batch: (stmts: any[]) => (env.DB as any).batch(stmts.map((s) => s.__stmt ?? s)),
  };
  const request = new Request(`${origin}/v1/admin/users/${userId}/gemini-key`, {
    method: "DELETE",
  });
  const res = await handleAdmin(
    request, { DB: db, JWT_SECRET: "test-secret" } as any, session,
    new URL(request.url), origin, log, {} as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const userRow = () =>
  env.DB.prepare("SELECT gemini_api_key, gemini_model, gemini_max_wait FROM users WHERE id = ?")
    .bind(userId).first<any>();
const clearAudits = async () => {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'clear_gemini_key' AND target_id = ?",
  ).bind(userId).first<any>();
  return Number(row?.n ?? 0);
};

beforeAll(async () => {
  const db = env.DB;
  for (const t of ["users", "user_scopes", "staff_grants", "admin_audit"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE users (
    id TEXT PRIMARY KEY, username TEXT, gemini_api_key TEXT,
    gemini_model TEXT, gemini_max_wait INTEGER, updated_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE user_scopes (
    user_id TEXT, scope TEXT, granted_at INTEGER, granted_by TEXT)`).run();
  await db.prepare(`CREATE TABLE staff_grants (
    id TEXT PRIMARY KEY, user_id TEXT, cohort_id TEXT, role TEXT,
    granted_at INTEGER, granted_by TEXT, revoked_at INTEGER, revoked_by TEXT)`).run();
  await db.prepare(`CREATE TABLE admin_audit (
    id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
    detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
});

beforeEach(async () => {
  await seed("enc:old-key", "gemini-old", 30);
});

describe("admin Gemini-key clear claims the key it read (round 135)", () => {
  it("a new key saved in the window is not cleared unseen", async () => {
    const res = await clear(async () => {
      // The student's own save door: new key, model and max-wait.
      await env.DB.prepare(
        "UPDATE users SET gemini_api_key = 'enc:new-key', gemini_model = 'gemini-new', gemini_max_wait = 60, updated_at = 3 WHERE id = ?",
      ).bind(userId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("user_changed");
    const row = await userRow();
    expect(row.gemini_api_key).toBe("enc:new-key");
    expect(row.gemini_model).toBe("gemini-new");
    expect(row.gemini_max_wait).toBe(60);
    expect(await clearAudits()).toBe(0);
  });

  it("a model-only save in the window keeps its settings", async () => {
    const res = await clear(async () => {
      await env.DB.prepare(
        "UPDATE users SET gemini_model = 'gemini-new', gemini_max_wait = 90, updated_at = 3 WHERE id = ?",
      ).bind(userId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("user_changed");
    const row = await userRow();
    expect(row.gemini_api_key).toBe("enc:old-key");
    expect(row.gemini_model).toBe("gemini-new");
    expect(row.gemini_max_wait).toBe(90);
    expect(await clearAudits()).toBe(0);
  });

  it("a racing clear answers gone, not ok with a second audit", async () => {
    const res = await clear(async () => {
      await env.DB.prepare(
        "UPDATE users SET gemini_api_key = NULL, gemini_model = NULL, gemini_max_wait = NULL, updated_at = 3 WHERE id = ?",
      ).bind(userId).run();
    });
    expect(res.status).toBe(404);
    const row = await userRow();
    expect(row.gemini_api_key).toBeNull();
    expect(await clearAudits()).toBe(0);
  });

  it("an unraced clear still clears and audits once", async () => {
    const res = await clear();
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    const row = await userRow();
    expect(row.gemini_api_key).toBeNull();
    expect(row.gemini_model).toBeNull();
    expect(row.gemini_max_wait).toBeNull();
    expect(await clearAudits()).toBe(1);
  });

  it("clearing an account with no key stored is still refused", async () => {
    await seed(null, null, null);
    const res = await clear();
    expect(res.status).toBe(404);
    expect(await clearAudits()).toBe(0);
  });
});
