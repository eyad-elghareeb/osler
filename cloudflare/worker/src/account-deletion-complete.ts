/**
 * Finishing an account deletion that was already committed.
 *
 * A deletion is recorded as an intent before any of its steps run, because the
 * steps span D1, R2 and the exam database and cannot be one transaction. Two
 * callers drive the remainder: the admin route that started it, and the cron,
 * which retries whatever is still pending. They have to run the same steps in
 * the same order, so the steps live here rather than in either caller.
 */
import type { Env, UserRow } from "./env";
import { id, now, sha256 } from "./core";
import { ensureShardSchema, syncDb, userSyncShard } from "./d1";
import {
  ACCOUNT_DELETION_ATTEMPTS_DELETED_SQL,
  ACCOUNT_DELETION_DONE_SQL,
  PENDING_ACCOUNT_DELETION_SQL,
  accountDeletionCompletionColumns,
  accountDeletionDetailSnapshot,
  accountDeletionIntentAuditDetail,
  accountDeletionResidue,
  completeAccountDeletion,
  mergeAccountDeletionDetail,
  type AccountDeletionIntent,
  type AccountDeletionMode,
  type AccountDeletionOutcome,
} from "./account-deletion";
import { ensureExamSchema, examDb, clearExamAssetAccessCache } from "./exams";
import { auditLog, makeAuditEntry } from "./audit";
import { closeRealtimeSocketsNow } from "./realtime-close";
import { deleteUserExportObjects } from "./apkg/builder";
import { callAiWorker } from "./ai";
export async function accountRowExists(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 AS present FROM users WHERE id = ?").bind(userId).first<{ present: number }>();
  return Boolean(row?.present);
}

export async function completePersistedAccountDeletion(env: Env, intent: AccountDeletionIntent): Promise<void> {
  try {
    await completePersistedAccountDeletionSteps(env, intent);
  } catch (error) {
    // Everything left once the users row is gone is retryable bookkeeping the
    // reconciler will pick up. The account the caller asked to delete is
    // already deleted, so that must not surface as a 500.
    if (await accountRowExists(env, intent.user_id)) throw error;
    console.error("account deletion bookkeeping failed after the account was deleted", { intentId: intent.id, error: String(error) });
  }
}

async function completePersistedAccountDeletionSteps(env: Env, intent: AccountDeletionIntent): Promise<void> {
  await completeAccountDeletion(intent, {
    ...(env.EXAMS_DB ? { deleteExamAttempts: async ({ user_id }: AccountDeletionIntent) => {
      // Count before deleting: the count is what the intent records as
      // exam_attempts_removed, and a retry that finds nothing left must not
      // overwrite a recorded number with 0.
      const count = await examDb(env).prepare("SELECT COUNT(*) AS count FROM exam_attempts WHERE user_id = ?").bind(user_id).first<{ count: number }>();
      await examDb(env).prepare("DELETE FROM exam_attempts WHERE user_id = ?").bind(user_id).run();
      // A deleted attempt must lose asset access now, not when its per-isolate
      // memo entry expires.
      clearExamAssetAccessCache();
      return Number(count?.count ?? 0);
    } } : {}),
    markAttemptsDeleted: async ({ id }, checkpoint) => {
      await env.DB.prepare(ACCOUNT_DELETION_ATTEMPTS_DELETED_SQL)
        .bind(checkpoint.examStepRan ? 1 : 0, checkpoint.examAttemptsRemoved, id)
        .run();
    },
    deleteAccountAndMark: async (deletion) => {
      const userId = deletion.user_id;
      // Export files first: their rows cascade with the users row
      // below, and once the row is gone nothing names the R2 object
      // for the expiry sweep to find. Best-effort — a bucket failure
      // must not wedge the deletion itself.
      await deleteUserExportObjects(env, userId).catch((error) =>
        console.error("[account-deletion] export object cleanup failed", { userId, error: String(error) }),
      );
      // The student's real provider keys live in the AI worker's own
      // database; the local ai_user_keys table below is not where they
      // are written. Delete them there first, and let a failure throw:
      // the intent stays pending and the reconciler retries, rather
      // than "done" leaving paid-key ciphertext behind forever. No AI
      // binding = no keys could ever have been stored.
      const aiKeys = await callAiWorker(env, "/keys/user", {
        method: "DELETE",
        body: JSON.stringify({ userId }),
      });
      if (aiKeys && !aiKeys.ok) throw new Error(`AI key deletion failed: ${aiKeys.status}`);
      const actorId = deletion.actor_id;
      // Every statement is labelled so the batch's own change counts can become
      // the record of what was removed. A deletion whose log says "removed: {}"
      // is a deletion nobody can audit afterwards.
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS ai_user_keys (user_id TEXT NOT NULL, provider TEXT NOT NULL, ciphertext TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ok', updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, provider))").run();
      const labelled: Array<{ table: string; stmt: D1PreparedStatement }> = [];
      const add = (table: string, stmt: D1PreparedStatement) => labelled.push({ table, stmt });
      if (deletion.mode === "admin") {
        add("content_objects.reassigned", env.DB.prepare("UPDATE content_objects SET created_by = ? WHERE created_by = ?").bind(actorId, userId));
        add("webhooks.reassigned", env.DB.prepare("UPDATE webhooks SET created_by = ? WHERE created_by = ?").bind(actorId, userId));
      } else {
        add("webhooks", env.DB.prepare("DELETE FROM webhooks WHERE created_by = ?").bind(userId));
        add("content_objects", env.DB.prepare("DELETE FROM content_objects WHERE created_by = ?").bind(userId));
      }
      add("sessions", env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId));
      add("refresh_tokens", env.DB.prepare("DELETE FROM refresh_tokens WHERE user_id = ?").bind(userId));
      add("password_reset_tokens", env.DB.prepare("DELETE FROM password_reset_tokens WHERE user_id = ?").bind(userId));
      add("auth_identities", env.DB.prepare("DELETE FROM auth_identities WHERE user_id = ?").bind(userId));
      add("auth_handoffs", env.DB.prepare("DELETE FROM auth_handoffs WHERE user_id = ?").bind(userId));
      add("api_tokens", env.DB.prepare("DELETE FROM api_tokens WHERE user_id = ?").bind(userId));
      // Username, address, and the resolved-account key login failures
      // are recorded under now (rate-limit.ts loginLockoutKeyForUser,
      // stored lowercased like every identifier row).
      add("login_failures", env.DB.prepare("DELETE FROM login_failures WHERE identifier = ? OR identifier = ? OR identifier = ?").bind(deletion.username.toLowerCase(), String(deletion.email ?? "").toLowerCase(), `user:${userId}`.toLowerCase()));
      add("support_messages", env.DB.prepare("DELETE FROM support_messages WHERE thread_id IN (SELECT id FROM support_threads WHERE user_id = ?)").bind(userId));
      add("support_threads.scrubbed", env.DB.prepare("UPDATE support_threads SET user_id = NULL, username = ?, subject = ?, context = NULL, access_token_hash = NULL, deleted_at = ? WHERE user_id = ?").bind("Deleted user", "[deleted]", now(), userId));
      add("support_tickets.scrubbed", env.DB.prepare("UPDATE support_tickets SET user_id = NULL, username = ?, subject = ?, message = ?, context = NULL, reply = NULL, access_token_hash = NULL, deleted_at = ? WHERE user_id = ?").bind("Deleted user", "[deleted]", "[deleted]", now(), userId));
      // Case-insensitive: rows are written with the recipient as supplied,
      // so an exact match on the lowercased address left case variants.
      add("email_log", env.DB.prepare("DELETE FROM email_log WHERE lower(to_address) = ?").bind(String(deletion.email ?? "").toLowerCase()));
      add("email_verify_tokens", env.DB.prepare("DELETE FROM email_verify_tokens WHERE user_id = ?").bind(userId));
      add("entitlements", env.DB.prepare("DELETE FROM entitlements WHERE subject_type = 'user' AND subject_id = ?").bind(userId));
      add("push_subscriptions", env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").bind(userId));
      add("push_preferences", env.DB.prepare("DELETE FROM push_preferences WHERE user_id = ?").bind(userId));
      add("ai_user_keys", env.DB.prepare("DELETE FROM ai_user_keys WHERE user_id = ?").bind(userId));
      // No-FK user-keyed tables: nothing cascades these with the users row,
      // so without an explicit delete they retain the student's answers,
      // assistant history, voice sessions and pending reminders forever
      // (question_bank_attempts has no prune anywhere). Existence-guarded:
      // several are created lazily or by later migrations, and a missing
      // table must not fail the whole deletion batch. invite_uses is
      // deliberately NOT here — migration 0028 retains it as the record
      // that the invite spent a use; the residue record discloses it.
      const optionalTables: Array<[string, string, unknown[]]> = [
        ["question_bank_attempts", "DELETE FROM question_bank_attempts WHERE user_id = ?", [userId]],
        ["question_bank_attempt_stats", "DELETE FROM question_bank_attempt_stats WHERE user_id = ?", [userId]],
        ["ai_voice_sessions", "DELETE FROM ai_voice_sessions WHERE user_id = ?", [userId]],
        ["ai_assistant_conversations", "DELETE FROM ai_assistant_conversations WHERE user_id = ?", [userId]],
        ["ai_assistant_proposals", "DELETE FROM ai_assistant_proposals WHERE user_id = ?", [userId]],
        ["attempt_session_markers", "DELETE FROM attempt_session_markers WHERE user_id = ?", [userId]],
        ["mcp_oauth_codes", "DELETE FROM mcp_oauth_codes WHERE user_id = ?", [userId]],
        ["login_codes", "DELETE FROM login_codes WHERE user_id = ?", [userId]],
        ["push_events", "DELETE FROM push_events WHERE user_id = ?", [userId]],
        ["plugin_deliveries", "DELETE FROM plugin_deliveries WHERE user_id = ?", [userId]],
        ["plugin_webhooks", "DELETE FROM plugin_webhooks WHERE user_id = ?", [userId]],
        ["plugin_data", "DELETE FROM plugin_data WHERE user_id = ?", [userId]],
        ["plugin_progress_writes", "DELETE FROM plugin_progress_writes WHERE user_id = ?", [userId]],
        ["plugin_installs", "DELETE FROM plugin_installs WHERE user_id = ?", [userId]],
        ["plugin_sources", "DELETE FROM plugin_sources WHERE user_id = ?", [userId]],
        ["anki_export_reservations", "DELETE FROM anki_export_reservations WHERE user_id = ?", [userId]],
        ["anki_export_counters", "DELETE FROM anki_export_counters WHERE user_id = ?", [userId]],
        ["anki_exported_identities", "DELETE FROM anki_exported_identities WHERE user_id = ?", [userId]],
        ["access_requests", "DELETE FROM access_requests WHERE lower(email) = ?", [String(deletion.email ?? "").toLowerCase()]],
        // Authorship pointers on rows that outlive the account: null the
        // pointer, keep the row (an invite/bank/batch is instance history,
        // not the student's data). content_uploads is deliberately NOT
        // deleted: its row is the only record naming the R2 multipart
        // upload, and the cron sweep aborts + cleans it within 24h —
        // deleting the row would leak the parts forever.
        ["invites.created_by", "UPDATE invites SET created_by = NULL WHERE created_by = ?", [userId]],
        ["access_requests.decided_by", "UPDATE access_requests SET decided_by = NULL WHERE decided_by = ?", [userId]],
        ["entitlements.granted_by", "UPDATE entitlements SET granted_by = NULL WHERE granted_by = ?", [userId]],
        ["question_banks.created_by", "UPDATE question_banks SET created_by = NULL WHERE created_by = ?", [userId]],
        ["qbank_analysis_runs.created_by", "UPDATE qbank_analysis_runs SET created_by = NULL WHERE created_by = ?", [userId]],
        ["content_publish_batches.actor_id", "UPDATE content_publish_batches SET actor_id = NULL WHERE actor_id = ?", [userId]],
        // No FK on either: admin_push_preferences is keyed by user_id
        // alone (a deleted staff member's event choices lingered), and
        // cohorts.created_by is a bare pointer (the batch outlives its
        // creator, the pointer must not name a deleted account).
        ["admin_push_preferences", "DELETE FROM admin_push_preferences WHERE user_id = ?", [userId]],
        ["cohorts.created_by", "UPDATE cohorts SET created_by = NULL WHERE created_by = ?", [userId]],
      ];
      const tableOf = (label: string) => label.split(".")[0];
      // No catch: a transient sqlite_master failure must fail the deletion
      // and retry, not silently skip every optional delete undisclosed.
      const present = await env.DB.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${optionalTables.map(() => "?").join(", ")})`,
      ).bind(...optionalTables.map(([label]) => tableOf(label))).all<{ name: string }>();
      const presentNames = new Set((present?.results ?? []).map((row) => row.name));
      // push_events predates its user_id column (0062 vs 0065): on an
      // instance between those migrations the table exists, the column
      // does not, and the DELETE would throw inside the transactional
      // batch and wedge every reconciler retry.
      if (presentNames.has("push_events")) {
        const cols = await env.DB.prepare("PRAGMA table_info(push_events)").all<{ name: string }>();
        if (!(cols.results ?? []).some((col) => col.name === "user_id")) presentNames.delete("push_events");
      }
      for (const [label, sql, binds] of optionalTables) {
        if (presentNames.has(tableOf(label))) add(label, env.DB.prepare(sql).bind(...binds));
      }
      add("users", env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId));
      add("account_deletion_intents", env.DB.prepare("UPDATE account_deletion_intents SET state = 'account_deleted' WHERE id = ? AND state = 'attempts_deleted'").bind(deletion.id));
      const results = await env.DB.batch(labelled.map((entry) => entry.stmt));
      const removed: Record<string, number> = {};
      labelled.forEach((entry, index) => {
        const changes = Number((results?.[index] as any)?.meta?.changes ?? 0);
        if (changes > 0) removed[entry.table] = (removed[entry.table] ?? 0) + changes;
      });
      // The record of what happened, written AFTER the batch (it needs the
      // counts) and NEVER allowed to fail the deletion: a deletion that did not
      // happen because logging broke is worse than a missing log line. A
      // failure here is loud in the log and leaves the snapshot half written,
      // which still says who, what and when.
      try {
        const row = await env.DB.prepare("SELECT detail FROM account_deletion_intents WHERE id = ?").bind(deletion.id).first<{ detail: string | null }>();
        const detail = mergeAccountDeletionDetail(row?.detail ?? null, {
          removed,
          notRemoved: accountDeletionResidue({
            mode: deletion.mode === "admin" ? "admin" : "self",
            contentObjects: removed["content_objects"] ?? 0,
            examDatabaseBound: Boolean(env.EXAMS_DB),
            examAttemptsRemoved: null,
          }),
          completedAt: now(),
        });
        await env.DB.prepare("UPDATE account_deletion_intents SET detail = ? WHERE id = ?").bind(detail, deletion.id).run();
      } catch (error) {
        console.error("[account-deletion] could not record removal counts", {
          intentId: deletion.id,
          error: String((error as any)?.message || error),
        });
      }
    },
    deleteSyncData: async ({ user_id, sync_shard }) => {
      await ensureShardSchema(env, "sync", sync_shard);
      await syncDb(env, sync_shard).batch([
        syncDb(env, sync_shard).prepare("DELETE FROM progress_documents WHERE user_id = ?").bind(user_id),
        syncDb(env, sync_shard).prepare("DELETE FROM sync_document_snapshots WHERE user_id = ?").bind(user_id),
      ]);
    },
    markDone: async (deletion, outcome) => {
      // The actor's users row is already gone on a self-deletion, so the
      // outcome goes on the intent row (no foreign key, survives the delete)
      // in the same batch as the terminal state, never into admin_audit,
      // where actor_id's ON DELETE CASCADE would fail the insert and wedge
      // every retry (migration 0023).
      const columns = accountDeletionCompletionColumns(outcome, now());
      await env.DB.batch([
        env.DB.prepare(ACCOUNT_DELETION_DONE_SQL)
          .bind(columns.completed_at, columns.outcome, columns.exam_step_ran, columns.exam_attempts_removed, deletion.id),
      ]);
    },
  });
}

export async function reconcileAccountDeletions(env: Env): Promise<void> {
  if (env.EXAMS_DB) await ensureExamSchema(env);
  const pending = await env.DB.prepare(PENDING_ACCOUNT_DELETION_SQL).all<AccountDeletionIntent>();
  for (const intent of pending.results ?? []) {
    try {
      await completePersistedAccountDeletion(env, intent);
      // A deletion finished here may be the one whose request died mid-flight,
      // leaving that user's sockets open. No request context to hand a promise
      // to, so this one is awaited.
      await closeRealtimeSocketsNow(env, intent.user_id);
    } catch (error) {
      console.error("account deletion reconciliation failed", { intentId: intent.id, error: String(error) });
    }
  }
}

export async function findAccountDeletionIntent(env: Env, userId: string): Promise<AccountDeletionIntent | null> {
  return env.DB.prepare("SELECT * FROM account_deletion_intents WHERE user_id = ?").bind(userId).first<AccountDeletionIntent>();
}

/** Fence at intent: revoke every credential and push subscription NOW,
 *  not at the core sweep — between intent and sweep the account was fully
 *  live and could write (or log back in) ahead of the deletion. Each
 *  statement is existence-tolerant (lazy tables) and idempotent, so the
 *  existing-intent path re-fences after a crash. If the audit append
 *  ultimately fails and the intent is rolled back, the user is signed out
 *  everywhere but the account lives — fail-safe, documented. */
export async function fenceAccountDeletion(env: Env, userId: string): Promise<void> {
  const at = now();
  const statements = [
    "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
    "UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
    "UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
  ];
  for (const sql of statements) {
    await env.DB.prepare(sql).bind(at, userId).run().catch(() => null);
  }
  for (const table of ["password_reset_tokens", "email_verify_tokens", "auth_handoffs", "login_codes", "mcp_oauth_codes", "push_subscriptions", "push_preferences"]) {
    await env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(userId).run().catch(() => null);
  }
  for (const table of ["support_threads", "support_tickets"]) {
    await env.DB.prepare(`UPDATE ${table} SET access_token_hash = NULL WHERE user_id = ?`).bind(userId).run().catch(() => null);
  }
}

export async function beginAccountDeletion(env: Env, user: UserRow, actorId: string, mode: AccountDeletionMode): Promise<AccountDeletionIntent> {
  const existing = await findAccountDeletionIntent(env, user.id);
  if (existing) {
    await fenceAccountDeletion(env, user.id);
    return existing;
  }

  const intentId = id();
  const requestedAt = now();
  const syncShard = userSyncShard(user);
  // What the account IS, captured before the batch removes any of it. The
  // address goes in as a truncated hash: this is the moment to stop holding it
  // in the clear, and the hash still answers "was this the address" for someone
  // who already has it.
  const addressHash = user.email ? (await sha256(String(user.email).trim().toLowerCase())).slice(0, 32) : null;
  let plans: Array<{ kind: string; itemKey: string; source: string }> = [];
  try {
    const granted = await env.DB.prepare("SELECT kind, item_key, source FROM entitlements WHERE subject_type = 'user' AND subject_id = ?").bind(user.id).all<any>();
    plans = (granted.results ?? []).map((row: any) => ({ kind: String(row.kind), itemKey: String(row.item_key), source: String(row.source ?? "") }));
  } catch {
    // An instance that has not applied the entitlements migration has no plans
    // to record; the deletion must not depend on this query.
  }
  const detail = accountDeletionDetailSnapshot({
    mode,
    actorId,
    requestedAt,
    username: user.username,
    addressHash,
    role: (user as any).role ?? null,
    cohort: (env as any).COHORT || "default",
    plans,
  });
  for (let attempt = 0; attempt < 8; attempt++) {
    const audit = await makeAuditEntry(env, actorId, mode === "admin" ? "delete_user" : "self_delete_account", user.id, {
      ...accountDeletionIntentAuditDetail({
        intentId,
        mode,
        requestedAt,
        actorId,
        username: user.username,
        examDatabaseBound: Boolean(env.EXAMS_DB),
      }),
    });
    const results = await env.DB.batch([
      env.DB.prepare(`INSERT INTO account_deletion_intents
        (id, user_id, requested_at, actor_id, mode, state, username, email, sync_shard, detail)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
        ON CONFLICT(user_id) DO NOTHING`)
        .bind(intentId, user.id, requestedAt, actorId, mode, user.username, user.email ?? null, syncShard, JSON.stringify(detail)),
      env.DB.prepare(`INSERT OR IGNORE INTO admin_audit
        (id, actor_id, action, target_id, detail, prev_hash, row_hash, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM account_deletion_intents WHERE id = ? AND user_id = ?)
          AND COALESCE((SELECT row_hash FROM admin_audit ORDER BY rowid DESC LIMIT 1), '') = ?`)
        .bind(audit.id, audit.actorId, audit.action, audit.targetId, audit.detailJson, audit.prevHash, audit.rowHash, audit.createdAt, intentId, user.id, audit.prevHash),
    ]);
    if (Number((results[1] as any)?.meta?.changes ?? 0) > 0) break;
    const existing = await findAccountDeletionIntent(env, user.id);
    if (existing && existing.id !== intentId) {
      await fenceAccountDeletion(env, user.id);
      return existing;
    }
    if (attempt === 7) {
      await env.DB.prepare("DELETE FROM account_deletion_intents WHERE id = ? AND state = 'pending'").bind(intentId).run().catch(() => null);
      throw new Error("Could not append account deletion audit entry");
    }
    await new Promise((r) => setTimeout(r, 5 + Math.random() * 25));
  }
  const intent = await findAccountDeletionIntent(env, user.id);
  if (!intent) throw new Error("Could not persist account deletion intent");
  await fenceAccountDeletion(env, user.id);
  return intent;
}
