#!/usr/bin/env node
// Deploy the Worker, telling it which version it was built from.
//
// The running bundle cannot read package.json at runtime, so the version is
// passed in as a deploy-time variable. It is the same number the release is
// tagged with in spirit, not in form: the recorded version in D1 is the tag
// that was deployed, and this is what the code was built from. When they
// disagree, the instance is running code nobody recorded, which is worth
// seeing rather than hiding. BUILD_COMMIT in the environment (the fork
// push-deploy workflow passes the pushed SHA) is passed the same way, and
// /v1/health reports it so the post-deploy check can prove the pushed commit
// is the serving commit.
//
// Worker-only hosting: when a static export is on disk (`out/`, written by
// `npm run build`), this deploy uploads it with the Worker so one deployment
// and one origin serve both the app and the API. The `[assets]` block is
// generated for this run rather than committed, because a missing assets
// directory fails `wrangler deploy` outright — and every instance that hosts
// the app on Pages, including CI's worker-only deploy, has no `out/`. With no
// export on disk nothing changes: the Worker serves the API only.
//
// Fork push-deploy: when SITE_URL is in the environment, the generated config
// also points this deploy at the fork's own site (workers_dev only for a
// *.workers.dev SITE_URL, a custom_domain route otherwise, ALLOWED_ORIGIN /
// WORKER_URL / APP_ORIGIN from SITE_URL, OSLER_WORKER_NAME as the worker
// name) — see scripts/lib/fork-deploy-config.mjs and docs/fork-deploy.md.
// With no SITE_URL the committed config is used exactly as before.
//
// OSLER_DEPLOY_DRY_RUN=1 (or --dry-run) bundles and validates with
// `wrangler deploy --dry-run` and uploads nothing; the post-deploy check is
// skipped because nothing was deployed.
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { assetsBlock, decideAssets } from "../../../scripts/lib/worker-assets.mjs";
import { applyForkDeployConfig } from "../../../scripts/lib/fork-deploy-config.mjs";
import { checkBuiltConfig } from "../../../scripts/check-built-config.mjs";
import { verifyDeployOrFail } from "../../../scripts/check-post-deploy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const workerDir = join(here, "..");
const root = join(workerDir, "..", "..");

let version = "unknown";
try {
  version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? "unknown";
} catch {
  // A missing package.json is not a reason to refuse a deploy; it is a reason
  // to say the version is unknown, which the admin screen shows as exactly that.
}

const dryRun = process.env.OSLER_DEPLOY_DRY_RUN === "1" || process.argv.includes("--dry-run");
const buildCommit = (process.env.BUILD_COMMIT || "").trim();
if (buildCommit && !/^[0-9a-f]{7,64}$/i.test(buildCommit)) {
  console.error(`BUILD_COMMIT is not a git commit: ${JSON.stringify(buildCommit)}`);
  process.exit(1);
}
const siteUrl = (process.env.SITE_URL || "").trim();
const workerName = (process.env.OSLER_WORKER_NAME || "").trim();

const assets = decideAssets({ outDir: join(root, "out") });
if (assets.mode === "broken") {
  console.error(assets.reason);
  process.exit(1);
}

const args = ["--no-install", "wrangler", "deploy", "--var", `BUILD_VERSION:${version}`];
if (buildCommit) args.push("--var", `BUILD_COMMIT:${buildCommit}`);
if (dryRun) args.push("--dry-run");

let generatedConfig = null;
if (assets.mode === "assets" || siteUrl || workerName) {
  if (assets.mode === "assets") {
    // Worker-only hosting serves the app from this same upload, so the artifact
    // check runs here too: this path had no config guard at all before, and a
    // build with cloud settings missing would deploy silently.
    const built = checkBuiltConfig({ root, outDir: join(root, "out") });
    if (!built.ok) {
      for (const line of built.failures) console.error(`FAIL ${line}`);
      process.exit(1);
    }
  }
  let config = readFileSync(join(workerDir, "wrangler.toml"), "utf8");
  if (siteUrl || workerName) {
    try {
      config = applyForkDeployConfig(config, { siteUrl, workerName });
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    console.log(
      `Fork deploy config: worker ${workerName || "(committed name)"} at ${siteUrl} ` +
        `(generated for this deploy only; the committed wrangler.toml is unchanged).`,
    );
  }
  generatedConfig = join(workerDir, ".wrangler.deploy.toml");
  // `directory` is written relative to the generated file, which sits beside
  // wrangler.toml, so the config stays portable across checkouts.
  writeFileSync(
    generatedConfig,
    config + (assets.mode === "assets" ? assetsBlock({ dir: "../../out" }) : ""),
  );
  args.push("--config", generatedConfig);
}
if (assets.mode === "assets") {
  console.log(
    `Assets: ${assets.files} files, ${(assets.bytes / (1024 * 1024)).toFixed(1)} MB from out/ — this deploy serves the app and the API (worker-only hosting).`,
  );
  for (const warning of assets.warnings) console.warn(`Warning: ${warning}`);
} else {
  console.log(`Assets: none — ${assets.reason}. The Worker serves the API only.`);
}
if (dryRun) console.log("Dry run: wrangler bundles and validates, uploads nothing.");

const result = spawnSync("npx", args, { stdio: "inherit", shell: process.platform === "win32", cwd: workerDir });
if (generatedConfig) {
  try {
    rmSync(generatedConfig, { force: true });
  } catch {
    // A leftover generated config is ignored by git and rewritten next deploy.
  }
}
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
if ((result.status ?? 1) !== 0) {
  process.exit(result.status ?? 1);
}
if (dryRun) {
  console.log("Dry run complete: nothing was deployed, so no post-deploy check.");
  process.exit(0);
}
// A deploy command exiting 0 once shipped a page that downloaded
// instead of rendering, in local mode, with zero content. Verify what
// visitors and the admin actually get; a red post-deploy check fails
// this command, so a broken deploy is never reported as done.
process.exit(await verifyDeployOrFail({ root }));
