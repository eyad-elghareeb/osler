// Guards the import check: it must stay a read, and it must be honest.
//
// The content work he picked was bulk content, and this is the safe half: a card
// that reads a file and says what an import would create. The whole value
// depends on two things - that it writes nothing, and that it refuses a file
// rather than filling in a field the file does not have.
//
// The rule this check holds:
//
//   1. The card never calls a command that writes.
//   2. The validator rejects a pack with a missing field, a bad uid, a uid the
//      site already has, and a uid twice in the same file.
//   3. Every problem the validator can report has a sentence in both languages.

import { readFileSync } from "node:fs";

export const WRITE_COMMANDS = [
  "save_file",
  "create_file",
  "delete_file",
  "git_add",
  "git_commit",
  "git_push",
  "write_config",
  "content_import",
  "content_write",
];

export function loadValidator(validatorJs) {
  const start = validatorJs.indexOf("function validate(input)");
  if (start === -1) throw new Error("validate() is gone from content-validate.js");
  let depth = 0;
  for (let i = validatorJs.indexOf("{", start); i < validatorJs.length; i += 1) {
    if (validatorJs[i] === "{") depth += 1;
    else if (validatorJs[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        const body = validatorJs.slice(start, i + 1);
        // Everything above validate() that it needs: the type list, the limits
        // and the shape helper. Taking the whole file would drag the IIFE with it.
        const head = validatorJs.slice(validatorJs.indexOf("const TYPES"), start);
        const sandbox = { window: {} };
        const fn = new Function("window", `${head}\n${body}\nreturn validate;`);
        return fn(sandbox.window);
      }
    }
  }
  throw new Error("validate() has no closing brace");
}

export function checkContentCheck({ contentJs, validatorJs, i18n }) {
  const problems = [];

  for (const command of WRITE_COMMANDS) {
    if (contentJs.includes(`invoke("${command}"`)) {
      problems.push(`the content view calls ${command}, so the check is not read-only any more`);
    }
  }
  if (!/OslerContentValidate\.validate\(/.test(contentJs)) {
    problems.push("the content view no longer runs the validator");
  }
  if (!/content\.check\.nothingWritten/.test(contentJs)) {
    problems.push("the card no longer says that nothing was written");
  }

  const validate = loadValidator(validatorJs);
  const good = { uid: "cardio-1", title: "Cardiology", type: "quiz", items: [{}, {}] };

  const cases = [
    ["a clean file is accepted", [{ ...good }], 0, true],
    ["a missing title is refused", [{ ...good, title: "" }], 1, false],
    ["a bad uid is refused", [{ ...good, uid: "Cardio One" }], 1, false],
    ["a uid twice in one file is refused", [good, { ...good }], 1, false],
    ["a pack that is not an object is refused", [42], 1, false],
  ];
  for (const [name, payload, expected, ok] of cases) {
    const result = validate({ payload, existing: [] });
    if (result.ok !== ok || result.problems.length !== expected) {
      problems.push(`${name}: expected ${expected} problem(s) and ok=${ok}, got ${result.problems.length} and ok=${result.ok}`);
    }
  }
  const onSite = validate({ payload: [good], existing: [{ uid: "cardio-1" }] });
  if (onSite.ok || !onSite.problems.some((p) => p.code === "uid-already-on-site")) {
    problems.push("a uid that already exists on the site is accepted");
  }
  const counts = validate({ payload: [good], existing: [] });
  if (counts.totals.packs !== 1 || counts.totals.items !== 2) {
    problems.push("the totals do not count what would be created");
  }

  for (const key of [
    "content.check.notAPack",
    "content.check.emptyFile",
    "content.check.tooManyPacks",
    "content.check.packNotObject",
    "content.check.uidMissing",
    "content.check.uidShape",
    "content.check.uidTwice",
    "content.check.uidOnSite",
    "content.check.titleMissing",
    "content.check.typeMissing",
    "content.check.typeUnknown",
    "content.check.itemsMissing",
    "content.check.itemsEmpty",
    "content.check.itemsTooMany",
  ]) {
    const escaped = key.replace(/\./g, "\\.");
    const values = [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"((?:[^"\\\\]|\\\\.)*)"`, "g"))].map((m) => m[1]);
    if (values.length < 2) problems.push(`${key} is missing a translation: found ${values.length} of 2`);
    else if (values[0] === values[1]) problems.push(`${key} is the same in both languages`);
  }

  return problems;
}
