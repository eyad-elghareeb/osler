#!/usr/bin/env node
/**
 * The gate-chain runner resolves aliases and fails fast -
 * `npm run test:run-chain`.
 *
 * WHAT THIS PROVES: run-chain.mjs executes a package.json chain in
 * order, resolves `npm run <alias>` (including --prefix into a nested
 * package) to the aliased command, stops at the first failing step
 * without running later steps, and honours --until. It runs the real
 * runner against a fixture package in a temp directory, so a runner
 * that silently skipped or reordered a gate would fail here.
 */
const CLAIM = "runs: the chain runner against a fixture package, checking order, alias resolution, --prefix and fail-fast";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = join(ROOT, "scripts", "run-chain.mjs");
const failures = [];
const check = (name, ok, detail = "") => {
  if (!ok) failures.push(`${name}${detail ? `: ${detail}` : ""}`);
};

const fixture = mkdtempSync(join(tmpdir(), "osler-run-chain-"));
mkdirSync(join(fixture, "nested"));
for (const name of ["a", "b", "nested"]) {
  writeFileSync(
    join(fixture, `${name}.mjs`),
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(join(fixture, "order.txt"))}, "${name}\\n");\n`,
  );
}
writeFileSync(join(fixture, "fail.mjs"), "process.exit(3);\n");
writeFileSync(
  join(fixture, "package.json"),
  JSON.stringify({
    scripts: {
      "step:a": "node a.mjs",
      "step:b": "node b.mjs",
      "step:fail": "node fail.mjs",
      chain: "npm run step:a && npm run step:nested --prefix nested && npm run step:b",
      "chain:fail": "npm run step:a && npm run step:fail && npm run step:b",
      "chain:until": "npm run step:a && next build && npm run step:b",
    },
  }),
);
writeFileSync(
  join(fixture, "nested", "package.json"),
  JSON.stringify({ scripts: { "step:nested": "node ../nested.mjs" } }),
);

const run = (...argv) =>
  spawnSync(process.execPath, [RUNNER, ...argv, "--root", fixture], { encoding: "utf8" });

let result = run("chain");
check("chain exits 0", result.status === 0, result.stderr);
check(
  "steps ran in order, --prefix resolved",
  existsSync(join(fixture, "order.txt")) &&
    readFileSync(join(fixture, "order.txt"), "utf8") === "a\nnested\nb\n",
  existsSync(join(fixture, "order.txt")) ? readFileSync(join(fixture, "order.txt"), "utf8") : "no order file",
);
check("summary names the step count", /ok \(3 steps/.test(result.stdout), result.stdout);

writeFileSync(join(fixture, "order.txt"), "");
result = run("chain:fail");
check("failing chain exits with the step status", result.status === 3, `status ${result.status}`);
check(
  "fail-fast: later step never ran",
  readFileSync(join(fixture, "order.txt"), "utf8") === "a\n",
  readFileSync(join(fixture, "order.txt"), "utf8"),
);
check("failure names the step", /FAILED at step 2\/3/.test(result.stderr), result.stderr);

writeFileSync(join(fixture, "order.txt"), "");
result = run("chain:until", "--until", "next build");
check("--until exits 0", result.status === 0, result.stderr);
check(
  "--until stops before the boundary step",
  readFileSync(join(fixture, "order.txt"), "utf8") === "a\n",
  readFileSync(join(fixture, "order.txt"), "utf8"),
);

result = run("chain:missing");
check("unknown chain exits 2", result.status === 2, `status ${result.status}`);

// The real chains: `npm run build` runs prebuild first, so a step listed
// in both chains runs twice in every build - frontend, UI and sweep jobs
// each - for no second opinion. Seven steps had drifted into both (one
// spelled as an alias, the other as the node command it resolves to, so
// the duplication was invisible to a text search). The one deliberate
// repeat is audit:claim-text: first in prebuild so a missing CLAIM fails
// before the expensive steps, and again after `next build` in build.
{
  const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
  const resolveStep = (step) => {
    const alias = step.match(/^npm run (?:--silent )?([\w:-]+)(?: --prefix (\S+))?/);
    return alias ? `${alias[2] ?? ""}:${scripts[alias[1]] ?? step}` : step;
  };
  const prebuild = new Set(scripts["prebuild:chain"].split(" && ").map(resolveStep));
  const repeated = scripts.build
    .split(" && ")
    .filter((step) => step !== "npm run audit:claim-text" && prebuild.has(resolveStep(step)));
  check(
    "no gate runs in both prebuild and build",
    repeated.length === 0,
    repeated.join(", "),
  );
}

if (failures.length) {
  console.error("test:run-chain - FAILED");
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log("test:run-chain - ok (order, alias + --prefix resolution, fail-fast, --until)");
