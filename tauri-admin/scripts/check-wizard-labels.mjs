// Guards the wizard's step chips against English leaking into an Arabic window.
//
// The chips used to print their constant English labels ("Site identity",
// "Review"), so the whole step bar stayed English while the panel below it was
// Arabic. The dictionary keys existed; nothing used them. This checks that every
// step has a title in both languages and that the chip asks the dictionary.

export function checkWizardLabels({ wizardJs, i18nJs }) {
  const problems = [];

  const steps = [...wizardJs.matchAll(/\{\s*id:\s*"([a-z-]+)",\s*label:\s*"[^"]+"\s*\}/g)].map((m) => m[1]);
  if (steps.length < 5) {
    problems.push("the wizard's step list could not be read, so nothing is checked");
  }
  for (const id of steps) {
    const key = `"wizard.step.${id}.title"`;
    const hits = i18nJs.split(key).length - 1;
    if (hits < 2) {
      problems.push(`step ${id} is missing a title in one language`);
    }
  }
  if (!/stepTitle\(s\)/.test(wizardJs)) {
    problems.push("the step chip prints a constant instead of the translated title");
  }
  return problems;
}
