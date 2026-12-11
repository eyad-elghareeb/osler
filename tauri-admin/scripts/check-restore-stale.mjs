// Guards the wiring of the stale-restore confirmation.
//
// The backend refuses a restore point that predates later work, and says so by
// returning `stale: true`. If a view ignores that, the restore silently does not
// run while the window says it did. If a view retries blindly, the guard is
// decorative. Both are one deleted line away, and no Rust test can see it.

export function checkRestoreStale({ migrationsJs }) {
  const problems = [];
  const handled = (migrationsJs.match(/res && res\.stale/g) || []).length;
  if (handled < 2) {
    problems.push("a restore path does not handle a refused, stale restore point");
  }
  const forced = (migrationsJs.match(/force: true/g) || []).length;
  if (forced < 2) {
    problems.push("a restore path never asks the backend to restore anyway");
  }
  if (!/migrations\.staleConfirm/.test(migrationsJs)) {
    problems.push("the confirmation does not say what will be undone");
  }
  return problems;
}
