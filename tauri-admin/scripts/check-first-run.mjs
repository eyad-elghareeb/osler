// Guards the panel a brand-new window shows.
//
// An empty Instances list used to say "No instances yet" and stop there, which
// tells someone who has never used the app nothing about what to do next. The
// panel now spells out three moves: create an instance, add a folder he already
// has, and connect GitHub. This check keeps all three wired to a real action,
// and keeps the words in both languages.

const KEYS = [
  "firstRun.title",
  "firstRun.intro",
  "firstRun.newTitle",
  "firstRun.newBody",
  "firstRun.newAction",
  "firstRun.addTitle",
  "firstRun.addBody",
  "firstRun.addAction",
  "firstRun.gitTitle",
  "firstRun.gitBody",
  "firstRun.gitAction",
  "firstRun.later",
];

export function checkFirstRun({ instancesJs, i18n }) {
  const problems = [];

  // The empty branch must draw the panel, not a one-line card.
  if (!/body\.appendChild\(firstRunPanel\(\)\)/.test(instancesJs)) {
    problems.push("the Instances view no longer renders the first-run panel when the list is empty");
  }
  // Each step has to reach something that does the work, not just describe it.
  if (!/go:\s*\(\)\s*=>\s*navigate\("instance"\)/.test(instancesJs)) {
    problems.push("the first step does not open the instance generator");
  }
  if (!/go:\s*\(\)\s*=>\s*addFolder\(\)/.test(instancesJs)) {
    problems.push("the second step does not open the folder picker");
  }
  if (!/go:\s*\(\)\s*=>\s*navigate\("git"\)/.test(instancesJs)) {
    problems.push("the third step does not open the GitHub view");
  }

  const enAll = i18n;
  for (const key of KEYS) {
    const uses = (enAll.match(new RegExp(`"${key.replace(/\./g, "\\.")}":`, "g")) || []).length;
    if (uses < 2) {
      problems.push(`${key} is missing a translation: found ${uses} of 2`);
      continue;
    }
    const values = [...enAll.matchAll(new RegExp(`"${key.replace(/\./g, "\\.")}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
    if (values.some((v) => !v.trim())) {
      problems.push(`${key} has an empty string`);
    }
    if (values.length === 2 && values[0] === values[1]) {
      problems.push(`${key} is the same in both languages, so one of them was never translated`);
    }
  }
  return problems;
}
