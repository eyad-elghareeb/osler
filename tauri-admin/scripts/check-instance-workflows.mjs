// Guards the workflows an instance repository is supposed to carry.
//
// The admin app starts three workflows in the repository an instance lives in:
// deploy.yml, migrate.yml and update.yml. For a long time a generated instance
// did not carry any of them - the generator copied the site's folders and its
// root build files and stopped there - so every dispatch against a repository
// the app had just created answered 404. The app could offer the buttons and
// never make them work, and nothing failed until a person pressed one.
//
// This check keeps the three of them shipped, wired, and manual:
//
//   1. The names in `github.rs` (what the app dispatches) are the names in the
//      generator's copy list and in the bundled template resources.
//   2. Every one of them exists in the repository, and carries a
//      workflow_dispatch trigger with no automatic one, so a merge into an
//      instance can never deploy or migrate anything by itself.
//   3. The guard script each workflow runs is shipped with the instance's
//      scripts folder, because the workflow tests it before it acts.

/** The workflow files the app dispatches, read out of github.rs. */
export function dispatchedWorkflows(githubRs) {
  const names = [];
  for (const m of githubRs.matchAll(/const\s+\w*WORKFLOW_FILE:\s*&str\s*=\s*"([^"]+)"/g)) {
    names.push(m[1]);
  }
  return names.sort();
}

/** The files the generator copies into a new instance, from config.rs. */
export function copiedInstanceFiles(configRs) {
  const block = configRs.match(/const INSTANCE_WORKFLOWS:[^=]*=\s*\[([\s\S]*?)\];/);
  if (!block) return [];
  return [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/**
 * The triggers a workflow declares, from its `on:` block only. Reading every
 * two-space key in the file picks up `concurrency`, `permissions` and the job
 * ids, which are not triggers.
 */
export function triggersOf(body) {
  const block = body.match(/^on:\s*\n([\s\S]*?)(?=^\S)/m);
  if (!block) return null;
  return [...block[1].matchAll(/^\s{2}([a-z_]+):/gm)].map((m) => m[1]);
}

export function checkInstanceWorkflows({ githubRs, configRs, tauriConf, workflows, scripts }) {
  const problems = [];
  const dispatched = dispatchedWorkflows(githubRs);
  const copied = copiedInstanceFiles(configRs);

  if (dispatched.length !== 3) {
    problems.push(`github.rs names ${dispatched.length} dispatched workflows, expected 3`);
  }
  if (!copied.length) {
    problems.push("config.rs no longer lists any INSTANCE_WORKFLOWS to copy into a new instance");
  }

  let resources = {};
  try {
    resources = (JSON.parse(tauriConf).bundle || {}).resources || {};
  } catch (e) {
    problems.push(`tauri.conf.json is not readable JSON: ${e.message}`);
  }

  for (const name of dispatched) {
    const rel = `.github/workflows/${name}`;
    if (!copied.includes(rel)) {
      problems.push(`${rel} is dispatched by the app but the generator does not copy it into a new instance`);
    }
    if (!resources[`../${rel}`]) {
      problems.push(`${rel} is not bundled, so a packaged app cannot put it in a new instance`);
    }
    const body = workflows[name];
    if (body === undefined) {
      problems.push(`${rel} does not exist in the repository`);
      continue;
    }
    const triggers = triggersOf(body);
    if (triggers === null) {
      problems.push(`${rel} has no on: block at all`);
    } else if (!triggers.includes("workflow_dispatch")) {
      problems.push(`${rel} has no workflow_dispatch trigger, so the app cannot start it`);
    }
    const automatic = triggers ? triggers.filter((t) => t !== "workflow_dispatch") : [];
    if (automatic.length) {
      problems.push(`${rel} also runs on ${automatic.join(", ")}, so an instance could act without anyone asking`);
    }
    // The guard script the workflow tests before it acts has to be in the
    // instance's scripts folder; the whole folder is copied, so its presence
    // there is what matters.
    for (const m of body.matchAll(/node --test (scripts\/[\w.-]+)/g)) {
      if (!scripts.includes(m[1])) {
        problems.push(`${rel} runs ${m[1]}, which an instance does not receive`);
      }
    }
  }

  return problems;
}
