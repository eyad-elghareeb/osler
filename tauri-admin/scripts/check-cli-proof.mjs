// Guards the release job that proves the command line against the packaged
// Windows build, and the one crate setting the installer build depends on.
//
// Three failures this catches, all of which went red on a real tag run before
// they were understood:
//   • the job's token had no `actions: read`, so `osler status` was answered
//     with 403 and the step threw before printing anything;
//   • the scratch instance's stored token was written in snake_case, which the
//     app's stored-token struct does not read, so the check reported "Not
//     signed in" and blamed the program;
//   • `tauri build` could not name the app's main binary, because the crate
//     holds two binaries and declared no default run target.

export function checkCliProof({ releaseYml }) {
  const problems = [];
  const start = releaseYml.indexOf("  cli-proof:");
  if (start < 0) {
    return ["the cli-proof job is gone from the release workflow"];
  }

  // The job body runs until the next two-space key, which is the next job.
  const rest = releaseYml.slice(start + 1);
  const nextJob = rest.search(/\n {2}[a-z][a-z0-9-]*:\s*\n/);
  const job = nextJob < 0 ? rest : rest.slice(0, nextJob + 1);

  if (!/permissions:\s*\n\s+contents: write\s*\n\s+actions: read/.test(job)) {
    problems.push(
      "the cli-proof job does not grant contents: write and actions: read, so the status query or the evidence upload is refused with 403"
    );
  }

  // The upload step's own `if: always()`, not the job's: only the few hundred
  // characters just above the artifact name are this step's.
  const evidenceAt = job.indexOf("name: cli-evidence");
  const uploadStep = evidenceAt < 0 ? "" : job.slice(Math.max(0, evidenceAt - 400), evidenceAt);
  if (!/if: always\(\)/.test(uploadStep)) {
    problems.push("the cli-evidence artifact is not uploaded when a check fails, so a red run carries no evidence");
  }

  if (!/finally\s*\{/.test(job)) {
    problems.push("the PowerShell proof does not write its evidence in a finally block, so a failure hides what the program printed");
  }
  if (!/status --workflow deploy --instance \$scratch --json/.test(job)) {
    problems.push("the proof no longer runs a read-only status query against a scratch instance");
  }
  if (/avatar_url|saved_at/.test(job)) {
    problems.push("the scratch token is written in snake_case, which the app's stored-token struct does not read");
  }
  if (!/avatarUrl/.test(job)) {
    problems.push("the scratch token fixture is gone from the proof");
  }
  const portableStart = releaseYml.indexOf("  portable:");
  if (portableStart < 0) {
    problems.push("the portable job is gone from the release workflow");
  } else {
    const portableRest = releaseYml.slice(portableStart + 1);
    const portableNext = portableRest.search(/\n {2}[a-z][a-z0-9-]*:\s*\n/);
    const portableJob = portableNext < 0 ? portableRest : portableRest.slice(0, portableNext + 1);
    if (!/permissions:\s*\n\s+contents: write/.test(portableJob)) {
      problems.push(
        "the portable job does not grant contents: write, so `gh release upload` is refused with 403 and the portable archives never reach the release"
      );
    }
  }
  return problems;
}

// `tauri build` needs one main binary, and this crate has two: the window and
// the console program. Without `default-run` the installer job dies with
// "failed to find main binary" before it builds anything.
export function checkCargoMainBinary({ cargoToml }) {
  const problems = [];
  if (!/\[\[bin\]\]/.test(cargoToml)) {
    problems.push("the console binary is gone from the crate");
  }
  const defaultRun = (cargoToml.match(/^default-run\s*=\s*"([^"]+)"/m) || [])[1];
  if (!defaultRun) {
    problems.push("Cargo.toml declares no default-run, so `tauri build` cannot tell which of the two binaries is the app");
  } else if (defaultRun !== "osler-admin") {
    problems.push(`default-run is ${defaultRun}, which is not the window binary osler-admin`);
  }
  return problems;
}
