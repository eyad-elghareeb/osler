// Tests for scripts/lib/fork-deploy-config.mjs against the real committed
// wrangler.toml, so a shape change there fails here before a fork deploy does.
// Run with: npm run test:fork-deploy-config
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { applyForkDeployConfig } from "./lib/fork-deploy-config.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const committed = readFileSync(join(ROOT, "cloudflare", "worker", "wrangler.toml"), "utf8");

test("the committed config is the generic shape this transform expects", () => {
  assert.match(committed, /^name = "osler-cloud"$/m);
  assert.match(committed, /^workers_dev = false$/m);
  assert.doesNotMatch(committed, /^routes\s*=/m);
  assert.doesNotMatch(committed, /database_id\s*=/);
});

test("a workers.dev SITE_URL turns workers_dev on and points the vars at it", () => {
  const out = applyForkDeployConfig(committed, { siteUrl: "https://osler-cloud.my-school.workers.dev" });
  assert.match(out, /^workers_dev = true$/m);
  assert.doesNotMatch(out, /^routes\s*=/m);
  assert.match(out, /^ALLOWED_ORIGIN = "https:\/\/osler-cloud\.my-school\.workers\.dev"$/m);
  assert.match(out, /^WORKER_URL = "https:\/\/osler-cloud\.my-school\.workers\.dev"$/m);
  assert.match(out, /^APP_ORIGIN = "https:\/\/osler-cloud\.my-school\.workers\.dev"$/m);
  assert.match(out, /^name = "osler-cloud"$/m);
});

test("a custom domain keeps workers_dev off and attaches a custom_domain route", () => {
  const out = applyForkDeployConfig(committed, { siteUrl: "https://study.example.edu" });
  assert.match(out, /^workers_dev = false$/m);
  assert.match(out, /^routes = \[\{ pattern = "study\.example\.edu", custom_domain = true \}\]$/m);
  assert.match(out, /^ALLOWED_ORIGIN = "https:\/\/study\.example\.edu"$/m);
  // The route is top-level: it lands before the first table header.
  assert.ok(out.indexOf("routes =") < out.indexOf("[[d1_databases]]"));
});

test("an existing routes line is the operator's own and is left alone", () => {
  const withRoutes = committed.replace(
    /^workers_dev = false$/m,
    'workers_dev = false\nroutes = [{ pattern = "study.example.edu/*", zone_name = "example.edu" }]',
  );
  const out = applyForkDeployConfig(withRoutes, { siteUrl: "https://study.example.edu" });
  assert.match(out, /zone_name = "example\.edu"/);
  assert.doesNotMatch(out, /custom_domain = true/);
});

test("OSLER_WORKER_NAME renames the worker in the generated config only", () => {
  const out = applyForkDeployConfig(committed, {
    siteUrl: "https://my-school-osler.my-school.workers.dev",
    workerName: "my-school-osler",
  });
  assert.match(out, /^name = "my-school-osler"$/m);
  assert.doesNotMatch(out, /^name = "osler-cloud"$/m);
  // Database and bucket names are not renamed: the workflow ensures them by
  // their committed names.
  assert.match(out, /database_name = "osler-cloud"/);
  assert.match(out, /database_name = "osler-exams"/);
  assert.match(out, /bucket_name = "osler-content"/);
});

test("a worker name alone renames and changes nothing else", () => {
  const out = applyForkDeployConfig(committed, { workerName: "my-school-osler" });
  assert.match(out, /^name = "my-school-osler"$/m);
  assert.match(out, /^workers_dev = false$/m);
  assert.match(out, /^ALLOWED_ORIGIN = "http:\/\/localhost:3000"$/m);
});

test("osler-mu61 is refused in the worker name and the SITE_URL", () => {
  assert.throws(() => applyForkDeployConfig(committed, { workerName: "osler-mu61" }), /off limits/);
  assert.throws(
    () => applyForkDeployConfig(committed, { siteUrl: "https://osler-mu61.example.workers.dev" }),
    /off limits/,
  );
});

test("a bad SITE_URL is refused, not guessed", () => {
  assert.throws(() => applyForkDeployConfig(committed, { siteUrl: "https://x.example.edu/app" }), /origin only/);
  assert.throws(() => applyForkDeployConfig(committed, { siteUrl: "http://x.example.edu" }), /must be https/);
});
