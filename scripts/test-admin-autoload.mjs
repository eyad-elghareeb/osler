#!/usr/bin/env node
/**
 * Paid-instance admin auto-load — `npm run test:admin-autoload`.
 *
 * Deferred admin sections (OptInBlock) used to fetch nothing on open on
 * every instance: a click, the persisted Behavior toggle, or a route
 * already clicked this session. On a paid Cloudflare instance
 * (`worker.paidPlan: true`) the quota carries idle admin visits, so the
 * gates now open on arrival — with no manual step — while a free instance
 * keeps the click-to-load bar byte for byte.
 *
 * The flag reaches the panel as one staff-only boolean
 * (`instance.paidPlan` on `GET /v1/admin/me`); the admin-only `worker.*`
 * section itself is never projected to the client. These checks pin:
 *  1. the decision table itself (the real bundled policy module),
 *  2. that every deferred gate goes through the one hook,
 *  3. that the boolean is staff-only and `worker` stays unprojected.
 */
const CLAIM = "runs: the real opt-in policy module against the paid/free/explicit-choice decision table, plus source guards on the staff-only flag projection";
void CLAIM;
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { writeFileSync } from "node:fs";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");

const BUNDLE = join(tmpdir(), "osler-opt-in-policy.mjs");
const built = await build({
  entryPoints: [join(ROOT, "src/components/osler/admin/opt-in-policy.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  logLevel: "silent",
});
writeFileSync(BUNDLE, built.outputFiles[0].text);
const { shouldAutoPrime, effectiveAutoLoad } = await import(pathToFileURL(BUNDLE).href);

const base = { autoLoadSections: undefined, sessionRoute: false, paidPlan: undefined, settingsHydrated: true };

test("paid instance, no choice made: auto-loads on arrival", () => {
  assert.equal(shouldAutoPrime({ ...base, paidPlan: true }), true);
});

test("free instance, no choice made: keeps the click-to-load bar", () => {
  assert.equal(shouldAutoPrime({ ...base, paidPlan: false }), false);
  // An older Worker that does not project the flag reads as free.
  assert.equal(shouldAutoPrime({ ...base, paidPlan: undefined }), false);
});

test("explicit choice wins on either plan", () => {
  assert.equal(shouldAutoPrime({ ...base, autoLoadSections: true, paidPlan: false }), true);
  assert.equal(shouldAutoPrime({ ...base, autoLoadSections: false, paidPlan: true }), false);
});

test("a route already clicked this session stays open", () => {
  assert.equal(shouldAutoPrime({ ...base, sessionRoute: true }), true);
  assert.equal(shouldAutoPrime({ ...base, sessionRoute: true, settingsHydrated: false }), true);
});

test("no decision before the persisted settings hydrate", () => {
  // The provider boots at the built-in default (no choice); deciding then
  // would auto-load over a stored explicit "off" on a paid instance.
  assert.equal(shouldAutoPrime({ ...base, paidPlan: true, settingsHydrated: false }), false);
  assert.equal(shouldAutoPrime({ ...base, autoLoadSections: true, settingsHydrated: false }), false);
});

test("the Settings toggle shows the effective value", () => {
  assert.equal(effectiveAutoLoad(undefined, true), true);
  assert.equal(effectiveAutoLoad(undefined, false), false);
  assert.equal(effectiveAutoLoad(undefined, undefined), false);
  assert.equal(effectiveAutoLoad(false, true), false);
  assert.equal(effectiveAutoLoad(true, false), true);
});

test("every deferred gate goes through useAutoPrime", () => {
  const adminDir = join(ROOT, "src/components/osler/admin");
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".tsx")) files.push(path);
    }
  };
  walk(adminDir);
  const gates = files.filter((f) => /<OptInBlock/.test(readFileSync(f, "utf8")));
  assert.ok(gates.length >= 8, `expected the deferred gates, found ${gates.length}`);
  for (const gate of gates) {
    assert.match(readFileSync(gate, "utf8"), /useAutoPrime\(\(\) =>/, `${gate} renders OptInBlock without useAutoPrime`);
  }
  // The analytics strip has no prompt of its own but is deferred the same way.
  assert.match(read("src/components/osler/admin/dashboard-analytics.tsx"), /useAutoPrime\(\(\) =>/);
});

test("the hook decides through the policy and the staff-only identity flag", () => {
  const hook = read("src/components/osler/admin/opt-in-data.tsx");
  assert.match(hook, /shouldAutoPrime\(\{/);
  assert.match(hook, /identity\?\.instance\?\.paidPlan/);
  assert.match(hook, /settingsHydrated: hydrated/);
  // Never the public config: `worker.*` must not reach the client whole.
  assert.doesNotMatch(hook, /getSiteConfig|\.worker\b/);
});

test("the Worker projects one boolean to staff, and worker stays unprojected", () => {
  const admin = read("cloudflare/worker/src/admin.ts");
  assert.match(admin, /instance: \{ paidPlan: isPaidPlan\(\) \}/);
  // The whole /v1/admin namespace is staff-gated before handleAdmin runs.
  const index = read("cloudflare/worker/src/index.ts");
  // The announcements POST is exempted from the namespace gate (its own
  // placement rule lives with the student read); everything else under
  // /v1/admin is staff-gated before handleAdmin runs.
  // Legacy staff, or a cohort-bound staff grant resolved from staff_grants.
  assert.match(index, /url\.pathname\.startsWith\("\/v1\/admin"\)(?: && !\(request\.method === "POST" && url\.pathname === "\/v1\/admin\/announcements"\))?\) \{[\s\S]{0,400}?if \(!isAdminOrContent\(session\)\) \{[\s\S]{0,300}?loadActorScope[\s\S]{0,200}?if \(!actor\?\.isStaff\) return json\(\{ error: "Forbidden" \}, 403/);
  // The public projection allowlist must not gain `worker`.
  const fields = read("cloudflare/worker/src/public-config-fields.ts");
  assert.doesNotMatch(fields, /"worker"/);
});

test("the toggle copy ships in both languages", () => {
  for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
    assert.match(read(dict), /"admin\.settings\.behavior\.autoLoadDesc":/);
  }
  assert.match(read("src/app/admin/settings/page.tsx"), /effectiveAutoLoad\(settings\.autoLoadSections, identity\.instance\?\.paidPlan\)/);
});
