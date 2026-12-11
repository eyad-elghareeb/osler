// Guards what a person is told when a two-step write stops halfway.
//
// Three buttons on the Cloud services page write twice: the origin and then a
// Worker redeploy; a Turnstile secret and then the site key in the instance
// config; and the reverse when protection is turned off. Each used to report
// only the failure, so the first half could be saved and the message said
// nothing about it. He was left not knowing which half landed.
//
// The rule this check holds:
//
//   1. Each handler remembers whether its first step landed.
//   2. Its failure message says what already happened, using a sentence that
//      exists in both languages and is not the same in both.
//   3. A handler that fails before the first step says nothing was saved.

const HANDLERS = [
  {
    name: "the Worker redeploy",
    mark: "originSaved",
    partial: "services.worker.originSavedDeployFailed",
    before: "services.worker.originNotSaved",
  },
  {
    name: "turning protection on",
    mark: "secretWritten",
    partial: "services.turnstile.secretSavedConfigFailed",
  },
  {
    name: "turning protection off",
    mark: "secretRemoved",
    partial: "services.turnstile.secretRemovedConfigFailed",
  },
];

function words(i18n, key) {
  const escaped = key.replace(/\./g, "\\.");
  return [...i18n.matchAll(new RegExp(`"${escaped}":\\s*"([^"]*)"`, "g"))].map((m) => m[1]);
}

export function checkPartialWrites({ cloudServices, i18n }) {
  const problems = [];

  for (const handler of HANDLERS) {
    if (!new RegExp(`let ${handler.mark} = false;`).test(cloudServices)) {
      problems.push(`${handler.name} no longer remembers whether its first step landed`);
    }
    if (!new RegExp(`${handler.mark} = true;`).test(cloudServices)) {
      problems.push(`${handler.name} never records that its first step succeeded`);
    }
    if (!new RegExp(`${handler.mark}\\s*\\?`).test(cloudServices)) {
      problems.push(`${handler.name} reports one message whether or not the first step landed`);
    }
    if (!cloudServices.includes(handler.partial)) {
      problems.push(`${handler.name} does not say what was already saved when it fails`);
    }
    if (handler.before && !cloudServices.includes(handler.before)) {
      problems.push(`${handler.name} does not say that nothing was saved when the first step fails`);
    }

    const values = words(i18n, handler.partial);
    if (values.length < 2) {
      problems.push(`${handler.partial} is missing a translation: found ${values.length} of 2`);
      continue;
    }
    if (values.some((v) => !v.trim())) problems.push(`${handler.partial} has an empty string`);
    if (values[0] === values[1]) {
      problems.push(`${handler.partial} is the same in both languages, so one of them was never translated`);
    }
    if (values.some((v) => !v.includes("{msg}"))) {
      problems.push(`${handler.partial} drops the reason the second step failed`);
    }

    if (handler.before) {
      const before = words(i18n, handler.before);
      if (before.length < 2) {
        problems.push(`${handler.before} is missing a translation: found ${before.length} of 2`);
      } else if (before.some((v) => !v.includes("{msg}"))) {
        problems.push(`${handler.before} drops the reason the first step failed`);
      }
    }
  }

  // A sentence that already names the step must not name it again in the
  // reason: "the Worker redeploy failed: The Worker redeploy did not complete".
  if (!/function reasonWithoutLead\(/.test(cloudServices)) {
    problems.push("the repeated-reason cutter is gone, so a sentence can stutter");
  }
  const cut = [...cloudServices.matchAll(/reasonWithoutLead\(error,/g)].length;
  if (cut < 3) {
    problems.push(`only ${cut} of the three handlers cut a reason that repeats the step`);
  }

  return problems;
}
