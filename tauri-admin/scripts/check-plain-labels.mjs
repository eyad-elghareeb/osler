// Guards that a plain label leads and the technical name stays visible.
//
// The Git screen asked a medical student to know what stage, commit, push and
// pull mean; the config tabs were one jargon word each; two cards showed a dash
// where a value was missing and a column was headed "XY". None of those tell him
// what he is looking at.
//
// The rule this check holds:
//
//   1. The four git actions lead with what they do and keep the git name beside
//      it, so a guide he reads still matches the screen.
//   2. A missing value says so in words, not a dash.
//   3. The status column is named in words, with the code kept.
//   4. The tabs that used to be bare jargon are named in words.
//   5. Nothing on these screens is left untranslated.

const GIT_ACTIONS = ["git.stageAll", "git.commit", "git.push", "git.pull"];
const JARGON_TABS = ["config.tab.engines", "config.tab.themes", "config.tab.defaults", "config.tab.raw"];

function words(i18n, key) {
  const escaped = key.replace(/\./g, "\\.");
  // Values can contain an escaped quote, so the capture has to step over them
  // instead of stopping at the first one.
  return [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"((?:[^"\\\\]|\\\\.)*)"`, "g"))].map((m) =>
    m[1].replace(/\\"/g, '"'),
  );
}

export function checkPlainLabels({ gitJs, buildJs, i18n }) {
  const problems = [];

  for (const key of GIT_ACTIONS) {
    const values = words(i18n, key);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    const plain = values[0].replace(/\(git [a-z]+\)/g, "").trim();
    if (!/\(git (add|commit|push|pull)\)/.test(values[0])) {
      problems.push(`${key} no longer keeps the git name beside the plain label`);
    }
    if (plain.length < 6) problems.push(`${key} leads with nothing plain`);
  }

  if (/"—"/.test(gitJs)) {
    problems.push("a dash is back where a missing value should say so in words");
  }
  if (!/git\.remoteNotSet/.test(gitJs) || !/git\.branchNotSet/.test(gitJs)) {
    problems.push("the remote or branch no longer says it is not set yet");
  }
  // The scope line names the button it belongs to. When the label changes and
  // the line does not, the page points at a button that is not there.
  const stageAll = words(i18n, "git.stageAll")[0] || "";
  const plainLabel = stageAll.replace(/\s*\(git [a-z]+\)\s*$/, "").trim();
  const scope = words(i18n, "git.stageAllScope");
  if (scope.length >= 2 && plainLabel) {
    if (!scope[0].includes(plainLabel)) problems.push(`the Stage all note does not name the button ("${plainLabel}")`);
    const scopeAr = scope[1];
    const plainAr = (words(i18n, "git.stageAll")[1] || "").replace(/\s*\(git [a-z]+\)\s*$/, "").trim();
    if (plainAr && !scopeAr.includes(plainAr)) problems.push("the Arabic Stage all note does not name the Arabic button");
  }

  if (!/git\.colWhatChanged/.test(gitJs)) {
    problems.push("the status column is back to a bare code");
  }
  if (/el\("th", \{\}, "XY"\)/.test(gitJs)) {
    problems.push("the status column is headed XY again");
  }

  for (const key of JARGON_TABS) {
    const values = words(i18n, key);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (!/\(/.test(values[0])) {
      problems.push(`${key} is back to a bare jargon word with no plain name`);
    }
  }

  if (!/t\("build\.tabLogs"\)/.test(buildJs) || !/t\("build\.tabPreview"\)/.test(buildJs)) {
    problems.push("a Build tab label is hardcoded again, so it stays English in an Arabic window");
  }

  for (const key of ["git.remoteNotSet", "git.branchNotSet", "git.colWhatChanged", "instances.repoBranchLabel", "build.tabLogs", "build.tabPreview", "deploy.actions.instance", "config.reset"]) {
    const values = words(i18n, key);
    if (values.length < 2) problems.push(`${key} is missing a translation: found ${values.length} of 2`);
    else if (values[0] === values[1]) problems.push(`${key} is the same in both languages`);
  }

  return problems;
}
