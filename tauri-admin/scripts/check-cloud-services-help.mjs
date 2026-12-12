// Guards what a field on the Cloud services page tells a person.
//
// Every value on that page is copied out of another dashboard - a Worker URL,
// a D1 name, a Turnstile key, a Google client id. A bare label leaves him to
// guess where the value lives and whether he can skip it, and a guess costs a
// round trip. Each field now carries one line: where it comes from and what
// stops working without it.
//
// The rule this check holds:
//
//   1. Every field on the page passes that line.
//   2. The line exists in both languages and is not the same in both.
//   3. The line says whether the value is required or optional, because a line
//      that only says where to find it still leaves him guessing.

const REQUIRED_EN = /\b(Required|Optional)\b/;
const REQUIRED_AR = /مطلوب|اختياري/;

function words(i18n, key) {
  const escaped = key.replace(/\./g, "\\.");
  return [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
}

export function checkCloudServicesHelp({ cloudServices, i18n }) {
  const problems = [];

  const fieldLines = cloudServices.split("\n").filter((line) => /field\(t\(/.test(line));
  if (fieldLines.length < 10) {
    problems.push(`only ${fieldLines.length} fields found: the page lost fields, or the helper changed shape`);
  }
  for (const line of fieldLines) {
    if (!/Help"/.test(line)) {
      problems.push(`a field has no help line: ${line.trim().slice(0, 80)}`);
    }
  }

  if (!/function helpLine\(/.test(cloudServices)) {
    problems.push("the help-line helper is gone");
  }
  for (const key of ["services.google.callbackHelp", "services.email.bindingHelp"]) {
    if (!cloudServices.includes(key)) {
      problems.push(`${key} is not shown anywhere, so that control lost its help line`);
    }
  }

  const keys = [...new Set([...cloudServices.matchAll(/t\("(services\.[A-Za-z.]+Help)"/g)].map((m) => m[1]))];
  if (keys.length < 14) {
    problems.push(`only ${keys.length} help keys are used: the page should explain every value it asks for`);
  }
  for (const key of keys) {
    const values = words(i18n, key);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
    if (!REQUIRED_EN.test(values[0])) problems.push(`${key} does not say whether the value is required or optional`);
    if (!REQUIRED_AR.test(values[1])) problems.push(`${key} does not say required or optional in Arabic`);
  }

  return problems;
}
