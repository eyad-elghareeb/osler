/**
 * How often changed exam answers push to the worker.
 *
 * Every push is one billed D1 row write, and a hall answering steadily
 * changes its payload inside every interval: at the old flat 20s a
 * 200-student, two-hour exam could write ~72,000 rows — most of the
 * free tier's 100,000/day — on autosave alone. Answers also persist
 * locally on every change and force-push on tab-hide/unmount/submit,
 * so the steady-state cadence only bounds how stale the server copy
 * can be if the device itself dies: 45s of answers, not 20s, in
 * exchange for 2.25x fewer writes. Near the deadline the trade flips
 * — the sweep grades the autosaved copy — so the last two minutes
 * push every 15s, tighter than the old flat rate.
 *
 * Pure and dependency-free so the runner and the tests share it.
 */
export function examPushIntervalMs(
  deadlineAt: number | null | undefined,
  now: number,
): number {
  if (deadlineAt != null && deadlineAt - now <= 120_000) return 15_000;
  return 45_000;
}
