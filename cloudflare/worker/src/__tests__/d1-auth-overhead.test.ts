/**
 * Auth overhead: one scoped admin request used to pay eight D1 statements
 * before its handler ran — requireUser three times (reader, scope, handler)
 * plus loadAccountScope's five-statement batch (since folded to one
 * statement), two of which re-read the
 * user and session rows requireUser had just returned.
 *
 * The fix is per-Request only: memoize requireUser and loadAccountScope on
 * the Request, and let loadAccountScope skip the user/session reads when the
 * caller already holds that session. Nothing is cached across requests, so a
 * revoked session or grant still takes effect on the very next request —
 * the last test here pins that.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { requireUser } from "../shared/session";
import { loadAccountScope } from "../request-scope";
import type { Env } from "../env";

const db = (env as unknown as { DB: D1Database }).DB;
const JWT_SECRET = "auth-overhead-test-secret";
const suffix = crypto.randomUUID().slice(0, 8);
const USER = `u-auth-${suffix}`;
const SID = `s-auth-${suffix}`;

const enc = new TextEncoder();
function b64url(bytes: Uint8Array): string {
  let str = "";
  for (let i = 0; i < bytes.length; i += 0x8000) str += String.fromCharCode.apply(null, [...bytes.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(v))));
const hmacb64 = async (v: string) =>
  b64url(new Uint8Array(await crypto.subtle.sign(
    "HMAC",
    await crypto.subtle.importKey("raw", enc.encode(JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    enc.encode(v),
  )));

let token = "";

/** Wrap the real D1 so every prepare() is counted: one prepare is one
 *  statement, including the statements that make up a batch. */
function countingEnv() {
  let prepares = 0;
  const wrapped = {
    prepare: (sql: string) => { prepares += 1; return db.prepare(sql); },
    batch: (stmts: unknown[]) => db.batch(stmts as never),
  };
  return {
    env: { DB: wrapped, JWT_SECRET } as unknown as Env,
    count: () => prepares,
  };
}

beforeAll(async () => {
  const t = Date.now();
  await db.prepare(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, username TEXT, role TEXT, cohort_id TEXT,
    semester_id TEXT, email_verified_at INTEGER, created_at INTEGER, updated_at INTEGER
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER,
    created_at INTEGER, revoked_at INTEGER, last_seen_at INTEGER, active_cohort_id TEXT, active_semester_id TEXT
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS user_scopes (
    user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT,
    PRIMARY KEY (user_id, scope)
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS user_cohorts (
    user_id TEXT NOT NULL, cohort_id TEXT NOT NULL, role TEXT, left_at INTEGER,
    is_primary INTEGER NOT NULL DEFAULT 0, joined_at INTEGER, semester_id TEXT
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS semesters (
    id TEXT PRIMARY KEY, cohort_id TEXT
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS staff_grants (
    user_id TEXT NOT NULL, cohort_id TEXT, semester_id TEXT, role TEXT, revoked_at INTEGER
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS account_deletion_intents (
    user_id TEXT PRIMARY KEY, created_at INTEGER
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS user_semesters (
    user_id TEXT NOT NULL, semester_id TEXT NOT NULL, joined_at INTEGER, left_at INTEGER
  )`).run();
  await db.prepare("INSERT OR REPLACE INTO users (id, username, role, cohort_id, semester_id, email_verified_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(USER, USER, "admin", "default", "sem-1", t, t, t).run();
  await db.prepare("INSERT OR REPLACE INTO user_cohorts (user_id, cohort_id, role, left_at) VALUES (?,?,?,NULL)")
    .bind(USER, "default", "student").run();
  await db.prepare("INSERT OR REPLACE INTO staff_grants (user_id, cohort_id, role, revoked_at) VALUES (?,?,?,NULL)")
    .bind(USER, null, "instance_admin").run();
  await db.prepare("INSERT OR REPLACE INTO user_semesters (user_id, semester_id, joined_at, left_at) VALUES (?,?,?,NULL)")
    .bind(USER, "sem-1", t).run();
  const payload = b64url(enc.encode(JSON.stringify({ sub: USER, sid: SID, exp: Math.floor((t + 86400_000) / 1000) })));
  token = `${payload}.${await hmacb64(payload)}`;
  await db.prepare("INSERT OR REPLACE INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at, active_cohort_id) VALUES (?,?,?,?,?,NULL,?,?)")
    .bind(SID, USER, await sha256b64(token), t + 86400_000, t, t, "default").run();
});

function authedRequest() {
  return new Request("https://app.example/v1/admin/badges", { headers: { authorization: `Bearer ${token}` } });
}

describe("auth overhead (local D1)", () => {
  it("requireUser costs one statement per request, however many callers ask", async () => {
    const { env: counted, count } = countingEnv();
    const request = authedRequest();
    const [a, b, c] = await Promise.all([
      requireUser(request, counted),
      requireUser(request, counted),
      requireUser(request, counted),
    ]);
    const d = await requireUser(request, counted);
    expect(a?.user.id).toBe(USER);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(d).toBe(a);
    expect(count()).toBe(1);
  });

  it("loadAccountScope with a known session reads memberships, grants and semesters in one statement, once per request", async () => {
    const { env: counted, count } = countingEnv();
    const request = authedRequest();
    const session = await requireUser(request, counted);
    expect(session).not.toBeNull();
    const before = count();
    const opts = {
      request,
      known: {
        semesterId: session!.user.semester_id ?? null,
        emailVerified: session!.user.email_verified_at != null,
        activeCohortId: session!.activeCohortId,
      },
    };
    const rows = await loadAccountScope(counted, USER, SID, opts);
    const again = await loadAccountScope(counted, USER, SID, opts);
    expect(again).toBe(rows);
    expect(rows.memberships).toEqual([{ cohortId: "default", role: "student", isPrimary: false, semesterId: null }]);
    expect(rows.grants).toEqual([{ cohortId: null, semesterId: null, role: "instance_admin" }]);
    expect(rows.semesterId).toBe("sem-1");
    expect(rows.semesterHistory).toEqual(["sem-1"]);
    expect(rows.emailVerified).toBe(true);
    expect(rows.activeCohortId).toBe("default");
    expect(count() - before).toBe(1);
  });

  it("loadAccountScope without a known session still reads everything in one statement, and matches the known-session answer", async () => {
    const { env: counted, count } = countingEnv();
    const rows = await loadAccountScope(counted, USER, SID);
    expect(count()).toBe(1);
    expect(rows.semesterId).toBe("sem-1");
    expect(rows.emailVerified).toBe(true);
    expect(rows.activeCohortId).toBe("default");
  });

  it("nothing is cached across requests: a revoked session fails on the next request", async () => {
    const { env: counted } = countingEnv();
    const first = await requireUser(authedRequest(), counted);
    expect(first?.user.id).toBe(USER);
    await db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").bind(Date.now(), SID).run();
    try {
      expect(await requireUser(authedRequest(), counted)).toBeNull();
    } finally {
      await db.prepare("UPDATE sessions SET revoked_at = NULL WHERE id = ?").bind(SID).run();
    }
  });
});
