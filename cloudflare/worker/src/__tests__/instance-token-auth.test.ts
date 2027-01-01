/**
 * The operator's desktop app authenticates to the two instance endpoints
 * with an admin-scope API token kept in the OS credential vault. That token
 * must open exactly those two routes: an admin token records the version and
 * reads the content-backup state, a content_admin or revoked token is
 * refused, and the same admin token gets nothing elsewhere in /v1/admin.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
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

const suffix = crypto.randomUUID();
const ADMIN_ID = `u-admin-${suffix}`;
const CA_ID = `u-ca-${suffix}`;
const ADMIN_TOKEN = `osler_mcp_admin-${suffix}`;
const CA_TOKEN = `osler_mcp_ca-${suffix}`;
const REVOKED_TOKEN = `osler_mcp_revoked-${suffix}`;
const READ_BOUND_TOKEN = `osler_mcp_readbound_${suffix}`;
const SYSTEM_BOUND_TOKEN = `osler_mcp_sysbound_${suffix}`;

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
const env = { ...testEnv, JWT_SECRET: "instance-token-test-secret", ALLOWED_ORIGIN: "https://app.example" } as any;

async function call(token: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: "https://app.example", "cf-connecting-ip": "203.0.113.10" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(
    new Request(`https://worker.example${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    ctx,
  );
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

beforeAll(async () => {
  const db = testEnv.DB;
  const t = Date.now();
  await db.prepare(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 1, email_verified_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS user_scopes (user_id TEXT NOT NULL, scope TEXT NOT NULL, granted_at INTEGER NOT NULL, granted_by TEXT, PRIMARY KEY (user_id, scope))`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, prefix TEXT, token_hash TEXT, scopes TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
  await db.prepare("INSERT OR REPLACE INTO users (id, username, display_name, role, cohort_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .bind(ADMIN_ID, `admin-${suffix}`, "Admin", "admin", "default", t, t).run();
  await db.prepare("INSERT OR REPLACE INTO users (id, username, display_name, role, cohort_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .bind(CA_ID, `ca-${suffix}`, "Content Admin", "student", "default", t, t).run();
  await adoptCohortSchema(db);
  await backfillCohortScope(db);
  await db.prepare("INSERT OR REPLACE INTO user_scopes (user_id, scope, granted_at) VALUES (?,?,?)")
    .bind(CA_ID, "content_admin", t).run();
  const seedToken = async (id: string, userId: string, token: string, scopes: string, revoked: number | null) => {
    await db.prepare("INSERT OR REPLACE INTO api_tokens (id, user_id, name, prefix, token_hash, scopes, created_at, expires_at, revoked_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(id, userId, "upgrade runner", token.slice(0, 16), await sha256b64(token), scopes, t, null, revoked).run();
  };
  await seedToken(`tok-admin-${suffix}`, ADMIN_ID, ADMIN_TOKEN, "admin", null);
  await seedToken(`tok-ca-${suffix}`, CA_ID, CA_TOKEN, "content_admin", null);
  await seedToken(`tok-revoked-${suffix}`, ADMIN_ID, REVOKED_TOKEN, "admin", t);
  // Token-binding columns (0077): a permissions-only binding keeps
  // admin scope, so only the route's own group check can refuse it.
  for (const col of ["cohort_id TEXT", "semester_id TEXT", "permissions TEXT"]) {
    await db.prepare(`ALTER TABLE api_tokens ADD COLUMN ${col}`).run().catch(() => undefined);
  }
  await seedToken(`tok-readbound-${suffix}`, ADMIN_ID, READ_BOUND_TOKEN, "admin", null);
  await seedToken(`tok-sysbound-${suffix}`, ADMIN_ID, SYSTEM_BOUND_TOKEN, "admin", null);
  await db.prepare("UPDATE api_tokens SET permissions = ? WHERE id = ?")
    .bind(JSON.stringify(["read"]), `tok-readbound-${suffix}`).run();
  await db.prepare("UPDATE api_tokens SET permissions = ? WHERE id = ?")
    .bind(JSON.stringify(["system"]), `tok-sysbound-${suffix}`).run();
});

describe("instance endpoints with an API token", () => {
  it("an admin token reads the version and records a new one", async () => {
    const before = await call(ADMIN_TOKEN, "GET", "/v1/admin/instance/version");
    expect(before.status).toBe(200);
    const recorded = await call(ADMIN_TOKEN, "PUT", "/v1/admin/instance/version", {
      version: "v9.9.9",
      note: "native upgrade runner",
    });
    expect(recorded.status).toBe(200);
    expect(recorded.json.version).toBe("v9.9.9");
    const after = await call(ADMIN_TOKEN, "GET", "/v1/admin/instance/version");
    expect(after.json.instanceVersion).toBe("v9.9.9");
  });

  it("an admin token reads the content-backup state", async () => {
    const res = await call(ADMIN_TOKEN, "GET", "/v1/admin/instance/content-backup");
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(typeof res.json.binding).toBe("boolean");
  });

  it("an admin token may not restore over the live bucket", async () => {
    for (const action of ["restore", "restore-dry-run", "restore-abandon"]) {
      const res = await call(ADMIN_TOKEN, "POST", "/v1/admin/instance/content-backup", { action, runId: "run-1" });
      expect(res.status, action).toBe(403);
    }
  });

  it("a gzipped restore is refused: the guard reads the body the handler's way", async () => {
    // The handler decodes gzip (readJson); a guard that parsed the raw body
    // would see no action here and wave the restore through.
    const gzipped = await new Response(
      new Blob([JSON.stringify({ action: "restore", runId: "run-1" })]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer();
    const res = await worker.fetch(
      new Request("https://worker.example/v1/admin/instance/content-backup", {
        method: "POST",
        headers: {
          origin: "https://app.example",
          "cf-connecting-ip": "203.0.113.10",
          authorization: `Bearer ${ADMIN_TOKEN}`,
          "content-type": "application/json",
          "content-encoding": "gzip",
        },
        body: gzipped,
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(403);
  });

  it("an unknown or future action is refused: the token's list is an allowlist", async () => {
    for (const action of ["delete-everything", "restore-v2", "", 42, null]) {
      const res = await call(ADMIN_TOKEN, "POST", "/v1/admin/instance/content-backup", { action, runId: "run-1" });
      expect(res.status, JSON.stringify(action)).toBe(403);
    }
    // The actions the runner actually names still pass the guard: chunk on a
    // run that does not exist is the handler's 409, not the guard's 403.
    const chunk = await call(ADMIN_TOKEN, "POST", "/v1/admin/instance/content-backup", { action: "chunk", runId: "no-such-run" });
    expect(chunk.status).not.toBe(403);
  });

  it("a content_admin token is refused on both routes", async () => {
    for (const [method, path, body] of [
      ["GET", "/v1/admin/instance/version", undefined],
      ["PUT", "/v1/admin/instance/version", { version: "v9.9.10" }],
      ["GET", "/v1/admin/instance/content-backup", undefined],
      ["POST", "/v1/admin/instance/content-backup", { action: "start" }],
    ] as const) {
      const res = await call(CA_TOKEN, method, path, body);
      expect([401, 403], `${method} ${path}`).toContain(res.status);
    }
  });

  it("a revoked admin token is refused", async () => {
    const res = await call(REVOKED_TOKEN, "GET", "/v1/admin/instance/version");
    expect([401, 403]).toContain(res.status);
  });

  it("the admin token opens nothing else in the admin namespace", async () => {
    for (const path of ["/v1/admin/users", "/v1/admin/health", "/v1/admin/tokens"]) {
      const res = await call(ADMIN_TOKEN, "GET", path);
      expect([401, 403], path).toContain(res.status);
    }
  });

  it("a permissions-bound token without the system group is refused on both routes", async () => {
    for (const [method, path, body] of [
      ["GET", "/v1/admin/instance/version", undefined],
      ["PUT", "/v1/admin/instance/version", { version: "v9.9.11" }],
      ["GET", "/v1/admin/instance/content-backup", undefined],
      ["POST", "/v1/admin/instance/content-backup", { action: "start" }],
    ] as const) {
      const res = await call(READ_BOUND_TOKEN, method, path, body);
      expect([401, 403], `${method} ${path}`).toContain(res.status);
    }
  });

  it("a system-group bound token still opens the routes", async () => {
    const res = await call(SYSTEM_BOUND_TOKEN, "GET", "/v1/admin/instance/version");
    expect(res.status).toBe(200);
  });

  it("no token at all is still refused", async () => {
    const res = await call(null, "GET", "/v1/admin/instance/version");
    expect([401, 403]).toContain(res.status);
  });
});
