#!/usr/bin/env node
/**
 * The instance config must not be reachable from the site.
 *
 * Two things used to be true of every deployed instance:
 *
 *   1. `GET /osler.config.json` returned the whole admin config document, to
 *      anyone, unauthenticated — branding, engine toggles, the Worker hostname,
 *      the AI model, the P2P room, the curriculum.
 *   2. `GET /v1/config` on the Worker returned the same document from R2,
 *      including `worker` (plan flag, cohort map, billing catalogue). The
 *      deployed instance published `worker.paidPlan` this way.
 *
 * The fix is an allowlist on both sides: the Worker answers with a projection,
 * and the build bakes a projection into the bundle and deletes the raw file
 * from `out/`. This test holds the two halves together:
 *
 *   - the projection drops every admin-only section and field, and keeps the
 *     ones the client renders;
 *   - the frontend's copy of the allowlist and the Worker's copy agree, so a
 *     field added to one is never silently published by the other;
 *   - the loader fetches no config document;
 *   - a finished build carries no config document.
 *
 * Run directly (`node scripts/test-config-exposure.mjs`) or through
 * `npm run test:config-exposure`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ONE implementation, the Worker's — the same module `next.config.ts` imports to
// bake the projection into the frontend bundle. There is no second copy to
// drift. It is bundled here (rather than imported directly) only because Node's
// ESM resolver needs file extensions and the Worker's imports follow the
// bundler convention the rest of that package uses.
const BUNDLE = join(tmpdir(), "osler-public-config.mjs");
// Through esbuild's JS API, never `node node_modules/esbuild/bin/esbuild`. That
// path is a JS shim on some installs and the native binary on a fresh `npm ci`,
// and node cannot compile the binary: `SyntaxError: Invalid or unexpected
// token`. Executing it as a script is what turned the whole Frontend build red
// on a tree where this file passed locally, so the fix is to stop assuming the
// shape of node_modules rather than to pick a better path into it.
const built = await build({
  entryPoints: [join(ROOT, "cloudflare", "worker", "src", "public-config.ts")],
  bundle: true,
  write: false,
  format: "esm",
  logLevel: "silent",
});
writeFileSync(BUNDLE, built.outputFiles[0].text);
const { PUBLIC_CONFIG_FIELDS, publicConfig } = await import(pathToFileURL(BUNDLE).href);

/** A document shaped like an instance's admin config, with every privileged
 *  thing it can hold plus a section nobody has thought of yet. */
const ADMIN_CONFIG = {
  $schema: "../src/lib/osler/config.ts",
  $comment: "admin notes",
  schemaVersion: 1,
  site: {
    name: "Osler",
    shortName: "Osler",
    tagline: "Medical Study Platform",
    githubRepo: "https://github.com/eyad-elghareeb/osler",
    organisation: "Osler Team",
    supportEmail: "",
    url: "https://example.test",
    ownerEmail: "owner@example.test",
  },
  engines: {
    quiz: { enabled: true, label: "Quiz", singular: "Quiz", color: "oklch(0.62 0.16 250)", icon: "clipboard", notes: "internal" },
    osce: { enabled: false },
    hologram: { enabled: true },
  },
  themes: { default: "dark", custom: [{ id: "midnight", name: "Midnight", variant: "dark" }] },
  defaults: {
    view: "dashboard",
    language: { ui: "en", content: "all" },
    quiz: { questionCount: 10, secondsPerQuestion: 60, tutorMode: false, shuffle: true },
    ai: { model: "gemini-3.5-flash-lite", enabled: true, temperature: 0.4, gatewayUrl: "", writtenGradeMode: "full", apiKey: "never-public" },
    sync: { method: "network", defaultRoom: "osler-default" },
  },
  cloud: {
    enabled: true,
    apiUrl: "https://worker.example.test",
    syncQbank: true,
    syncFlashcards: true,
    syncContent: true,
    turnstileSiteKey: "0x4AAAAAAA",
    turnstileSecret: "never-public",
  },
  email: { enabled: true, relayToken: "never-public" },
  wizard: { completed: true, version: 1 },
  curriculum: { courses: [] },
  contentOrder: { "qbank/cardiology": 1 },
  worker: {
    paidPlan: true,
    guestEpoch: 3,
    cohorts: { "a.example.test": "a" },
    billing: {
      plans: [{ id: "pro", name: "Pro", priceLabel: "2 USD / month", answersPerDay: 200, packIds: ["qbank/paid"] }],
      paidPacks: ["pack-1"],
    },
  },
  futureSection: { secret: "not yet thought of" },
};

const PRIVATE_PATHS = ["wizard", "$schema", "$comment", "futureSection"];

test("the public projection drops every admin-only section", () => {
  const out = publicConfig(ADMIN_CONFIG);
  for (const key of PRIVATE_PATHS) {
    assert.equal(out[key], undefined, `${key} must not reach the client`);
  }
});

test("only the shop window of `worker` is published", () => {
  const out = publicConfig(ADMIN_CONFIG);
  assert.equal(out.worker.billing.plans[0].priceLabel, "2 USD / month");
  assert.equal(out.worker.billing.plans[0].packIds, undefined, "a plan's pack ids are the targeting list");
  assert.equal(out.worker.billing.paidPacks, undefined);
  assert.equal(out.worker.cohorts, undefined, "the cohort host map is the list of every batch's front door");
  assert.equal(out.worker.paidPlan, undefined);
  assert.equal(out.worker.guestEpoch, undefined);
});

test("the public projection drops admin-only fields inside public sections", () => {
  const out = publicConfig(ADMIN_CONFIG);
  assert.equal(out.site.ownerEmail, undefined);
  assert.equal(out.defaults.ai.apiKey, undefined);
  assert.equal(out.cloud.turnstileSecret, undefined);
  assert.equal(out.email.relayToken, undefined);
  assert.equal(out.engines.quiz.notes, undefined);
  assert.equal(out.engines.hologram, undefined, "an engine id the client does not know is not a config key");
});

test("the public projection keeps everything the client renders", () => {
  const out = publicConfig(ADMIN_CONFIG);
  assert.equal(out.schemaVersion, 1);
  assert.equal(out.site.name, "Osler");
  assert.equal(out.engines.quiz.enabled, true);
  assert.equal(out.engines.quiz.label, "Quiz");
  assert.equal(out.engines.osce.enabled, false);
  assert.equal(out.themes.default, "dark");
  assert.equal(out.defaults.language.ui, "en");
  assert.equal(out.defaults.ai.model, "gemini-3.5-flash-lite");
  assert.equal(out.defaults.ai.writtenGradeMode, "full");
  // Removed keys had no client reader; a legacy document still carrying
  // them must not publish them.
  assert.equal(out.defaults.view, undefined);
  assert.equal(out.defaults.quiz, undefined);
  assert.equal(out.defaults.sync, undefined);
  assert.equal(out.defaults.ai.enabled, undefined);
  assert.equal(out.defaults.ai.temperature, undefined);
  assert.equal(out.cloud.apiUrl, "https://worker.example.test");
  assert.equal(out.cloud.turnstileSiteKey, "0x4AAAAAAA");
  assert.equal(out.email.enabled, true);
  assert.deepEqual(out.curriculum, { courses: [] });
  assert.deepEqual(out.contentOrder, { "qbank/cardiology": 1 });
});

test("absent fields stay absent so client defaults still apply", () => {
  const out = publicConfig({ site: { name: "Only a name" } });
  assert.deepEqual(out.site, { name: "Only a name" });
  assert.equal(out.cloud, undefined);
  assert.equal(out.engines, undefined);
});

test("the projection never mutates the document it reads", () => {
  const copy = JSON.parse(JSON.stringify(ADMIN_CONFIG));
  publicConfig(copy);
  assert.deepEqual(copy, ADMIN_CONFIG);
});

test("a non-object config projects to null", () => {
  assert.equal(publicConfig(null), null);
  assert.equal(publicConfig("config"), null);
  assert.equal(publicConfig([1, 2]), null);
});

test("the allowlist is the only list, and it names no admin-only section", () => {
  // Both runtimes read `cloudflare/worker/src/public-config-fields.json`; this
  // asserts the shape the projection relies on, and that the sections which
  // must never be published are not in it.
  const spec = PUBLIC_CONFIG_FIELDS;
  for (const privateName of ["wizard", "$schema", "$comment"]) {
    assert.ok(!(privateName in spec.sections), `${privateName} must not be a public section`);
    assert.ok(!spec.scalar.includes(privateName), `${privateName} must not be a public scalar`);
    assert.ok(!spec.passthrough.includes(privateName), `${privateName} must not be a passthrough`);
  }
  assert.ok(spec.sections.engines, "engines must be a section");
  assert.equal(spec.sections.engines.kind, "engines");
  assert.ok(spec.engineIds.includes("osce"), "engine ids must cover the real engines");
  // `worker` is public only through its shop window: no cohort hosts, no pack
  // catalogue, and no pack ids on a plan.
  const worker = spec.sections.worker;
  assert.ok(worker, "worker must be a section (the pricing surface reads it)");
  assert.ok(!worker.fields.includes("cohorts"), "cohort hosts must not be a public worker field");
  assert.ok(!worker.fields.includes("paidPlan"), "the plan flag must not be public");
  assert.ok(!worker.nested.billing.includes("paidPacks"), "the pack catalogue must not be public");
  assert.ok(!worker.arrays["billing.plans"].includes("packIds"), "a plan's pack ids must not be public");
  assert.ok(worker.arrays["billing.plans"].includes("priceLabel"), "the price is the point of publishing plans");
});

test("the client loader fetches no config document", () => {
  const source = readFileSync(join(ROOT, "src", "lib", "osler", "config.ts"), "utf8");
  assert.ok(
    !/fetch\(\s*(CONFIG_URL|["'`]\/osler\.config\.json)/.test(source),
    "config.ts must read the build-baked config, not fetch /osler.config.json",
  );
  assert.ok(!source.includes("CONFIG_URL"), "config.ts still references CONFIG_URL");
});

test("a finished build carries no config document", { skip: !existsSync(join(ROOT, "out")) }, () => {
  assert.ok(
    !existsSync(join(ROOT, "out", "osler.config.json")),
    "out/osler.config.json exists: the deployed site would serve the instance config at /osler.config.json",
  );
});
