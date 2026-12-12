// Guards the reason a refused run publishes.
//
// The app cannot read a job log, so a refused run reached the window as
// "failed" with nothing else. The guards now publish the sentence they refused
// with as a commit status (osler/run-reason), the way the D1 bookmark is
// published, and the two cards that show runs read it back.
//
// This check holds the chain together: every guard publishes, publishing never
// changes the exit code, the backend reads that context, both cards show it,
// and the words exist in both languages.

export const GUARDS = ["deploy-guard", "migrate-guard", "update-guard"];

export function checkRunReason({ runReason, guards, githubRs, deployJs, migrationsJs, i18n }) {
  const problems = [];

  if (!/export const REASON_CONTEXT = "osler\/run-reason"/.test(runReason)) {
    problems.push("run-reason.mjs no longer names the osler/run-reason context");
  }
  if (!/export function reasonDescription/.test(runReason)) {
    problems.push("run-reason.mjs no longer flattens the sentence for GitHub");
  }
  if (!/if \(!env\.GITHUB_ACTIONS/.test(runReason)) {
    problems.push("publishing no longer checks it is running in Actions");
  }
  if (!/catch \(e\) \{\s*return \{ published: false/.test(runReason)) {
    problems.push("publishing can throw, which would change a guard's exit code");
  }

  for (const name of GUARDS) {
    const body = guards[name];
    if (body === undefined) {
      problems.push(`${name}.mjs is missing`);
      continue;
    }
    if (!/from "\.\/run-reason\.mjs"/.test(body)) {
      problems.push(`${name}.mjs does not publish why it refused`);
    }
    if (!/publishReasonQuietly\(/.test(body)) {
      problems.push(`${name}.mjs imports the publisher but never calls it`);
    }
    // It must publish before exiting, and the exit must stay a refusal.
    const publish = body.indexOf("publishReasonQuietly(");
    const exit = body.indexOf("process.exit(1)");
    if (publish !== -1 && exit !== -1 && publish > exit) {
      problems.push(`${name}.mjs exits before it publishes its reason`);
    }
  }

  if (!/pub fn parse_run_reason/.test(githubRs)) {
    problems.push("github.rs no longer reads the osler/run-reason status");
  }
  if (!/"reason": reason/.test(githubRs)) {
    problems.push("workflow_run_status no longer returns the reason");
  }
  for (const [name, body] of [["deploy.js", deployJs], ["migrations.js", migrationsJs]]) {
    if (!/run\.reasonPublished/.test(body)) {
      problems.push(`${name} does not show the reason the workflow published`);
    }
    if (!/\.reason\b/.test(body)) {
      problems.push(`${name} never reads the reason field`);
    }
  }

  const key = "run.reasonPublished";
  const escaped = key.replace(/\./g, "\\.");
  const values = [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
  if (values.length < 2) {
    problems.push(`${key} is missing a translation: found ${values.length} of 2`);
  } else {
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
    if (!values[0].includes("{reason}")) problems.push(`${key} does not show the reason`);
  }

  return problems;
}
