// Guards the words on the Git screen and the setup banner.
//
// Stage, commit, push, pull, branch and working tree are git's words, and the
// page used them without ever saying what they mean. The setup banner said
// "schema v1" and offered no way to finish what it was complaining about.
//
// The rule this check holds:
//
//   1. Each of those six words is explained once, on the page where it appears.
//   2. The explanation is in both languages and is a sentence, not a stub.
//   3. The banner says what is wrong in plain words, keeps the file version as
//      a second, smaller fact, and offers the button that finishes setup.

const TERMS = [
  "git.termBranch",
  "git.termStage",
  "git.termCommit",
  "git.termPush",
  "git.termPull",
  "git.termWorkingTree",
];

function words(i18n, key) {
  const escaped = key.replace(/\./g, "\\.");
  return [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"((?:[^"\\\\]|\\\\.)*)"`, "g"))].map((m) =>
    m[1].replace(/\\"/g, '"'),
  );
}

export function checkFirstUseGit({ gitJs, configJs, i18n }) {
  const problems = [];

  for (const key of TERMS) {
    if (!gitJs.includes(key)) problems.push(`${key} is not shown on the Git screen`);
    const values = words(i18n, key);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages`);
    if (values[0].trim().length < 40) problems.push(`${key} is too short to explain the word`);
  }

  if (!/git\.colPath/.test(gitJs)) problems.push("the file column is hardcoded English again");
  if (/el\("th", \{\}, "Path"\)/.test(gitJs)) problems.push("the file column is back to the English word");

  if (!/config\.wizard\.pendingPlain/.test(configJs)) {
    problems.push("the setup banner is back to its old wording");
  }
  if (/schema v/.test(configJs)) {
    problems.push("the banner builds 'schema v…' itself again instead of saying it in the window's language");
  }
  if (!/config\.wizard\.schema/.test(configJs)) problems.push("the settings file version is gone");
  if (!/config\.wizard\.finish/.test(configJs)) problems.push("the banner offers no way to finish setup");
  if (!/__oslerStartTab = "wizard"/.test(configJs)) problems.push("the finish button no longer opens the wizard");

  for (const key of ["config.wizard.pendingPlain", "config.wizard.schema", "config.wizard.finish"]) {
    const values = words(i18n, key);
    if (values.length < 2) problems.push(`${key} is missing a translation: found ${values.length} of 2`);
    else if (values[0] === values[1]) problems.push(`${key} is the same in both languages`);
  }

  return problems;
}
