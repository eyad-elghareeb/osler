// update-guard.mjs — decides whether an "Update from main" run may merge
// anything into an instance repository.
//
// The workflow calls this and nothing else, so the rule lives in one place and
// can be tested without dispatching anything. Rules, in order:
//
//   1. Only an explicit workflow_dispatch runs: a push never merges upstream.
//   2. The upstream has to be owner/name, and it cannot be this repository:
//      a repository does not update from itself.
//   3. The branch has to be a plain branch name. Anything else is refused
//      before it reaches git.
//   4. The run must come from main, the branch a deploy reads.
//
// It also owns how the run reaches the upstream (upstreamUrl): anonymously when
// the upstream is public, with a token only when one is set, because a token
// that is not there should not stop an update from a public project.
//
// Prints `run=` on stdout for $GITHUB_OUTPUT; human messages on stderr.
// Refusals exit non-zero with a ::error:: line.

import { publishReasonQuietly } from "./run-reason.mjs";

const OWNER_NAME = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH = /^[A-Za-z0-9._\/-]{1,100}$/;

export function decideUpdate({ event, ref, upstream, branch, repository }) {
  if (event !== "workflow_dispatch") {
    return { run: false, reason: `event '${event}' merges nothing` };
  }
  const source = (upstream || "").trim();
  if (!OWNER_NAME.test(source)) {
    throw new Error(
      `'${upstream}' is not a repository in owner/name form, so nothing was merged.`,
    );
  }
  const target = (branch || "").trim();
  if (!BRANCH.test(target) || target.includes("..") || target.startsWith("/") || target.endsWith("/")) {
    throw new Error(`'${branch}' is not a branch name, so nothing was merged.`);
  }
  if (repository && source.toLowerCase() === repository.trim().toLowerCase()) {
    throw new Error(
      "This repository is the upstream itself, so there is nothing to update from.",
    );
  }
  if (ref !== "refs/heads/main") {
    throw new Error(`An update must run from main; this dispatch targets ${ref}.`);
  }
  return { run: true, reason: `merging ${source} ${target} into a pull request` };
}

// The remote URL for the upstream. A public upstream needs nothing, so the
// token is optional: present for a private upstream, absent otherwise. A token
// copied into a secret often arrives with a newline, and an upstream typed with
// its .git suffix must not become name.git.git.
export function upstreamUrl({ upstream, token }) {
  const source = (upstream || "").trim().replace(/\.git$/i, "");
  const secret = (token || "").trim();
  if (!source) {
    throw new Error("No upstream repository was given, so there is nothing to read.");
  }
  if (!secret) return `https://github.com/${source}.git`;
  return `https://x-access-token:${secret}@github.com/${source}.git`;
}

const isCli = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;

if (isCli) {
  const { event, ref, upstream, branch, repository } = {
    event: process.env.EVENT,
    ref: process.env.REF,
    upstream: process.env.UPSTREAM,
    branch: process.env.BRANCH,
    repository: process.env.REPOSITORY,
  };
  try {
    if (process.env.MODE === "remote") {
      const url = upstreamUrl({ upstream: process.env.UPSTREAM, token: process.env.UPSTREAM_TOKEN });
      console.error(url.includes("@") ? "reading the upstream with a token" : "reading the upstream anonymously");
      console.log(`url=${url}`);
    } else {
      const result = decideUpdate({ event, ref, upstream, branch, repository });
      console.error(result.reason);
      console.log(`run=${result.run}`);
    }
  } catch (e) {
    console.error(`::error::${e.message}`);
    // The app cannot read this log, so the refusal is also published where it
    // can be read. Best-effort: the refusal stands either way.
    publishReasonQuietly(e.message);
    process.exit(1);
  }
}
