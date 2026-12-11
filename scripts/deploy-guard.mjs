// deploy-guard.mjs — decides whether a Deploy workflow run may touch production.
//
// The workflow calls this and nothing else, so the rule lives in one place and
// can be tested without dispatching anything. Rules, in order:
//
//   1. The target must be one of pages, worker or both. An empty target (a
//      push run, where dispatch inputs do not exist) means both.
//   2. Only an explicit workflow_dispatch can deploy. Every other event is a
//      build-only run, so adding a trigger later can never deploy by accident.
//   3. A dispatch with dry_run true is a build-only run.
//   4. A production deploy must come from refs/heads/main.
//   5. A production deploy needs ALLOW_PRODUCTION_DEPLOY=true on the repo.
//
// Prints `deploy=true|false` on stdout for $GITHUB_OUTPUT, and every human
// message on stderr. Refusals exit non-zero with a ::error:: line.

import { publishReasonQuietly } from "./run-reason.mjs";

const TARGETS = new Set(["pages", "worker", "both"]);

export function decideDeploy({ event, ref, dryRun, target, allowProduction }) {
  const wanted = (target || "").trim() || "both";
  if (!TARGETS.has(wanted)) {
    throw new Error(
      `Unknown target '${target}'. Use pages, worker or both.`,
    );
  }
  if (event !== "workflow_dispatch") {
    return { deploy: false, target: wanted, reason: `event '${event}' builds only` };
  }
  if (dryRun !== "true" && dryRun !== "false") {
    throw new Error(
      `dry_run must be true or false, got '${dryRun}'. A dispatch that cannot say whether it is a dry run is refused.`,
    );
  }
  if (dryRun === "true") {
    return { deploy: false, target: wanted, reason: "dry run: builds only" };
  }
  if (ref !== "refs/heads/main") {
    throw new Error(`A production deploy must run from main; this dispatch targets ${ref}.`);
  }
  if (allowProduction !== "true") {
    throw new Error(
      "Production deploys are switched off for this repository. Set ALLOW_PRODUCTION_DEPLOY to true when a deploy is intended, and unset it afterwards.",
    );
  }
  return { deploy: true, target: wanted, reason: "production deploy from main" };
}

const isCli = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;

if (isCli) {
  const { event, ref, dryRun, target, allowProduction } = {
    event: process.env.EVENT,
    ref: process.env.REF,
    dryRun: process.env.DRY_RUN,
    target: process.env.TARGET,
    allowProduction: process.env.ALLOW,
  };
  try {
    const result = decideDeploy({ event, ref, dryRun, target, allowProduction });
    console.error(result.reason);
    console.log(`deploy=${result.deploy}`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    // The app cannot read this log, so the refusal is also published where it
    // can be read. Best-effort: the refusal stands either way.
    publishReasonQuietly(e.message);
    process.exit(1);
  }
}
