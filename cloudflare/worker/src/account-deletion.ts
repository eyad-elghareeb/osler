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
  deleteExamAttempts?(intent: AccountDeletionIntent): Promise<void>;
  markAttemptsDeleted(intent: AccountDeletionIntent): Promise<void>;
  deleteAccountAndMark(intent: AccountDeletionIntent): Promise<void>;
  deleteSyncData(intent: AccountDeletionIntent): Promise<void>;
  markDone(intent: AccountDeletionIntent): Promise<void>;
}

/** Each operation is idempotent so a retry can repeat it after a crash. */
export async function completeAccountDeletion(
  intent: AccountDeletionIntent,
  steps: AccountDeletionSteps,
): Promise<void> {
  if (intent.state === "pending") {
    await steps.deleteExamAttempts?.(intent);
    await steps.markAttemptsDeleted(intent);
  }
  if (intent.state === "pending" || intent.state === "attempts_deleted") {
    await steps.deleteAccountAndMark(intent);
  }
  if (intent.state !== "done") {
    await steps.deleteSyncData(intent);
    await steps.markDone(intent);
  }
}
