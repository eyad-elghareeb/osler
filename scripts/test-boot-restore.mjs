#!/usr/bin/env node
/**
 * Boot restore: `npm run test:boot-restore`.
 *
 * The access session lives in `sessionStorage` (dies with the tab); the
 * refresh token lives in `localStorage` (survives). So a returning user's
 * fresh open arrives with a refresh token and no stored session, and the
 * pre-paint pass has to keep the boot splash up while the async restore mints
 * a session.
 *
 * The bug this pins: the decision only looked for a stored session, so every
 * fresh open concluded "signed out", the route guard redirected to /login, and
 * the login screen painted for a network round trip before the app took over.
 * That is the refresh-token-only row below — it must be true, and it is false
 * under the old rule.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const OUT = "out/.boot-restore.cjs";
execFileSync(
  "npx",
  ["esbuild", "src/lib/osler/cloud/boot-restore.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", `--outfile=${OUT}`, "--log-level=error"],
  { stdio: "inherit" },
);

const { bootCanRevive } = createRequire(import.meta.url)(`./../${OUT}`);

let failures = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}: ${actual}${ok ? "" : ` (expected ${expected})`}`);
}

console.log("boot restore decision");

// The regression: a new tab / browser restart has only the refresh token.
check("refresh token only (fresh tab) revives", bootCanRevive({ cloudPlausible: true, hasStoredSession: false, hasRefreshToken: true }), true);
check("stored session revives", bootCanRevive({ cloudPlausible: true, hasStoredSession: true, hasRefreshToken: false }), true);
check("stored session plus refresh token revives", bootCanRevive({ cloudPlausible: true, hasStoredSession: true, hasRefreshToken: true }), true);

// Genuinely signed out: nothing to revive, so the guard may go to /login.
check("no credentials stays signed out", bootCanRevive({ cloudPlausible: true, hasStoredSession: false, hasRefreshToken: false }), false);

// Cloud disabled (self-hosted or config says off): no restore will ever run.
check("cloud off with a refresh token stays signed out", bootCanRevive({ cloudPlausible: false, hasStoredSession: false, hasRefreshToken: true }), false);
check("cloud off with a stored session stays signed out", bootCanRevive({ cloudPlausible: false, hasStoredSession: true, hasRefreshToken: true }), false);

if (failures > 0) {
  console.error(`\n${failures} boot-restore check(s) failed`);
  process.exit(1);
}
console.log("\nall boot-restore checks passed");
