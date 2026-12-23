#!/usr/bin/env node
/**
 * Run a package.json `&&` chain without spawning npm per step -
 * `node scripts/run-chain.mjs <script-name> [--until <step>] [--limit N] [--list]`.
 *
 * WHAT THIS PROVES: nothing by itself; it is the executor for the gate
 * chains (`prebuild`, and `build:checks` up to `next build`). The chain
 * list stays in package.json (`prebuild:chain`, `build`) so there is one
 * list and no second ordering to drift, and audit:claim-text expands the
 * same list. Steps run in the same order, fail-fast, with inherited
 * stdio, exactly as the shell `&&` chain ran them.
 *
 * WHY: the prebuild chain is ~200 steps and almost every step was
 * `npm run <alias>` resolving to a plain `node scripts/...` command.
 * Each of those paid a full npm process startup (measured ~2.3s median
 * for `npm --version` on the agent VM, and npm is the slowest part of
 * the gate on CI too) to exec node. Resolving the alias here removes
 * ~190 npm spawns from every prebuild, build and merge:dev run while
 * running the identical commands. A step that is not a plain node
 * command (esbuild smokes, python, the email-relay `npm test --prefix`)
 * still runs through the shell with node_modules/.bin on PATH, which
 * is the environment npm run would have given it.
 *
 * Output is clearer than the shell chain: every step is numbered,
 * timed, and the slowest steps are named at the end, so a slow gate
 * is argued with numbers instead of guessed at.
 */
const CLAIM = "runs: the gate chains in package.json, resolving npm aliases without an npm spawn per step";
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const chainName = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--until" && args[args.indexOf(a) - 1] !== "--limit" && args[args.indexOf(a) - 1] !== "--root");
const root = flag("--root") ? resolve(flag("--root")) : ROOT;
const until = flag("--until");
const limit = flag("--limit") ? Number(flag("--limit")) : null;
const listOnly = args.includes("--list");

if (!chainName) {
  console.error("run-chain - name the package.json script chain, e.g. node scripts/run-chain.mjs prebuild:chain");
  process.exit(2);
}

function loadScripts(dir) {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) throw new Error(`no package.json in ${dir}`);
  return JSON.parse(readFileSync(pkgPath, "utf8")).scripts || {};
}

const scripts = loadScripts(root);
if (!scripts[chainName]) {
  console.error(`run-chain - package.json has no "${chainName}" script`);
  process.exit(2);
}

let steps = String(scripts[chainName]).split(" && ").map((s) => s.trim()).filter(Boolean);
if (until) {
  const boundary = steps.indexOf(until);
  if (boundary === -1) {
    console.error(`run-chain - "${chainName}" has no "${until}" step, so where the chain stops is unknown`);
    process.exit(1);
  }
  steps = steps.slice(0, boundary);
}
if (limit !== null) steps = steps.slice(0, limit);

/**
 * Resolve one step to an argv, or null to run it through the shell.
 * `npm run [--silent] <alias> [--prefix <dir>] [-- <args>]` resolves
 * into the aliased command; a plain `node <file> [args]` runs as-is.
 * Anything with shell syntax of its own stays a shell command.
 */
function resolveStep(step, dir, depth = 0) {
  if (depth > 5) return null;
  const npmRun = step.match(/^npm run (?:--silent )?([\w:-]+)(?: --prefix (\S+))?(?: -- (.+))?$/);
  if (npmRun) {
    const [, alias, prefix, extra] = npmRun;
    const targetDir = prefix ? join(dir, prefix) : dir;
    const target = loadScripts(targetDir)[alias];
    if (!target) return null;
    const resolved = resolveStep(extra ? `${target} ${extra}` : target, targetDir, depth + 1);
    if (resolved) return { ...resolved, cwd: targetDir };
    return null;
  }
  if (/^node [^\s&|;<>$`"'\\]+( [^\s&|;<>$`"'\\]+)*$/.test(step)) {
    return { argv: [process.execPath, ...step.split(" ").slice(1)], cwd: dir };
  }
  return null;
}

if (listOnly) {
  for (const [i, step] of steps.entries()) {
    const resolved = resolveStep(step, root);
    console.log(`[${i + 1}/${steps.length}] ${step}${resolved ? ` -> ${resolved.argv.slice(1).join(" ")}` : " (shell)"}`);
  }
  process.exit(0);
}

const env = {
  ...process.env,
  PATH: `${join(root, "node_modules", ".bin")}:${process.env.PATH || ""}`,
};
const timings = [];
const started = Date.now();
for (const [i, step] of steps.entries()) {
  process.stdout.write(`[${i + 1}/${steps.length}] ${step}\n`);
  const stepStarted = Date.now();
  const resolved = resolveStep(step, root);
  const run = resolved
    ? spawnSync(resolved.argv[0], resolved.argv.slice(1), { cwd: resolved.cwd, env, stdio: "inherit" })
    : spawnSync(step, { cwd: root, env, shell: true, stdio: "inherit" });
  const ms = Date.now() - stepStarted;
  timings.push({ step, ms });
  if (run.status !== 0) {
    console.error(`run-chain - FAILED at step ${i + 1}/${steps.length} (${(ms / 1000).toFixed(1)}s): ${step}`);
    process.exit(run.status ?? 1);
  }
}

const total = ((Date.now() - started) / 1000).toFixed(1);
console.log(`run-chain - ok (${steps.length} steps of "${chainName}" in ${total}s)`);
const slowest = [...timings].sort((a, b) => b.ms - a.ms).slice(0, 10);
console.log("run-chain - slowest steps:");
for (const { step, ms } of slowest) console.log(`  ${(ms / 1000).toFixed(1)}s  ${step}`);
