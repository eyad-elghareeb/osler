import { describe, expect, it } from "vitest";
import {
  accountDeletionCompletionAuditDetail,
  accountDeletionIntentAuditDetail,
  completeAccountDeletion,
  type AccountDeletionExamCheckpoint,
  type AccountDeletionIntent,
  type AccountDeletionState,
} from "../account-deletion";

const failurePoints = ["deleteExamAttempts", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"] as const;

describe.each(["self", "admin"] as const)("%s account deletion recovery", (mode) => {
  it("retains pre-scrub identity and reports the completion outcome in audit details", () => {
    const intent: AccountDeletionIntent = {
      id: `intent-${mode}-detail`,
      user_id: "user-1",
      actor_id: mode === "self" ? "user-1" : "admin-1",
      mode,
      state: "account_deleted",
      username: "student",
      email: null,
      sync_shard: 1,
    };
    const initial = accountDeletionIntentAuditDetail({
      intentId: intent.id,
      mode,
      requestedAt: 123,
      actorId: intent.actor_id,
      username: intent.username,
      examDatabaseBound: true,
    });
    const completed = accountDeletionCompletionAuditDetail(intent, {
      finalState: "done",
      examStepRan: true,
      examAttemptsRemoved: 2,
      stepsCompleted: ["deleteExamAttempts", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"],
    });

    expect(initial.username).toBe("student");
    expect(initial.contentReassignedTo).toBe(mode === "admin" ? "admin-1" : undefined);
    expect(completed).toMatchObject({
      finalState: "done",
      examStepRan: true,
      examAttemptsRemoved: 2,
      username: "student",
    });
    expect(completed.contentReassignedTo).toBe(mode === "admin" ? "admin-1" : undefined);
  });

  it("finishes core deletion when the exams database is unbound", async () => {
    let state: AccountDeletionState = "pending";
    const coreSteps: string[] = [];
    const intent: AccountDeletionIntent = {
      id: `intent-${mode}-no-exams-db`,
      user_id: "user-1",
      actor_id: mode === "self" ? "user-1" : "admin-1",
      mode,
      state,
      username: "student",
      email: "student@example.invalid",
      sync_shard: 1,
    };
    const outcome = await completeAccountDeletion(intent, {
      markAttemptsDeleted: async () => { state = "attempts_deleted"; coreSteps.push("intent advanced without EXAMS_DB"); },
      deleteAccountAndMark: async () => { state = "account_deleted"; coreSteps.push("account deleted"); },
      deleteSyncData: async () => { coreSteps.push("sync data deleted"); },
      markDone: async () => { state = "done"; coreSteps.push("intent completed"); },
    });

    expect(state).toBe("done");
    expect(coreSteps).toEqual(["intent advanced without EXAMS_DB", "account deleted", "sync data deleted", "intent completed"]);
    expect(outcome).toEqual({
      finalState: "done",
      examStepRan: false,
      examAttemptsRemoved: 0,
      stepsCompleted: ["skipExamAttemptsUnbound", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"],
    });
  });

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
      deleteExamAttempts: async () => { await step("deleteExamAttempts")(); return 2; },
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

  it("returns the completed exam cleanup result for the audit row", async () => {
    const intent: AccountDeletionIntent = {
      id: `intent-${mode}-audit`,
      user_id: "user-1",
      actor_id: mode === "self" ? "user-1" : "admin-1",
      mode,
      state: "pending",
      username: "student",
      email: "student@example.invalid",
      sync_shard: 1,
    };
    let completionAudit: unknown;
    const outcome = await completeAccountDeletion(intent, {
      deleteExamAttempts: async () => 3,
      markAttemptsDeleted: async () => undefined,
      deleteAccountAndMark: async () => undefined,
      deleteSyncData: async () => undefined,
      markDone: async (_deletion, result) => { completionAudit = result; },
    });

    expect(outcome).toEqual({
      finalState: "done",
      examStepRan: true,
      examAttemptsRemoved: 3,
      stepsCompleted: ["deleteExamAttempts", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"],
    });
    expect(completionAudit).toEqual(outcome);
  });

  it("keeps the exam cleanup count when reconciliation resumes after that step", async () => {
    const intent: AccountDeletionIntent = {
      id: `intent-${mode}-resume-after-exams`,
      user_id: "user-1",
      actor_id: mode === "self" ? "user-1" : "admin-1",
      mode,
      state: "account_deleted",
      username: "student",
      email: null,
      sync_shard: 1,
    };
    const checkpoint: AccountDeletionExamCheckpoint = { examStepRan: true, examAttemptsRemoved: 4 };
    let completionAudit: unknown;
    const outcome = await completeAccountDeletion(intent, {
      deleteExamAttempts: async () => { throw new Error("must not repeat a completed step"); },
      markAttemptsDeleted: async () => { throw new Error("must not repeat a completed step"); },
      deleteAccountAndMark: async () => { throw new Error("must not repeat a completed step"); },
      deleteSyncData: async () => undefined,
      markDone: async (_deletion, result) => { completionAudit = result; },
    }, checkpoint);

    expect(outcome).toEqual({
      finalState: "done",
      examStepRan: true,
      examAttemptsRemoved: 4,
      stepsCompleted: ["deleteExamAttempts", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"],
    });
    expect(completionAudit).toEqual(outcome);
  });
});
