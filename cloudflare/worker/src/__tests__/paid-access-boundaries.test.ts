/**
 * Paid-access boundaries.
 *
 * Every case here is one door onto published content, driven through the real
 * Worker (`worker.fetch`), the real routes and a real D1 — not through a stub
 * of the rule. The pack under test is the same in all of them:
 *
 *   qbank/paid-pack   listed in worker.billing.paidPacks, granted to u-rich
 *
 * Before the pack-access module existed, only the first door refused; the rest
 * served the pack, with answers, to a free account or to a guest. Each test
 * below therefore fails on that tree and passes on this one — the failing
 * behaviour is asserted as a refusal, not as "some error".
 *
 * The unit cases at the bottom (the bucket guard, reveal, token scope) exercise
 * the pieces directly, because they are decisions rather than routes.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { clearR2JsonMemo, resetCacheFlags } from "../caching";
import { clearQuestionStatsMemo } from "../analytics";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { clearPublishedCache } from "../search-index";
import { packAccessForUid, paidGuardBucket } from "../pack-access";
import { scopedStatsUid } from "../question-stats-write";
import { EMPTY_BILLING, type BillingSettings } from "../entitlements";
import { ACCESS_OPEN } from "../access";
import { EMPTY_COHORTS } from "../tenant";
import { mintGuestToken } from "../guest-credential";
import { findTool, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import worker from "../index";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";

const enc = new TextEncoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let str = "";
  for (let i = 0; i < arr.length; i += 0x8000) str += String.fromCharCode.apply(null, [...arr.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(await crypto.subtle.digest("SHA-256", enc.encode(v)));
const hmacb64 = async (v: string, secret: string) =>
  b64url(
    await crypto.subtle.sign(
      "HMAC",
      await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
      enc.encode(v),
    ),
  );

const JWT_SECRET = "test-secret-for-paid-access-boundaries";
const ALLOWED = "https://app.example";
const GEMINI_KEY = b64url(new Uint8Array(32).fill(7));

const PAID_PACK = "qbank/paid-pack";
const PAID_UID = "pk-paid";
const FREE_PACK = "qbank/free-pack";
const FREE_UID = "pk-free";

const packBody = (marker: string) =>
  JSON.stringify({
    questions: [{ id: "q1", question: `Which enzyme is deficient in the ${marker} pack?`, options: ["A", "B"], correct: 0, explanation: `EXPLANATION-${marker}` }],
  });

const CONFIG = JSON.stringify({
  site: { name: "Osler" },
  worker: {
    access: { mode: "open" },
    cohorts: { default: "default", hosts: { "d2027.example.com": "2027" } },
    billing: {
      plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD / month", packIds: [PAID_PACK] }],
      paidPacks: [PAID_PACK],
    },
  },
});

// The shape buildFolderNode actually writes: every node — leaf included —
// carries items: [], a trailing-slash path, files, images, fileMeta and
// counts. The fixture used to omit `items`, which is exactly the shape the
// manifest filter handled; real manifests leaked the paid node whole.
const QBANK_MANIFEST = JSON.stringify({
  category: "qbank",
  items: [
    {
      title: "Paid pack", uid: PAID_UID, type: "quiz", path: "paid-pack/",
      files: ["pack.json"], images: ["paid-cover.png"], items: [], packCount: 1,
      fileMeta: { "pack.json": { meta: { questionCount: 40 }, size: 1234 } },
      questionCount: 40, itemCount: 40,
    },
    {
      title: "Free pack", uid: FREE_UID, type: "quiz", path: "free-pack/",
      files: ["pack.json"], images: [], items: [], packCount: 1,
      fileMeta: { "pack.json": { meta: { questionCount: 1 }, size: 100 } },
      questionCount: 1, itemCount: 1,
    },
  ],
});

function makeContent(config: string = CONFIG, prefix = "") {
  // Through worker.fetch the scope binds CONTENT under tenants/<batch>/ for
  // every batch, the default included, so the instance fixture seeds its
  // objects there. The unit cases below drive the bucket guard and the MCP
  // tool directly with the logical keys those layers are handed, unprefixed.
  const store = new Map<string, string>([
    ["_osler.config.json", config],
    [`${prefix}content-files/${PAID_PACK}/pack.json`, packBody("paid")],
    [`${prefix}content-files/${FREE_PACK}/pack.json`, packBody("free")],
    [`${prefix}content-manifests/qbank/manifest.json`, QBANK_MANIFEST],
  ]);
  return {
    store,
    bucket: {
      get: async (key: string) =>
        store.has(key)
          ? {
              text: async () => store.get(key)!,
              body: new Response(store.get(key)!).body,
              httpMetadata: {},
              arrayBuffer: async () => enc.encode(store.get(key)!),
            }
          : null,
      head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e1" } : null),
      put: async (key: string, value: any) => void store.set(key, typeof value === "string" ? value : String(value)),
      delete: async (key: string) => void store.delete(key),
      list: async (opts: { prefix?: string } = {}) => ({
        objects: [...store.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((key) => ({ key })),
        truncated: false,
        delimitedPrefixes: [],
      }),
    },
  };
}

async function seed(db: D1Database) {
  for (const table of ["users", "user_scopes", "sessions", "api_tokens", "entitlements", "content_edit_events"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  await db
    .prepare(
      `CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`,
    )
    .run();
  await db
    .prepare(`CREATE TABLE user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`)
    .run();
  await db
    .prepare(
      `CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE entitlements (id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, kind TEXT NOT NULL, item_key TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', note TEXT, granted_by TEXT, granted_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, revoked_by TEXT)`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE content_edit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, pack_uid TEXT NOT NULL, pack_title TEXT NOT NULL, category TEXT NOT NULL, content_version TEXT NOT NULL, changes_json TEXT NOT NULL, changed_total INTEGER NOT NULL, created_at INTEGER NOT NULL, cohort_id TEXT NOT NULL DEFAULT 'default')`,
    )
    .run();
  const t = Date.now();
  const user = (id: string, name: string, role: string) =>
    db
      .prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(id, name, name, role, "default", 1, t, t)
      .run();
  await user("u-free", "free1", "user");
  await user("u-rich", "rich1", "user");
  await user("u-staff", "staff1", "admin");
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
}

async function sessionToken(db: D1Database, userId: string, role = "user") {
  const sid = `s-${userId}`;
  const t = Date.now();
  const payload = b64url(enc.encode(JSON.stringify({ sub: userId, sid, role, exp: Math.floor((t + 7 * 86400_000) / 1000) })));
  const token = `${payload}.${await hmacb64(payload, JWT_SECRET)}`;
  await db
    .prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, revoked_at, last_seen_at) VALUES (?,?,?,?,?,NULL,?)")
    .bind(sid, userId, await sha256b64(token), t + 7 * 86400_000, t, t)
    .run();
  return token;
}

async function mcpToken(db: D1Database, userId: string, scope = "student") {
  const raw = `osler_mcp_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  await db
    .prepare("INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, scopes, created_at, expires_at, revoked_at) VALUES (?,?,?,?,?,?,?,NULL,NULL)")
    .bind(`tok-${userId}`, userId, "Study assistant", raw.slice(0, 16), await sha256b64(raw), scope, Date.now())
    .run();
  return raw;
}

function makeEnv(db: D1Database, content: ReturnType<typeof makeContent>) {
  return { DB: db, CONTENT: content.bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED, GEMINI_ENCRYPTION_KEY: GEMINI_KEY } as any;
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

function call(env: any, path: string, init: RequestInit = {}) {
  return worker.fetch(
    new Request(`https://worker.example${path}`, {
      ...init,
      headers: { origin: ALLOWED, "cf-connecting-ip": "203.0.113.9", ...(init.headers as any) },
    }),
    env,
    ctx,
  );
}

async function mcpCall(env: any, token: string, name: string, args: Record<string, unknown>) {
  const res = await call(env, "/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  return { status: res.status, text };
}

/** A fresh instance for one test: config cache, plan cache and the manifest
 *  cache are all module-level, and a test that leaves one behind makes the
 *  next one lie. */
async function instance(config: string = CONFIG) {
  const db = testEnv.DB as unknown as D1Database;
  resetCacheFlags();
  invalidateWorkerPlan();
  clearPublishedCache();
  clearR2JsonMemo();
  clearQuestionStatsMemo();
  const content = makeContent(config, "tenants/default/");
  const env = makeEnv(db, content);
  await seed(db);
  return { db, content, env };
}

/* ─────────────────────────── the content route ──────────────────────────── */

describe("the paid gate on the content route", () => {
  it("refuses a guest, refuses an unentitled student, serves an entitled one", async () => {
    const { db, env } = await instance();

    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const asGuest = await call(env, `/v1/content/${PAID_PACK}/pack.json?g=${encodeURIComponent(guest!.token)}`);
    expect(asGuest.status).toBe(403);
    expect(await asGuest.json()).toMatchObject({ code: "pack_needs_account" });

    const free = await sessionToken(db, "u-free");
    const asFree = await call(env, `/v1/content/${PAID_PACK}/pack.json`, { headers: { authorization: `Bearer ${free}` } });
    expect(asFree.status).toBe(403);
    expect(await asFree.json()).toMatchObject({ code: "pack_requires_purchase" });

    const rich = await sessionToken(db, "u-rich");
    await db
      .prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at) VALUES (?,?,?,?,?,?,?)")
      .bind("e1", "user", "u-rich", "pack", PAID_PACK, "manual", Date.now())
      .run();
    const asRich = await call(env, `/v1/content/${PAID_PACK}/pack.json`, { headers: { authorization: `Bearer ${rich}` } });
    expect(asRich.status).toBe(200);
    expect(await asRich.text()).toContain("EXPLANATION-paid");
  });

  it("still serves the free pack to a guest", async () => {
    const { env } = await instance();
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const res = await call(env, `/v1/content/${FREE_PACK}/pack.json?g=${encodeURIComponent(guest!.token)}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("EXPLANATION-free");
  });
});

/* ─────────────────────────────── the MCP door ───────────────────────────── */

describe("the MCP door onto the same pack", () => {
  it("refuses question_read on a paid pack the account holds no grant for", async () => {
    const { db, env } = await instance();
    const token = await mcpToken(db, "u-free");
    const { status, text } = await mcpCall(env, token, "question_read", {
      category: "qbank",
      packPath: "paid-pack",
      count: 5,
      reveal: true,
    });
    expect(status).toBe(200); // JSON-RPC carries the refusal in the result
    expect(text).toContain("paid plan");
    expect(text).not.toContain("EXPLANATION-paid");
  });

  it("serves the paid pack to an account that holds the grant", async () => {
    const { db, env } = await instance();
    await db
      .prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at) VALUES (?,?,?,?,?,?,?)")
      .bind("e2", "user", "u-rich", "pack", PAID_PACK, "manual", Date.now())
      .run();
    const token = await mcpToken(db, "u-rich");
    const { status, text } = await mcpCall(env, token, "question_read", {
      category: "qbank",
      packPath: "paid-pack",
      count: 5,
    });
    expect(status).toBe(200);
    expect(text).toContain("deficient in the paid pack");
    // stems only: reveal was not asked for
    expect(text).not.toContain("EXPLANATION-paid");
  });

  it("does not list a paid pack in content_search", async () => {
    const { db, env } = await instance();
    const token = await mcpToken(db, "u-free");
    const { text } = await mcpCall(env, token, "content_search", { query: "pack" });
    expect(text).toContain("Free pack");
    expect(text).not.toContain("Paid pack");
  });
});

/* ───────────────────────────── search and manifests ─────────────────────── */

async function seedSearchIndex(db: D1Database) {
  for (const table of ["search_docs", "search_fts", "search_state"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  await db
    .prepare(
      `CREATE TABLE search_docs (id INTEGER PRIMARY KEY, doc_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, category TEXT NOT NULL, pack_uid TEXT NOT NULL, pack_title TEXT NOT NULL, item_id TEXT, item_index INTEGER, lang TEXT, title TEXT NOT NULL, title_fold TEXT NOT NULL, snippet TEXT NOT NULL, updated_at INTEGER NOT NULL, cohort_id TEXT NOT NULL DEFAULT 'default', semester_id TEXT)`,
    )
    .run();
  await db.prepare(`CREATE VIRTUAL TABLE search_fts USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2')`).run();
  await db
    .prepare(
      `CREATE TABLE search_state (cohort_id TEXT NOT NULL DEFAULT 'default', semester_id TEXT NOT NULL DEFAULT '', category TEXT NOT NULL, indexed_at INTEGER, doc_count INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, last_error TEXT, content_version TEXT, capped_packs INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (cohort_id, category))`,
    )
    .run();
  await db.prepare("INSERT INTO search_state (cohort_id, category, indexed_at, doc_count, dirty) VALUES ('default','qbank',?,2,0)").bind(Date.now()).run();
  const doc = (id: number, uid: string, title: string, packTitle: string) =>
    db
      .prepare(
        "INSERT INTO search_docs (id, doc_key, kind, category, pack_uid, pack_title, item_id, item_index, lang, title, title_fold, snippet, updated_at, cohort_id) VALUES (?,?,'question','qbank',?,?,'q1',1,'en',?,?,?,?,'default')",
      )
      .bind(id, `question:qbank:${uid}:q1`, uid, packTitle, title, title.toLowerCase(), title, Date.now())
      .run();
  await doc(1, PAID_UID, "Which enzyme is deficient in the paid pack?", "Paid pack");
  await doc(2, FREE_UID, "Which enzyme is deficient in the free pack?", "Free pack");
  for (const [rowid, title] of [
    [1, "which enzyme is deficient in the paid pack"],
    [2, "which enzyme is deficient in the free pack"],
  ] as const) {
    await db.prepare("INSERT INTO search_fts (rowid, title, body) VALUES (?, ?, '')").bind(rowid, title).run();
  }
}

describe("the list-shaped answers", () => {
  it("keeps a paid pack out of search results, for a guest and for a free student", async () => {
    const { db, env } = await instance();
    await seedSearchIndex(db);

    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const guestSearch = await call(env, `/v1/search?q=enzyme&g=${encodeURIComponent(guest!.token)}`);
    const guestBody = await guestSearch.text();
    expect(guestSearch.status).toBe(200);
    expect(guestBody).toContain("free pack");
    expect(guestBody).not.toContain("paid pack");

    const free = await sessionToken(db, "u-free");
    const studentSearch = await call(env, `/v1/search?q=enzyme`, { headers: { authorization: `Bearer ${free}` } });
    const studentBody = await studentSearch.text();
    expect(studentSearch.status).toBe(200);
    expect(studentBody).toContain("free pack");
    expect(studentBody).not.toContain("paid pack");
  });

  it("drops the paid pack's node from the manifest and from the edit-event feed", async () => {
    const { db, env } = await instance();
    await db
      .prepare("INSERT INTO content_edit_events (pack_uid, pack_title, category, content_version, changes_json, changed_total, created_at) VALUES (?,?,?,?,?,?,?)")
      .bind(PAID_UID, "Paid pack", "qbank", "v1", JSON.stringify([{ qid: "q1", stem: "Which enzyme...", changes: [] }]), 1, Date.now())
      .run();
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const g = `g=${encodeURIComponent(guest!.token)}`;

    const manifest = await call(env, `/v1/content-manifests/qbank/manifest.json?${g}`);
    const manifestText = await manifest.text();
    expect(manifest.status).toBe(200);
    expect(manifestText).toContain("Free pack");
    // No paid metadata in any field: title, uid, path, image, counts.
    for (const leaked of ["Paid pack", PAID_UID, "paid-pack", "paid-cover.png", '"questionCount":40']) {
      expect(manifestText).not.toContain(leaked);
    }

    // A same-scope student with no grant gets the same omission.
    const free = await sessionToken(db, "u-free");
    const studentManifest = await call(env, `/v1/content-manifests/qbank/manifest.json`, {
      headers: { authorization: `Bearer ${free}` },
    });
    const studentText = await studentManifest.text();
    expect(studentManifest.status).toBe(200);
    expect(studentText).toContain("Free pack");
    for (const leaked of ["Paid pack", PAID_UID, "paid-pack", "paid-cover.png", '"questionCount":40']) {
      expect(studentText).not.toContain(leaked);
    }

    const events = await call(env, `/v1/content/edit-events?since=0&${g}`);
    const eventsText = await events.text();
    expect(events.status).toBe(200);
    expect(eventsText).not.toContain("Paid pack");
  });

  it("shows the paid node to entitled and cohort-entitled students, never to a guest", async () => {
    const { db, env } = await instance();
    const manifestFor = async (init: RequestInit = {}) => {
      const res = await call(env, `/v1/content-manifests/qbank/manifest.json`, init);
      expect(res.status).toBe(200);
      return res.text();
    };

    // Personally entitled.
    await db
      .prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at) VALUES (?,?,?,?,?,?,?)")
      .bind("e-manifest-rich", "user", "u-rich", "pack", PAID_PACK, "manual", Date.now())
      .run();
    const rich = await sessionToken(db, "u-rich");
    expect(await manifestFor({ headers: { authorization: `Bearer ${rich}` } })).toContain("Paid pack");

    // Cohort-entitled: every student of the batch is covered…
    await db
      .prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at) VALUES (?,?,?,?,?,?,?)")
      .bind("e-manifest-cohort", "cohort", "default", "pack", PAID_PACK, "manual", Date.now())
      .run();
    const free = await sessionToken(db, "u-free");
    expect(await manifestFor({ headers: { authorization: `Bearer ${free}` } })).toContain("Paid pack");

    // …but a guest credential carries no grants, cohort grant or not.
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const guestText = await manifestFor({ headers: { "x-osler-guest": guest!.token } });
    expect(guestText).toContain("Free pack");
    expect(guestText).not.toContain("Paid pack");
    expect(guestText).not.toContain(PAID_UID);
  });

  it("shows staff everything", async () => {
    const { db, env } = await instance();
    await seedSearchIndex(db);
    const staff = await sessionToken(db, "u-staff", "admin");
    const manifest = await call(env, `/v1/content-manifests/qbank/manifest.json`, { headers: { authorization: `Bearer ${staff}` } });
    expect(await manifest.text()).toContain("Paid pack");
    const search = await call(env, `/v1/search?q=enzyme`, { headers: { authorization: `Bearer ${staff}` } });
    expect(await search.text()).toContain("paid pack");
  });
});

/* ────────────────────────── the qbank stats door ────────────────────────── */

/** Peer choice counters for the paid and free packs, above the min-sample
 *  gate, so an ungated read has real percentages to leak (90/10 paid). */
async function seedChoiceStats(db: D1Database) {
  for (const table of ["question_choice_stats", "question_choice_stats_cache"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  await db
    .prepare(
      `CREATE TABLE question_choice_stats (uid TEXT NOT NULL, qid TEXT NOT NULL, choice INTEGER NOT NULL, options_count INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (uid, qid, choice))`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE question_choice_stats_cache (uid TEXT NOT NULL PRIMARY KEY, stats TEXT NOT NULL, percentages TEXT NOT NULL, computed_at INTEGER NOT NULL, source_max_updated INTEGER NOT NULL, min_sample INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`,
    )
    .run();
  const row = (uid: string, choice: number, count: number) =>
    db
      .prepare("INSERT INTO question_choice_stats (uid, qid, choice, options_count, count, updated_at) VALUES (?, 'q1', ?, 2, ?, ?)")
      .bind(uid, choice, count, Date.now())
      .run();
  // Stored under the scope-prefixed key the routes write/read.
  await row(scopedStatsUid("default", null, PAID_UID), 0, 9);
  await row(scopedStatsUid("default", null, PAID_UID), 1, 1);
  await row(scopedStatsUid("default", null, FREE_UID), 0, 5);
  await row(scopedStatsUid("default", null, FREE_UID), 1, 5);
}

describe("the qbank stats door onto the same pack", () => {
  it("refuses a guest and an unentitled student who know the paid pack uid", async () => {
    const { db, env } = await instance();
    await seedChoiceStats(db);

    // Indistinguishable from a uid no manifest publishes: this door has no
    // purchase prompt to show, so a distinct 403 would be an oracle that
    // confirms the paid pack exists (the manifest no longer names it).
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const unknown = await call(env, `/v1/qbank/stats?uid=pk-withdrawn&g=${encodeURIComponent(guest!.token)}`);
    const unknownBody = await unknown.text();
    expect(unknown.status).toBe(404);

    const asGuest = await call(env, `/v1/qbank/stats?uid=${PAID_UID}&g=${encodeURIComponent(guest!.token)}`);
    expect(asGuest.status).toBe(404);
    const guestBody = await asGuest.text();
    expect(guestBody).toBe(unknownBody);
    expect(guestBody).not.toContain("percentages");
    expect(guestBody).not.toContain("90");

    const free = await sessionToken(db, "u-free");
    const asFree = await call(env, `/v1/qbank/stats?uid=${PAID_UID}`, { headers: { authorization: `Bearer ${free}` } });
    expect(asFree.status).toBe(404);
    const freeBody = await asFree.text();
    expect(freeBody).toBe(unknownBody);
    expect(freeBody).not.toContain("percentages");
    expect(freeBody).not.toContain("90");
  });

  it("serves the paid pack's percentages to an entitled student and to staff", async () => {
    const { db, env } = await instance();
    await seedChoiceStats(db);
    await db
      .prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at) VALUES (?,?,?,?,?,?,?)")
      .bind("e-stats", "user", "u-rich", "pack", PAID_PACK, "manual", Date.now())
      .run();

    const rich = await sessionToken(db, "u-rich");
    const asRich = await call(env, `/v1/qbank/stats?uid=${PAID_UID}`, { headers: { authorization: `Bearer ${rich}` } });
    expect(asRich.status).toBe(200);
    expect(await asRich.text()).toContain("90");

    const staff = await sessionToken(db, "u-staff", "admin");
    const asStaff = await call(env, `/v1/qbank/stats?uid=${PAID_UID}`, { headers: { authorization: `Bearer ${staff}` } });
    expect(asStaff.status).toBe(200);
    expect(await asStaff.text()).toContain("90");
  });

  it("still serves a free pack's percentages to a guest", async () => {
    const { db, env } = await instance();
    await seedChoiceStats(db);
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const res = await call(env, `/v1/qbank/stats?uid=${FREE_UID}&g=${encodeURIComponent(guest!.token)}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("percentages");
  });

  it("does not serve stats for a uid no manifest publishes, on a selling instance", async () => {
    // A withdrawn paid pack leaves its counters behind; its uid must not
    // keep answering just because the manifest node is gone.
    const { db, env } = await instance();
    await seedChoiceStats(db);
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const res = await call(env, `/v1/qbank/stats?uid=pk-withdrawn&g=${encodeURIComponent(guest!.token)}`);
    expect(res.status).toBe(404);
  });

  // The write door is the same door: a report names its pack only by uid, so
  // without the verdict a guest or unentitled student who knows a paid uid
  // could stuff that pack's peer percentages (and mint counters for a uid no
  // manifest publishes) even though they cannot read them back.
  const reportStats = (env: any, uid: string, init: RequestInit = {}) =>
    call(env, "/v1/qbank/stats", {
      ...init,
      method: "POST",
      headers: { "content-type": "application/json", ...(init.headers as any) },
      body: JSON.stringify({ uid, answers: [["q1", 1, 2]] }),
    });
  const choiceCount = async (db: D1Database, uid: string, choice: number) =>
    (await db.prepare("SELECT count FROM question_choice_stats WHERE uid = ? AND qid = 'q1' AND choice = ?").bind(scopedStatsUid("default", null, uid), choice).first<{ count: number }>())?.count ?? null;

  it("refuses a stats report for the paid pack from a guest and an unentitled student, writing nothing", async () => {
    const { db, env } = await instance();
    await seedChoiceStats(db);

    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    // Same answer as an unpublished uid (below): no existence oracle.
    const unknown = await reportStats(env, "pk-withdrawn", { headers: { "x-osler-guest": guest!.token } });
    const unknownBody = await unknown.text();
    expect(unknown.status).toBe(404);

    const asGuest = await reportStats(env, PAID_UID, { headers: { "x-osler-guest": guest!.token } });
    expect(asGuest.status).toBe(404);
    expect(await asGuest.text()).toBe(unknownBody);

    const free = await sessionToken(db, "u-free");
    const asFree = await reportStats(env, PAID_UID, { headers: { authorization: `Bearer ${free}` } });
    expect(asFree.status).toBe(404);
    expect(await asFree.text()).toBe(unknownBody);

    // Neither refusal moved the paid pack's counters.
    expect(await choiceCount(db, PAID_UID, 1)).toBe(1);
    expect(await choiceCount(db, PAID_UID, 0)).toBe(9);
  });

  it("accepts a stats report for the paid pack from an entitled student and from staff", async () => {
    const { db, env } = await instance();
    await seedChoiceStats(db);
    await db
      .prepare("INSERT INTO entitlements (id, subject_type, subject_id, kind, item_key, source, granted_at) VALUES (?,?,?,?,?,?,?)")
      .bind("e-stats-post", "user", "u-rich", "pack", PAID_PACK, "manual", Date.now())
      .run();

    const rich = await sessionToken(db, "u-rich");
    const asRich = await reportStats(env, PAID_UID, { headers: { authorization: `Bearer ${rich}` } });
    expect(asRich.status).toBe(200);
    expect(await asRich.json()).toMatchObject({ ok: true, accepted: 1 });

    const staff = await sessionToken(db, "u-staff", "admin");
    const asStaff = await reportStats(env, PAID_UID, { headers: { authorization: `Bearer ${staff}` } });
    expect(asStaff.status).toBe(200);
    expect(await asStaff.json()).toMatchObject({ ok: true, accepted: 1 });

    expect(await choiceCount(db, PAID_UID, 1)).toBe(3);
  });

  it("still accepts a guest stats report for a free pack", async () => {
    const { db, env } = await instance();
    await seedChoiceStats(db);
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const res = await reportStats(env, FREE_UID, { headers: { "x-osler-guest": guest!.token } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, accepted: 1 });
    expect(await choiceCount(db, FREE_UID, 1)).toBe(6);
  });

  it("does not accept a stats report for a uid no manifest publishes, on a selling instance", async () => {
    const { db, env } = await instance();
    await seedChoiceStats(db);
    const guest = await mintGuestToken(env, undefined, "guest-aid", "default");
    const res = await reportStats(env, "pk-withdrawn", { headers: { "x-osler-guest": guest!.token } });
    expect(res.status).toBe(404);
    expect(await choiceCount(db, "pk-withdrawn", 1)).toBeNull();
  });
});

/* ─────────────────────────── the public config view ─────────────────────── */

describe("the public config", () => {
  it("publishes prices and plan names, but not the cohort hosts or the paid pack ids", async () => {
    const { env } = await instance();
    const res = await call(env, "/v1/config");
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.site).toEqual({ name: "Osler" });
    expect(body.worker.billing.plans[0].priceLabel).toBe("2 USD / month");
    expect(body.worker.billing.plans[0].name).toBe("Pro");
    expect(body.worker.billing.plans[0].packIds).toBeUndefined();
    expect(body.worker.billing.paidPacks).toBeUndefined();
    expect(body.worker.cohorts).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("d2027.example.com");
    expect(JSON.stringify(body)).not.toContain(PAID_PACK);
  });
});

/* ───────────────────────── the guest renewal chain ──────────────────────── */

describe("guest credentials on an invite-only instance", () => {
  const INVITE_CONFIG = JSON.stringify({ worker: { access: { mode: "invite", allowGuests: false } } });

  it("refuses a cold mint but keeps a device inside, and stops the chain at the horizon", async () => {
    const { env } = await instance(INVITE_CONFIG);

    const cold = await call(env, "/v1/guest/token", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(cold.status).toBe(403);

    const fresh = await mintGuestToken(env, undefined, "device-aid", "default");
    const renewed = await call(env, "/v1/guest/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh: fresh!.token }),
    });
    expect(renewed.status).toBe(200);

    // A chain older than the operator's horizon is over — that is what stops a
    // shared link from being a permanent key.
    const old = await mintGuestToken(env, undefined, "device-aid", "default", Date.now() - 181 * 86_400_000);
    const exhausted = await call(env, "/v1/guest/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh: old!.token }),
    });
    expect(exhausted.status).toBe(403);
    expect(await exhausted.json()).toMatchObject({ code: "guest_chain_expired" });
  });

  it("leaves an open instance's renewals exactly as they were", async () => {
    const { env } = await instance();
    const old = await mintGuestToken(env, undefined, "device-aid", "default", Date.now() - 1_000 * 86_400_000);
    const res = await call(env, "/v1/guest/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh: old!.token }),
    });
    expect(res.status).toBe(200);
  });
});

/* ───────────────────────────── unit: the guard ──────────────────────────── */

describe("the bucket guard", () => {
  const billing: BillingSettings = {
    plans: [],
    paidPacks: [PAID_PACK],
    protection: EMPTY_BILLING.protection,
  };
  const db = () => testEnv.DB as unknown as D1Database;

  it("hides a paid key from a student with no grant and shows it to staff", async () => {
    const content = makeContent();
    const student = paidGuardBucket(content.bucket as any, {
      db: db(),
      billing,
      reader: async () => ({ kind: "student", userId: "u-free", role: "user", cohort: "default" }),
    });
    expect(await (student as any).get(`content-files/${PAID_PACK}/pack.json`)).toBeNull();
    expect(await (student as any).get(`content-files/${FREE_PACK}/pack.json`)).not.toBeNull();

    const staff = paidGuardBucket(content.bucket as any, {
      db: db(),
      billing,
      reader: async () => ({ kind: "staff", userId: "u-staff", role: "admin", cohort: "default" }),
    });
    expect(await (staff as any).get(`content-files/${PAID_PACK}/pack.json`)).not.toBeNull();
  });

  it("drops a paid key out of a listing", async () => {
    const content = makeContent();
    const guarded = paidGuardBucket(content.bucket as any, {
      db: db(),
      billing,
      reader: async () => ({ kind: "anonymous", userId: null, role: null, cohort: null }),
    });
    const listed = await (guarded as any).list({ prefix: "content-files/qbank/" });
    const keys = (listed.objects ?? []).map((o: any) => o.key);
    expect(keys).toContain(`content-files/${FREE_PACK}/pack.json`);
    expect(keys).not.toContain(`content-files/${PAID_PACK}/pack.json`);
  });

  it("is the same bucket when the instance sells nothing", async () => {
    const content = makeContent();
    const guarded = paidGuardBucket(content.bucket as any, {
      db: db(),
      billing: EMPTY_BILLING,
      reader: async () => ({ kind: "anonymous", userId: null, role: null, cohort: null }),
    });
    expect(guarded).toBe(content.bucket);
  });
});

/* ──────────────────────── unit: the uid verdict ─────────────────────────── */

describe("packAccessForUid", () => {
  const blocked = new Set([PAID_PACK]);
  const paths = (entries: [string, Map<string, string> | null][]) => new Map(entries);

  it("judges a uid by its worst mapping across categories", () => {
    const verdict = packAccessForUid(PAID_UID, blocked, paths([
      ["flashcard", new Map([[PAID_UID, "free-deck"]])],
      ["qbank", new Map([[PAID_UID, "paid-pack"]])],
    ]));
    expect(verdict).toEqual({ verdict: "blocked", packId: PAID_PACK });
  });

  it("fails closed when a manifest could not be read, even for a free mapping", () => {
    expect(packAccessForUid(FREE_UID, blocked, paths([
      ["qbank", new Map([[FREE_UID, "free-pack"]])],
      ["library", null],
    ]))).toEqual({ verdict: "unavailable", packId: null });
  });

  it("calls an unpublished uid unknown and a free pack open", () => {
    const maps = paths([["qbank", new Map([[FREE_UID, "free-pack"]])]]);
    expect(packAccessForUid("pk-gone", blocked, maps)).toEqual({ verdict: "unknown", packId: null });
    expect(packAccessForUid(FREE_UID, blocked, maps)).toEqual({ verdict: "open", packId: FREE_PACK });
  });

  it("is open without a manifest when nothing is blocked", () => {
    expect(packAccessForUid(PAID_UID, new Set(), paths([["qbank", null]]))).toEqual({ verdict: "open", packId: null });
  });
});

/* ──────────────────────────── unit: reveal ──────────────────────────────── */

function toolCtx(over: Partial<McpCtx> = {}, sessions: any[] = []): McpCtx {
  const content = makeContent();
  const store = content.store;
  return {
    env: { DB: testEnv.DB as any, CONTENT: content.bucket } as any,
    userId: "u-free",
    username: "free1",
    tokenId: "tok-free",
    scope: "student",
    role: "user",
    cohortId: "default",
    log: { info() {}, warn() {}, error() {} } as any,
    audit: async () => {},
    r2Get: async (key: string) => store.get(key) ?? null,
    r2GetBinary: async () => null,
    r2Put: async (key: string, text: any) => void store.set(key, typeof text === "string" ? text : String(text)),
    r2Delete: async (key: string) => void store.delete(key),
    r2List: async (prefix: string, limit?: number) => ({
      keys: [...store.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit ?? 100),
      truncated: false,
    }),
    ledger: ledgerFrom({}),
    draftKey: (base: string) => `${base}/draft.json`,
    pendingKey: (base: string) => `${base}/pending.json`,
    publishedKey: (base: string) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => "u1",
    syncRead: async () => ({ docs: { sessions: { updatedAt: 1, records: Object.fromEntries(sessions.map((s, i) => [`s${i}`, s])) } }, quota: { usedBytes: 0, limitBytes: 1 } }),
    ...over,
  } as McpCtx;
}

describe("reveal is a review affordance", () => {
  beforeEach(() => {
    // No billing at all: this rule is about answer keys, not about money.
    __setWorkerPlanForTests(false, 0, ACCESS_OPEN, EMPTY_COHORTS, new Set(), null, EMPTY_BILLING);
  });

  const run = async (ctxIn: McpCtx, args: Record<string, unknown>) => {
    const tool = findTool("question_read")!;
    const out: any = await tool.run(ctxIn, args);
    return JSON.parse(JSON.stringify(out));
  };

  it("withholds answers from a student with no session for the pack", async () => {
    const out = await run(toolCtx(), { category: "qbank", packPath: "free-pack", reveal: true });
    expect(out.revealWithheld).toContain("no finished session");
    expect(out.stems[0].explanation).toBeUndefined();
    expect(out.stems[0].correct).toBeUndefined();
  });

  it("gives them to a student who has attempted the pack", async () => {
    const out = await run(toolCtx({}, [{ packUid: FREE_UID, completedAt: Date.now(), answeredCount: 3 }]), {
      category: "qbank",
      packPath: "free-pack",
      reveal: true,
    });
    expect(out.revealWithheld).toBeUndefined();
    expect(out.stems[0].explanation).toBe("EXPLANATION-free");
  });

  it("always gives them to staff", async () => {
    const out = await run(toolCtx({ scope: "admin", role: "admin", userId: "u-staff" }), {
      category: "qbank",
      packPath: "free-pack",
      reveal: true,
    });
    expect(out.stems[0].explanation).toBe("EXPLANATION-free");
  });
});

/* ─────────────────────────── unit: token scope ──────────────────────────── */

describe("an API token is stored as the scope it actually is", () => {
  it("a content_admin asking for admin gets content_admin", async () => {
    const { db, env } = await instance();
    // The tier lives in a scope row: `UPDATE users SET role='content_admin'` is
    // the write the baseline schema refuses, and no instance can hold it.
    await db.prepare("INSERT OR REPLACE INTO user_scopes (user_id, scope, granted_at, granted_by) VALUES ('u-free', 'content_admin', ?, 'test')").bind(Date.now()).run();
    const token = await sessionToken(db, "u-free", "content_admin");
    const res = await call(env, "/v1/admin/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "agent", scope: "admin" }),
    });
    const body = await res.json() as any;
    expect(res.status).toBe(201);
    expect(body.scope).toBe("content_admin");
  });
});

/* ───────────────────────── the live search path ─────────────────────────── */

describe("the live search path", () => {
  // A second, privileged /v1/search handler (users + audit types) used to sit
  // behind the content one and never ran. Its deletion belongs to the refactor
  // that removed it; what this pins is the property that mattered: the search a
  // student can reach answers with content and never with a user directory.
  it("answers with content only, never with the user table", async () => {
    const { env } = await instance();
    const res = await call(env, "/v1/search?q=a&types=users");
    // No content credential, so the content search refuses. What matters is
    // that the answer is not a user directory.
    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).not.toContain("username");
    expect(body).not.toContain("display_name");
  });
});

/* ─────────────── unknown billing on a cold isolate ─────────────── */

describe("billing config unreadable on a cold isolate", () => {
  it("content doors answer a retryable 503 instead of opening paid packs; health stays up", async () => {
    const { db, env } = await instance("{corrupt json");
    const free = await sessionToken(db, "u-free");
    const headers = { authorization: `Bearer ${free}` };

    const paid = await call(env, `/v1/content/${PAID_PACK}/pack.json`, { headers });
    expect(paid.status).toBe(503);
    expect(await paid.json()).toMatchObject({ code: "billing_config_unavailable" });
    expect(paid.headers.get("retry-after")).toBeTruthy();

    const manifest = await call(env, "/v1/content-manifests/qbank/manifest.json", { headers });
    expect(manifest.status).toBe(503);

    const search = await call(env, "/v1/search?q=cardio", { headers });
    expect(search.status).toBe(503);

    const health = await call(env, "/v1/health");
    expect(health.status).toBe(200);
  });

  it("a fresh instance with no config document is known-empty and serves content", async () => {
    const { db, content, env } = await instance();
    content.store.delete("_osler.config.json");
    const free = await sessionToken(db, "u-free");
    const res = await call(env, `/v1/content/${FREE_PACK}/pack.json`, {
      headers: { authorization: `Bearer ${free}` },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("free");
  });

  it("the bucket guard denies content-files while billing is unknown", async () => {
    await instance("{corrupt json");
    const content = makeContent();
    invalidateWorkerPlan();
    const guarded = paidGuardBucket(content.bucket as any, {
      db: testEnv.DB as any,
      reader: async () => ({ kind: "student", userId: "u-free", role: "user", cohort: "default" }) as any,
    });
    expect(await guarded.get(`content-files/${PAID_PACK}/pack.json`)).toBeNull();
    expect(await guarded.get(`content-files/${FREE_PACK}/pack.json`)).toBeNull();
    // Beside the pack tree, reads still answer (the route gate is the 503).
    expect(await guarded.get("content-manifests/qbank/manifest.json")).not.toBeNull();
  });
});
