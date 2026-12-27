/**
 * Efficiency round 110: three admin reads still paid one statement per
 * count where one statement carries them all.
 *
 * 1. Nav badges (every admin navigation, client-cached 45s): pending
 *    content + open tickets in one statement, then the semester-request
 *    count as a second, sequential statement. It now rides the badges
 *    statement as a third scalar subquery, scoped exactly as before;
 *    a pre-0061 database without the queue table retries without it
 *    and still answers the other two badges with a zero.
 * 2. Ticket queue list: the filtered total and the open count were two
 *    COUNT statements over support_tickets beside the page read. Both
 *    are conditional aggregates over one scan now.
 * 3. Access preview: active invites, pending requests and registered
 *    users were three COUNT statements, read before the settings. One
 *    statement of scalar subqueries, beside the settings read.
 *
 * Counted at the D1 boundary against a real D1: badges send 1 count
 * statement (was 2), the ticket list 2 support_tickets statements in
 * total (was 3), the preview 1 count statement (was 3), with the same
 * numbers throughout.
 */
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleAdmin } from "../admin";

const origin = "https://worker.test";
const log = { requestId: "eff110", info() {}, warn() {}, error() {} } as any;
const session = {
  sessionId: "eff110-session",
  user: {
    id: "eff110-admin", username: "eff110", display_name: "Eff110",
    email: null, role: "admin", cohort_id: null, created_at: 0, updated_at: 0,
  },
} as any;

const seen: string[] = [];
const countingDb = {
  prepare(sql: string) {
    seen.push(sql.replace(/\s+/g, " "));
    return (env.DB as any).prepare(sql);
  },
  batch: (statements: unknown[]) => (env.DB as any).batch(statements),
};

async function admin(path: string) {
  seen.length = 0;
  const request = new Request(`${origin}${path}`);
  const res = await handleAdmin(
    request, { DB: countingDb } as any, session, new URL(request.url), origin, log, {} as any,
  );
  return { status: res?.status ?? 0, json: (await res?.json().catch(() => null)) as any, sql: [...seen] };
}

beforeAll(async () => {
  const db = env.DB;
  for (const t of ["users", "support_tickets", "content_objects", "semester_requests", "invites", "access_requests", "staff_grants"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  await db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, email TEXT, role TEXT, cohort_id TEXT, created_at INTEGER, updated_at INTEGER)").run();
  await db.prepare(`CREATE TABLE support_tickets (
    id TEXT PRIMARY KEY, ticket_no INTEGER, thread_id TEXT, version INTEGER,
    user_id TEXT, username TEXT, source TEXT, category TEXT, subject TEXT,
    message TEXT, context TEXT, status TEXT, reply TEXT, created_at INTEGER,
    updated_at INTEGER, resolved_at INTEGER, deleted_at INTEGER, access_token_hash TEXT)`).run();
  await db.prepare("CREATE TABLE content_objects (id TEXT PRIMARY KEY, status TEXT, cohort_id TEXT)").run();
  await db.prepare("CREATE TABLE semester_requests (id TEXT PRIMARY KEY, status TEXT, cohort_id TEXT)").run();
  await db.prepare("CREATE TABLE invites (id TEXT PRIMARY KEY, revoked_at INTEGER, uses INTEGER, max_uses INTEGER, expires_at INTEGER)").run();
  await db.prepare("CREATE TABLE access_requests (id TEXT PRIMARY KEY, status TEXT)").run();

  for (let i = 0; i < 4; i++) {
    await db.prepare("INSERT INTO users (id, username, role, created_at) VALUES (?, ?, 'student', ?)")
      .bind(`eff110-user-${i}`, `eff110-user-${i}`, i).run();
  }
  const ticket = (id: string, status: string, deletedAt: number | null, at: number) =>
    db.prepare("INSERT INTO support_tickets (id, user_id, source, category, subject, message, status, created_at, updated_at, deleted_at) VALUES (?, 'eff110-user-0', 'app', 'bug', ?, 'm', ?, ?, ?, ?)")
      .bind(id, id, status, at, at, deletedAt).run();
  await ticket("t-open-1", "open", null, 1);
  await ticket("t-open-2", "open", null, 2);
  await ticket("t-open-deleted", "open", 9, 3);
  await ticket("t-progress", "in_progress", null, 4);
  await ticket("t-resolved-1", "resolved", null, 5);
  await ticket("t-resolved-2", "resolved", null, 6);

  await db.prepare("INSERT INTO content_objects (id, status, cohort_id) VALUES ('c1', 'pending', 'default'), ('c2', 'pending', 'default'), ('c3', 'published', 'default')").run();
  await db.prepare("INSERT INTO semester_requests (id, status, cohort_id) VALUES ('s1', 'pending', 'default'), ('s2', 'pending', 'default'), ('s3', 'approved', 'default')").run();
  const future = Date.now() + 86_400_000;
  await db.prepare("INSERT INTO invites (id, revoked_at, uses, max_uses, expires_at) VALUES ('i1', NULL, 0, 5, ?), ('i2', NULL, 1, 5, NULL), ('i3', 1, 0, 5, NULL), ('i4', NULL, 0, 5, 1), ('i5', NULL, 5, 5, NULL)")
    .bind(future).run();
  await db.prepare("INSERT INTO access_requests (id, status) VALUES ('a1', 'pending'), ('a2', 'pending'), ('a3', 'pending'), ('a4', 'approved')").run();
});

describe("admin count folds", () => {
  it("badges carry the semester count in the same statement", async () => {
    const res = await admin("/v1/admin/badges");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ pendingCount: 2, openTicketCount: 2, semesterRequestCount: 2, semesterRequests: 2 });
    const counts = res.sql.filter((sql) => sql.includes("pending_count"));
    expect(counts).toHaveLength(1);
    expect(counts[0]).toContain("FROM semester_requests");
    expect(res.sql.filter((sql) => sql.includes("FROM semester_requests"))).toHaveLength(1);
  });

  it("ticket list folds total and open count into one scan", async () => {
    const resolved = await admin("/v1/admin/tickets?status=resolved");
    expect(resolved.status).toBe(200);
    expect(resolved.json.total).toBe(2);
    expect(resolved.json.openCount).toBe(2);
    expect(resolved.json.items).toHaveLength(2);
    // Page and counts ride one statement (efficiency-119); before
    // that the page read and the counts scan were two statements.
    expect(resolved.sql.filter((sql) => sql.includes("FROM support_tickets"))).toHaveLength(1);

    const active = await admin("/v1/admin/tickets?status=active");
    expect(active.json.total).toBe(3);
    expect(active.json.openCount).toBe(2);

    const all = await admin("/v1/admin/tickets?status=all");
    expect(all.json.total).toBe(5);
    expect(all.json.openCount).toBe(2);
  });

  it("access preview counts ride one statement", async () => {
    const res = await admin("/v1/admin/access/preview");
    expect(res.status).toBe(200);
    expect(res.json.counts).toMatchObject({ activeInvites: 2, pendingRequests: 3, registeredUsers: 4 });
    const counts = res.sql.filter((sql) => sql.includes("active_invites"));
    expect(counts).toHaveLength(1);
    expect(counts[0]).toContain("FROM access_requests");
    expect(counts[0]).toContain("FROM users");
  });
});
