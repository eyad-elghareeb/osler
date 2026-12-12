// Guards what the Database migrations page says at its most alarming.
//
// The page exists to change a live database, so every word on it read as a
// warning, and the buttons were shorthand: "Put it back", "Apply pending",
// "Check the run". Someone who has just opened it needs the opposite of alarm
// first - that nothing is broken and nothing here is a one-way door - and
// buttons that say what they will do in words he already uses.
//
// The rule this check holds:
//
//   1. The page says, before anything else, that nothing is broken and that it
//      can be undone.
//   2. That sentence exists in both languages and is not the same in both.
//   3. The old shorthand does not come back on a button.

const LABEL_KEYS = [
  "migrations.refresh",
  "migrations.putBackTitle",
  "migrations.putBack",
  "migrations.proofButton",
  "migrations.cloudUpload",
  "migrations.cloudPrune",
  "migrations.apply",
  "migrations.githubPlan",
  "migrations.githubApply",
  "migrations.githubCheck",
  "migrations.bookmark",
];

const SHORTHAND = [
  "Put it back",
  "Apply pending",
  "Copy to cloud",
  "Check the run",
  "Plan on GitHub",
  "Remove older copies",
  "Check restore works",
  "Take a bookmark",
];

function words(i18n, key) {
  const escaped = key.replace(/\./g, "\\.");
  return [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
}

export function checkMigrationsPlain({ migrationsJs, i18n }) {
  const problems = [];

  if (!/migrations\.reassure/.test(migrationsJs)) {
    problems.push("the page no longer opens by saying nothing is broken");
  }
  const reassure = words(i18n, "migrations.reassure");
  if (reassure.length < 2) {
    problems.push(`migrations.reassure is missing a translation: found ${reassure.length} of 2`);
  } else {
    if (reassure.some((v) => !v.trim())) problems.push("migrations.reassure has an empty string");
    if (reassure[0] === reassure[1]) problems.push("migrations.reassure is the same in both languages");
    if (!/broken/i.test(reassure[0]) || !/undone|come back/i.test(reassure[0])) {
      problems.push("the reassurance no longer says both that nothing is broken and that it can be undone");
    }
    if (reassure[0].trim().length < 80) problems.push("the reassurance is too short to reassure anyone");
  }

  for (const key of LABEL_KEYS) {
    const values = words(i18n, key);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages`);
    for (const short of SHORTHAND) {
      if (values.some((v) => v.trim() === short)) {
        problems.push(`${key} is back to the shorthand "${short}"`);
      }
    }
  }

  return problems;
}
