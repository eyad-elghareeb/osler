/**
 * Round 57: collisions that answered success while losing the write, a
 * bank table two registries could share, and a credential table no sweep
 * ever pruned.
 *
 * 1. Support filing caught every UNIQUE failure as "a retry that already
 *    landed" and answered ok with the existing row's ticket number. When
 *    the colliding id (or the allocated ticket number, with the counter
 *    behind the table after a restore) belonged to somebody else, the
 *    student's message was never filed, the client marked the receipt
 *    synced, and the number it showed was a stranger's.
 * 2. Question-bank creation checked the slug, then inserted unguarded:
 *    concurrent creates of one slug answered one 201 and the rest a
 *    unique-index 500 instead of the promised 409. And nothing stopped a
 *    second bank — another cohort, another paid pack — from naming the
 *    first bank's table, silently serving its questions under the new
 *    bank's scope.
 * 3. mcp_oauth_codes was the one credential table the cron token sweep
 *    never pruned: exchanged and expired codes (hashes, user, client)
 *    accumulated forever, cleaned only opportunistically for a client
 *    that happened to authorize again.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { handleSupportTicketCreate } from "../support";
import { handleQuestionBankRoutes, ensureQuestionBankSchema } from "../question-banks";
import { cleanupStale } from "../cron";
import { __setWorkerPlanForTests } from "../worker-plan";

const suffix = crypto.randomUUID().slice(0, 8);
const OWNER = `u-owner-${suffix}`;
const STRANGER = `u-stranger-${suffix}`;
const BANK_ADMIN = `bank-admin-${suffix}`;
const env = { ...testEnv } as any;
const log = { warn: () => {}, error: () => {}, info: () => {} } as any;
const sessionFor = (id: string) => ({ user: { id, username: id, display_name: id, role: "student" } }) as any;

async function fileTicket(userId: string, body: unknown) {
  const res = await handleSupportTicketCreate(new Request("https://worker.example/v1/support/tickets", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), env, sessionFor(userId), "https://app.example", log);
  return { status: res.status, json: await res.json().catch(() => null) as any };
}

async function bankRoute(method: string, path: string, body?: unknown) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await handleQuestionBankRoutes({
    request, env: testEnv, url: new URL(request.url), origin: "https://worker.test",
    log: { requestId: suffix }, isAdmin: true, userId: BANK_ADMIN,
    json: (payload: unknown, status = 200) => Response.json(payload as any, { status }),
    readJson: (req: Request) => req.json(), auditLog: async () => {},
    now: () => Date.now(), newId: () => `qb-${crypto.randomUUID()}`,
    cohort: "default", cohortDefault: "default",
  } as any);
  return { status: res?.status ?? 0, json: await res?.json().catch(() => null) as any };
}

beforeAll(async () => {
  const db = testEnv.DB;
  for (const t of ["support_tickets", "support_threads", "support_messages", "counters"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE support_tickets (id TEXT PRIMARY KEY, thread_id TEXT, user_id TEXT, username TEXT, source TEXT, category TEXT, subject TEXT, message TEXT, context TEXT, status TEXT, version INTEGER, access_token_hash TEXT, created_at INTEGER, updated_at INTEGER, ticket_no INTEGER, reply TEXT, resolved_at INTEGER, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE UNIQUE INDEX idx_support_tickets_ticket_no ON support_tickets(ticket_no) WHERE ticket_no IS NOT NULL`).run();
  await db.prepare(`CREATE TABLE support_threads (id TEXT PRIMARY KEY, user_id TEXT, username TEXT, access_token_hash TEXT, source TEXT, category TEXT, subject TEXT, context TEXT, status TEXT, version INTEGER, created_at INTEGER, updated_at INTEGER, resolved_at INTEGER, deleted_at INTEGER, ticket_no INTEGER, cohort_id TEXT)`).run();
  await db.prepare(`CREATE TABLE support_messages (id TEXT PRIMARY KEY, thread_id TEXT, author_type TEXT, author_id TEXT, message TEXT, created_at INTEGER, deleted_at INTEGER)`).run();
  await db.prepare(`CREATE TABLE counters (name TEXT PRIMARY KEY, next INTEGER NOT NULL)`).run();
  await ensureQuestionBankSchema(db);
  await db.prepare("DELETE FROM question_banks WHERE created_by = ?").bind(BANK_ADMIN).run();
});

describe("round 57", () => {
  it("a ticket id colliding with a stranger's ticket refiles instead of vanishing", async () => {
    const db = testEnv.DB;
    const collided = `collided-${suffix}`;
    const t = Date.now() - 60_000;
    await db.prepare("INSERT INTO support_tickets (id, thread_id, user_id, username, source, category, subject, message, status, version, created_at, updated_at, ticket_no) VALUES (?,?,?,?,?,?,?,?, 'open', 1, ?, ?, ?)")
      .bind(collided, collided, OWNER, OWNER, "settings", "bug", "Mine", "owner words", t, t, 700_100).run();
    await db.prepare("INSERT INTO counters (name, next) VALUES ('ticket', 700101) ON CONFLICT(name) DO UPDATE SET next = excluded.next").run();

    const filed = await fileTicket(STRANGER, { id: collided, category: "bug", source: "settings", subject: "Injected", message: "stranger words" });
    expect(filed.status).toBe(200);
    // The answer names the row the message actually landed in, and its
    // own number — never the stranger's.
    expect(filed.json.id).toBeTruthy();
    expect(filed.json.id).not.toBe(collided);
    expect(filed.json.ticketNo).not.toBe(700_100);
    const mine = await db.prepare("SELECT user_id, message, thread_id, ticket_no FROM support_tickets WHERE id = ?").bind(filed.json.id).first<any>();
    expect(mine?.user_id).toBe(STRANGER);
    expect(mine?.message).toBe("stranger words");
    expect(Number(mine?.ticket_no)).toBe(filed.json.ticketNo);
    const thread = await db.prepare("SELECT user_id FROM support_threads WHERE id = ?").bind(mine.thread_id).first<any>();
    expect(thread?.user_id).toBe(STRANGER);
    const owners = await db.prepare("SELECT message FROM support_tickets WHERE id = ?").bind(collided).first<any>();
    expect(owners?.message).toBe("owner words");
  });

  it("an owned retry stays idempotent and answers with its own number", async () => {
    const db = testEnv.DB;
    const id = `retry-${suffix}`;
    const first = await fileTicket(OWNER, { id, category: "bug", source: "settings", subject: "Broken", message: "It broke" });
    expect(first.status).toBe(200);
    const again = await fileTicket(OWNER, { id, category: "bug", source: "settings", subject: "Broken", message: "It broke" });
    expect(again.status).toBe(200);
    expect(again.json.id).toBe(id);
    expect(again.json.ticketNo).toBe(first.json.ticketNo);
    const rows = await db.prepare("SELECT id FROM support_tickets WHERE id = ?").bind(id).all<any>();
    expect(rows.results).toHaveLength(1);
  });

  it("a ticket number the counter reissues does not swallow the filing", async () => {
    const db = testEnv.DB;
    // Counter behind the table, as after a restore that brought the
    // tickets back without the counter row's advance.
    await db.prepare("INSERT INTO support_tickets (id, thread_id, user_id, source, category, subject, message, status, version, created_at, updated_at, ticket_no) VALUES (?,?,?,?,?,?,?, 'open', 1, ?, ?, ?)")
      .bind(`numbered-${suffix}`, `numbered-${suffix}`, OWNER, "settings", "bug", "Old", "old words", Date.now(), Date.now(), 700_200).run();
    await db.prepare("INSERT INTO counters (name, next) VALUES ('ticket', 700200) ON CONFLICT(name) DO UPDATE SET next = excluded.next").run();

    const filed = await fileTicket(STRANGER, { id: `fresh-${suffix}`, category: "bug", source: "settings", subject: "New", message: "new words" });
    expect(filed.status).toBe(200);
    expect(filed.json.ticketNo).not.toBe(700_200);
    const mine = await db.prepare("SELECT message, ticket_no FROM support_tickets WHERE id = ?").bind(`fresh-${suffix}`).first<any>();
    expect(mine?.message).toBe("new words");
    expect(Number(mine?.ticket_no)).toBe(filed.json.ticketNo);
  });

  it("concurrent bank creates of one slug answer one 201 and 409s, never a 500", async () => {
    const slug = `race-${suffix}`;
    const results = await Promise.all([0, 1, 2, 3].map((i) =>
      bankRoute("POST", "/v1/admin/question-banks", { slug, name: `Race ${i}`, tableName: `bank_race_${suffix}_${i}` })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    const refused = results.filter((r) => r.status !== 201);
    expect(refused).toHaveLength(3);
    for (const r of refused) {
      expect(r.status).toBe(409);
      expect(r.json.code).toBe("slug_taken");
    }
  });

  it("a second bank cannot claim the first bank's table", async () => {
    const tableName = `bank_shared_${suffix}`;
    const first = await bankRoute("POST", "/v1/admin/question-banks", { slug: `first-${suffix}`, name: "First", tableName });
    expect(first.status).toBe(201);
    const second = await bankRoute("POST", "/v1/admin/question-banks", { slug: `second-${suffix}`, name: "Second", tableName });
    expect(second.status).toBe(409);
    expect(second.json.code).toBe("table_taken");
    const rows = await testEnv.DB.prepare("SELECT id FROM question_banks WHERE table_name = ? AND created_by = ?")
      .bind(tableName, BANK_ADMIN).all<any>();
    expect(rows.results).toHaveLength(1);
  });

  it("the cron token sweep prunes expired MCP OAuth codes and keeps live ones", async () => {
    const db = testEnv.DB;
    __setWorkerPlanForTests(false, 0);
    for (const ddl of [
      `CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, expires_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS auth_handoffs (id TEXT PRIMARY KEY, expires_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS password_reset_tokens (id TEXT PRIMARY KEY, expires_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS email_verify_tokens (id TEXT PRIMARY KEY, expires_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS login_codes (id TEXT PRIMARY KEY, expires_at INTEGER, created_at INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires_at INTEGER, revoked_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS refresh_tokens (id TEXT PRIMARY KEY, expires_at INTEGER, revoked_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS login_failures (identifier TEXT, ip TEXT, locked_until INTEGER, PRIMARY KEY (identifier, ip))`,
      `CREATE TABLE IF NOT EXISTS admin_audit (id TEXT PRIMARY KEY, row_hash TEXT, created_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS email_log (id TEXT PRIMARY KEY, created_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (code_hash TEXT PRIMARY KEY, client_id TEXT, user_id TEXT, scope TEXT, redirect_uri TEXT, code_challenge TEXT, expires_at INTEGER, created_at INTEGER, used_at INTEGER)`,
    ]) await db.prepare(ddl).run();
    const t = Date.now();
    await db.prepare("DELETE FROM mcp_oauth_codes WHERE client_id = ?").bind(`client-${suffix}`).run();
    await db.prepare("INSERT INTO mcp_oauth_codes (code_hash, client_id, user_id, expires_at, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(`expired-${suffix}`, `client-${suffix}`, OWNER, t - 60_000, t - 660_000, t - 600_000).run();
    await db.prepare("INSERT INTO mcp_oauth_codes (code_hash, client_id, user_id, expires_at, created_at, used_at) VALUES (?, ?, ?, ?, ?, NULL)")
      .bind(`live-${suffix}`, `client-${suffix}`, OWNER, t + 600_000, t).run();

    // Hour 00 UTC: the 6h token cleanup runs.
    await cleanupStale({ DB: db } as any, Date.UTC(2026, 11, 27, 0));
    const rows = await db.prepare("SELECT code_hash FROM mcp_oauth_codes WHERE client_id = ?").bind(`client-${suffix}`).all<any>();
    expect((rows.results ?? []).map((r: any) => r.code_hash)).toEqual([`live-${suffix}`]);
  });
});
