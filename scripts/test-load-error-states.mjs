#!/usr/bin/env node
/**
 * A failed load must not render as an empty list - `npm run test:load-error-states`.
 *
 * Both panels used to fold a request failure into their empty state:
 *   - support: `listMyTickets().then(setTickets).catch(() => setTickets([]))`,
 *     so a network or auth failure told the user "No reports yet" and hid the
 *     conversations they already had;
 *   - sessions: `catch { setSessions([]) }`, so the security panel that lists
 *     signed-in devices claimed the account had none when the request failed.
 * Both now keep the failure separate and offer a retry.
 *
 * Source-level: the repo has no DOM harness, and the invariant is control flow
 * a reviewer can read.
 */
import { readFileSync } from "node:fs";

const failures = [];
const read = (p) => readFileSync(p, "utf8");
const check = (ok, label) => {
  if (!ok) failures.push(label);
};

// --- support -------------------------------------------------------------
const support = read("src/components/osler/settings/support-section.tsx");
check(!/\.catch\(\(\) => setTickets\(\[\]\)\)/.test(support), "support must not turn a load failure into an empty ticket list");
check(/setLoadFailed\(true\)/.test(support), "support must record the failure");
check(/support\.section\.loadFailedTitle/.test(support), "support must render a load-failure title");
check(/support\.section\.loadFailedDesc/.test(support), "support must explain the failure");
check(/t\("common\.retry"\)/.test(support), "support must offer a retry");

// --- sessions ------------------------------------------------------------
const sessions = read("src/components/osler/settings/sessions-section.tsx");
check(/setLoadFailed\(true\)/.test(sessions), "sessions must record the failure");
check(/settings\.sessions\.loadFailed/.test(sessions), "sessions must say the list could not load");
check(/t\("common\.retry"\)/.test(sessions), "sessions must offer a retry");
check(
  sessions.indexOf("loadFailed ?") < sessions.indexOf('t("settings.sessions.empty")'),
  "the error branch must be checked before the empty state",
);

// --- dictionaries --------------------------------------------------------
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = read(dict);
  for (const key of [
    "support.section.loadFailedTitle",
    "support.section.loadFailedDesc",
    "settings.sessions.loadFailed",
  ]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} load-state problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - failed loads show an error with a retry, not an empty list");
