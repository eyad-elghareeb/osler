import { describe, expect, it } from "vitest";
import {
  accountDeletionCompletionColumns,
  accountDeletionExamCheckpointFromIntent,
  accountDeletionIntentAuditDetail,
  completeAccountDeletion,
  type AccountDeletionExamCheckpoint,
  type AccountDeletionIntent,
  type AccountDeletionState,
} from "../account-deletion";

const failurePoints = ["deleteExamAttempts", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"] as const;

describe.each(["self", "admin"] as const)("%s account deletion recovery", (mode) => {
  it("retains pre-scrub identity in the intent audit detail and maps the outcome onto intent columns", () => {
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
    const columns = accountDeletionCompletionColumns({
      finalState: "done",
      examStepRan: true,
      examAttemptsRemoved: 2,
      stepsCompleted: ["deleteExamAttempts", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"],
    }, 1700000000000);

    expect(initial.username).toBe("student");
    expect(initial.contentReassignedTo).toBe(mode === "admin" ? "admin-1" : undefined);
    expect(columns).toEqual({
      completed_at: 1700000000000,
      outcome: "done",
      exam_step_ran: 1,
      exam_attempts_removed: 2,
    });
  });

  it("stores a skipped exam step as 0 and an unrecorded one as null", () => {
    const base = { finalState: "done" as const, stepsCompleted: [] as string[] };
    expect(accountDeletionCompletionColumns({ ...base, examStepRan: false, examAttemptsRemoved: 0 }, 1))
      .toMatchObject({ exam_step_ran: 0, exam_attempts_removed: 0 });
    expect(accountDeletionCompletionColumns({ ...base, examStepRan: null, examAttemptsRemoved: null }, 1))
      .toMatchObject({ exam_step_ran: null, exam_attempts_removed: null });
  });

  it("reads the exam checkpoint back off the intent row", () => {
    const intent: AccountDeletionIntent = {
      id: `intent-${mode}-checkpoint`,
      user_id: "user-1",
      actor_id: mode === "self" ? "user-1" : "admin-1",
      mode,
      state: "attempts_deleted",
      username: "student",
      email: null,
      sync_shard: 1,
      exam_step_ran: 1,
      exam_attempts_removed: 4,
    };
    expect(accountDeletionExamCheckpointFromIntent(intent)).toEqual({ examStepRan: true, examAttemptsRemoved: 4 });
    expect(accountDeletionExamCheckpointFromIntent({ ...intent, exam_step_ran: null, exam_attempts_removed: null })).toBeNull();
    expect(accountDeletionExamCheckpointFromIntent({ ...intent, exam_step_ran: undefined, exam_attempts_removed: undefined })).toBeNull();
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
      markAttemptsDeleted: async (_intent, checkpoint) => {
        state = "attempts_deleted";
        coreSteps.push(`intent advanced without EXAMS_DB (${JSON.stringify(checkpoint)})`);
      },
      deleteAccountAndMark: async () => { state = "account_deleted"; coreSteps.push("account deleted"); },
      deleteSyncData: async () => { coreSteps.push("sync data deleted"); },
      markDone: async () => { state = "done"; coreSteps.push("intent completed"); },
    });

    expect(state).toBe("done");
    expect(coreSteps).toEqual([
      'intent advanced without EXAMS_DB ({"examStepRan":false,"examAttemptsRemoved":0})',
      "account deleted",
      "sync data deleted",
      "intent completed",
    ]);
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

  it("returns the completed exam cleanup result and hands the checkpoint to the intent update", async () => {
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
    let recorded: AccountDeletionExamCheckpoint | undefined;
    let completionAudit: unknown;
    const outcome = await completeAccountDeletion(intent, {
      deleteExamAttempts: async () => 3,
      markAttemptsDeleted: async (_intent, checkpoint) => { recorded = checkpoint; },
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
    expect(recorded).toEqual({ examStepRan: true, examAttemptsRemoved: 3 });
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
      exam_step_ran: 1,
      exam_attempts_removed: 4,
    };
    let completionAudit: unknown;
    const outcome = await completeAccountDeletion(intent, {
      deleteExamAttempts: async () => { throw new Error("must not repeat a completed step"); },
      markAttemptsDeleted: async () => { throw new Error("must not repeat a completed step"); },
      deleteAccountAndMark: async () => { throw new Error("must not repeat a completed step"); },
      deleteSyncData: async () => undefined,
      markDone: async (_deletion, result) => { completionAudit = result; },
    });

    expect(outcome).toEqual({
      finalState: "done",
      examStepRan: true,
      examAttemptsRemoved: 4,
      stepsCompleted: ["deleteExamAttempts", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"],
    });
    expect(completionAudit).toEqual(outcome);
  });

  it("reaches done with a null exam outcome for an intent that predates the checkpoint columns", async () => {
    // An intent written before migration 0023 has no exam columns. It must
    // finish instead of wedging on a checkpoint that can never exist.
    const intent: AccountDeletionIntent = {
      id: `intent-${mode}-legacy`,
      user_id: "user-1",
      actor_id: mode === "self" ? "user-1" : "admin-1",
      mode,
      state: "account_deleted",
      username: "student",
      email: null,
      sync_shard: 1,
      exam_step_ran: null,
      exam_attempts_removed: null,
    };
    let completionAudit: unknown;
    const outcome = await completeAccountDeletion(intent, {
      deleteExamAttempts: async () => { throw new Error("must not repeat a completed step"); },
      markAttemptsDeleted: async () => { throw new Error("must not repeat a completed step"); },
      deleteAccountAndMark: async () => { throw new Error("must not repeat a completed step"); },
      deleteSyncData: async () => undefined,
      markDone: async (_deletion, result) => { completionAudit = result; },
    });

    expect(outcome).toEqual({
      finalState: "done",
      examStepRan: null,
      examAttemptsRemoved: null,
      stepsCompleted: ["examAttemptOutcomeUnavailable", "markAttemptsDeleted", "deleteAccountAndMark", "deleteSyncData", "markDone"],
    });
    expect(accountDeletionCompletionColumns(outcome, 7)).toEqual({
      completed_at: 7,
      outcome: "done",
      exam_step_ran: null,
      exam_attempts_removed: null,
    });
    expect(completionAudit).toEqual(outcome);
  });
});
