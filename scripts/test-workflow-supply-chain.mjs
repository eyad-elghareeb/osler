#!/usr/bin/env node
/**
 * Supply-chain guard for CI and the deploy paths:
 * `npm run test:workflow-supply-chain`.
 *
 * The holes this pins shut, each of which was open in this repo:
 *
 *  - Actions referenced by mutable tag/branch (`actions/checkout@v4`,
 *    `dtolnay/rust-toolchain@stable`): whoever moves the tag chooses the
 *    code that runs with this repo's tokens. Every `uses:` is pinned to a
 *    full commit SHA (Dependabot keeps the pins current, targeting dev).
 *  - Workflows with no top-level `permissions:` inherit the repository
 *    default token scope. Every workflow declares least privilege at the
 *    top; a job that needs more says so itself.
 *  - `actions/checkout` persists the token in `.git/config` by default,
 *    where every later step — `npm ci` install scripts, cargo build
 *    scripts, a compromised dependency — can read it. Jobs that never
 *    push or fetch after checkout set `persist-credentials: false`. The
 *    two exceptions are named below with their reason.
 *  - `${{ ... }}` interpolated straight into a `run:` script is shell
 *    injection waiting for a value an attacker can shape (a version
 *    string, an artifact filename). Values cross into scripts through
 *    `env:` only.
 *  - `npx <pkg>` with nothing installed fetches the LATEST package from
 *    the registry at run time. The Pages deploy job did exactly that
 *    with the production Cloudflare token in its environment, and
 *    `seed-admin` fetched an unpinned `tsx` that was not a dependency
 *    anywhere. Every executable npx site passes `--no-install`, so the
 *    lockfile-installed binary is the only one that can run, and a
 *    missing install fails closed instead of downloading code.
 *  - A global npm install in CI names an exact version, never a range.
 *  - No `pull_request_target`: it runs the base repo's workflow with
 *    secrets against a fork's code, which is the classic takeover.
 */
const CLAIM =
  "source: .github/workflows/*.yml, .github/dependabot.yml, .gitignore, cloudflare/worker/package.json and the named deploy/operator scripts as written";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");

const failures = [];
const check = (pass, label, detail = "") => {
  if (!pass) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}${detail && !pass ? `  (${detail})` : ""}`);
};

// Jobs that legitimately keep the checkout credential: update.yml pushes
// the update branch; release.yml's signing job fetches main to prove the
// tag is on it. One checkout each — a second credentialed checkout in
// either file is a new decision and must be argued here.
const CREDENTIALED_CHECKOUTS = { "update.yml": 1, "release.yml": 1 };

const workflowDir = join(root, ".github/workflows");
const workflows = readdirSync(workflowDir).filter((name) => name.endsWith(".yml")).sort();
check(workflows.length > 0, "workflows exist to guard", workflows.join(","));

for (const name of workflows) {
  const text = read(`.github/workflows/${name}`);
  const lines = text.split("\n");

  check(/^permissions:/m.test(text), `${name} declares top-level permissions`);
  check(!text.includes("pull_request_target"), `${name} has no pull_request_target trigger`);

  for (const [index, line] of lines.entries()) {
    const uses = line.match(/^\s*(?:- )?uses:\s*(\S+)/);
    if (uses && !uses[1].startsWith("./")) {
      check(
        /@[0-9a-f]{40}$/.test(uses[1]),
        `${name}:${index + 1} action pinned to a full commit SHA`,
        uses[1],
      );
    }
    if (/\bnpx\s+(?!--no-install)/.test(line) && !line.trim().startsWith("#")) {
      check(false, `${name}:${index + 1} npx never fetches at run time (--no-install)`, line.trim());
    }
    const globalInstall = line.match(/npm install --global\s+(\S+)/);
    if (globalInstall) {
      check(
        /@\d+\.\d+\.\d+$/.test(globalInstall[1]),
        `${name}:${index + 1} global npm install is an exact version`,
        globalInstall[1],
      );
    }
  }

  // No ${{ }} inside run: scripts (single-line or block). Values arrive
  // through env:, where the shell cannot re-parse them as code.
  let runIndent = null;
  for (const [index, line] of lines.entries()) {
    const runLine = line.match(/^(\s*)run:\s*(.*)$/);
    if (runLine) {
      const [, indent, rest] = runLine;
      if (rest && rest !== "|" && rest !== ">" && !rest.startsWith("|-") && !rest.startsWith(">-")) {
        check(!rest.includes("${{"), `${name}:${index + 1} run: carries no \${{ }} interpolation`, rest);
        runIndent = null;
      } else {
        runIndent = indent.length;
      }
      continue;
    }
    if (runIndent !== null) {
      if (line.trim() === "") continue;
      const indent = line.match(/^\s*/)[0].length;
      if (indent <= runIndent) {
        runIndent = null;
      } else if (line.includes("${{")) {
        check(false, `${name}:${index + 1} run: block carries no \${{ }} interpolation`, line.trim());
      }
    }
  }

  // Checkout credentials: persisted only where named above.
  const checkoutBlocks = text.split(/(?=^\s*- uses: actions\/checkout@)/m).filter((block) =>
    /^\s*- uses: actions\/checkout@/.test(block),
  );
  const credentialed = checkoutBlocks.filter((block) => !block.includes("persist-credentials: false")).length;
  const allowed = CREDENTIALED_CHECKOUTS[name] ?? 0;
  check(
    credentialed <= allowed,
    `${name} persists checkout credentials only where argued (${allowed} allowed)`,
    `${credentialed} credentialed checkout(s)`,
  );
}

// Executable npx sites outside the workflows: the deploy/migrate paths an
// operator runs with Cloudflare credentials in reach.
const NPX_SITES = [
  "scripts/deploy-pages.mjs",
  "scripts/osler.mjs",
  "cloudflare/worker/scripts/deploy.mjs",
  "cloudflare/worker/scripts/backfill-analytics-day-stats.mjs",
  "cloudflare/worker/scripts/drop-analytics-indexes.mjs",
  "cloudflare/worker/scripts/exams-schema-live.mjs",
  "cloudflare/worker/scripts/restore-rehearsal.mjs",
  "cloudflare/worker/scripts/shard-d1.mjs",
];
for (const site of NPX_SITES) {
  const text = read(site);
  check(
    text.includes('"--no-install"'),
    `${site} runs wrangler with --no-install (lockfile binary or fail closed)`,
  );
}
check(
  !read("cloudflare/worker/package.json").includes("npx tsx"),
  "seed-admin does not fetch an unpinned tsx (plain node runs it)",
);

// Dependabot keeps the SHA pins and lockfiles current, and every update
// targets dev — main only moves by an explicit release decision.
const dependabot = read(".github/dependabot.yml");
const targetBranches = [...dependabot.matchAll(/target-branch:\s*(\S+)/g)].map((match) => match[1]);
check(
  targetBranches.length > 0 && targetBranches.every((branch) => branch === "dev"),
  "dependabot targets dev for every ecosystem",
  targetBranches.join(","),
);

// Secrets hygiene: every .env variant is ignored, examples stay trackable.
const gitignore = read(".gitignore");
for (const pattern of [".env.*", "!.env.example", ".dev.vars.*", "*.key"]) {
  check(
    gitignore.split("\n").some((line) => line.trim() === pattern),
    `.gitignore carries ${pattern}`,
  );
}

if (failures.length) {
  console.error(`\ntest-workflow-supply-chain: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("\ntest-workflow-supply-chain: all assertions hold");
