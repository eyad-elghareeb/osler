export type AccountDeletionMode = "self" | "admin";
export type AccountDeletionState = "pending" | "attempts_deleted" | "account_deleted" | "done";

export interface AccountDeletionIntent {
  id: string;
  user_id: string;
  actor_id: string;
  mode: AccountDeletionMode;
  state: AccountDeletionState;
  username: string;
  email: string | null;
  sync_shard: number;
  /** Epoch ms when the intent reached `done` (migration 0023). */
  completed_at?: number | null;
  /** Terminal outcome written with `done` (migration 0023). */
  outcome?: string | null;
  /** 1 = exam cleanup ran, 0 = skipped because EXAMS_DB is unbound,
   *  null = resumed past the exam step with no recorded checkpoint. */
  exam_step_ran?: number | null;
  /** Rows the exam cleanup removed; null alongside a null exam_step_ran. */
  exam_attempts_removed?: number | null;
}

export interface AccountDeletionSteps {
  deleteExamAttempts?(intent: AccountDeletionIntent): Promise<number>;
  markAttemptsDeleted(intent: AccountDeletionIntent, checkpoint: AccountDeletionExamCheckpoint): Promise<void>;
  deleteAccountAndMark(intent: AccountDeletionIntent): Promise<void>;
  deleteSyncData(intent: AccountDeletionIntent): Promise<void>;
  markDone(intent: AccountDeletionIntent, outcome: AccountDeletionOutcome): Promise<void>;
}

export interface AccountDeletionOutcome {
  finalState: "done";
  examStepRan: boolean | null;
  examAttemptsRemoved: number | null;
  stepsCompleted: string[];
}

export interface AccountDeletionExamCheckpoint {
  examStepRan: boolean;
  examAttemptsRemoved: number;
}

/**
 * The only query the reconciler runs. Kept here so the SQLite proof test drives
 * the same statement the Worker does.
 */
export const PENDING_ACCOUNT_DELETION_SQL =
  "SELECT * FROM account_deletion_intents WHERE state != 'done' ORDER BY requested_at LIMIT 25";

/**
 * Advances the intent and stores the exam checkpoint in one statement. The
 * checkpoint has to land with the state change: if the exam rows are deleted and
 * the state update is lost, a retry would re-count zero attempts and report a
 * wrong examAttemptsRemoved.
 */
export const ACCOUNT_DELETION_ATTEMPTS_DELETED_SQL =
  "UPDATE account_deletion_intents SET state = 'attempts_deleted', exam_step_ran = ?, exam_attempts_removed = ? WHERE id = ? AND state = 'pending'";

/**
 * Terminal update: state, scrub, and the four outcome columns in one statement.
 * No admin_audit row is written here: the actor's users row is already gone on
 * a self-deletion, so an audit insert keyed on that actor would fail the
 * ON DELETE CASCADE foreign key and wedge the intent (migration 0023).
 */
export const ACCOUNT_DELETION_DONE_SQL =
  "UPDATE account_deletion_intents SET state = 'done', username = '[deleted]', email = NULL, completed_at = ?, outcome = ?, exam_step_ran = ?, exam_attempts_removed = ? WHERE id = ? AND state = 'account_deleted'";

export function accountDeletionIntentAuditDetail(input: {
  intentId: string;
  mode: AccountDeletionMode;
  requestedAt: number;
  actorId: string;
  username: string;
  examDatabaseBound: boolean;
}): Record<string, unknown> {
  return {
    deletionIntentId: input.intentId,
    mode: input.mode,
    requestedAt: input.requestedAt,
    username: input.username,
    ...(input.mode === "admin" ? { contentReassignedTo: input.actorId } : {}),
    examAttempts: input.examDatabaseBound ? "pending deletion" : "none (EXAMS_DB is unbound; no exam attempts to remove)",
  };
}


/**
 * The durable record of a manual account deletion.
 *
 * admin_audit is not it: that table is keyed on the actor and cascades when the
 * actor's users row goes, so a self-deletion deletes its own audit row in the
 * same batch that deletes the account. The intent row survives (no foreign key,
 * migrations 0022/0023), so the record lives there as JSON — and it is written
 * in two halves: what the account WAS before anything is removed, and what was
 * actually removed (or deliberately kept) once the batch has run.
 *
 * The address is stored as a truncated SHA-256, never in the clear. The deletion
 * is the moment to stop holding it; a hash still answers "was this the address
 * I am thinking of" for an operator who has the address, and answers nothing at
 * all to someone who does not.
 */
export interface AccountDeletionDetail {
  mode: AccountDeletionMode;
  actorId: string;
  requestedAt: number;
  username: string;
  /** sha256(lowercased email), first 32 hex chars. Null when the account had none. */
  addressHash: string | null;
  role: string | null;
  /** The instance cohort this deletion happened on. */
  cohort: string;
  /** Entitlements held at deletion time: plan and pack keys, with their source. */
  plans: Array<{ kind: string; itemKey: string; source: string }>;
  /** Rows removed, by table, from the deletion batch's own change counts. */
  removed?: Record<string, number>;
  /** What this deletion deliberately did NOT remove, and why. */
  notRemoved?: Record<string, string>;
  completedAt?: number;
}

export function accountDeletionDetailSnapshot(input: {
  mode: AccountDeletionMode;
  actorId: string;
  requestedAt: number;
  username: string;
  addressHash: string | null;
  role: string | null;
  cohort: string;
  plans: Array<{ kind: string; itemKey: string; source: string }>;
}): AccountDeletionDetail {
  return {
    mode: input.mode,
    actorId: input.actorId,
    requestedAt: input.requestedAt,
    username: input.username,
    addressHash: input.addressHash,
    role: input.role,
    cohort: input.cohort,
    plans: input.plans,
  };
}

/**
 * Fold the removal counts into the snapshot that was written when the deletion
 * began. Kept pure so the merge is testable without a database: a bad merge
 * here would silently drop the "what was left behind" half, which is the half
 * that stops a record reading as a complete deletion.
 */
export function mergeAccountDeletionDetail(
  existing: string | null,
  update: { removed: Record<string, number>; notRemoved: Record<string, string>; completedAt: number },
): string {
  let base: Partial<AccountDeletionDetail> = {};
  if (existing) {
    try {
      const parsed = JSON.parse(existing);
      if (parsed && typeof parsed === "object") base = parsed as Partial<AccountDeletionDetail>;
    } catch {
      // A corrupt detail is replaced rather than thrown on: the deletion has
      // already happened and this write is the record of it.
    }
  }
  return JSON.stringify({
    ...base,
    removed: update.removed,
    notRemoved: update.notRemoved,
    completedAt: update.completedAt,
  } satisfies Partial<AccountDeletionDetail>);
}

/**
 * What a deletion deliberately leaves behind, in words an operator can act on.
 * Listed explicitly because a record that names only what was removed reads as
 * a complete deletion — and this one is not complete.
 */
export function accountDeletionResidue(input: {
  mode: AccountDeletionMode;
  contentObjects: number;
  examDatabaseBound: boolean;
  examAttemptsRemoved: number | null;
}): Record<string, string> {
  const residue: Record<string, string> = {};
  if (input.contentObjects > 0) {
    residue.contentBucketObjects =
      `${input.contentObjects} R2 object(s) under content/<id>/ are NOT deleted: the content_objects rows that named them are removed, the bytes in the content bucket are not. Delete the prefix by hand if the uploads must go.`;
  }
  residue.supportThreads =
    "The user's own support threads and tickets are scrubbed (user_id nulled, username and subject replaced, context and access-token hash cleared) and their messages deleted; the scrubbed thread shells are retained. Messages this user authored in OTHER users' threads (e.g. as an admin) are retained with their text.";
  residue.priorAddresses =
    "Email/username-keyed rows (email_log, access_requests, login_failures) are matched on the account's current address and name only; rows under a previous address or username are not found by this deletion.";
  residue.stagedUploads =
    "Staged content uploads (content_uploads rows naming this admin) are left for the cron sweep, which aborts the R2 multipart upload and deletes the rows once they are 24h past their last touch, on the next sweep cycle (so typically 24-30h after deletion, longer under backlog); deleting the row here would orphan the parts permanently. MCP staged files (mcp-uploads/<user id>/…) expire 7 days after upload and the same sweep deletes them, so a deleted account's staged files are gone within that window.";
  residue.examOwnership =
    "Exams and exam folders this user created (exams DB created_by) are retained and stay live; only their attempts were removed.";
  residue.adminAudit =
    "admin_audit rows that name this user as their target are retained: they are the record of what admins did, not part of the account.";
  residue.thisRecord =
    "This intent row and its detail are retained on purpose: they are the answer to \"who deleted this account\" and are the only copy that survives the actor's own deletion.";
  residue.telemetry =
    "Analytics and telemetry rows already written are retained under their own retention window; they carry no address or username. Per-user AI usage counters (daily_counters rows named for this user id) are among them and keep counting toward instance spend caps until the 40-day prune.";
  residue.inviteUses =
    "invite_uses rows naming this user id are retained on purpose (migration 0028): the invite still spent a use, and the row carries no name or address.";
  residue.cohortCreator =
    "Cohorts this user created are retained (a batch outlives its creator) with cohorts.created_by nulled; the user's admin_push_preferences row is deleted with the account.";
  residue.cohortEntitlements =
    "Grants held by the user's COHORT are not touched: they belong to the cohort, not to the student, so deleting one student neither revokes them nor is a leftover of this deletion. Only this user's own (subject_type = 'user') grants were removed.";
  residue.examAttempts = input.examDatabaseBound
    ? `${input.examAttemptsRemoved ?? 0} exam attempt row(s) removed from the exam database.`
    : "No exam attempts were removed: this instance has no exam database bound.";
  if (input.mode === "admin") {
    residue.contentOwnership =
      "Content this user created is REASSIGNED to the deleting admin, not deleted.";
  }
  return residue;
}

/**
 * Values written to the intent row when the deletion reaches its terminal state.
 * They replace the admin_audit completion row that could not survive the delete.
 */
export function accountDeletionCompletionColumns(
  outcome: AccountDeletionOutcome,
  completedAt: number,
): { completed_at: number; outcome: string; exam_step_ran: number | null; exam_attempts_removed: number | null } {
  return {
    completed_at: completedAt,
    outcome: outcome.finalState,
    exam_step_ran: outcome.examStepRan === null ? null : outcome.examStepRan ? 1 : 0,
    exam_attempts_removed: outcome.examAttemptsRemoved,
  };
}

/** Reads the exam checkpoint back off the intent row (migration 0023). */
export function accountDeletionExamCheckpointFromIntent(
  intent: AccountDeletionIntent,
): AccountDeletionExamCheckpoint | null {
  if (intent.exam_step_ran === null || intent.exam_step_ran === undefined) return null;
  if (intent.exam_attempts_removed === null || intent.exam_attempts_removed === undefined) return null;
  return { examStepRan: Boolean(intent.exam_step_ran), examAttemptsRemoved: Number(intent.exam_attempts_removed) };
}

/** Each operation is idempotent so a retry can repeat it after a crash. */
export async function completeAccountDeletion(
  intent: AccountDeletionIntent,
  steps: AccountDeletionSteps,
  priorExamCheckpoint?: AccountDeletionExamCheckpoint | null,
): Promise<AccountDeletionOutcome> {
  const checkpoint = priorExamCheckpoint ?? accountDeletionExamCheckpointFromIntent(intent);
  const stepsCompleted = intent.state === "pending"
    ? []
    : [
        checkpoint
          ? checkpoint.examStepRan ? "deleteExamAttempts" : "skipExamAttemptsUnbound"
          : "examAttemptOutcomeUnavailable",
        "markAttemptsDeleted",
        ...(intent.state === "account_deleted" ? ["deleteAccountAndMark"] : []),
      ];
  let examStepRan = intent.state === "pending" ? false : checkpoint?.examStepRan ?? null;
  let examAttemptsRemoved = intent.state === "pending" ? 0 : checkpoint?.examAttemptsRemoved ?? null;
  if (intent.state === "pending") {
    if (steps.deleteExamAttempts) {
      examAttemptsRemoved = await steps.deleteExamAttempts(intent);
      examStepRan = true;
      stepsCompleted.push("deleteExamAttempts");
    } else {
      stepsCompleted.push("skipExamAttemptsUnbound");
    }
    await steps.markAttemptsDeleted(intent, { examStepRan: Boolean(examStepRan), examAttemptsRemoved: examAttemptsRemoved ?? 0 });
    stepsCompleted.push("markAttemptsDeleted");
  }
  if (intent.state === "pending" || intent.state === "attempts_deleted") {
    await steps.deleteAccountAndMark(intent);
    stepsCompleted.push("deleteAccountAndMark");
  }
  if (intent.state !== "done") {
    await steps.deleteSyncData(intent);
    stepsCompleted.push("deleteSyncData");
    const outcome: AccountDeletionOutcome = {
      finalState: "done",
      examStepRan,
      examAttemptsRemoved,
      stepsCompleted: [...stepsCompleted, "markDone"],
    };
    await steps.markDone(intent, outcome);
    stepsCompleted.push("markDone");
    return { ...outcome, stepsCompleted };
  }
  return { finalState: "done", examStepRan, examAttemptsRemoved, stepsCompleted };
}
