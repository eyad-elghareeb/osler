import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerRoot = path.join(repoRoot, "cloudflare", "worker");
const wranglerBin = path.join(workerRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const requiredSecret = "GEMINI_ENCRYPTION_KEY";

export function secretNamesFromJson(json) {
  const secrets = JSON.parse(json);
  if (!Array.isArray(secrets) || secrets.some((secret) => typeof secret?.name !== "string")) {
    throw new Error("Wrangler returned an unexpected secret-list format.");
  }
  return secrets.map(({ name }) => name);
}

export function assertRequiredSecret(json, workerName) {
  const names = secretNamesFromJson(json);
  if (!names.includes(requiredSecret)) {
    throw new Error(`${requiredSecret} is missing from Worker ${workerName}; deploy refused.`);
  }
  return names;
}

async function workerNameFromConfig() {
  // A fork deploy may rename the worker for that deploy only
  // (OSLER_WORKER_NAME, docs/fork-deploy.md); the secret gate must inspect
  // the worker that will actually receive the deploy, not the committed name.
  const override = (process.env.OSLER_WORKER_NAME || "").trim();
  if (override) return override;
  const config = await readFile(path.join(workerRoot, "wrangler.toml"), "utf8");
  const match = config.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
  if (!match) throw new Error("Could not read the Worker name from cloudflare/worker/wrangler.toml.");
  return match[1];
}

async function selfTest() {
  const workerName = "osler-secret-gate-test";
  assertRequiredSecret(JSON.stringify([{ name: requiredSecret, type: "secret_text" }]), workerName);
  let rejected = false;
  try {
    assertRequiredSecret(JSON.stringify([{ name: "JWT_SECRET", type: "secret_text" }]), workerName);
  } catch (error) {
    rejected = error.message.includes("deploy refused");
  }
  if (!rejected) throw new Error("Secret gate self-test failed to reject a missing key.");
  console.log(`PASS secret gate: ${requiredSecret} present allows deploy; absent refuses deploy.`);
}

async function main() {
  if (process.argv.includes("--self-test")) return selfTest();
  if (process.env.OSLER_DEPLOY_DRY_RUN === "1") {
    // A dry run uploads nothing (deploy.mjs forces wrangler --dry-run), so
    // there is no deploy for the secret gate to refuse.
    console.log("Dry run: skipping the GEMINI_ENCRYPTION_KEY gate; nothing will be uploaded.");
    return;
  }
  const workerName = await workerNameFromConfig();
  console.log(`Checking ${requiredSecret} in the Wrangler secret list for Worker ${workerName}.`);
  const result = spawnSync(process.execPath, [
    wranglerBin, "secret", "list", "--name", workerName, "--format", "json",
  ], { cwd: workerRoot, encoding: "utf8", maxBuffer: 1024 * 1024 });
  if (result.status !== 0) {
    if (result.stdout) process.stderr.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    throw new Error(`Could not verify secrets for Worker ${workerName}; deploy refused.`);
  }
  const names = assertRequiredSecret(result.stdout, workerName);
  console.log(`PASS: ${requiredSecret} is present in Worker ${workerName} (${names.length} secrets listed).`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
