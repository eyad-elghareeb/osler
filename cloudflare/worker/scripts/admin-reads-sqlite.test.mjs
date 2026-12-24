// Proof for the admin dashboard read consolidation (src/admin-reads.ts +
// migration 0046), at the audit's scale: 500 users, 1k content objects,
// 20k audit rows. The new SQL must answer exactly what the old per-count
// queries answered, and the list orderings must ride the new indexes
// instead of sorting/scanning the table.
//
//   node --test scripts/admin-reads-sqlite.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ADMIN_STATS_CONTENT_SQL,
  ADMIN_STATS_PEOPLE_SQL,
  ADMIN_STATS_TICKETS_SQL,
  adminAuditCountQuery,
  adminBadgesSql,
  adminContentCountSql,
} from "../src/admin-reads.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

function seededDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, revoked_at INTEGER, expires_at INTEGER);
    CREATE TABLE content_objects (id TEXT PRIMARY KEY, title TEXT, status TEXT, created_by TEXT, cohort_id TEXT, updated_at INTEGER, submitted_at INTEGER);
    CREATE TABLE support_tickets (id TEXT PRIMARY KEY, status TEXT, deleted_at INTEGER, updated_at INTEGER, created_at INTEGER);
    CREATE TABLE admin_audit (id TEXT PRIMARY KEY, actor_id TEXT, action TEXT, target_id TEXT, created_at INTEGER);
    CREATE INDEX content_objects_status ON content_objects(status);
    CREATE INDEX admin_audit_recent ON admin_audit(created_at DESC);
  `);
  const ins = (sql) => db.prepare(sql);
  const user = ins("INSERT INTO users VALUES (?, ?, ?)");
  for (let i = 0; i < 500; i++) user.run(`u${i}`, `user${i}`, `User ${i}`);
  const session = ins("INSERT INTO sessions VALUES (?, ?, ?, ?)");
  for (let i = 0; i < 800; i++) session.run(`s${i}`, `u${i % 500}`, i % 4 === 0 ? 1 : null, i % 5 === 0 ? 500 : 9_999_999);
  const content = ins("INSERT INTO content_objects VALUES (?, ?, ?, ?, ?, ?, ?)");
  const statuses = ["published", "published", "draft", "pending", "rejected"];
  for (let i = 0; i < 1000; i++) {
    content.run(`c${i}`, `Pack ${i}`, statuses[i % 5], `u${i % 500}`, i % 3 === 0 ? "2027" : "default", 1_000_000 - i, i);
  }
  const ticket = ins("INSERT INTO support_tickets VALUES (?, ?, ?, ?, ?)");
  const ticketStatuses = ["open", "in_progress", "resolved", "open"];
  for (let i = 0; i < 200; i++) {
    ticket.run(`t${i}`, ticketStatuses[i % 4], i % 10 === 0 ? 1 : null, 2_000_000 + i, i);
  }
  const audit = ins("INSERT INTO admin_audit VALUES (?, ?, ?, ?, ?)");
  const actions = ["login", "content_publish", "ticket.update", "user_update"];
  for (let i = 0; i < 20_000; i++) audit.run(`a${i}`, `u${i % 500}`, actions[i % 4], `c${i % 1000}`, 3_000_000 + i);
  // The real migration, applied to the seeded shape.
  db.exec(fs.readFileSync(path.join(here, "..", "migrations", "0046_admin_dashboard_reads.sql"), "utf8"));
  return db;
}

const plan = (db, sql, ...args) =>
  db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join("\n");

test("badges answer the old two-list counts in one statement", () => {
  const db = seededDb();
  const row = db.prepare(adminBadgesSql("")).get();
  const pendingOld = db.prepare("SELECT COUNT(*) AS n FROM content_objects WHERE status = 'pending'").get().n;
  const openOld = db.prepare("SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'open' AND deleted_at IS NULL").get().n;
  assert.equal(row.pending_count, pendingOld);
  assert.equal(row.open_ticket_count, openOld);
  const cohortRow = db.prepare(adminBadgesSql(" AND co.cohort_id = ?")).get("2027");
  const cohortOld = db.prepare("SELECT COUNT(*) AS n FROM content_objects WHERE status = 'pending' AND cohort_id = '2027'").get().n;
  assert.equal(cohortRow.pending_count, cohortOld);
});

test("stats aggregates equal the twelve separate counts they replace", () => {
  const db = seededDb();
  const now = 1_000_000;
  const people = db.prepare(ADMIN_STATS_PEOPLE_SQL).get(now);
  assert.equal(people.user_count, db.prepare("SELECT COUNT(*) AS n FROM users").get().n);
  assert.equal(
    people.session_count,
    db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL AND expires_at > ?").get(now).n,
  );
  const content = db.prepare(ADMIN_STATS_CONTENT_SQL).get();
  for (const [key, status] of [["pending", "pending"], ["published", "published"], ["draft", "draft"]]) {
    assert.equal(content[key], db.prepare("SELECT COUNT(*) AS n FROM content_objects WHERE status = ?").get(status).n);
  }
  assert.equal(content.total, 1000);
  const tickets = db.prepare(ADMIN_STATS_TICKETS_SQL).get();
  assert.equal(
    tickets.active,
    db.prepare("SELECT COUNT(*) AS n FROM support_tickets WHERE deleted_at IS NULL AND status IN ('open','in_progress')").get().n,
  );
  assert.equal(tickets.total, db.prepare("SELECT COUNT(*) AS n FROM support_tickets WHERE deleted_at IS NULL").get().n);
  assert.equal(
    tickets.stalest_at,
    db.prepare("SELECT MIN(updated_at) AS at FROM support_tickets WHERE deleted_at IS NULL AND status IN ('open','in_progress')").get().at,
  );
});

test("content total is JOIN-free and the list ordering rides the new index", () => {
  const db = seededDb();
  const sql = adminContentCountSql(" WHERE co.status = ?");
  assert.equal(db.prepare(sql).get("published").n, 400);
  assert.doesNotMatch(plan(db, sql, "published"), /users/);
  const listPlan = plan(
    db,
    "SELECT co.*, u.username AS creator_username FROM content_objects co JOIN users u ON u.id = co.created_by WHERE co.status = ? ORDER BY co.updated_at DESC LIMIT ? OFFSET ?",
    "published", 100, 0,
  );
  assert.match(listPlan, /content_objects_status_updated/);
  assert.doesNotMatch(listPlan, /USE TEMP B-TREE FOR ORDER BY/);
  const allPlan = plan(db, "SELECT * FROM content_objects co ORDER BY co.updated_at DESC LIMIT 100");
  assert.match(allPlan, /content_objects_updated/);
});

test("audit total matches the JOIN count, including actor-name search", () => {
  const db = seededDb();
  const oldCount = (where, ...args) =>
    db.prepare(`SELECT COUNT(*) AS n FROM admin_audit a LEFT JOIN users u ON u.id = a.actor_id ${where}`).get(...args).n;

  const plain = adminAuditCountQuery({ action: "", q: "", from: 0, to: 0, like: null });
  assert.equal(db.prepare(plain.sql).get(...plain.args).n, oldCount(""));
  assert.doesNotMatch(plan(db, plain.sql), /users/);

  const byAction = adminAuditCountQuery({ action: "login", q: "", from: 0, to: 0, like: null });
  assert.equal(db.prepare(byAction.sql).get(...byAction.args).n, oldCount("WHERE a.action = ?", "login"));
  assert.match(plan(db, byAction.sql, ...byAction.args), /admin_audit_action_recent/);

  const like = "%user42%";
  const byQ = adminAuditCountQuery({ action: "", q: "user42", from: 0, to: 0, like });
  assert.equal(
    db.prepare(byQ.sql).get(...byQ.args).n,
    oldCount(
      "WHERE (u.username LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\' OR a.target_id LIKE ? ESCAPE '\\' OR a.action LIKE ? ESCAPE '\\')",
      like, like, like, like,
    ),
  );
});
