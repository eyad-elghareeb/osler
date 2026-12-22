import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { allocateTicketNumber, handleSupportTicketsMine, mapTicketRow } from "../support";

/**
 * Ticket numbers, against a real D1.
 *
 * The guarantees the number gives, and nothing else:
 *
 *   - every ticket gets one, in order;
 *   - two filings cannot take the same number (the counter is one atomic
 *     `UPDATE ... RETURNING`, not `MAX(ticket_no) + 1`);
 *   - deleting a ticket does not lower the counter, so a number is never
 *     reissued;
 *   - a database without the counter says so (null) instead of inventing one.
 *
 * The number is bare digits; what tells a ticket number from a question number
 * is the word beside it, which is a presentation rule and lives in the UI.
 */

const db = () => env.DB as any;

async function ensureTables() {
  await db().prepare("CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, next INTEGER NOT NULL)").run();
  await db().prepare(
    `CREATE TABLE IF NOT EXISTS support_tickets (
      id TEXT PRIMARY KEY,
      ticket_no INTEGER,
      thread_id TEXT,
      user_id TEXT,
      username TEXT,
      source TEXT NOT NULL,
      category TEXT NOT NULL,
      subject TEXT NOT NULL,
      message TEXT NOT NULL,
      context TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      version INTEGER NOT NULL DEFAULT 1,
      access_token_hash TEXT,
      reply TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER,
      deleted_at INTEGER
    )`,
  ).run();
  await db().prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_support_tickets_ticket_no ON support_tickets(ticket_no) WHERE ticket_no IS NOT NULL").run();
}

async function reset() {
  await db().prepare("DELETE FROM support_tickets").run();
  await db().prepare("DELETE FROM counters").run();
}

function insertTicket(id: string, ticketNo: number | null) {
  return db()
    .prepare(
      "INSERT INTO support_tickets (id, ticket_no, thread_id, source, category, subject, message, status, version, created_at, updated_at) VALUES (?, ?, ?, 'web', 'bug', 's', 'm', 'open', 1, 1, 1)",
    )
    .bind(id, ticketNo, id)
    .run();
}

describe("ticket numbers", () => {
  beforeEach(async () => {
    await ensureTables();
    await reset();
  });

  it("starts at 1 and counts up", async () => {
    expect(await allocateTicketNumber(db())).toBe(1);
    expect(await allocateTicketNumber(db())).toBe(2);
    expect(await allocateTicketNumber(db())).toBe(3);
  });

  it("never reissues a number after a ticket is deleted", async () => {
    const first = await allocateTicketNumber(db());
    await insertTicket("t-1", first);
    const second = await allocateTicketNumber(db());
    await insertTicket("t-2", second);
    await db().prepare("DELETE FROM support_tickets WHERE id = 't-2'").run();
    expect(await allocateTicketNumber(db())).toBe(3);
  });

  it("continues above tickets that were numbered before the counter existed", async () => {
    await insertTicket("legacy-a", 40);
    await insertTicket("legacy-b", 41);
    expect(await allocateTicketNumber(db())).toBe(42);
  });

  it("cannot hand the same number to two filings", async () => {
    // Ten concurrent allocations: the counter is one statement, so the set of
    // numbers handed out is exactly 1..10 with no repeats.
    const numbers = await Promise.all(Array.from({ length: 10 }, () => allocateTicketNumber(db())));
    expect([...numbers].sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("the unique index refuses a duplicate even if one is forced", async () => {
    const n = await allocateTicketNumber(db());
    await insertTicket("t-1", n);
    await expect(insertTicket("t-2", n)).rejects.toThrow();
  });

  it("a database without the counter answers null rather than a fake number", async () => {
    await db().prepare("DROP TABLE counters").run();
    expect(await allocateTicketNumber(db())).toBeNull();
  });

  it("the ticket shape carries the number, and null when there is none", async () => {
    expect(mapTicketRow({ id: "t", ticket_no: 7 }).ticketNo).toBe(7);
    expect(mapTicketRow({ id: "t" }).ticketNo).toBeNull();
  });
});

describe("an instance that has not taken migration 0043", () => {
  beforeEach(async () => {
    await db().prepare("DROP TABLE IF EXISTS support_tickets").run();
    await db().prepare("DROP TABLE IF EXISTS counters").run();
    // The pre-0043 shape: no ticket_no anywhere.
    await db().prepare(
      `CREATE TABLE support_tickets (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        user_id TEXT,
        username TEXT,
        source TEXT NOT NULL,
        category TEXT NOT NULL,
        subject TEXT NOT NULL,
        message TEXT NOT NULL,
        context TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        version INTEGER NOT NULL DEFAULT 1,
        access_token_hash TEXT,
        reply TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER,
        deleted_at INTEGER
      )`,
    ).run();
    await db().prepare(
      "INSERT INTO support_tickets (id, thread_id, user_id, source, category, subject, message, status, version, created_at, updated_at) VALUES ('t-legacy', 't-legacy', 'u-1', 'web', 'bug', 'Old ticket', 'm', 'open', 1, 1, 1)",
    ).run();
  });

  it("still answers the caller's own ticket list, with no number", async () => {
    const log = { info() {}, warn() {}, error() {}, debug() {} } as any;
    const res = await handleSupportTicketsMine({ DB: db() } as any, { user: { id: "u-1" } } as any, "https://example.test", log);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.tickets).toHaveLength(1);
    expect(body.tickets[0].ticketNo).toBeNull();
    expect(body.tickets[0].subject).toBe("Old ticket");
  });
});
