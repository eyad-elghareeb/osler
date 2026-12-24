#!/usr/bin/env node
/**
 * Everything `npm run build` does before it hands over to `next build`.
 *
 * `npm run build` is two chains: npm runs `prebuild` first (206 steps),
 * then build's own list, and the second list carries audits that prebuild
 * does not have at all - `audit:local-storage` is one of them. A step
 * prebuild already runs is not repeated in build's list (`test:run-chain`
 * fails if one drifts back into both), so this script alone is the
 * build-only half; `merge:dev` runs prebuild before it. Running
 * prebuild alone therefore looks like the whole gate and is not: a card
 * that read `localStorage` from module scope passed a local prebuild and
 * took the e2e build down, because the audit that catches it lives in
 * the half nobody ran.
 *
 * The steps are read from package.json rather than copied here, so there
 * is one list and no second ordering to drift. Execution is delegated to
 * run-chain.mjs, which resolves `npm run <alias>` steps without spawning
 * npm per step and numbers and times every step.
 *
 * Stops at `next build`: that one needs a real package root and a build
 * cache, and CI is the only place it runs.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = spawnSync(
  process.execPath,
  [join(ROOT, "scripts", "run-chain.mjs"), "build", "--until", "next build"],
  { cwd: ROOT, stdio: "inherit" },
);
if (run.status !== 0) {
  console.error("build:checks - FAILED (see the step above)");
  process.exit(run.status ?? 1);
}
console.log("build:checks - ok (every build step before next build)");
