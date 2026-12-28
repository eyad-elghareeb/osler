/**
 * Round 132: a ticket delete must claim the ticket it read.
 *
 * DELETE /v1/admin/tickets/:id read the ticket, refused anything not
 * resolved ("only resolved tickets can be deleted — an open report is
 * actionable"), then soft-deleted ticket and thread unguarded and
 * audited unconditionally. The PATCH door beside it is version-guarded,
 * so the delete was the one write that ignored the version:
 *
 * - a ticket reopened in the window (another admin's PATCH, version
 *   bumped) was deleted anyway, past the refusal the route promises;
 * - a reply edited while still resolved was deleted unseen;
 * - a racing delete answered ok with a second audit row for a delete
 *   that landed nowhere, and re-stamped the thread's deleted_at.
 *
 * The soft-delete is now the claim: one UPDATE guarded on the snapshot
 * (still resolved, not deleted, same version). Only a landed claim
 * deletes the thread and writes the audit; a claim landing nowhere
 * re-reads and answers the refusal now true (gone 404, reopened 409
 * only-resolved, otherwise ticket-changed 409). The thread delete is
 * guarded on the thread still being resolved and undeleted, so a
 * student follow-up that reopened the thread in the window is not
 * hidden by the ticket's delete.
 *
 * Adjacent, same door family: MCP update_ticket preserved the stored
 * reply on a status-only update by reading existing.reply — from a
 * SELECT that never fetched the column, so it cleared the reply. The
 * column now rides along.
 *
 * No new user-facing strings (the refusals already exist), so no
 * Arabic translation is owed. Webhook dispatcher remains deferred;
 * main/osler-mu61 untouched.
 */
import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";

const origin = "https://worker.test";
const log = { requestId: "rounds132", info() {}, warn() {}, error() {} } as any;
const session = {
  sessionId: "rounds132-session",
  user: {
    id: "rounds132-admin", username: "rounds132", display_name: "Rounds132",
    email: null, role: "admin", cohort_id: null, created_at: 0, updated_at: 0,
  },
} as any;

const suffix = crypto.randomUUID();
let ticketId = "";
let threadId = "";

async function seed(status = "resolved") {
  ticketId = `ticket-${suffix}-${crypto.randomUUID()}`;
  threadId = `thread-${suffix}-${crypto.randomUUID()}`;
  await env.DB.prepare(
    "INSERT INTO support_tickets (id, thread_id, version, user_id, username, source, category, subject, message, status, reply, created_at, updated_at, resolved_at, deleted_at) VALUES (?, ?, 3, 'student-1', 'amy', 'app', 'bug', 'S', 'M', ?, 'fixed', 1, 2, ?, NULL)",
  ).bind(ticketId, threadId, status, status === "resolved" ? 2 : null).run();
  await env.DB.prepare(
    "INSERT INTO support_threads (id, user_id, username, status, version, created_at, updated_at, resolved_at, deleted_at) VALUES (?, 'student-1', 'amy', ?, 3, 1, 2, ?, NULL)",
  ).bind(threadId, status, status === "resolved" ? 2 : null).run();
}

/** DELETE with `race` landing in the window before the route's first
 *  ticket write — exactly between its read and its delete. */
async function deleteTicket(race: (() => Promise<void>) | null = null) {
  let raced = false;
  const wrap = (stmt: any, sql: string): any => ({
    __stmt: stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args), sql),
    first: (...a: unknown[]) => stmt.first(...a),
    all: (...a: unknown[]) => stmt.all(...a),
    run: async () => {
      if (race && !raced && /^UPDATE support_tickets SET deleted_at/i.test(sql.trim())) {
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
  const request = new Request(`${origin}/v1/admin/tickets/${ticketId}`, { method: "DELETE" });
  const res = await handleAdmin(
    request, { DB: db, JWT_SECRET: "test-secret" } as any, session,
    new URL(request.url), origin, log, {} as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any };
}

const ticketRow = () =>
  env.DB.prepare("SELECT status, reply, version, deleted_at FROM support_tickets WHERE id = ?")
    .bind(ticketId).first<any>();
const threadRow = () =>
  env.DB.prepare("SELECT status, version, deleted_at FROM support_threads WHERE id = ?")
    .bind(threadId).first<any>();
const deleteAudits = async () => {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM admin_audit WHERE action = 'ticket.delete' AND target_id = ?",
  ).bind(ticketId).first<any>();
  return Number(row?.n ?? 0);
};

beforeAll(async () => {
  const db = env.DB;
  for (const t of ["support_tickets", "support_threads", "admin_audit"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare(`CREATE TABLE support_tickets (
    id TEXT PRIMARY KEY, ticket_no INTEGER, thread_id TEXT, version INTEGER,
    user_id TEXT, username TEXT, source TEXT, category TEXT, subject TEXT,
    message TEXT, context TEXT, status TEXT, reply TEXT, created_at INTEGER,
    updated_at INTEGER, resolved_at INTEGER, deleted_at INTEGER, access_token_hash TEXT)`).run();
  await db.prepare(`CREATE TABLE support_threads (
    id TEXT PRIMARY KEY, user_id TEXT, username TEXT, access_token_hash TEXT,
    source TEXT, category TEXT, subject TEXT, context TEXT, status TEXT,
    version INTEGER, created_at INTEGER, updated_at INTEGER,
    resolved_at INTEGER, deleted_at INTEGER, ticket_no INTEGER, cohort_id TEXT)`).run();
  await db.prepare(`CREATE TABLE admin_audit (
    id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT,
    detail TEXT, prev_hash TEXT, row_hash TEXT, created_at INTEGER)`).run();
});

beforeEach(async () => {
  await seed();
});

describe("ticket delete claims the ticket it read (round 132)", () => {
  it("a ticket reopened in the window is refused, not deleted", async () => {
    const res = await deleteTicket(async () => {
      await env.DB.prepare(
        "UPDATE support_tickets SET status = 'open', resolved_at = NULL, version = version + 1 WHERE id = ?",
      ).bind(ticketId).run();
      await env.DB.prepare(
        "UPDATE support_threads SET status = 'open', resolved_at = NULL, version = version + 1 WHERE id = ?",
      ).bind(threadId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/Only resolved tickets/);
    expect((await ticketRow()).deleted_at).toBeNull();
    expect((await threadRow()).deleted_at).toBeNull();
    expect(await deleteAudits()).toBe(0);
  });

  it("a reply edited while still resolved is not deleted unseen", async () => {
    const res = await deleteTicket(async () => {
      await env.DB.prepare(
        "UPDATE support_tickets SET reply = 'actually not fixed', version = version + 1 WHERE id = ?",
      ).bind(ticketId).run();
    });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/changed/);
    const row = await ticketRow();
    expect(row.deleted_at).toBeNull();
    expect(row.reply).toBe("actually not fixed");
    expect((await threadRow()).deleted_at).toBeNull();
    expect(await deleteAudits()).toBe(0);
  });

  it("a racing delete answers 404 with no second audit", async () => {
    const res = await deleteTicket(async () => {
      await env.DB.prepare(
        "UPDATE support_tickets SET deleted_at = 99, version = version + 1 WHERE id = ?",
      ).bind(ticketId).run();
      await env.DB.prepare(
        "UPDATE support_threads SET deleted_at = 99 WHERE id = ?",
      ).bind(threadId).run();
    });
    expect(res.status).toBe(404);
    expect((await ticketRow()).deleted_at).toBe(99);
    expect((await threadRow()).deleted_at).toBe(99);
    expect(await deleteAudits()).toBe(0);
  });

  it("a thread reopened by a student follow-up survives the ticket delete", async () => {
    const res = await deleteTicket(async () => {
      // The follow-up door reopens only the thread; the ticket row
      // stays resolved at the same version.
      await env.DB.prepare(
        "UPDATE support_threads SET status = 'open', resolved_at = NULL, version = version + 1 WHERE id = ?",
      ).bind(threadId).run();
    });
    expect(res.status).toBe(200);
    expect((await ticketRow()).deleted_at).not.toBeNull();
    expect((await threadRow()).deleted_at).toBeNull();
    expect(await deleteAudits()).toBe(1);
  });

  it("an unraced resolved ticket still deletes ticket, thread and audits once", async () => {
    const res = await deleteTicket();
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect((await ticketRow()).deleted_at).not.toBeNull();
    expect((await threadRow()).deleted_at).not.toBeNull();
    expect(await deleteAudits()).toBe(1);
  });

  it("an unraced open ticket is still refused", async () => {
    await seed("open");
    const res = await deleteTicket();
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/Only resolved tickets/);
    expect((await ticketRow()).deleted_at).toBeNull();
    expect(await deleteAudits()).toBe(0);
  });
});
