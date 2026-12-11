// Guards the two ways to update an instance from the Instances view.
//
// They are not equally safe. Updating on GitHub opens a pull request in the
// instance's repository: a review, a run number, a log, nothing written here.
// Updating from main writes the upstream changes straight into the folder.
//
// The rule this check holds:
//
//   1. The repository update is the one in plain sight, as the primary action.
//   2. The local one sits behind a disclosure, with a line saying what it does.
//   3. The repository button says what it needs instead of promising an update
//      it cannot run: disabled, with the reason next to it, when no instance in
//      the list is linked to a repository.

export function checkInstanceButtons({ instancesJs, i18n }) {
  const problems = [];

  if (!/class: "btn btn-sm btn-primary" \}, t\("instances\.updateOnGithub"\)/.test(instancesJs)) {
    problems.push("the repository update is no longer the primary button");
  }
  if (!/el\("details"/.test(instancesJs)) {
    problems.push("the local update is no longer behind a disclosure");
  }
  if (!/instances\.updateLocalHint/.test(instancesJs)) {
    problems.push("the disclosure no longer says what the local update writes");
  }
  if (!/ghUpdateBtn\.disabled = linked\.length === 0/.test(instancesJs)) {
    problems.push("the repository button is offered even when no instance is linked to a repository");
  }
  if (!/instances\.updateOnGithubNoLink/.test(instancesJs)) {
    problems.push("nothing on the page says a repository link is what the button needs");
  }
  // The order matters: the repository update comes first in the toolbar.
  const gh = instancesJs.indexOf('t("instances.updateOnGithub")');
  const local = instancesJs.indexOf('t("instances.updateFromMain")');
  if (gh === -1 || local === -1) {
    problems.push("one of the two update buttons is gone");
  } else if (gh > local) {
    problems.push("the local update comes before the repository one");
  }

  for (const key of ["instances.advanced", "instances.updateLocalHint", "instances.updateOnGithubNoLink"]) {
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
