// Guards the Instance Updater's words.
//
// The Arabic read of every view found the updater speaking English in three
// places: the list of paths it never touches carried its reasons as English
// parentheticals built in Rust ("public/osler-content/ (All question banks,
// flashcards, articles, images)"), the diff chips said "modified" and "added",
// and a backup said "42 files".
//
// The rule the rest of the app already follows is that the backend sends codes
// and the window says them in its own language. This check holds the updater to
// it: no English sentence in the Rust list, every code translated in both
// languages, and the view going through the translator rather than printing the
// raw value.

export const KEPT_REASONS = ["content", "config", "bindings", "secrets", "history"];
export const DIFF_STATUSES = ["modified", "added", "identical"];

export function checkUpdaterWords({ updaterRs, updaterJs, i18n }) {
  const problems = [];

  // 1. No prose in the Rust list: a reason is a code, not a sentence.
  const block = updaterRs.match(/let preserved_paths = vec!\[([\s\S]*?)\];/);
  if (!block) {
    problems.push("instance_updater.rs no longer builds the preserved-paths list");
  } else {
    for (const m of block[1].matchAll(/path:\s*"([^"]*)"/g)) {
      if (/[()]/.test(m[1])) {
        problems.push(`the preserved path "${m[1]}" carries a sentence: send a reason code and translate it in the view`);
      }
    }
    for (const m of block[1].matchAll(/reason:\s*"([^"]*)"/g)) {
      if (!KEPT_REASONS.includes(m[1])) problems.push(`unknown kept-path reason "${m[1]}"`);
    }
    const reasons = [...block[1].matchAll(/reason:\s*"([^"]*)"/g)].map((m) => m[1]);
    if (!reasons.length) problems.push("the preserved paths no longer say why each one is kept");
  }

  // 2. The view translates all three, and prints neither the raw reason nor the
  //    raw status.
  if (!/updater\.kept\./.test(updaterJs)) problems.push("the updater view no longer translates why a path is kept");
  if (!/updater\.diff\./.test(updaterJs)) problems.push("the updater view no longer translates the diff status");
  if (!/updater\.fileCount/.test(updaterJs)) problems.push("the updater view no longer translates the backup file count");
  if (/\.join\(" · "\)\s*\)/.test(updaterJs) && !/keptLine\(/.test(updaterJs)) {
    problems.push("the updater view prints the preserved paths as they arrive");
  }

  // 3. Every code has a word in both languages, distinct from each other.
  const keys = [
    ...KEPT_REASONS.map((r) => `updater.kept.${r}`),
    ...DIFF_STATUSES.map((s) => `updater.diff.${s}`),
    "updater.fileCount",
  ];
  for (const key of keys) {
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
