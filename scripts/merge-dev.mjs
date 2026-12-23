#!/usr/bin/env node
/**
 * Merge a branch into dev, with the checks in the same process - `npm run merge:dev -- <branch>`.
 *
 * The checks used to be a separate command (`merge:gate`), and one was bypassed
 * by a pipe eating its exit status: the gate said REJECTED and the merge ran
 * anyway. A gate a shell can talk past is a check that cannot fail, so this
 * script owns both halves. It refuses before touching the branch, merges with
 * --no-ff, runs the build gates on the result, and puts dev back exactly where
 * it was if any gate fails. Nothing is pushed and nothing is dispatched: the
 * caller does that after reading this output.
 *
 * Usage:
 *   npm run merge:dev -- fix/quiz-switch-names
 *   npm run merge:dev -- cleanup/old-panel --allow-delete src/old/panel.tsx
 */
import { execFileSync, spawnSync } from "node:child_process";
import { checkBranch } from "./lib/merge-checks.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`merge:dev — merge a branch into dev with the gates in the same process.
Usage: npm run merge:dev -- <branch> [--allow-delete <path>]…
Refuses before touching the branch; restores dev if a gate fails. Exit 0/1/2.`);
  process.exit(0);
}
const args = process.argv.slice(2);
const allowDelete = args.flatMap((a, i) => (a === "--allow-delete" ? [args[i + 1]] : [])).filter(Boolean);
const branch = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--allow-delete");

if (!branch) {
  console.error("merge:dev - name the branch, e.g. npm run merge:dev -- fix/quiz-switch-names");
  process.exit(2);
}

const run = (command, argv, options = {}) => {
  const result = spawnSync(command, argv, { stdio: "inherit", ...options });
  if (result.status !== 0) throw new Error(`${command} ${argv.join(" ")} failed (${result.status})`);
};

const git = (...argv) => execFileSync("git", argv, { encoding: "utf8" }).trim();

execFileSync("git", ["fetch", "origin", "--quiet"], { stdio: "inherit" });

const check = checkBranch(branch, { allowDelete });
if (!check.ok) {
  console.error(`merge:dev - REFUSED ${branch} (${check.target.slice(0, 8)})`);
  for (const failure of check.failures) console.error(`  ${failure}`);
  console.error("  Nothing was merged. Rebase onto dev, re-run the branch, and read its red set against dev's.");
  process.exit(1);
}

const before = git("rev-parse", "HEAD");
const branchTip = git("rev-parse", branch);

console.log(`merge:dev - ${branch} (${branchTip.slice(0, 8)}) is based on dev ${check.devTip.slice(0, 8)}, deletes nothing dev has, ${check.changed} file(s) changed`);
run("git", ["merge", "--no-ff", "-m", `Merge ${branch}`, branch]);

try {
  console.log("merge:dev - gates on the merge result");
  run("npx", ["tsc", "--noEmit"]);
  run("npm", ["run", "prebuild"]);
  run("npm", ["run", "build:checks"]);
} catch (error) {
  const merged = git("rev-parse", "HEAD");
  execFileSync("git", ["reset", "--hard", before], { stdio: "inherit" });
  console.error(`merge:dev - GATES FAILED on the merge result; dev put back at ${before.slice(0, 8)} (the merge was ${merged.slice(0, 8)})`);
  console.error(`  ${error.message}`);
  console.error("  The branch is unchanged. Fix the branch, re-run it, and merge again.");
  process.exit(1);
}

const merged = git("rev-parse", "HEAD");
const status = git("status", "--porcelain");
console.log(`merge:dev - merged ${branch} into dev: ${merged.slice(0, 8)}`);
if (status) console.log(`  note: the working tree has uncommitted changes:\n${status}`);
console.log("  Not pushed and not dispatched. Read the branch's own run first, then:");
console.log(`    git push origin dev && curl -X POST .../dispatches -d '{"ref":"dev"}'`);
