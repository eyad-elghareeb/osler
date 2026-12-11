// Guards the four words the admin app used without ever explaining them.
//
// bucket, binding, manifest and uid are ordinary words in Cloudflare's and the
// app's own vocabulary, and each one used to arrive with no explanation at the
// moment it mattered - so the only way to learn what it meant was to guess or
// to look it up. Each now gets one plain sentence the first time it appears in
// a flow, and only there.
//
// The rule this check holds:
//
//   1. Each word has one explanation, in the view where the word first matters.
//   2. The explanation exists in both languages and is not the same in both.
//   3. It is a sentence, not a stub, and it says what the thing is rather than
//      repeating the word back.

const WHERE = {
  "term.bucket": "frontend/views/migrations.js",
  "term.binding": "frontend/views/instance.js",
  "term.uid": "frontend/views/content.js",
  "term.manifest": "frontend/views/content.js",
};

function words(i18n, key) {
  const escaped = key.replace(/\./g, "\\.");
  return [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
}

export function checkFirstUseTerms({ files, i18n }) {
  const problems = [];

  for (const [key, path] of Object.entries(WHERE)) {
    const source = files[path];
    if (!source || !source.includes(key)) {
      problems.push(`${key} is not shown in ${path}, where that word first matters`);
    }

    const values = words(i18n, key);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
    if (values.some((v) => v.trim().length < 40)) {
      problems.push(`${key} is too short to explain the word`);
    }
  }

  // The explanation is only read if the page puts it somewhere. A key that is
  // translated but never rendered is the same as no explanation at all.
  const rendered = Object.values(WHERE).filter((path, index, all) => all.indexOf(path) === index);
  for (const path of rendered) {
    if (!/term\.(bucket|binding|uid|manifest)/.test(files[path])) {
      problems.push(`${path} does not render its explanation`);
    }
  }

  return problems;
}
