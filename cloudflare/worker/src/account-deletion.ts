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
}

export interface AccountDeletionSteps {
  deleteExamAttempts?(intent: AccountDeletionIntent): Promise<number>;
  markAttemptsDeleted(intent: AccountDeletionIntent): Promise<void>;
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

export function accountDeletionCompletionAuditDetail(
  intent: AccountDeletionIntent,
  outcome: AccountDeletionOutcome,
): Record<string, unknown> {
  return {
    deletionIntentId: intent.id,
    mode: intent.mode,
    finalState: outcome.finalState,
    examStepRan: outcome.examStepRan,
    examAttemptsRemoved: outcome.examAttemptsRemoved,
    stepsCompleted: outcome.stepsCompleted,
    username: intent.username,
    ...(intent.mode === "admin" ? { contentReassignedTo: intent.actor_id } : {}),
  };
}

/** Each operation is idempotent so a retry can repeat it after a crash. */
export async function completeAccountDeletion(
  intent: AccountDeletionIntent,
  steps: AccountDeletionSteps,
  priorExamCheckpoint?: AccountDeletionExamCheckpoint | null,
): Promise<AccountDeletionOutcome> {
  const stepsCompleted = intent.state === "pending"
    ? []
    : [
        priorExamCheckpoint
          ? priorExamCheckpoint.examStepRan ? "deleteExamAttempts" : "skipExamAttemptsUnbound"
          : "examAttemptOutcomeUnavailable",
        "markAttemptsDeleted",
        ...(intent.state === "account_deleted" ? ["deleteAccountAndMark"] : []),
      ];
  let examStepRan = intent.state === "pending" ? false : priorExamCheckpoint?.examStepRan ?? null;
  let examAttemptsRemoved = intent.state === "pending" ? 0 : priorExamCheckpoint?.examAttemptsRemoved ?? null;
  if (intent.state === "pending") {
    if (steps.deleteExamAttempts) {
      examAttemptsRemoved = await steps.deleteExamAttempts(intent);
      examStepRan = true;
      stepsCompleted.push("deleteExamAttempts");
    } else {
      stepsCompleted.push("skipExamAttemptsUnbound");
    }
    await steps.markAttemptsDeleted(intent);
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
