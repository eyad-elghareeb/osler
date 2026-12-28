/**
 * Efficiency round 4 — statement counts on three hot paths, measured with a
 * counting wrapper over the real local D1 (one prepare = one statement,
 * including the statements inside a batch):
 *
 * 1. Scope resolution: every scoped request paid a 3-statement batch
 *    (memberships + grants + semesters), 5 without a known session.
 *    One UNION ALL statement answers all of it — same rows billed.
 * 2. Paid content: the route verdict and the bucket guard each read the
 *    caller's entitlements, so one paid file cost two identical reads.
 *    A per-Request memo shares the one read; nothing crosses requests,
 *    so a revoked grant still bites on the next request.
 * 3. Sync push: each pushed kind was fetched with its own SELECT, and
 *    segmented kinds were then re-read (payloads and gunzip included)
 *    for the unchanged-segment comparison. The batch reader the pull
 *    path already uses answers both in one SELECT.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { loadAccountScope } from "../request-scope";
import { blockedPacksFor, packAccessFor, paidGuardBucket, type ContentReader } from "../pack-access";
import { parseBillingSettings } from "../entitlements";
import { applySyncPush } from "../sync-store";
import type { Env } from "../env";

const db = (env as unknown as { DB: D1Database }).DB;
const suffix = crypto.randomUUID().slice(0, 8);
const USER = `u-eff4-${suffix}`;
const SID = `s-eff4-${suffix}`;

function countingDb(match: (sql: string) => boolean) {
  let prepares = 0;
  const wrapped = {
    prepare: (sql: string) => { if (match(sql)) prepares += 1; return db.prepare(sql); },
    batch: (stmts: unknown[]) => db.batch(stmts as never),
  } as unknown as D1Database;
  return { wrapped, count: () => prepares, reset: () => { prepares = 0; } };
}

beforeAll(async () => {
  await db.prepare(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, username TEXT, role TEXT, cohort_id TEXT,
    semester_id TEXT, email_verified_at INTEGER, created_at INTEGER, updated_at INTEGER
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER,
    created_at INTEGER, revoked_at INTEGER, last_seen_at INTEGER, active_cohort_id TEXT, active_semester_id TEXT
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS user_cohorts (
    user_id TEXT NOT NULL, cohort_id TEXT NOT NULL, role TEXT, left_at INTEGER,
    is_primary INTEGER NOT NULL DEFAULT 0, joined_at INTEGER, semester_id TEXT
  )`).run();
  await db.prepare("CREATE TABLE IF NOT EXISTS semesters (id TEXT PRIMARY KEY, cohort_id TEXT)").run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS staff_grants (
    user_id TEXT NOT NULL, cohort_id TEXT, semester_id TEXT, role TEXT, revoked_at INTEGER
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS user_semesters (
    user_id TEXT NOT NULL, semester_id TEXT NOT NULL, joined_at INTEGER, left_at INTEGER
  )`).run();
  const t = Date.now();
  await db.prepare("INSERT OR REPLACE INTO users (id, username, role, cohort_id, semester_id, email_verified_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(USER, USER, "student", "61", "61-s9", t, t, t).run();
  // Two memberships: the primary must sort first even though it joined later.
  await db.prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, left_at, is_primary, joined_at, semester_id) VALUES (?,?,?,NULL,0,?,NULL)")
    .bind(USER, "mrcp", "student", t - 1000).run();
  await db.prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, left_at, is_primary, joined_at, semester_id) VALUES (?,?,?,NULL,1,?,?)")
    .bind(USER, "61", "teacher", t, "61-s9").run();
  await db.prepare("INSERT INTO user_cohorts (user_id, cohort_id, role, left_at, is_primary, joined_at, semester_id) VALUES (?,?,?,?,0,?,NULL)")
    .bind(USER, "left-batch", "student", t, t).run();
  await db.prepare("INSERT INTO staff_grants (user_id, cohort_id, role, revoked_at) VALUES (?,?,?,NULL)")
    .bind(USER, "61", "batch_admin").run();
  await db.prepare("INSERT INTO staff_grants (user_id, cohort_id, role, revoked_at) VALUES (?,?,?,?)")
    .bind(USER, null, "instance_admin", t).run();
  await db.prepare("INSERT OR REPLACE INTO semesters (id, cohort_id) VALUES (?,?)").bind("61-s9", "61").run();
  await db.prepare("INSERT INTO user_semesters (user_id, semester_id, joined_at, left_at) VALUES (?,?,?,NULL)")
    .bind(USER, "61-s9", t).run();
  await db.prepare("INSERT OR REPLACE INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at, active_cohort_id) VALUES (?,?,?,?,?,NULL,?,?)")
    .bind(SID, USER, "hash", t + 86400_000, t, t, "mrcp").run();
});

describe("scope resolution is one statement", () => {
  it("known session: memberships, grants and semesters in a single read, order preserved", async () => {
    const { wrapped, count } = countingDb(() => true);
    const rows = await loadAccountScope({ DB: wrapped } as unknown as Env, USER, SID, {
      request: new Request("https://app.example/v1/content/x"),
      known: { semesterId: "61-s9", emailVerified: true, activeCohortId: "mrcp" },
    });
    expect(count()).toBe(1);
    expect(rows.memberships).toEqual([
      { cohortId: "61", role: "teacher", isPrimary: true, semesterId: "61-s9" },
      { cohortId: "mrcp", role: "student", isPrimary: false, semesterId: null },
    ]);
    expect(rows.grants).toEqual([{ cohortId: "61", semesterId: null, role: "batch_admin" }]);
    expect(rows.semesterHistory).toEqual(["61-s9"]);
    expect(rows.semesterCohorts).toEqual({ "61-s9": "61" });
    expect(rows.activeCohortId).toBe("mrcp");
  });

  it("unknown session: user and session rows ride the same statement", async () => {
    const { wrapped, count } = countingDb(() => true);
    const rows = await loadAccountScope({ DB: wrapped } as unknown as Env, USER, SID);
    expect(count()).toBe(1);
    expect(rows.semesterId).toBe("61-s9");
    expect(rows.emailVerified).toBe(true);
    expect(rows.activeCohortId).toBe("mrcp");
    expect(rows.memberships).toHaveLength(2);
  });
});

describe("paid verdict and bucket guard share one entitlement read per request", () => {
  const BILLING = parseBillingSettings({
    plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD", packIds: ["qbank/cardio"] }],
    paidPacks: ["qbank/cardio"],
  });
  const reader: ContentReader = { kind: "student", userId: USER, role: "student", cohort: "61", semester: "61-s9" };

  beforeAll(async () => {
    await db.prepare("DROP TABLE IF EXISTS entitlements").run();
    await db.prepare(`CREATE TABLE entitlements (
      id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL,
      kind TEXT NOT NULL, item_key TEXT NOT NULL, cohort_id TEXT, semester_id TEXT,
      source TEXT NOT NULL DEFAULT 'manual', note TEXT, granted_by TEXT,
      granted_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT
    )`).run();
    await db.prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, cohort_id, semester_id, granted_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(`g-${suffix}`, "user", USER, "pack", "qbank/cardio", "61", null, Date.now()).run();
  });

  it("verdict + blocked list + guard get = one entitlements statement; a new request re-reads", async () => {
    const { wrapped, count } = countingDb((sql) => sql.includes("FROM entitlements"));
    const request = new Request("https://app.example/v1/content/qbank/cardio/questions.json");
    const scope = { cohortId: "61", semesterId: "61-s9" };
    const verdict = await packAccessFor({ db: wrapped, reader, contentPath: "qbank/cardio/questions.json", billing: BILLING, scope, request });
    expect(verdict.allowed).toBe(true);
    const blocked = await blockedPacksFor({ db: wrapped, reader, billing: BILLING, scope, request });
    expect(blocked.size).toBe(0);
    const bucket = paidGuardBucket(
      { get: async () => ({ body: "bytes" }) } as never,
      { db: wrapped, reader: async () => reader, billing: BILLING, scope, request },
    );
    expect(await bucket.get("content-files/qbank/cardio/questions.json")).not.toBeNull();
    expect(count()).toBe(1);

    // Nothing crosses requests: revoke, and the very next request is refused.
    await db.prepare("UPDATE entitlements SET revoked_at = ? WHERE id = ?").bind(Date.now(), `g-${suffix}`).run();
    try {
      const next = await packAccessFor({
        db: wrapped, reader, contentPath: "qbank/cardio/questions.json", billing: BILLING, scope,
        request: new Request("https://app.example/v1/content/qbank/cardio/questions.json"),
      });
      expect(next.allowed).toBe(false);
      expect(count()).toBe(2);
    } finally {
      await db.prepare("UPDATE entitlements SET revoked_at = NULL WHERE id = ?").bind(`g-${suffix}`).run();
    }
  });
});

describe("sync push reads its documents once", () => {
  it("a 3-kind push (one segmented) costs two progress_documents SELECTs, not five", async () => {
    await db.prepare("CREATE TABLE IF NOT EXISTS progress_documents (user_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, compressed INTEGER NOT NULL DEFAULT 0, raw_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, record_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, kind))").run();
    await db.prepare("ALTER TABLE progress_documents ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0").run().catch(() => {});
    await db.prepare("CREATE TABLE IF NOT EXISTS sync_document_snapshots (user_id TEXT NOT NULL, kind TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, kind))").run();
    const user = { id: `eff4-sync-${suffix}`, sync_shard: 1 } as never;
    const body = (n: number) => ({
      qbank: { records: { [`q${n}`]: { id: `q${n}`, updatedAt: n } } },
      notes: { records: { [`n${n}`]: { id: `n${n}`, updatedAt: n } } },
      tracker: { records: { [`t${n}`]: { id: `t${n}`, updatedAt: n } } },
    });
    // Warm the shard-schema memo so the probe counts only the push itself.
    await applySyncPush(env as never, user, body(1), { waitUntil: () => {} });
    const { wrapped, count } = countingDb((sql) => /SELECT[^;]*FROM progress_documents/i.test(sql));
    const pushed = await applySyncPush({ ...(env as object), DB: wrapped } as never, user, body(2), { waitUntil: () => {} });
    expect(pushed.response.qbank.updatedAt).toBeGreaterThan(0);
    expect(pushed.response.notes.updatedAt).toBeGreaterThan(0);
    expect(pushed.response.tracker.updatedAt).toBeGreaterThan(0);
    expect(count()).toBe(2);
  });
});
