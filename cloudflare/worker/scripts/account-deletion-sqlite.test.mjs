// Proof for the account-deletion fix (migration 0023).
//
// Runs the real state machine from src/account-deletion.ts against a database
// built from the real migrations, with PRAGMA foreign_keys = ON, so the
// foreign-key behaviour the fix is about is actually enforced.
//
//   node --test scripts/account-deletion-sqlite.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACCOUNT_DELETION_ATTEMPTS_DELETED_SQL,
  ACCOUNT_DELETION_DONE_SQL,
  PENDING_ACCOUNT_DELETION_SQL,
  accountDeletionCompletionColumns,
  completeAccountDeletion,
} from "../src/account-deletion.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const CORE_MIGRATIONS = path.join(here, "..", "migrations");
const EXAMS_MIGRATIONS = path.join(here, "..", "migrations-exams");

function migrationFiles(dir, { upTo } = {}) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .filter((f) => !upTo || f.slice(0, 4) <= upTo);
}

function openDb(dir, options) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of migrationFiles(dir, options)) {
    db.exec(fs.readFileSync(path.join(dir, file), "utf8"));
  }
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1, "foreign keys must be enforced");
  return db;
}

const NOW = 1_767_000_000_000;

function seedUser(db, { id = "user-self", username = "student", email = "student@example.invalid" } = {}) {
  db.prepare(
    `INSERT INTO users (id, username, email, display_name, password_hash, password_salt, role, created_at, updated_at)
     VALUES (?, ?, ?, 'Student', 'hash', 'salt', 'student', ?, ?)`,
  ).run(id, username, email, NOW, NOW);
  db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('session-1', ?, 'th-1', ?, ?)")
    .run(id, NOW + 1000, NOW);
  db.prepare("INSERT INTO content_objects (id, r2_key_base, content_type, created_by, created_at, updated_at) VALUES ('content-1', 'content/x', 'quiz', ?, ?, ?)")
    .run(id, NOW, NOW);
  db.prepare("INSERT INTO webhooks (id, url, events, created_by, created_at) VALUES ('hook-1', 'https://example.invalid/h', 'account.deleted', ?, ?)")
    .run(id, NOW);
  db.prepare("INSERT INTO email_log (id, to_address, subject, provider, status, created_at) VALUES ('mail-1', ?, 'Hi', 'resend', 'sent', ?)")
    .run(String(email).toLowerCase(), NOW);
}

function seedExamAttempts(exams, userId, count) {
  exams.prepare(
    `INSERT INTO exams (id, content_id, title, duration_minutes, status, created_by, created_at, updated_at)
     VALUES ('exam-1', 'content-1', 'Exam', 30, 'active', 'admin-1', ?, ?)`,
  ).run(NOW, NOW);
  for (let i = 0; i < count; i++) {
    exams.prepare(
      `INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at)
       VALUES (?, 'exam-1', ?, ?, 'in_progress', ?, ?)`,
    ).run(`attempt-${i}`, userId, i + 1, NOW, NOW + 60_000);
  }
}

function seedIntent(db, { id, userId, mode = "self", state = "pending", actorId = userId, examStepRan = null, examAttemptsRemoved = null }) {
  db.prepare(
    `INSERT INTO account_deletion_intents
       (id, user_id, requested_at, actor_id, mode, state, username, email, sync_shard, exam_step_ran, exam_attempts_removed)
     VALUES (?, ?, ?, ?, ?, ?, 'student', 'student@example.invalid', 1, ?, ?)`,
  ).run(id, userId, NOW, actorId, mode, state, examStepRan, examAttemptsRemoved);
  return db.prepare("SELECT * FROM account_deletion_intents WHERE id = ?").get(id);
}

/** The self-deletion statements from src/index.ts deleteAccountAndMark, in order. */
function selfDeletionStatements(deletion) {
  const userId = deletion.user_id;
  const email = String(deletion.email ?? "").toLowerCase();
  return [
    ["DELETE FROM webhooks WHERE created_by = ?", userId],
    ["DELETE FROM content_objects WHERE created_by = ?", userId],
    ["DELETE FROM sessions WHERE user_id = ?", userId],
    ["DELETE FROM refresh_tokens WHERE user_id = ?", userId],
    ["DELETE FROM password_reset_tokens WHERE user_id = ?", userId],
    ["DELETE FROM auth_identities WHERE user_id = ?", userId],
    ["DELETE FROM auth_handoffs WHERE user_id = ?", userId],
    ["DELETE FROM api_tokens WHERE user_id = ?", userId],
    ["DELETE FROM login_failures WHERE identifier = ? OR identifier = ?", deletion.username.toLowerCase(), email],
    ["DELETE FROM support_messages WHERE thread_id IN (SELECT id FROM support_threads WHERE user_id = ?)", userId],
    ["UPDATE support_threads SET user_id = NULL, username = 'Deleted user', subject = '[deleted]', context = NULL, access_token_hash = NULL, deleted_at = ? WHERE user_id = ?", NOW, userId],
    ["UPDATE support_tickets SET user_id = NULL, username = 'Deleted user', subject = '[deleted]', message = '[deleted]', context = NULL, reply = NULL, access_token_hash = NULL, deleted_at = ? WHERE user_id = ?", NOW, userId],
    ["DELETE FROM email_log WHERE to_address = ?", email],
    ["DELETE FROM email_verify_tokens WHERE user_id = ?", userId],
    ["DELETE FROM users WHERE id = ?", userId],
    ["UPDATE account_deletion_intents SET state = 'account_deleted' WHERE id = ? AND state = 'attempts_deleted'", deletion.id],
  ];
}

function deletionSteps(db, exams) {
  return {
    deleteExamAttempts: async ({ user_id }) => {
      const count = exams.prepare("SELECT COUNT(*) AS count FROM exam_attempts WHERE user_id = ?").get(user_id);
      exams.prepare("DELETE FROM exam_attempts WHERE user_id = ?").run(user_id);
      return Number(count?.count ?? 0);
    },
    markAttemptsDeleted: async ({ id }, checkpoint) => {
      db.prepare(ACCOUNT_DELETION_ATTEMPTS_DELETED_SQL).run(
        checkpoint.examStepRan ? 1 : 0,
        checkpoint.examAttemptsRemoved,
        id,
      );
    },
    deleteAccountAndMark: async (deletion) => {
      db.exec("BEGIN");
      try {
        for (const [sql, ...params] of selfDeletionStatements(deletion)) db.prepare(sql).run(...params);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    // The sync shard is a separate D1 database; its rows are not part of this
    // schema, and the step is idempotent, so it is a no-op here.
    deleteSyncData: async () => {},
    markDone: async (deletion, outcome) => {
      const columns = accountDeletionCompletionColumns(outcome, NOW + 5000);
      db.prepare(ACCOUNT_DELETION_DONE_SQL).run(
        columns.completed_at,
        columns.outcome,
        columns.exam_step_ran,
        columns.exam_attempts_removed,
        deletion.id,
      );
    },
  };
}

/** Mirrors reconcileAccountDeletions in src/index.ts. */
async function reconcile(db, exams) {
  const pending = db.prepare(PENDING_ACCOUNT_DELETION_SQL).all();
  const errors = [];
  for (const intent of pending) {
    try {
      await completeAccountDeletion(intent, deletionSteps(db, exams));
    } catch (error) {
      errors.push(String(error));
    }
  }
  return { pending: pending.length, errors };
}

function totalChanges(db) {
  return db.prepare("SELECT total_changes() AS changes").get().changes;
}

test("self-deletion completes on the real schema and the reconciler then writes nothing", async () => {
  const db = openDb(CORE_MIGRATIONS);
  const exams = openDb(EXAMS_MIGRATIONS);
  seedUser(db);
  // exam_attempts is unique per (exam_id, user_id), so one attempt per exam.
  seedExamAttempts(exams, "user-self", 1);
  const intent = seedIntent(db, { id: "intent-self", userId: "user-self" });

  const outcome = await completeAccountDeletion(intent, deletionSteps(db, exams));

  assert.equal(outcome.finalState, "done");
  assert.equal(outcome.examStepRan, true);
  assert.equal(outcome.examAttemptsRemoved, 1);

  // The account is gone, the intent row survived (no foreign key on user_id).
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'user-self'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'user-self'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM content_objects WHERE created_by = 'user-self'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM webhooks WHERE created_by = 'user-self'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM email_log").get().n, 0);
  assert.equal(exams.prepare("SELECT COUNT(*) AS n FROM exam_attempts WHERE user_id = 'user-self'").get().n, 0);

  const row = db.prepare("SELECT * FROM account_deletion_intents WHERE id = 'intent-self'").get();
  assert.ok(row, "the intent row must still exist after the account is deleted");
  assert.equal(row.state, "done");
  assert.equal(row.outcome, "done");
  assert.equal(row.completed_at, NOW + 5000);
  assert.equal(row.exam_step_ran, 1);
  assert.equal(row.exam_attempts_removed, 1);
  assert.equal(row.username, "[deleted]");
  assert.equal(row.email, null);

  // No admin_audit completion row: the write that used to fail the foreign key
  // is gone entirely, so nothing is keyed on the deleted actor.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_audit").get().n, 0);

  const before = totalChanges(db);
  const run = await reconcile(db, exams);
  assert.deepEqual(run, { pending: 0, errors: [] });
  assert.equal(totalChanges(db), before, "a reconciler pass after completion must write nothing");

  db.close();
  exams.close();
});

test("an intent past the exam step with no checkpoint still reaches done", async () => {
  const db = openDb(CORE_MIGRATIONS);
  const exams = openDb(EXAMS_MIGRATIONS);
  // An intent written before migration 0023: the users row is already gone and
  // the exam columns are NULL. It must finish, not wedge.
  seedIntent(db, { id: "intent-legacy", userId: "user-gone", state: "account_deleted" });

  const run = await reconcile(db, exams);
  assert.deepEqual(run, { pending: 1, errors: [] });

  const row = db.prepare("SELECT * FROM account_deletion_intents WHERE id = 'intent-legacy'").get();
  assert.equal(row.state, "done");
  assert.equal(row.outcome, "done");
  assert.equal(row.exam_step_ran, null);
  assert.equal(row.exam_attempts_removed, null);
  assert.ok(Number.isInteger(row.completed_at));

  const after = await reconcile(db, exams);
  assert.deepEqual(after, { pending: 0, errors: [] });

  db.close();
  exams.close();
});

test("the audit insert this fix removes really does fail on a schema that still has the actor foreign key", () => {
  // 0022 already rebuilt admin_audit without the actor foreign key, so at head
  // the old completion insert would not fail. The wedge the fix removes is the
  // one a schema at 0021 has, and the one any future restore of the foreign key
  // would bring back: a post-delete row keyed on the deleted actor.
  const db = openDb(CORE_MIGRATIONS, { upTo: "0021" });
  seedUser(db, { id: "user-legacy" });
  // Same order as deleteAccountAndMark: webhooks.created_by has no ON DELETE
  // action, so the row goes before the users row.
  db.prepare("DELETE FROM webhooks WHERE created_by = 'user-legacy'").run();
  db.prepare("DELETE FROM users WHERE id = 'user-legacy'").run();

  assert.throws(
    () => db.prepare(
      `INSERT INTO admin_audit (id, actor_id, action, target_id, detail, prev_hash, row_hash, created_at)
       VALUES ('audit-1', 'user-legacy', 'self_delete_account_completed', 'user-legacy', '{}', '', 'h', ?)`,
    ).run(NOW),
    /FOREIGN KEY/i,
  );

  const head = openDb(CORE_MIGRATIONS);
  assert.deepEqual(head.prepare("PRAGMA foreign_key_list(admin_audit)").all(), []);

  db.close();
  head.close();
});
