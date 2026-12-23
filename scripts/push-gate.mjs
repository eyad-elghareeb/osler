#!/usr/bin/env node
/**
 * Check a branch before it goes up - `npm run push:gate -- --tests a.test.ts,b.test.ts`.
 *
 * Two pushes tonight went out on a gate that never ran: the command was chained
 * with `&&` and its output was swallowed, so a failure looked like silence. A
 * check that cannot fail visibly is not a check, so this owns the whole thing -
 * preflight, compile, the named tests, then the push - and stops at the first
 * failure with the output visible.
 *
 * THE PREFLIGHT EXISTS BECAUSE OF A NEAR-MISS. A worktree whose node_modules
 * does not resolve makes tsc report a hundred phantom errors about `next` and
 * `process`, which look exactly like a branch that does not compile. Those
 * errors get sent to the agent who wrote the branch, and it is innocent. So the
 * environment is checked first and reported in those words:
 *
 *   exit 2  ENVIRONMENT - the checkout cannot compile anything; fix the worktree
 *   exit 1  CODE        - the branch itself fails; the author needs to see it
 *   exit 0  clean, and pushed
 *
 * Usage:
 *   npm run push:gate -- --tests src/__tests__/cohort-context.test.ts --push origin feat/x
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, join } from "node:path";
import { NPX, NPX_SHELL } from "./lib/npx.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const tests = (flag("--tests", "") || "").split(",").map((t) => t.trim()).filter(Boolean);
const pushTarget = flag("--push"); // "origin branch", or null to check only

const ROOT = resolve(import.meta.dirname, "..");
const WORKER = join(ROOT, "cloudflare", "worker");

const run = (command, argv, cwd) => {
  // npx goes through lib/npx.mjs: on Windows it is npx.cmd, which a bare
  // spawn cannot execute (test:script-paths enforces this for new scripts).
  const isNpx = command === "npx";
  const result = spawnSync(isNpx ? NPX : command, argv, {
    cwd,
    stdio: "inherit",
    shell: isNpx ? NPX_SHELL : false,
  });
  return result.status ?? 1;
};

// ── Preflight: can this checkout compile at all? ──────────────────────────
const missing = [];
for (const [what, path] of [
  ["next (root node_modules)", join(ROOT, "node_modules", "next")],
  ["@types/node (root node_modules)", join(ROOT, "node_modules", "@types", "node")],
  ["cloudflare/worker/node_modules", join(WORKER, "node_modules")],
]) {
  if (!existsSync(path)) missing.push(what);
}
if (missing.length) {
  console.error("push:gate - ENVIRONMENT, not code. This checkout cannot compile anything:");
  for (const item of missing) console.error(`  missing ${item}`);
  console.error("  Fix the worktree (symlink node_modules from a full checkout) and run this again.");
  console.error("  Nothing was checked and nothing was pushed; the branch may be perfectly fine.");
  process.exit(2);
}
console.log("push:gate - environment ok (next, @types/node and the worker's deps all resolve)");

// ── What is actually being tested ─────────────────────────────────────────
// One line to read and know: the branch, the commit, and the files about to
// run. A gate that says "environment ok" and nothing else cannot be audited
// after the fact, and tonight two pushes went out on lists built for another
// branch.
const gitLine = (args) => {
  const out = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  return (out.stdout || "").trim();
};
const headBranch = gitLine(["rev-parse", "--abbrev-ref", "HEAD"]) || "(unknown)";
const headSha = gitLine(["rev-parse", "--short", "HEAD"]) || "(unknown)";
console.log(`push:gate - testing ${headBranch} @ ${headSha}${pushTarget ? ` (push target: ${pushTarget})` : " (check only)"}`);
console.log(`push:gate - test files: ${tests.length ? tests.join(", ") : "(none named)"}`);

// ── Every spec file is registered ─────────────────────────────────────────
// A spec that exists but is never imported runs nowhere and says nothing -
// the strip branch lost a whole CI run to exactly that. Cheap to check here,
// impossible to remember.
const SPECS_DIR = join(ROOT, "scripts", "e2e", "specs");
const REGISTRY = join(SPECS_DIR, "index.mjs");
if (existsSync(REGISTRY)) {
  const registry = readFileSync(REGISTRY, "utf8");
  const unregistered = readdirSync(SPECS_DIR)
    .filter((file) => file.endsWith(".spec.mjs"))
    .filter((file) => !registry.includes(`./${file}`));
  if (unregistered.length) {
    console.error("push:gate - UNREGISTERED SPEC, nothing was run and nothing was pushed:");
    for (const file of unregistered) console.error(`  ${file} exists but specs/index.mjs does not import it, so no run would ever execute it`);
    process.exit(2);
  }
  console.log("push:gate - every spec file is registered");
}

// ── Named tests must exist, checked before any compile ──────────────────────────────────────────
// A named file that does not exist is REFUSED, not skipped. Vitest matches
// nothing for a path that is not there and reports the files it did run as
// passing, so a list built for another branch ("the ten worker test files")
// silently shrinks to whatever this tree happens to contain - a check that
// cannot fail for the reason it was written.
if (tests.length) {
  const missing = tests.filter((file) => !existsSync(join(WORKER, file)) && !existsSync(join(ROOT, file)));
  if (missing.length) {
    console.error("push:gate - UNKNOWN TEST FILE, nothing was run and nothing was pushed:");
    for (const file of missing) console.error(`  no such test file: ${file} (looked under cloudflare/worker and the repo root)`);
    console.error("  Name only the files this branch has, or fetch the branch they live on. A file that does not exist cannot pass.");
    process.exit(2);
  }
}

// ── The worker compiles ───────────────────────────────────────────────────
if (run("npx", ["tsc", "--noEmit"], WORKER) !== 0) {
  console.error("push:gate - CODE: cloudflare/worker does not typecheck. Not pushed.");
  process.exit(1);
}
console.log("push:gate - worker tsc clean");

// ── The app at the root compiles too ──────────────────────────────────────
// The worker gate above covers cloudflare/worker. The Next app, the scripts
// and the shared types are only covered by the root config, and a branch that
// breaks them compiles in the worker just fine.
if (run("npx", ["tsc", "--noEmit"], ROOT) !== 0) {
  console.error("push:gate - CODE: the root project does not typecheck. Not pushed.");
  process.exit(1);
}
console.log("push:gate - root tsc clean");

// ── The tests the branch touches ──────────────────────────────────────────
if (tests.length) {
  console.log(`push:gate - ${tests.length} test file(s): ${tests.join(", ")}`);
  if (run("npx", ["vitest", "run", ...tests], WORKER) !== 0) {
    console.error("push:gate - CODE: a named test file fails. Not pushed.");
    process.exit(1);
  }
  console.log("push:gate - the named test files pass");
} else {
  console.log("push:gate - no test files named; say which ones the diff touches with --tests");
}

// ── Push ──────────────────────────────────────────────────────────────────
if (pushTarget) {
  const [remote, ref] = pushTarget.split(/\s+/);
  if (!remote || !ref) {
    console.error('push:gate - --push needs "remote branch", e.g. --push "origin feat/x". Nothing was pushed.');
    process.exit(2);
  }
  console.log(`push:gate - pushing ${ref} to ${remote}`);
  if (run("git", ["push", remote, ref], ROOT) !== 0) {
    console.error("push:gate - the push failed");
    process.exit(1);
  }
  console.log("push:gate - pushed");
} else {
  console.log("push:gate - checked only (no --push)");
}
