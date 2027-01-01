#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { NPX, NPX_SHELL } from "./lib/npx.mjs";
import { checkBuiltConfig } from "./check-built-config.mjs";
import { verifyDeployOrFail } from "./check-post-deploy.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`deploy-pages — publish out/ to Cloudflare Pages.
Usage: CF_PAGES_PROJECT=<project> node scripts/deploy-pages.mjs
       osler deploy pages [--live] [--json]   (dry-run plan without --live)
Runs the artifact check first and refuses a bad build. Exit 0/1.`);
  process.exit(0);
}
// The artifact check, on the deploy path itself rather than in a doc: a build
// with no baked config deploys an instance with sign-in and sync silently off,
// and a build that still carries osler.config.json publishes the admin config
// to anyone. Neither is allowed to reach the network.
const built = checkBuiltConfig();
if (!built.ok) {
  for (const line of built.failures) console.error(`FAIL ${line}`);
  process.exit(1);
}

const projectName = process.env.CF_PAGES_PROJECT?.trim();
if (!projectName || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(projectName)) {
  console.error("Set CF_PAGES_PROJECT to this instance's Cloudflare Pages project name before deploying.");
  process.exit(1);
}

const result = spawnSync(
  NPX,
  ["--no-install", "wrangler", "pages", "deploy", "out", "--project-name", projectName],
  { stdio: "inherit", shell: NPX_SHELL },
);

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
if ((result.status ?? 1) !== 0) {
  process.exit(result.status ?? 1);
}
// A deploy command exiting 0 once shipped a page that downloaded
// instead of rendering, in local mode, with zero content. Verify what
// visitors and the admin actually get; a red post-deploy check fails
// this command, so a broken deploy is never reported as done.
process.exit(await verifyDeployOrFail());
