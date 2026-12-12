// Guards the shape of the Cloud services page.
//
// The page used to be nine cards numbered 1 to 5, which reads as a wizard that
// must be done in order - it is not, and a person who only wants to fix email
// has to work out that the numbers mean nothing. The cards are now grouped by
// the question they answer, each led by a plain sentence with the technical
// name on the line beneath it.
//
// The rule this check holds:
//
//   1. A card leads with a plain sentence and keeps its technical name.
//   2. A card sits in a group, and every group says what it is for.
//   3. No card title goes back to carrying a step number.

const NUMBERED = /^\s*[0-9٠-٩]+\s*[.)٫]/;

function words(i18n, key) {
  const escaped = key.replace(/\./g, "\\.");
  return [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
}

export function checkCloudServicesSections({ cloudServices, i18n }) {
  const problems = [];

  if (!/function card\(plain, technical, description\)/.test(cloudServices)) {
    problems.push("card() no longer takes a plain sentence, a technical name and a description");
  }
  if (!/function group\(/.test(cloudServices)) {
    problems.push("the group helper is gone, so the page is one flat list again");
  }

  const cardCalls = cloudServices.split("\n").filter((line) => /card\(t\(/.test(line));
  if (cardCalls.length < 9) problems.push(`only ${cardCalls.length} cards found`);
  for (const line of cardCalls) {
    const keys = [...line.matchAll(/t\("(services\.[A-Za-z.]+)"/g)].map((m) => m[1]);
    if (keys.length !== 3) {
      problems.push(`a card does not pass a plain sentence, a technical name and a description: ${line.trim().slice(0, 70)}`);
    }
  }

  if (/wrap\.appendChild\(\w+Card\)/.test(cloudServices)) {
    problems.push("a card is appended straight to the page instead of into a group");
  }
  const groups = [...cloudServices.matchAll(/const (\w+Group) = group\(/g)].map((m) => m[1]);
  if (groups.length < 4) problems.push(`only ${groups.length} groups found`);

  for (const key of ["services.group.alive", "services.group.where", "services.group.who", "services.group.email"]) {
    const values = words(i18n, key);
    if (values.length < 2) {
      problems.push(`${key} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${key} has an empty string`);
    if (values[0] === values[1]) problems.push(`${key} is the same in both languages, so one of them was never translated`);
  }

  for (const area of ["health", "worker", "google", "turnstile", "admins", "database", "exams", "email", "logs"]) {
    const plain = words(i18n, `services.${area}.plain`);
    if (plain.length < 2) problems.push(`services.${area}.plain is missing a translation: found ${plain.length} of 2`);
    const title = words(i18n, `services.${area}.title`);
    if (title.length < 2) problems.push(`services.${area}.title is missing a translation: found ${title.length} of 2`);
    for (const value of title) {
      if (NUMBERED.test(value)) problems.push(`services.${area}.title carries a step number again: ${value}`);
    }
  }

  return problems;
}
