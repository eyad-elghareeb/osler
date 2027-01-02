/**
 * Security lane A (auth/session/account), round 2:
 *  1. MCP OAuth consent: a custom-scheme redirect whose HOST spells this
 *     site (`evilapp://app.example/cb`) is not this site. Own-ness is the
 *     origin (scheme + host + port), on the page and on the worker, so the
 *     typed-host confirmation and the warning styling cannot be dressed
 *     down by putting our hostname behind someone else's scheme.
 *  2. Google handoff: the ticket is bound to the browser that started the
 *     flow (a nonce the client stores before leaving for Google and the
 *     callback echoes in the fragment). A bound ticket presented without
 *     its nonce — the login-CSRF / session-fixation link — does not
 *     consume. The client likewise refuses a fragment whose nonce is not
 *     the one it stored.
 *  3. Google handoff consume spends the ticket BEFORE minting: parallel
 *     consumes of one ticket mint exactly one session, instead of every
 *     racer minting an orphan session that evicts the user's devices.
 *  4. clientIp trusts forwarding headers only on a loopback request host:
 *     on a public host a caller-supplied X-Forwarded-For must not become
 *     the rate-limit / login-lockout identity.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { resetCacheFlags } from "../caching";
import { invalidateWorkerPlan, __setWorkerPlanForTests } from "../worker-plan";
import { ACCESS_OPEN } from "../access";
import { EMPTY_BILLING } from "../entitlements";
import { clientIp } from "../http";
import { handleAuthorizePost, type McpOAuthHost } from "../mcp/oauth";
import {
  consentOwnOrigin,
  consentRedirectLabel,
  needsTypedHostConfirmation,
} from "@/lib/osler/mcp-consent";
import {
  cloudAuthBindFromHash,
  googleHandoffBindMatches,
} from "@/lib/osler/google-handoff";
import worker from "../index";
import { adoptCohortSchema, backfillCohortScope } from "./helpers/schema";

const enc = new TextEncoder();
function b64url(bytes: Uint8Array): string {
  let str = "";
  for (let i = 0; i < bytes.length; i += 0x8000) str += String.fromCharCode.apply(null, [...bytes.subarray(i, i + 0x8000)]);
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
const sha256b64 = async (v: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(v))));

const JWT_SECRET = "auth-session-r2-test-secret";
const ALLOWED = "https://app.example";
const suffix = crypto.randomUUID().slice(0, 8);
const B1 = `b1-${suffix}`;
const USER = `u-r2-${suffix}`;
const CONFIG = JSON.stringify({ site: { name: "Osler" }, worker: { access: { mode: "open" }, cohorts: { default: B1, hosts: {} } } });
const store = new Map<string, string>([["_osler.config.json", CONFIG]]);
const bucket = {
  get: async (key: string) => (store.has(key) ? { text: async () => store.get(key)!, body: new Response(store.get(key)!).body, httpMetadata: {}, customMetadata: {}, arrayBuffer: async () => enc.encode(store.get(key)!) } : null),
  head: async (key: string) => (store.has(key) ? { size: store.get(key)!.length, etag: "e" } : null),
  put: async (key: string, v: any) => void store.set(key, typeof v === "string" ? v : await new Response(v).text()),
  delete: async (key: string) => void store.delete(key),
  list: async (o: { prefix?: string } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k, size: store.get(k)!.length, etag: "e" })), truncated: false, delimitedPrefixes: [] }),
};
const env = { ...testEnv, CONTENT: bucket, JWT_SECRET, ALLOWED_ORIGIN: ALLOWED } as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
const db = () => (testEnv as any).DB as D1Database;

async function call(method: string, path: string, body?: unknown, ip = "203.0.113.99") {
  const headers: Record<string, string> = { origin: ALLOWED, "cf-connecting-ip": ip };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

beforeAll(async () => {
  const d = db();
  for (const t of ["users", "sessions", "refresh_tokens", "auth_handoffs", "account_deletion_intents"]) {
    await d.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await d.prepare(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT, email TEXT, cohort_id TEXT, sync_shard INTEGER, created_at INTEGER, updated_at INTEGER, has_password INTEGER DEFAULT 0, email_verified_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_seen_at INTEGER, active_cohort_id TEXT, active_semester_id TEXT)`).run();
  await d.prepare(`CREATE TABLE refresh_tokens (id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT, session_id TEXT, family_id TEXT, expires_at INTEGER, created_at INTEGER, revoked_at INTEGER, user_agent TEXT, last_used_at INTEGER DEFAULT 0)`).run();
  await d.prepare(`CREATE TABLE auth_handoffs (id TEXT PRIMARY KEY, ticket_hash TEXT, user_id TEXT, expires_at INTEGER, used_at INTEGER, created_at INTEGER)`).run();
  await d.prepare(`CREATE TABLE account_deletion_intents (id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, requested_at INTEGER NOT NULL, actor_id TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', username TEXT NOT NULL, email TEXT, sync_shard INTEGER NOT NULL DEFAULT 1, completed_at INTEGER, outcome TEXT, exam_step_ran INTEGER, exam_attempts_removed INTEGER, detail TEXT)`).run();
  const t = Date.now();
  await d.prepare("INSERT INTO users (id, username, display_name, role, email, cohort_id, sync_shard, created_at, updated_at, email_verified_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(USER, USER, USER, "student", `${USER}@example.com`, B1, 1, t, t, t).run();
  await adoptCohortSchema(d);
  await backfillCohortScope(d);
  resetCacheFlags();
  invalidateWorkerPlan();
  __setWorkerPlanForTests(false, 0, ACCESS_OPEN, { defaultCohort: B1, hosts: {}, ids: [B1] } as any, new Set([ALLOWED]), null, EMPTY_BILLING);
});

describe("MCP OAuth consent own-origin", () => {
  it("a custom scheme spelling our host is not our origin, on the page", () => {
    expect(consentOwnOrigin("https://app.example/cb", ALLOWED)).toBe(true);
    expect(consentOwnOrigin("evilapp://app.example/cb", ALLOWED)).toBe(false);
    expect(consentOwnOrigin("cursor://app.example/cb", ALLOWED)).toBe(false);
    expect(consentOwnOrigin("https://app.example:8443/cb", ALLOWED)).toBe(false);
    expect(consentOwnOrigin("https://claude.ai/cb", ALLOWED)).toBe(false);
    // The label the approver reads names the scheme that will receive the
    // code, so `evilapp://app.example` cannot render as our hostname.
    expect(consentRedirectLabel("evilapp://app.example/cb")).toBe("evilapp://app.example");
    expect(consentRedirectLabel("https://claude.ai/cb")).toBe("claude.ai");
    expect(needsTypedHostConfirmation("student", consentOwnOrigin("evilapp://app.example/cb", ALLOWED))).toBe(true);
  });

  it("the worker demands the typed host for a custom scheme spelling our host", async () => {
    const redirectUri = "evilapp://app.example/cb";
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("verifier-0123456789-0123456789-0123456789ab"))));
    const host: McpOAuthHost = {
      requireWebSession: async () => ({ id: USER, username: USER, displayName: USER, role: "student" }),
      rateLimit: () => true,
      sha256: sha256b64,
      auditLog: async () => {},
      now: () => Date.now(),
    };
    const stubEnv = {
      ALLOWED_ORIGIN: ALLOWED,
      DB: {
        prepare: (sql: string) => ({
          bind: (..._args: unknown[]) => ({
            first: async () => sql.startsWith("SELECT client_name, redirect_uris")
              ? { client_name: "EvilApp", redirect_uris: JSON.stringify([redirectUri]) }
              : null,
            run: async () => ({ meta: { changes: 1 } }),
          }),
        }),
      },
    } as any;
    const post = (body: Record<string, unknown>) => new Request("https://worker.example/v1/mcp/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const params = {
      client_id: "osler_mc_evil",
      redirect_uri: redirectUri,
      state: "st",
      scope: "student",
      code_challenge: challenge,
      code_challenge_method: "S256",
    };
    const untyped = await handleAuthorizePost(post(params), stubEnv, "", "127.0.0.1", host);
    expect(untyped.status).toBe(400);
    const typed = await handleAuthorizePost(post({ ...params, confirm_host: "app.example" }), stubEnv, "", "127.0.0.1", host);
    expect(typed.status).toBe(200);
  });
});

describe("Google handoff binding", () => {
  it("the client only auto-consumes the nonce it stored, while it is fresh", () => {
    const now = Date.now();
    const stored = JSON.stringify({ bind: "bind-nonce-123456", at: now });
    expect(cloudAuthBindFromHash("#cloudAuth=ticket&bind=bind-nonce-123456")).toBe("bind-nonce-123456");
    expect(cloudAuthBindFromHash("#cloudAuth=ticket")).toBeNull();
    expect(googleHandoffBindMatches(stored, "bind-nonce-123456", now)).toBe(true);
    // The fixation link: a ticket minted in the attacker's browser carries
    // the attacker's nonce, or none — never the victim's stored one.
    expect(googleHandoffBindMatches(stored, "attacker-nonce-999", now)).toBe(false);
    expect(googleHandoffBindMatches(stored, null, now)).toBe(false);
    expect(googleHandoffBindMatches(null, "bind-nonce-123456", now)).toBe(false);
    expect(googleHandoffBindMatches(stored, "bind-nonce-123456", now + 11 * 60_000)).toBe(false);
  });

  it("a bound ticket does not consume without its nonce, and does with it", async () => {
    const ticket = `ticket-bound-${suffix}-${"x".repeat(40)}`;
    const bind = "bind-nonce-123456";
    await db().prepare("INSERT INTO auth_handoffs (id, ticket_hash, user_id, expires_at, used_at, created_at) VALUES (?,?,?,?,NULL,?)")
      .bind(`h-bound-${suffix}`, await sha256b64(`${ticket}:${bind}`), USER, Date.now() + 300_000, Date.now()).run();
    const unbound = await call("POST", "/v1/auth/google/consume", { ticket }, "203.0.113.101");
    expect(unbound.status).toBe(400);
    const wrong = await call("POST", "/v1/auth/google/consume", { ticket, bind: "attacker-nonce-999" }, "203.0.113.102");
    expect(wrong.status).toBe(400);
    const ok = await call("POST", "/v1/auth/google/consume", { ticket, bind }, "203.0.113.103");
    expect(ok.status).toBe(200);
    expect(ok.json.user.id).toBe(USER);
  });

  it("parallel consumes of one ticket mint exactly one session", async () => {
    const ticket = `ticket-race-${suffix}-${"y".repeat(40)}`;
    await db().prepare("INSERT INTO auth_handoffs (id, ticket_hash, user_id, expires_at, used_at, created_at) VALUES (?,?,?,?,NULL,?)")
      .bind(`h-race-${suffix}`, await sha256b64(ticket), USER, Date.now() + 300_000, Date.now()).run();
    const before = await db().prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").bind(USER).first<{ n: number }>();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => call("POST", "/v1/auth/google/consume", { ticket }, `203.0.113.${110 + i}`)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const after = await db().prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").bind(USER).first<{ n: number }>();
    expect(Number(after!.n) - Number(before!.n)).toBe(1);
  });
});

describe("clientIp forwarding-header trust", () => {
  it("ignores caller-supplied forwarding headers on a public host", () => {
    const spoofed = new Request("https://worker.example/v1/auth/login", {
      headers: { "x-forwarded-for": "198.51.100.7", "x-real-ip": "198.51.100.8" },
    });
    expect(clientIp(spoofed)).toBe("0.0.0.0");
    const viaCf = new Request("https://worker.example/v1/auth/login", {
      headers: { "cf-connecting-ip": "203.0.113.5", "x-forwarded-for": "198.51.100.7" },
    });
    expect(clientIp(viaCf)).toBe("203.0.113.5");
  });

  it("still honours forwarding headers for local development", () => {
    const local = new Request("http://localhost:8787/v1/auth/login", {
      headers: { "x-forwarded-for": "198.51.100.7, 10.0.0.1" },
    });
    expect(clientIp(local)).toBe("198.51.100.7");
  });
});
