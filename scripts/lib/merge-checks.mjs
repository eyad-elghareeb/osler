/**
 * The two checks a branch must pass before its red set can be compared with
 * dev's - and the reason they are a library rather than a command.
 *
 * A gate that lives as a separate command in a shell chain can have its exit
 * status eaten by a pipe, and one was: `node scripts/merge-gate.mjs <branch> |
 * tail -2 && git merge` merged a branch the gate had just rejected, because the
 * pipeline's status was tail's. That is the same defect as a check that cannot
 * fail, so the checks now live here and `merge-dev.mjs` runs them in-process,
 * refusing before it touches the branch.
 */
import { execFileSync } from "node:child_process";

const git = (...argv) => execFileSync("git", argv, { encoding: "utf8" }).trim();

export function checkBranch(branch, { allowDelete = [] } = {}) {
  const devTip = git("rev-parse", "origin/dev");
  const target = git("rev-parse", branch);
  const base = git("merge-base", "origin/dev", branch);
  const failures = [];

  if (base !== devTip) {
    const behind = git("rev-list", "--count", `${base}..origin/dev`);
    failures.push(
      `the branch is based on ${base.slice(0, 8)}, dev is ${devTip.slice(0, 8)} (${behind} commit(s) behind). ` +
        `Rebase onto dev and re-run it: a red set taken on an older base cannot be compared with dev's.`,
    );
  }

  // Only meaningful once the base is current: otherwise every file dev added
  // since the base reads as a deletion the branch "made".
  if (base === devTip) {
    const deleted = git("diff", "--diff-filter=D", "--name-only", "origin/dev", branch)
      .split("\n")
      .filter(Boolean)
      .filter((file) => !allowDelete.includes(file));
    if (deleted.length) {
      failures.push(
        `the branch deletes ${deleted.length} file(s) dev has: ${deleted.join(", ")}. ` +
          `That is a revert of merged work, not a change to review. If the deletion is the point, name it with --allow-delete.`,
      );
    }
  }

  const changed = git("diff", "--name-only", "origin/dev", branch).split("\n").filter(Boolean).length;
  return { ok: failures.length === 0, failures, devTip, target, base, changed };
}
