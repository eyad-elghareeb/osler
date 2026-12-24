#!/usr/bin/env node
// Deploy the Worker, telling it which version it was built from.
//
// The running bundle cannot read package.json at runtime, so the version is
// passed in as a deploy-time variable. It is the same number the release is
// tagged with in spirit, not in form: the recorded version in D1 is the tag
// that was deployed, and this is what the code was built from. When they
// disagree, the instance is running code nobody recorded, which is worth
// seeing rather than hiding.
//
// Worker-only hosting: when a static export is on disk (`out/`, written by
// `npm run build`), this deploy uploads it with the Worker so one deployment
// and one origin serve both the app and the API. The `[assets]` block is
// generated for this run rather than committed, because a missing assets
// directory fails `wrangler deploy` outright — and every instance that hosts
// the app on Pages, including CI's worker-only deploy, has no `out/`. With no
// export on disk nothing changes: the Worker serves the API only.
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { assetsBlock, decideAssets } from "../../../scripts/lib/worker-assets.mjs";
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

const assets = decideAssets({ outDir: join(root, "out") });
if (assets.mode === "broken") {
  console.error(assets.reason);
  process.exit(1);
}

const args = ["wrangler", "deploy", "--var", `BUILD_VERSION:${version}`];
let generatedConfig = null;
if (assets.mode === "assets") {
  // Worker-only hosting serves the app from this same upload, so the artifact
  // check runs here too: this path had no config guard at all before, and a
  // build with cloud settings missing would deploy silently.
  const built = checkBuiltConfig({ root, outDir: join(root, "out") });
  if (!built.ok) {
    for (const line of built.failures) console.error(`FAIL ${line}`);
    process.exit(1);
  }
  generatedConfig = join(workerDir, ".wrangler.deploy.toml");
  // `directory` is written relative to the generated file, which sits beside
  // wrangler.toml, so the config stays portable across checkouts.
  writeFileSync(generatedConfig, readFileSync(join(workerDir, "wrangler.toml"), "utf8") + assetsBlock({ dir: "../../out" }));
  args.push("--config", generatedConfig);
  console.log(
    `Assets: ${assets.files} files, ${(assets.bytes / (1024 * 1024)).toFixed(1)} MB from out/ — this deploy serves the app and the API (worker-only hosting).`,
  );
  for (const warning of assets.warnings) console.warn(`Warning: ${warning}`);
} else {
  console.log(`Assets: none — ${assets.reason}. The Worker serves the API only.`);
}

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
// A deploy command exiting 0 once shipped a page that downloaded
// instead of rendering, in local mode, with zero content. Verify what
// visitors and the admin actually get; a red post-deploy check fails
// this command, so a broken deploy is never reported as done.
process.exit(await verifyDeployOrFail({ root }));
