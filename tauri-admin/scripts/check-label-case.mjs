// Guards that a field label is written, not shouted.
//
// The app's label style uppercased everything, so every field on every screen
// read as a heading. In Arabic it was worse than ugly: letter-spacing on Arabic
// breaks the joins between letters, so the labels were hard to read as words at
// all. It is sentence case everywhere now.
//
// The rule this check holds:
//
//   1. The label style does not uppercase and does not letter-space.
//   2. No screen puts the uppercase back on a label with an inline style, which
//      is how it would creep in one view at a time.

const VIEWS = [
  "frontend/views/config.js",
  "frontend/views/git.js",
  "frontend/views/cloud-services.js",
  "frontend/views/settings.js",
  "frontend/views/instances.js",
];

export function checkLabelCase({ styles, views }) {
  const problems = [];

  const labelRule = (styles.match(/\.label\s*\{[^}]*\}/) || [])[0] || "";
  if (!labelRule) {
    problems.push("the .label style is gone, so this check has nothing to hold");
  } else {
    if (/text-transform:\s*uppercase/.test(labelRule)) {
      problems.push(".label uppercases again, so every field label shouts");
    }
    if (/letter-spacing/.test(labelRule)) {
      problems.push(".label letter-spaces again, which breaks Arabic joins");
    }
  }

  for (const path of VIEWS) {
    const source = views[path];
    if (!source) continue;
    if (/class: "label"[^}]*textTransform:\s*"uppercase"/.test(source)) {
      problems.push(`${path} puts uppercase back on a label with an inline style`);
    }
  }

  return problems;
}
