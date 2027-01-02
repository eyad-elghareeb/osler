#!/usr/bin/env node
/**
 * The bundle-budget gate, fed the inputs that must fail.
 *
 * A gate that cannot fail reports green while routes grow, so this runs
 * scripts/audit-bundle-budget.mjs against a fixture export in a temp
 * directory: within budget passes, and over-budget, unbudgeted, stale
 * and malformed routes each fail with the route named. The fixture also
 * pins the measurement the budget rests on — `noModule` scripts and
 * `prefetch` links excluded, single-quoted and query-string script
 * references and preload/modulepreload links counted, a
 * `<route>/index.html` export named `/<route>` — because a budget judged
 * by a different measurement than report-chunks prints would argue with
 * the report in the same CI log, and a reference shape the measurement
 * cannot see is a route that grows for free.
 */
const CLAIM =
  "runs: the bundle-budget gate over a fixture export, asserting within-budget passes and over-budget, unbudgeted and stale routes fail";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GATE = path.join(ROOT, "scripts", "audit-bundle-budget.mjs");

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "osler-bundle-budget-"));
const chunks = path.join(fixture, "out", "_next", "static", "chunks");
fs.mkdirSync(path.join(fixture, "out", "heavy"), { recursive: true });
fs.mkdirSync(chunks, { recursive: true });

// Incompressible enough that gzip size tracks raw size: a repeated string
// would gzip to almost nothing and every budget below would be noise.
const filler = (bytes, seed) => {
  let text = "";
  let state = seed;
  while (text.length < bytes) {
    state = (state * 1103515245 + 12345) % 2147483648;
    text += state.toString(36);
  }
  return text.slice(0, bytes);
};
fs.writeFileSync(path.join(chunks, "shared.js"), filler(20_000, 7));
fs.writeFileSync(path.join(chunks, "legacy.js"), filler(50_000, 11));
fs.writeFileSync(path.join(chunks, "heavy.js"), filler(30_000, 13));
fs.writeFileSync(path.join(chunks, "quoted.js"), filler(8_000, 17));
fs.writeFileSync(path.join(chunks, "query.js"), filler(8_000, 19));
fs.writeFileSync(path.join(chunks, "preloaded.js"), filler(8_000, 23));
fs.writeFileSync(path.join(chunks, "prefetched.js"), filler(50_000, 29));
fs.writeFileSync(
  path.join(fixture, "out", "index.html"),
  '<script src="/_next/static/chunks/shared.js"></script>' +
    '<script noModule src="/_next/static/chunks/legacy.js"></script>' +
    "<script src='/_next/static/chunks/quoted.js'></script>" +
    '<script src="/_next/static/chunks/query.js?v=123#frag"></script>' +
    '<link rel="preload" as="script" href="/_next/static/chunks/preloaded.js">' +
    '<link rel="modulepreload" href="/_next/static/chunks/preloaded.js">' +
    '<link rel="prefetch" href="/_next/static/chunks/prefetched.js">',
);
fs.writeFileSync(
  path.join(fixture, "out", "heavy", "index.html"),
  '<script src="/_next/static/chunks/shared.js"></script>' +
    '<script src="/_next/static/chunks/heavy.js"></script>',
);

const budgetPath = path.join(fixture, "bundle-budget.json");
const run = (args) =>
  spawnSync(process.execPath, [GATE, "--root", fixture, "--budget", budgetPath, ...args], {
    encoding: "utf8",
  });

let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`OK  - ${name}`);
  else {
    failures += 1;
    console.error(`FAIL - ${name}${detail ? `: ${detail}` : ""}`);
  }
}

try {
  const written = run(["--write"]);
  check("--write creates a budget from the fixture export", written.status === 0, written.stderr);
  const budget = JSON.parse(fs.readFileSync(budgetPath, "utf8")).routes;
  check(
    "routes are named as visited, not as files",
    Object.keys(budget).sort().join(",") === "/,/heavy",
    Object.keys(budget).join(","),
  );
  check(
    "noModule scripts and prefetch links are excluded from first load",
    budget["/"].measuredGzipBytes < 40_000,
    `measured ${budget["/"].measuredGzipBytes} gz bytes with a 50 kB noModule and a 50 kB prefetch chunk beside ~44 kB counted`,
  );
  check(
    "single-quoted, query-string and preload references are counted once each",
    budget["/"].measuredGzipBytes > 26_000,
    `measured ${budget["/"].measuredGzipBytes} gz bytes for 20 kB shared + 8 kB single-quoted + 8 kB query-string + 8 kB preloaded`,
  );
  check(
    "budget carries headroom over the measurement",
    budget["/heavy"].budgetGzipBytes > budget["/heavy"].measuredGzipBytes,
  );

  const within = run([]);
  check("within budget passes", within.status === 0, within.stderr);

  const shrunk = structuredClone(budget);
  shrunk["/heavy"].budgetGzipBytes = shrunk["/heavy"].measuredGzipBytes - 1;
  fs.writeFileSync(budgetPath, JSON.stringify({ routes: shrunk }));
  const over = run([]);
  check(
    "over budget fails and names the route",
    over.status === 1 && over.stderr.includes("/heavy:"),
    `exit ${over.status}: ${over.stderr}`,
  );

  const missing = structuredClone(budget);
  delete missing["/heavy"];
  fs.writeFileSync(budgetPath, JSON.stringify({ routes: missing }));
  const unbudgeted = run([]);
  check(
    "a route with no budget entry fails",
    unbudgeted.status === 1 && unbudgeted.stderr.includes("/heavy: no budget entry"),
    `exit ${unbudgeted.status}: ${unbudgeted.stderr}`,
  );

  const stale = structuredClone(budget);
  stale["/gone"] = { measuredGzipBytes: 1, budgetGzipBytes: 2 };
  fs.writeFileSync(budgetPath, JSON.stringify({ routes: stale }));
  const staleRun = run([]);
  check(
    "a budget entry with no route fails",
    staleRun.status === 1 && staleRun.stderr.includes("/gone: budget entry but no such route"),
    `exit ${staleRun.status}: ${staleRun.stderr}`,
  );

  // An entry the comparison cannot judge must fail closed: each of
  // these used to compare false against the measured size and pass.
  const malformedCases = [
    ["missing budget", (entry) => delete entry.budgetGzipBytes],
    ["string budget", (entry) => (entry.budgetGzipBytes = "999999999")],
    ["zero budget", (entry) => (entry.budgetGzipBytes = 0)],
    ["negative budget", (entry) => (entry.budgetGzipBytes = -1)],
    ["fractional budget", (entry) => (entry.budgetGzipBytes += 0.5)],
    ["missing measurement", (entry) => delete entry.measuredGzipBytes],
    ["null entry", () => null],
  ];
  for (const [name, mutate] of malformedCases) {
    const malformed = structuredClone(budget);
    const replacement = mutate(malformed["/heavy"]);
    if (replacement !== undefined) malformed["/heavy"] = replacement;
    fs.writeFileSync(budgetPath, JSON.stringify({ routes: malformed }));
    const malformedRun = run([]);
    check(
      `a malformed budget entry fails (${name})`,
      malformedRun.status === 1 && malformedRun.stderr.includes("/heavy: malformed budget entry"),
      `exit ${malformedRun.status}: ${malformedRun.stderr}`,
    );
  }
  for (const [name, document] of [
    ["routes is an array", { routes: [] }],
    ["routes is missing", {}],
    ["document is null", null],
  ]) {
    fs.writeFileSync(budgetPath, JSON.stringify(document));
    const malformedRun = run([]);
    check(
      `a malformed budget document fails (${name})`,
      malformedRun.status === 1 && malformedRun.stderr.includes("malformed budget"),
      `exit ${malformedRun.status}: ${malformedRun.stderr}`,
    );
  }
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`test-bundle-budget: ${failures} failure(s)`);
  process.exit(1);
}
console.log("test-bundle-budget - ok");
