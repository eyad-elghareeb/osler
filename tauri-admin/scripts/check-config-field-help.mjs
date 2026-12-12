// Guards what the site fields on Configure tell a person.
//
// These are the fields he fills in most, and each one used to arrive as a bare
// label. He could not tell which ones he could skip or what a missing value
// would cost him, so the safe move looked like filling everything in and the
// risky one looked the same as the harmless one.
//
// The rule this check holds:
//
//   1. Every site field carries a line that says what it feeds.
//   2. The line says whether the field can be left empty, and what happens when
//      it is - the concrete thing, not "recommended".
//   3. Both languages, and not the same in both.

const FIELDS = [
  "name",
  "shortName",
  "tagline",
  "githubRepo",
  "organisation",
  "supportEmail",
  "url",
];

function words(i18n, key) {
  const escaped = key.replace(/\./g, "\\.");
  return [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"((?:[^"\\\\]|\\\\.)*)"`, "g"))].map((m) =>
    m[1].replace(/\\"/g, '"'),
  );
}

export function checkConfigFieldHelp({ configJs, i18n }) {
  const problems = [];

  for (const field of FIELDS) {
    const key = `config.site.${field}Help`;
    if (!configJs.includes(key)) {
      problems.push(`${key} is not shown, so that field is a bare label again`);
    }
    const values = words(i18n, key);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
    if (!/\b(Required|Optional)\b/.test(values[0])) {
      problems.push(`${key} does not say whether it can be left empty`);
    }
    if (!/\b(Left empty|left empty|empty)\b/.test(values[0])) {
      problems.push(`${key} does not say what happens when it is left empty`);
    }
    if (values[0].trim().length < 60) problems.push(`${key} is too short to say what the field feeds`);
  }

  return problems;
}
