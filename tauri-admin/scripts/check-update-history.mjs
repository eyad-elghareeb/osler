// Guards what "Update from main" says when there is nothing to merge.
//
// An instance made by copying files instead of cloning or forking shares no
// commit with the upstream. `git merge` then refuses with "refusing to merge
// unrelated histories", which reads like a conflict and sends the person to
// resolve something that does not exist. The workflow now checks for a shared
// commit first and says what is actually true.
//
// This keeps that check in front of the merge, keeps the message honest, and
// keeps the conflict message for the case that really is a conflict.

export function checkUpdateHistory({ updateWorkflow }) {
  const problems = [];

  const check = updateWorkflow.indexOf("git merge-base HEAD");
  const merge = updateWorkflow.indexOf('git merge --no-edit');
  if (check === -1) {
    problems.push("update.yml no longer checks for a shared commit before merging");
  } else if (merge !== -1 && check > merge) {
    problems.push("the shared-commit check runs after the merge, which is too late");
  }
  if (!/no commit in common/.test(updateWorkflow)) {
    problems.push("the message no longer says the two repositories share no commit");
  }
  if (!/copying files instead of cloning or forking/.test(updateWorkflow)) {
    problems.push("the message no longer says why an instance like this cannot be updated");
  }
  if (!/The merge has conflicts/.test(updateWorkflow)) {
    problems.push("the real-conflict message is gone");
  }
  // The unrelated-history case must not be reported as a conflict.
  const noSharedBlock = updateWorkflow.slice(check, merge === -1 ? undefined : merge);
  if (check !== -1 && /has conflicts/.test(noSharedBlock)) {
    problems.push("the unrelated-history path still calls itself a conflict");
  }
  if (!/GITHUB_STEP_SUMMARY/.test(noSharedBlock)) {
    problems.push("the unrelated-history path no longer writes to the run summary");
  }

  return problems;
}
