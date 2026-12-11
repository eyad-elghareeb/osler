// Guards how the window reports a workflow run.
//
// Two things were wrong when the workflows were finally run for real:
//
//   1. A run GitHub refuses before it starts fails with a job that never ran a
//      step, so the jobs list is empty. The Deploy and Migrations cards showed
//      "failed" and nothing else - no reason, no log, nothing to act on. The
//      backend now says `noSteps`, and both views explain it.
//   2. The state was printed as GitHub's own enums ("completed · failure"),
//      which are English words inside an Arabic window and say nothing about
//      what happened. Both views now go through helpers.runState, which
//      translates the enums and falls back to the raw value for one it has no
//      word for.
//
// This check keeps both: the backend keeps saying noSteps, both views keep
// explaining it, no view prints an enum directly again, and every word they
// need exists in both languages.

/** Status and conclusion values GitHub can send, as the views name them. */
export const RUN_STATES = {
  status: ["completed", "in_progress", "queued", "pending", "waiting", "requested"],
  conclusion: [
    "success",
    "failure",
    "cancelled",
    "skipped",
    "timed_out",
    "action_required",
    "neutral",
    "stale",
    "startup_failure",
  ],
};

export function checkRunExplanation({ githubRs, mainJs, deployJs, migrationsJs, i18n }) {
  const problems = [];

  // 1. The backend distinguishes "refused before it started" from "failed".
  if (!/"noSteps":\s*no_steps/.test(githubRs)) {
    problems.push("workflow_run_status no longer reports noSteps, so a refused run looks like an ordinary failure");
  }
  if (!/let no_steps =/.test(githubRs)) {
    problems.push("github.rs no longer works out whether any job ran a step");
  }

  // 2. Both views explain it, with the branch that was refused.
  for (const [name, body] of [["deploy.js", deployJs], ["migrations.js", migrationsJs]]) {
    if (!/noSteps/.test(body)) {
      problems.push(`${name} does not check noSteps, so a refused run reads as a bare failure`);
    }
    if (!/run\.refusedBeforeStart/.test(body)) {
      problems.push(`${name} does not say why GitHub refused the run`);
    }
    if (!/branch:\s*run\.branch/.test(body)) {
      problems.push(`${name} does not name the branch the run came from`);
    }
    // 3. No enum printed straight into the window.
    if (/\+ run\.conclusion|\+ job\.conclusion|run\.conclusion \|\|/.test(body)) {
      problems.push(`${name} prints GitHub's own status words instead of translating them`);
    }
  }

  // 4. One translator, used by both.
  if (!/runState\(status, conclusion\)/.test(mainJs)) {
    problems.push("helpers.runState is gone from main.js");
  }
  if (!/say\("run\.status"/.test(mainJs) || !/say\("run\.conclusion"/.test(mainJs)) {
    problems.push("helpers.runState no longer looks up run.status / run.conclusion keys");
  }

  // 5. Every word it can need exists, in both languages and distinct.
  const keys = [
    ...RUN_STATES.status.map((v) => `run.status.${v}`),
    ...RUN_STATES.conclusion.map((v) => `run.conclusion.${v}`),
    "run.refusedBeforeStart",
  ];
  for (const key of keys) {
    const escaped = key.replace(/\./g, "\\.");
    const values = [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
  }

  // 6. The branch is checked before a migration is dispatched, not after the
  //    environment has already refused it.
  if (!/gh_environment_policy/.test(githubRs)) {
    problems.push("github.rs no longer exposes the production environment's branch policy");
  }
  if (!/await branchRefusal\(/.test(migrationsJs) || !/gh_environment_policy/.test(migrationsJs)) {
    problems.push("the Migrations card dispatches without checking the branch the environment accepts");
  }
  for (const key of ["migrations.githubBranchRefused", "migrations.githubProtectedOnly"]) {
    const escaped = key.replace(/\./g, "\\.");
    const values = [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
  }

  // 7. A dispatch names the setting it needs instead of letting wrangler
  //    complain. The names in the helper have to be the ones the backend
  //    actually reads, so a rename in github.rs cannot leave the check
  //    watching for a setting nobody uses.
  const secretNames = [...githubRs.matchAll(/const ENV_SECRETS: \[&str; \d+\] = \[([^\]]*)\]/g)].join(",");
  const envNames = [...githubRs.matchAll(/const ENV_VARIABLES: \[&str; \d+\] = \[([^\]]*)\]/g)].join(",");
  const repoNames = [...githubRs.matchAll(/const REPO_VARIABLES: \[&str; \d+\] = \[([^\]]*)\]/g)].join(",");
  const wanted = {
    envSecrets: [...secretNames.matchAll(/"([^"]+)"/g)].map((m) => m[1]),
    envVariables: [...envNames.matchAll(/"([^"]+)"/g)].map((m) => m[1]),
    repoVariables: [...repoNames.matchAll(/"([^"]+)"/g)].map((m) => m[1]),
  };
  if (!wanted.envSecrets.length || !wanted.envVariables.length || !wanted.repoVariables.length) {
    problems.push("github.rs no longer declares which settings a deploy reads");
  }
  if (!/missingDeploySettings\(state, kind\)/.test(mainJs)) {
    problems.push("helpers.missingDeploySettings is gone from main.js");
  }
  for (const [list, names] of Object.entries(wanted)) {
    for (const name of names) {
      if (name === "SITE_URL") continue; // reported, never required for a dispatch
      if (!mainJs.includes(`"${name}"`)) {
        problems.push(`the dispatch check does not look for ${name}, which the workflow reads from ${list}`);
      }
    }
  }
  for (const [view, kind] of [["deploy.js", "deploy"], ["migrations.js", "migrate"]]) {
    const body = view === "deploy.js" ? deployJs : migrationsJs;
    if (!new RegExp(`missingDeploySettings\\(state, "${kind}"\\)`).test(body)) {
      problems.push(`${view} does not check the settings a ${kind} run reads before dispatching`);
    }
    if (!/dispatch\.missingSettings/.test(body)) {
      problems.push(`${view} does not name the missing setting`);
    }
  }
  for (const key of ["dispatch.missingSettings", "dispatch.missingEnvironment"]) {
    const escaped = key.replace(/\./g, "\\.");
    const values = [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
  }

  return problems;
}
