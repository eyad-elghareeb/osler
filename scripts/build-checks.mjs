#!/usr/bin/env node
/**
 * Everything `npm run build` does before it hands over to `next build`.
 *
 * `npm run build` is two chains: npm runs `prebuild` first (174 steps), then
 * build's own list, and the second list carries audits that prebuild does not
 * have at all - `audit:local-storage` is step 15 of it. Running prebuild alone
 * therefore looks like the whole gate and is not: a card that read
 * `localStorage` from module scope passed a local prebuild and took the e2e
 * build down, because the audit that catches it lives in the half nobody ran.
 *
 * The steps are read from package.json rather than copied here, so there is one
 * list and no second ordering to drift. Each step is numbered, because the
 * chain's own failure output names the step's contents and not its position.
 *
 * Stops at `next build`: that one needs a real package root and a build cache,
 * and CI is the only place it runs.
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const steps = String(pkg.scripts.build || "").split(" && ").map((s) => s.trim());
const boundary = steps.indexOf("next build");

if (boundary === -1) {
  console.error("build:checks - FAILED: the build script has no `next build` step, so where the checks end is unknown");
  process.exit(1);
}

const checks = steps.slice(0, boundary);
for (const [i, cmd] of checks.entries()) {
  process.stdout.write(`[${i + 1}/${checks.length}] ${cmd}\n`);
  const run = spawnSync(cmd, { cwd: ROOT, shell: true, stdio: "inherit" });
  if (run.status !== 0) {
    console.error(`build:checks - FAILED at step ${i + 1}/${checks.length}: ${cmd}`);
    process.exit(1);
  }
}

console.log(`build:checks - ok (${checks.length} steps before next build)`);
