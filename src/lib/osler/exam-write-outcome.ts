/**
 * What a rejected exam write means for the student still sitting in it.
 *
 * The worker closes an attempt the moment it is submitted (409,
 * `not_in_progress`) or when the deadline sweep grades the saved answers (410,
 * `deadline_passed`). Both answers mean a result exists on the server, so the
 * runner has to hand the student over to it instead of treating the rejection
 * as a network blip and letting them keep typing into a dead attempt.
 *
 * Pure and dependency-free on purpose: the runner and the tests classify the
 * same way, and the test harness can bundle this file on its own.
 */
export type ExamWriteOutcome = "already_submitted" | "deadline_passed" | "retryable";

/**
 * @param status HTTP status of the failed write, when there was one.
 * @param code the worker's machine code (`not_in_progress` / `deadline_passed`).
 *   Checked as well as the status because a proxy or an error boundary can
 *   lose the status while keeping the body.
 */
export function classifyExamWriteFailure(
  status: number | undefined,
  code?: string,
): ExamWriteOutcome {
  if (status === 410 || code === "deadline_passed") return "deadline_passed";
  if (status === 409 || code === "not_in_progress") return "already_submitted";
  return "retryable";
}
