// Guards the release job that proves the command line against the packaged
// Windows build.
//
// The first run of that job went red for a reason nobody could see: the job's
// token had no `actions: read`, so `osler status` was answered with 403 and the
// step threw before it printed anything. Two things keep that from coming back
// silently - the job grants the permission it needs, and the proof writes its
// evidence in a `finally` block so a failure shows what the program printed.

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

  if (!/permissions:\s*\n\s+contents: read\s*\n\s+actions: read/.test(job)) {
    problems.push(
      "the cli-proof job does not grant actions: read, so `osler status` is refused with 403 and the check fails on permissions"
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
  return problems;
}
