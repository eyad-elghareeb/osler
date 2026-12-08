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
