// Guards the buttons that change things outside this window.
//
// Two screens could be pressed into trouble. On Git, Push publishes to his live
// site and did it on one click with no question; Pull could land on top of work
// he had not saved; Commit was available with nothing staged. On Build, Stop did
// nothing when nothing ran, the run buttons could be pressed twice, and Clear
// wiped the only record of a run without asking.
//
// The rule this check holds:
//
//   1. Push and Pull ask first, and the question names what it will touch.
//   2. Commit is unavailable when nothing is staged, and a line says why.
//   3. Stage all says what it covers, so a commit never surprises him.
//   4. Build's Stop follows the run, and Clear asks first.

const QUESTIONS = [
  "git.pushConfirm",
  "git.pushConfirmBare",
  "git.pullConfirm",
  "git.pullConfirmDirty",
  "git.pullConfirmBare",
  "git.pullConfirmDirtyBare",
  "build.clearConfirm",
];
const NOTICES = ["git.nothingStaged", "git.stageAllScope"];

function words(i18n, key) {
  const escaped = key.replace(/\./g, "\\.");
  return [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
}

export function checkViewGuards({ gitJs, buildJs, i18n }) {
  const problems = [];

  for (const key of QUESTIONS) {
    if (!gitJs.includes(key) && !buildJs.includes(key)) {
      problems.push(`${key} is not asked anywhere`);
    }
  }
  if (!/git\.pushConfirm/.test(gitJs) || !/window\.confirm\(/.test(gitJs)) {
    problems.push("Push no longer asks before it publishes to the live site");
  }
  if (!/git\.pullConfirm/.test(gitJs)) {
    problems.push("Pull no longer asks before it brings the newest versions in");
  }
  if (!/commitBtn(El)?\.disabled\s*=/.test(gitJs)) {
    problems.push("Commit is available again with nothing staged");
  }
  if (!/git\.nothingStaged/.test(gitJs)) {
    problems.push("nothing says why Commit is unavailable");
  }
  if (!/git\.stageAllScope/.test(gitJs)) {
    problems.push("Stage all no longer says what it covers");
  }
  // Narrow on purpose: widening it silently is the thing to prevent.
  if (!/paths:\s*\["public\/osler-content"\]/.test(gitJs)) {
    problems.push("Stage all no longer names the folder it stages");
  }

  if (!/stopBtn\.disabled\s*=/.test(buildJs)) {
    problems.push("Stop is available again when nothing is running");
  }
  if (!/build\.clearConfirm/.test(buildJs) || !/window\.confirm\(t\("build\.clearConfirm"\)\)/.test(buildJs)) {
    problems.push("Clear no longer asks before it wipes the log");
  }

  for (const key of [...QUESTIONS, ...NOTICES]) {
    const values = words(i18n, key);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
  }

  return problems;
}
