import { describe, expect, it } from "vitest";
import { completeAccountDeletion, type AccountDeletionIntent, type AccountDeletionState } from "../account-deletion";

const failurePoints = ["deleteExamAttempts", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"] as const;

describe.each(["self", "admin"] as const)("%s account deletion recovery", (mode) => {
  it.each(failurePoints)("resumes after a crash at %s", async (failurePoint) => {
    let state: AccountDeletionState = "pending";
    const completed = new Set<string>();
    let hasFailed = false;
    const step = (name: string, nextState?: AccountDeletionState) => async () => {
      completed.add(name);
      if (nextState) state = nextState;
      if (name === failurePoint && !hasFailed) {
        hasFailed = true;
        throw new Error(`injected failure: ${name}`);
      }
    };
    const intent: AccountDeletionIntent = {
      id: `intent-${mode}-${failurePoint}`,
      user_id: "user-1",
      actor_id: mode === "self" ? "user-1" : "admin-1",
      mode,
      state,
      username: "student",
      email: "student@example.invalid",
      sync_shard: 1,
    };
    const steps = {
      deleteExamAttempts: step("deleteExamAttempts"),
      markAttemptsDeleted: step("markAttemptsDeleted", "attempts_deleted"),
      deleteAccountAndMark: step("deleteAccountAndMark", "account_deleted"),
      deleteSyncData: step("deleteSyncData"),
      markDone: step("markDone", "done"),
    };

    await expect(completeAccountDeletion(intent, steps)).rejects.toThrow("injected failure");
    intent.state = state;
    await completeAccountDeletion(intent, steps);

    expect(state).toBe("done");
    expect([...completed]).toEqual(expect.arrayContaining([...failurePoints]));
  });
});
