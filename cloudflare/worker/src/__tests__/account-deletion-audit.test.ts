// A manual account deletion has to leave an answer to "who deleted this
// account, what was it, and what actually went". admin_audit cannot be that
// answer: it is keyed on the actor and cascades when the actor's users row goes,
// so a self-deletion erases its own trail in the same batch. The record lives on
// the intent row, in two halves — the snapshot taken before anything is removed,
// and the counts folded in after the batch runs.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_DELETION_DONE_SQL,
  accountDeletionDetailSnapshot,
  accountDeletionResidue,
  mergeAccountDeletionDetail,
} from "../account-deletion";

describe("the snapshot says what the account was", () => {
  it("keeps a hash of the address, never the address", () => {
    const detail = accountDeletionDetailSnapshot({
      mode: "self",
      actorId: "user-1",
      requestedAt: 1_000,
      username: "eyad",
      addressHash: "a".repeat(32),
      role: "student",
      cohort: "default",
      plans: [{ kind: "plan", itemKey: "osler-pro", source: "purchase" }],
    });
    expect(detail.addressHash).toBe("a".repeat(32));
    expect(JSON.stringify(detail)).not.toContain("@");
    expect(detail.plans).toEqual([{ kind: "plan", itemKey: "osler-pro", source: "purchase" }]);
    expect(detail.role).toBe("student");
  });
});

describe("the merge keeps both halves", () => {
  it("adds counts and residue without dropping the snapshot", () => {
    const snapshot = accountDeletionDetailSnapshot({
      mode: "admin",
      actorId: "admin-1",
      requestedAt: 1_000,
      username: "eyad",
      addressHash: "b".repeat(32),
      role: "student",
      cohort: "default",
      plans: [],
    });
    const merged = JSON.parse(
      mergeAccountDeletionDetail(JSON.stringify(snapshot), {
        removed: { sessions: 3, users: 1 },
        notRemoved: { contentBucketObjects: "2 objects stay" },
        completedAt: 2_000,
      }),
    );
    expect(merged.mode).toBe("admin");
    expect(merged.actorId).toBe("admin-1");
    expect(merged.addressHash).toBe("b".repeat(32));
    expect(merged.removed).toEqual({ sessions: 3, users: 1 });
    expect(merged.notRemoved.contentBucketObjects).toBe("2 objects stay");
    expect(merged.completedAt).toBe(2_000);
  });

  it("survives a corrupt detail rather than throwing on a completed deletion", () => {
    const merged = JSON.parse(
      mergeAccountDeletionDetail("not json at all", { removed: { users: 1 }, notRemoved: {}, completedAt: 5 }),
    );
    expect(merged.removed).toEqual({ users: 1 });
  });
});

describe("the record names what was NOT removed", () => {
  it("calls out the content-bucket objects the content_objects rows leave behind", () => {
    const residue = accountDeletionResidue({ mode: "self", contentObjects: 4, examDatabaseBound: true, examAttemptsRemoved: 7 });
    expect(residue.contentBucketObjects).toContain("4 R2 object(s)");
    expect(residue.contentBucketObjects).toContain("NOT deleted");
    expect(residue.examAttempts).toContain("7");
    expect(residue.supportThreads).toContain("messages deleted");
    expect(residue.supportThreads).toContain("OTHER users");
    expect(residue.cohortEntitlements).toContain("COHORT");
    expect(residue.thisRecord).toContain("retained");
  });

  it("says plainly when there was no exam database to remove from", () => {
    const residue = accountDeletionResidue({ mode: "self", contentObjects: 0, examDatabaseBound: false, examAttemptsRemoved: null });
    expect(residue.examAttempts).toContain("no exam database bound");
    expect(residue.contentBucketObjects).toBeUndefined();
  });

  it("records that an admin deletion reassigns content instead of deleting it", () => {
    const residue = accountDeletionResidue({ mode: "admin", contentObjects: 0, examDatabaseBound: true, examAttemptsRemoved: 0 });
    expect(residue.contentOwnership).toContain("REASSIGNED");
  });
});

describe("the detail survives the completion scrub", () => {
  it("keeps the record when the row's own address and username are scrubbed", async () => {
    const detail = accountDeletionDetailSnapshot({
      mode: "self",
      actorId: "user-9",
      requestedAt: 1_000,
      username: "someone",
      addressHash: "c".repeat(32),
      role: "student",
      cohort: "default",
      plans: [],
    });
    // The test database has no migrations applied; this is the shape the
    // migration produces (0022 + 0023 + 0040's detail column).
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS account_deletion_intents (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, requested_at INTEGER NOT NULL,
      actor_id TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      username TEXT NOT NULL, email TEXT, sync_shard INTEGER NOT NULL DEFAULT 1,
      completed_at INTEGER, outcome TEXT, exam_step_ran INTEGER, exam_attempts_removed INTEGER,
      detail TEXT
    )`).run();
    await env.DB.prepare(
      `INSERT INTO account_deletion_intents (id, user_id, requested_at, actor_id, mode, state, username, email, sync_shard, detail)
       VALUES ('intent-9', 'user-9', 1000, 'user-9', 'self', 'account_deleted', 'someone', 'someone@example.test', 1, ?)`,
    )
      .bind(JSON.stringify(detail))
      .run();

    await env.DB.prepare(ACCOUNT_DELETION_DONE_SQL).bind(2_000, "done", 0, 0, "intent-9").run();

    const row = await env.DB.prepare("SELECT username, email, detail FROM account_deletion_intents WHERE id = 'intent-9'").first<{ username: string; email: string | null; detail: string }>();
    // The scrub still does its job on the plaintext columns…
    expect(row!.username).toBe("[deleted]");
    expect(row!.email).toBeNull();
    // …and the audit record is what is left, which is the point.
    expect(JSON.parse(row!.detail).addressHash).toBe("c".repeat(32));
    expect(JSON.parse(row!.detail).actorId).toBe("user-9");
    await env.DB.prepare("DELETE FROM account_deletion_intents WHERE id = 'intent-9'").run();
  });
});
