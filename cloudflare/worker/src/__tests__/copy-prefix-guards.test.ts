/**
 * A folder copy must not destroy what is already there, and must not publish
 * half of itself.
 *
 * copy-prefix is the one content write that goes around the guards every
 * publish obeys: no ownership check, no live-divergence check, no move guard.
 * It used to PUT every destination key unconditionally, so a copy onto an
 * existing pack's folder replaced that pack's live body for students, left no
 * record of what it replaced, and made the result live by regenerating the
 * destination manifest. And because the destination manifest is rebuilt by any
 * publish in that category - not only by the copy finishing - a copy that
 * stopped halfway could reach students through an unrelated publish.
 *
 * These cases drive the real Worker (worker.fetch), the real routes and a real
 * D1, with a stub content bucket so the keys are visible.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { findTool, type McpCtx } from "../mcp/tools";
import { ledgerFrom } from "../backfill-scope";
import { invalidateWorkerPlan } from "../worker-plan";
import worker from "../index";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";
import { approvalIdFrom, approveInDb } from "./mcp-approval-helper";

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

const JWT_SECRET = "test-secret-for-copy-prefix";
const ALLOWED = "https://app.example";

const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" } } });

function makeContent(extra: Record<string, string> = {}, prefix = "") {
  // Through worker.fetch the scope binds CONTENT under tenants/<batch>/, so
  // the HTTP fixture seeds and asserts there; the MCP tool cases below are
  // handed the bucket their caller already scoped, with logical keys.
  const store = new Map<string, string>([
    ["_osler.config.json", CONFIG],
    ...Object.entries(extra).map(([key, value]) => [`${prefix}${key}`, value] as [string, string]),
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
              customMetadata: {},
              arrayBuffer: async () => enc.encode(store.get(key)!),
            }
          : null,
      head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e1" } : null),
      put: async (key: string, value: any) =>
        void store.set(key, typeof value === "string" ? value : await new Response(value).text()),
      delete: async (key: string) => void store.delete(key),
      list: async (opts: { prefix?: string; limit?: number } = {}) => {
        const keys = [...store.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort();
        const limited = typeof opts.limit === "number" ? keys.slice(0, opts.limit) : keys;
        return {
          objects: limited.map((key) => ({ key, size: store.get(key)!.length, etag: "e1" })),
          truncated: limited.length < keys.length,
          cursor: limited.length ? limited[limited.length - 1] : undefined,
          delimitedPrefixes: [],
        };
      },
    },
  };
}

const makeContentScoped = (extra: Record<string, string> = {}) => makeContent(extra, "tenants/default/");

async function seed(db: D1Database) {
  for (const table of ["users", "sessions"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  await db
    .prepare(
      `CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`,
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER)`,
    )
    .run();
  const t = Date.now();
  await db
    .prepare("INSERT INTO users (id, username, display_name, role, cohort_id, sync_shard, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind("u-admin", "admin1", "admin1", "admin", "default", 1, t, t)
    .run();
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

async function adminEnv(content: ReturnType<typeof makeContent>) {
  const env = { ...testEnv, DB: testEnv.DB, CONTENT: content.bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
  await seed(env.DB);
  const token = await sessionToken(env.DB, "u-admin", "admin");
  return { env, token };
}

function post(env: any, token: string, path: string, body: unknown) {
  return call(env, path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  resetCacheFlags();
  invalidateWorkerPlan();
});

const DEST = "content-files/qbank/live-pack";
const SRC = "content-files/qbank/source-pack";

describe("copy-prefix does not destroy what is already there", () => {
  it("leaves an existing destination key alone and says how many it skipped", async () => {
    const content = makeContentScoped({
      [`${SRC}/pack.json`]: '{"questions":[{"id":"new"}]}',
      [`${DEST}/pack.json`]: '{"questions":[{"id":"LIVE"}]}',
    });
    const { env, token } = await adminEnv(content);
    const res = await post(env, token, "/v1/admin/content/copy-prefix", { from: `${SRC}/`, to: `${DEST}/`, limit: 1 });
    const body = await res.json<any>();

    expect(res.status).toBe(200);
    expect(body.copied).toBe(0);
    expect(body.skippedExisting).toBe(1);
    expect(body.warning).toMatch(/already existed/i);
    // The live body is untouched - the whole point.
    expect(content.store.get(`tenants/default/${DEST}/pack.json`)).toContain("LIVE");
  });

  it("replaces it only when the caller says overwrite, and counts what it replaced", async () => {
    const content = makeContentScoped({
      [`${SRC}/pack.json`]: '{"questions":[{"id":"new"}]}',
      [`${DEST}/pack.json`]: '{"questions":[{"id":"LIVE"}]}',
    });
    const { env, token } = await adminEnv(content);
    const res = await post(env, token, "/v1/admin/content/copy-prefix", { from: `${SRC}/`, to: `${DEST}/`, limit: 1, overwrite: true });
    const body = await res.json<any>();

    expect(res.status).toBe(200);
    expect(body.copied).toBe(1);
    expect(body.overwritten).toBe(1);
    expect(body.skippedExisting).toBe(0);
    expect(content.store.get(`tenants/default/${DEST}/pack.json`)).toContain('"new"');
  });

  it("copies a fresh key without complaint", async () => {
    const content = makeContentScoped({ [`${SRC}/pack.json`]: '{"questions":[]}' });
    const { env, token } = await adminEnv(content);
    const body = await (await post(env, token, "/v1/admin/content/copy-prefix", { from: `${SRC}/`, to: `${DEST}/`, limit: 1 })).json<any>();
    expect(body.copied).toBe(1);
    expect(body.skippedExisting).toBe(0);
    expect(content.store.has(`tenants/default/${DEST}/pack.json`)).toBe(true);
  });
});

describe("a half-finished copy cannot be published", () => {
  it("marks the destination and refuses a manifest rebuild until it finishes", async () => {
    // More source keys than one run can copy, so the run stops incomplete.
    const source: Record<string, string> = {};
    for (let i = 0; i < 40; i++) source[`${SRC}/pack-${i}.json`] = `{"questions":[{"id":"q${i}"}]}`;
    const content = makeContentScoped(source);
    const { env, token } = await adminEnv(content);

    const copy = await (await post(env, token, "/v1/admin/content/copy-prefix", { from: `${SRC}/`, to: `${DEST}/`, limit: 5 })).json<any>();
    expect(copy.complete).toBe(false);
    expect(content.store.has(`tenants/default/${DEST}/.copy-incomplete`)).toBe(true);

    const rebuild = await post(env, token, "/v1/admin/content/regenerate-manifest", { prefix: "content-files/qbank/" });
    const rebuildBody = await rebuild.json<any>();
    expect(rebuild.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(rebuildBody)).toMatch(/unfinished/i);
  });

  it("clears the marker when the copy is abandoned, so the category can be rebuilt again", async () => {
    const source: Record<string, string> = {};
    for (let i = 0; i < 40; i++) source[`${SRC}/pack-${i}.json`] = `{"questions":[{"id":"q${i}"}]}`;
    const content = makeContentScoped(source);
    const { env, token } = await adminEnv(content);

    await post(env, token, "/v1/admin/content/copy-prefix", { from: `${SRC}/`, to: `${DEST}/`, limit: 5 });
    expect(content.store.has(`tenants/default/${DEST}/.copy-incomplete`)).toBe(true);

    const abandoned = await (await post(env, token, "/v1/admin/content/copy-prefix", { from: `${SRC}/`, to: `${DEST}/`, abandon: true })).json<any>();
    expect(abandoned.abandoned).toBe(true);
    expect(content.store.has(`tenants/default/${DEST}/.copy-incomplete`)).toBe(false);

    const rebuild = await post(env, token, "/v1/admin/content/regenerate-manifest", { prefix: "content-files/qbank/" });
    expect(JSON.stringify(await rebuild.json<any>())).not.toMatch(/unfinished/i);
  });

  it("clears the marker when the copy completes", async () => {
    const content = makeContentScoped({ [`${SRC}/pack.json`]: '{"questions":[]}' });
    const { env, token } = await adminEnv(content);
    const body = await (await post(env, token, "/v1/admin/content/copy-prefix", { from: `${SRC}/`, to: `${DEST}/`, limit: 5 })).json<any>();
    expect(body.complete).toBe(true);
    expect(content.store.has(`tenants/default/${DEST}/.copy-incomplete`)).toBe(false);
  });
});

/**
 * The MCP surface is the one an assistant reaches without opening the admin
 * panel, so it gets the same three cases as the HTTP route. Both loops were
 * changed identically; this drives the other one.
 */
function mcpCtx(content: ReturnType<typeof makeContent>, audits: any[] = []): McpCtx {
  return {
    env: { DB: testEnv.DB as any, CONTENT: content.bucket } as any,
    userId: "u-admin",
    username: "admin1",
    tokenId: "tok-admin",
    scope: "admin",
    role: "admin",
    cohortId: "default",
    log: { info() {}, warn() {}, error() {} } as any,
    audit: async (action: string, subject: string | null, detail: any) => void audits.push({ action, subject, detail }),
    r2Get: async () => null,
    r2GetBinary: async () => null,
    r2Put: async () => {},
    r2Delete: async () => {},
    r2List: async () => ({ keys: [], truncated: false }),
    ledger: ledgerFrom({}),
    draftKey: (base: string) => `${base}/draft.json`,
    pendingKey: (base: string) => `${base}/pending.json`,
    publishedKey: (base: string) => `${base}/published.json`,
    validateContent: () => [],
    uuid: () => "u1",
  } as unknown as McpCtx;
}

async function mcpCopy(content: ReturnType<typeof makeContent>, args: Record<string, unknown>, audits: any[] = []) {
  const tool = findTool("copy_prefix")!;
  const out: any = await tool.run(mcpCtx(content, audits), args);
  return JSON.parse(JSON.stringify(out));
}

describe("copy_prefix through the MCP surface", () => {
  it("leaves an existing destination key alone and counts it", async () => {
    const content = makeContent({
      [`${SRC}/pack.json`]: '{"questions":[{"id":"new"}]}',
      [`${DEST}/pack.json`]: '{"questions":[{"id":"LIVE"}]}',
    });
    const audits: any[] = [];
    const out = await mcpCopy(content, { from: `${SRC}/`, to: `${DEST}/`, limit: 5 }, audits);

    expect(out.copied).toBe(0);
    expect(out.skippedExisting).toBe(1);
    expect(out.warning).toMatch(/already existed/i);
    expect(content.store.get(`${DEST}/pack.json`)).toContain("LIVE");
    expect(audits[0].detail.skippedExisting).toBe(1);
    expect(audits[0].detail.overwrite).toBe(false);
  });

  it("replaces it only with the overwrite flag, and records the count", async () => {
    const content = makeContent({
      [`${SRC}/pack.json`]: '{"questions":[{"id":"new"}]}',
      [`${DEST}/pack.json`]: '{"questions":[{"id":"LIVE"}]}',
    });
    const audits: any[] = [];
    // Overwrite destroys live files, so the MCP spelling parks for
    // human approval first (2027-01-01); nothing is replaced until
    // a human approves and the agent re-calls with the approval id.
    const args = { from: `${SRC}/`, to: `${DEST}/`, limit: 5, overwrite: true };
    const parked = await mcpCopy(content, args, audits).then(
      () => null,
      (e: any) => String(e?.message ?? e),
    );
    expect(parked).toContain("HUMAN APPROVAL REQUIRED");
    expect(content.store.get(`${DEST}/pack.json`)).toContain("LIVE");
    const approvalId = approvalIdFrom(parked!)!;
    await approveInDb(testEnv.DB as any, approvalId);
    const out = await mcpCopy(content, { ...args, approvalId }, audits);

    expect(out.copied).toBe(1);
    expect(out.overwritten).toBe(1);
    expect(out.skippedExisting).toBe(0);
    expect(content.store.get(`${DEST}/pack.json`)).toContain('"new"');
    const copyAudit = audits.find((a) => a.action === "mcp_copy_prefix");
    expect(copyAudit.detail.overwritten).toBe(1);
    expect(copyAudit.detail.overwrite).toBe(true);
  });

  it("copies a fresh key and clears its in-flight marker when it finishes", async () => {
    const content = makeContent({ [`${SRC}/pack.json`]: '{"questions":[]}' });
    const out = await mcpCopy(content, { from: `${SRC}/`, to: `${DEST}/`, limit: 5 });
    expect(out.complete).toBe(true);
    expect(out.copied).toBe(1);
    expect(content.store.has(`${DEST}/pack.json`)).toBe(true);
    expect(content.store.has(`${DEST}/.copy-incomplete`)).toBe(false);
  });

  it("leaves the marker behind when it stops halfway, so the category cannot be rebuilt", async () => {
    const source: Record<string, string> = {};
    for (let i = 0; i < 40; i++) source[`${SRC}/pack-${i}.json`] = `{"questions":[{"id":"q${i}"}]}`;
    const content = makeContent(source);
    const out = await mcpCopy(content, { from: `${SRC}/`, to: `${DEST}/`, limit: 5 });
    expect(out.complete).toBe(false);
    expect(content.store.has(`${DEST}/.copy-incomplete`)).toBe(true);
  });
});
