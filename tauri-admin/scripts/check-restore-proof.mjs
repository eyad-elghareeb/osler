// Guards the wiring of the restore check.
//
// The backend will not restore a Time Travel point until a rehearsal on a
// scratch database has passed in the last day. Two things make that guard real:
// the window has to ask for the check before it calls the backend, and it has
// to handle the backend's refusal if the check aged out in between. Either one
// deleted leaves a button that reports a restore that never happened, which is
// the worst outcome here.

export function checkRestoreProof({ migrationsJs, i18nJs, d1Rs }) {
  const problems = [];

  const asked = (migrationsJs.match(/await ensureRestoreProof\(\)/g) || []).length;
  if (asked < 3) {
    // Two restore paths plus the check's own button.
    problems.push("a path that puts a database back does not run the restore check first");
  }
  const refused = (migrationsJs.match(/res && res\.needsProof/g) || []).length;
  if (refused < 2) {
    problems.push("a restore path ignores the backend refusing an unproven restore");
  }
  if (!/d1_rehearse_restore/.test(migrationsJs)) {
    problems.push("nothing ever runs the rehearsal, so a restore can never be offered");
  }
  for (const key of ["migrations.proofAsk", "migrations.proofDone", "migrations.proofNeeded"]) {
    const hits = (i18nJs.match(new RegExp('"' + key.replace(/\./g, '\\.') + '"', "g")) || []).length;
    if (hits < 2) problems.push(`the restore check is missing ${key} in one language`);
  }
  if (!/needsProof/.test(d1Rs)) {
    problems.push("the backend no longer refuses an unproven restore");
  }
  if (!/proof_is_fresh\(&proof, now_secs\(\)\)/.test(d1Rs)) {
    problems.push("the backend does not consult the recorded check before restoring");
  }
  return problems;
}
