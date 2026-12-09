#!/usr/bin/env node
/**
 * Gemini key cloud-sync guards - `npm run test:ai-cloud-sync`.
 *
 * The AI settings panel keeps the key in localStorage and pushes a copy to the
 * account so other devices see it. That push is best-effort by design: the
 * local copy is what the session runs on, so a failed push must never block a
 * save. What it must not do is lie. Two things went wrong before this test:
 *
 *   1. `syncAiFormToCloud` swallowed every error in an empty catch, so the
 *      panel showed its "saved to your account" line even when the cloud write
 *      never happened - a different device then kept the old key, with nothing
 *      on screen to explain it.
 *   2. Clearing the key fired the cloud delete in a detached IIFE with its own
 *      empty catch. The field read empty while the key stayed in the account.
 *
 * A source-level test is the right shape here: there is no DOM harness in this
 * repo, and the invariants are about control flow a reviewer can read.
 */
import { readFileSync } from "node:fs";

const SRC = "src/components/osler/settings/ai-section.tsx";
const src = readFileSync(SRC, "utf8");
const failures = [];
const check = (ok, label) => {
  if (!ok) failures.push(label);
};

// 1. The push reports what it did instead of returning void.
check(
  /async function syncAiFormToCloud\(state: AiFormState\): Promise<CloudSyncResult>/.test(src),
  "syncAiFormToCloud must return Promise<CloudSyncResult>",
);
for (const outcome of ['"ok"', '"local-only"', '"cloud-save-failed"', '"cloud-clear-failed"']) {
  check(src.includes(outcome), `syncAiFormToCloud must be able to report ${outcome}`);
}

// 2. No swallowed error on the cloud write path: an empty catch in this file
//    means a failure the user cannot see.
check(!/\}\s*catch\s*(\([^)]*\))?\s*\{\s*\}/.test(src), "no empty catch block may remain in ai-section.tsx");

// 3. The "saved to your account" line only shows when the write actually landed.
check(
  /if \(result === "ok"\) \{\s*\n\s*setCloudSynced\(true\)/.test(src),
  'setCloudSynced(true) must be gated on result === "ok"',
);

// 4. Both failure paths surface a message, and the key-clear path is no longer
//    fire-and-forget.
check(src.includes('t("settings.ai.cloudSaveFailed")'), "save failure must toast settings.ai.cloudSaveFailed");
check(src.includes('t("settings.ai.cloudClearFailed")'), "clear failure must toast settings.ai.cloudClearFailed");

// 5. The messages exist in both dictionaries (audit:i18n covers parity; this
//    pins that the keys the panel now uses are real).
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = readFileSync(dict, "utf8");
  for (const key of ["settings.ai.cloudSaveFailed", "settings.ai.cloudClearFailed"]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} cloud-sync guard(s) broken:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - AI key cloud-sync failures are reported, not swallowed");
