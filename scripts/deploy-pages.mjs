#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const projectName = process.env.CF_PAGES_PROJECT?.trim();
if (!projectName || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(projectName)) {
  console.error("Set CF_PAGES_PROJECT to this instance's Cloudflare Pages project name before deploying.");
  process.exit(1);
}

const result = spawnSync(
  "npx",
  ["wrangler", "pages", "deploy", "out", "--project-name", projectName],
  { stdio: "inherit", shell: process.platform === "win32" },
);

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
