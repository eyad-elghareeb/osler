// Guards what the window says when the picked folder is not an instance.
//
// The app remembers a project folder and every view trusts it. A folder picked
// by mistake - the Downloads folder, the parent of the instance, a random
// project - passed every gate, and the views then failed one backend call at a
// time: an empty content report, a migration card with no wrangler.toml, a
// deploy card with no repository. None of them said the obvious thing.
//
// The rule: the backend reports whether the folder holds public/osler.config.json
// (the one file every instance has), the views refuse with one sentence naming
// the folder, and that sentence exists in both languages.

export function checkInstanceFolder({ commandsRs, mainJs, i18n }) {
  const problems = [];

  if (!/"hasConfig":\s*has_config/.test(commandsRs)) {
    problems.push("project_state no longer reports whether the folder is an instance");
  }
  if (!/public\/osler\.config\.json"\)\.is_file\(\)/.test(commandsRs)) {
    problems.push("the instance check no longer looks for public/osler.config.json");
  }
  if (!/function projectIsInstance\(\)/.test(mainJs)) {
    problems.push("main.js no longer has a single answer to 'is this an instance'");
  }
  if (!/projectIsInstance\(\)/.test(mainJs)) {
    problems.push("nothing uses projectIsInstance");
  }
  if (!/project\.notAnInstance/.test(mainJs)) {
    problems.push("requireProject no longer says the folder is not an instance");
  }
  // A view must not re-implement the check with its own field, or the message
  // and the gate drift apart.
  if (/hasPackageJson\s*&&\s*[^;]*hasContentDir/.test(mainJs)) {
    problems.push("the instance check is being decided from package.json and the content folder instead of hasConfig");
  }

  const key = "project.notAnInstance";
  const escaped = key.replace(/\./g, "\\.");
  const values = [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
  if (values.length < 2) {
    problems.push(`${key} is missing a translation: found ${values.length} of 2`);
  } else {
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
    if (!values[0].includes("{root}")) problems.push(`${key} does not name the folder it refused`);
    if (!values[0].includes("osler.config.json")) problems.push(`${key} does not say what is missing`);
  }

  return problems;
}
