#!/usr/bin/env node
// Deploy the Worker, telling it which version it was built from.
//
// The running bundle cannot read package.json at runtime, so the version is
// passed in as a deploy-time variable. It is the same number the release is
// tagged with in spirit, not in form: the recorded version in D1 is the tag
// that was deployed, and this is what the code was built from. When they
// disagree, the instance is running code nobody recorded, which is worth
// seeing rather than hiding.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");

let version = "unknown";
try {
  version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? "unknown";
} catch {
  // A missing package.json is not a reason to refuse a deploy; it is a reason
  // to say the version is unknown, which the admin screen shows as exactly that.
}

const result = spawnSync("npx", ["wrangler", "deploy", "--var", `BUILD_VERSION:${version}`], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(result.status ?? 1);
