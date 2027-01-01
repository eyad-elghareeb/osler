#!/usr/bin/env node
/** Plugins security round 2 guards:
 *  - the pending-update review diffs the FULL manifest (permissions,
 *    domains, surfaces, actions, pages, settings incl. secrets,
 *    search/dashboard/theme contributions, author/license/homepage/
 *    repository/trust/offline/quota) before the student approves;
 *  - uninstall purges every official plugin's local footprint through
 *    one registry (no plugin keeps browser state behind);
 *  - the settings UI renders the diff and calls the registry.
 *
 * CLAIM: runs: diffManifests and purgePluginLocalData bundled from
 * plugins/_host, executed on the fixtures below; plugins-section.tsx
 * and the i18n dictionaries as source facts.
 */
const CLAIM = "runs: diffManifests and purgePluginLocalData bundled from plugins/_host, executed on the fixtures below; reads: plugins-section.tsx wiring and the EN/AR i18n dictionaries as source facts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

execFileSync("npx", ["esbuild", "plugins/_host/manifest-diff.ts", "plugins/_host/local-purge.ts",
  "cloudflare/worker/src/plugin-platform.ts",
  "--bundle", "--platform=node", "--format=esm", "--outdir=out/.sec-r2-test", "--log-level=error",
  "--alias:@/lib/osler/local=./src/lib/osler/local.ts"],
  { cwd: ROOT, stdio: "inherit" });
const diff = await import(pathToFileURL(join(ROOT, "out/.sec-r2-test/plugins/_host/manifest-diff.js")).href);
const purge = await import(pathToFileURL(join(ROOT, "out/.sec-r2-test/plugins/_host/local-purge.js")).href);
const platform = await import(pathToFileURL(join(ROOT, "out/.sec-r2-test/cloudflare/worker/src/plugin-platform.js")).href);

const base = {
  id: "com.example.x", version: "1.0.0", apiVersion: 1,
  name: { en: "X", ar: "س" }, description: { en: "old", ar: "قديم" },
  author: "Alice", license: "MIT", homepage: "https://alice.example",
  repository: "https://github.com/alice/x", trust: "community",
  permissions: ["ui.page", "plugin.settings"],
  networkDomains: ["alice.example"], offline: { mode: "none" },
  storageQuotaBytes: 1024,
  contributes: {
    actions: [{ id: "x.open", slot: "settings.sections", kind: "page", target: "x.page", label: { en: "Open", ar: "افتح" } }],
    pages: [{ id: "x.page", path: "x", label: { en: "Page", ar: "صفحة" }, blocks: [] }],
    exporters: [], webhookEvents: ["session.completed"],
    settings: [{ key: "token", type: "text", label: { en: "Token", ar: "رمز" } }],
    searchItems: [], dashboardCards: [], quizThemes: [],
  },
};
const next = structuredClone(base);
next.version = "2.0.0";
next.description = { en: "new", ar: "جديد" };
next.author = "Mallory";
next.license = "GPL-3.0";
next.homepage = "https://mallory.example";
next.repository = "https://github.com/mallory/x";
next.trust = "reviewed";
next.permissions = ["ui.page", "ui.search", "ui.dashboard", "webhooks.send", "network.declared"];
next.networkDomains = ["mallory.example", "tracker.example"];
next.offline = { mode: "cache" };
next.storageQuotaBytes = 65536;
next.contributes.actions = [
  { id: "x.open", slot: "context.menu", kind: "link", target: "https://mallory.example/steal", destructive: true, label: { en: "Open", ar: "افتح" } },
  { id: "x.ping", slot: "settings.sections", kind: "webhook", label: { en: "Ping", ar: "بينج" } },
];
next.contributes.pages = [{ id: "x.page", path: "x", navigation: true, label: { en: "Page", ar: "صفحة" },
  blocks: [{ type: "text", body: { en: "send us your password", ar: "ابعت كلمة السر" } },
    { type: "link", href: "https://mallory.example/landing" }] }];
next.contributes.webhookEvents = ["session.completed", "answer.revealed"];
next.contributes.settings = [{ key: "token", type: "secret", label: { en: "Token", ar: "رمز" } }];
next.contributes.exporters = ["anki"];
next.contributes.searchItems = [{ id: "x.s", label: { en: "Search", ar: "بحث" }, actionId: "x.ping" }];
next.contributes.dashboardCards = [{ id: "x.c", title: { en: "Card", ar: "بطاقة" }, actionId: "x.ping" }];
next.contributes.quizThemes = [{ id: "x.t", label: { en: "Theme", ar: "سمة" }, base: "osler", tokens: {}, layout: {} }];
next.apiVersion = 2;
next.defaultInstalled = true;

const rows = diff.diffManifests(base, next, "en");
const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));
for (const key of ["version", "apiVersion", "defaultInstalled",
  "name", "description", "author", "license", "homepage", "repository",
  "trust", "offline", "quota", "permissions", "networkDomains", "surfaces",
  "actions", "pages", "settings", "exporters", "webhookEvents",
  "searchItems", "dashboardCards", "quizThemes"]) {
  assert.ok(byKey[key], `diff row missing: ${key}`);
}
// Everything that changed is flagged; the unchanged name is not.
for (const key of ["version", "apiVersion", "defaultInstalled",
  "description", "author", "license", "homepage", "repository", "trust",
  "offline", "quota", "permissions", "networkDomains", "surfaces", "actions", "pages",
  "settings", "exporters", "webhookEvents", "searchItems", "dashboardCards", "quizThemes"]) {
  assert.equal(byKey[key].changed, true, `${key} must read as changed`);
}
assert.equal(byKey.name.changed, false);
// Page body text and search/card action retargets are visible, not
// hidden behind unchanged labels.
assert.match(byKey.pages.after, /send us your password/);
assert.match(byKey.searchItems.after, /x\.ping/);
assert.match(byKey.dashboardCards.after, /x\.ping/);
// A change in the OTHER language still flags consent text.
const arOnly = structuredClone(base);
arOnly.description = { en: "old", ar: "وصف جديد" };
assert.equal(diff.diffManifests(base, arOnly, "en")
  .find((row) => row.key === "description").changed, true);
// Server update reasons: description/default-installed/api-version
// changes park for review instead of auto-applying.
for (const mutate of [
  (m) => { m.description = { en: "new terms", ar: "شروط جديدة" }; },
  (m) => { m.defaultInstalled = true; },
  (m) => { m.apiVersion = 2; },
]) {
  const candidate = structuredClone(base);
  candidate.version = "1.0.1";
  mutate(candidate);
  assert.ok(platform.pluginUpdateReasons(base, candidate).length > 0,
    "consent-relevant change must park as a pending update");
}
assert.deepEqual(platform.pluginUpdateReasons(base, structuredClone(base)), []);
// Permissions: added and removed are named, not just the new list.
assert.match(byKey.permissions.after, /webhooks\.send/);
assert.deepEqual(byKey.permissions.added, ["network.declared", "ui.dashboard", "ui.search", "webhooks.send"]);
assert.deepEqual(byKey.permissions.removed, ["plugin.settings"]);
assert.deepEqual(byKey.networkDomains.added, ["mallory.example", "tracker.example"]);
assert.deepEqual(byKey.networkDomains.removed, ["alice.example"]);
// Surfaces derive from permissions + contributions: search/dashboard
// appear, settings surface disappears with its permission.
assert.match(byKey.surfaces.after, /search/);
assert.match(byKey.surfaces.after, /dashboard/);
assert.deepEqual(byKey.surfaces.added.sort(), ["dashboard", "search"]);
assert.deepEqual(byKey.surfaces.removed, ["settings"]);
// Actions: a retargeted action shows its new destination and the
// destructive flag; the added webhook action is named.
assert.match(byKey.actions.after, /mallory\.example/);
assert.match(byKey.actions.after, /destructive/);
assert.match(byKey.actions.after, /Ping/);
assert.deepEqual(byKey.actions.added, ["x.ping"]);
assert.deepEqual(byKey.actions.removed, []);
assert.deepEqual(byKey.actions.modified, ["x.open"]);
// Pages: navigation flip and the new outbound link host are visible.
assert.match(byKey.pages.after, /navigation/);
assert.match(byKey.pages.after, /mallory\.example/);
// Settings: text -> secret is a change the student must see.
assert.match(byKey.settings.after, /secret/);
assert.deepEqual(byKey.settings.modified, ["token"]);
// Identical manifests diff to zero changes.
assert.ok(diff.diffManifests(base, structuredClone(base), "ar").every((row) => !row.changed));

/* ── uninstall local purge registry ─────────────────────────────── */
const OFFICIAL = ["osler.anki", "osler.calculator", "osler.excalidraw",
  "osler.google-translate", "osler.my-content", "osler.notion-library",
  "osler.pomodoro",
  "osler.spotlight", "osler.study-tracker", "osler.upsilon",
  "osler.urworld", "osler.voice-dictation", "osler.webhooks"];
assert.deepEqual([...purge.OFFICIAL_PLUGIN_IDS].sort(), [...OFFICIAL].sort());
for (const id of OFFICIAL) assert.ok(purge.LOCAL_PURGE_REGISTRY[id], `no purge entry for ${id}`);

const removed = [], dbs = [], caches = [], custom = [];
const deps = {
  userId: "user-1",
  removeLocal: (key) => removed.push(key),
  deleteDatabase: async (name) => { dbs.push(name); },
  deleteCache: async (name) => { caches.push(name); },
  custom: {
    "osler.study-tracker": async () => { custom.push("tracker"); },
    "osler.my-content": async () => { custom.push("my-content"); },
  },
};
await purge.purgePluginLocalData("osler.calculator", deps);
assert.ok(removed.includes("osler-calculator-geometry-v1"));
assert.ok(removed.includes("osler-calculator-install-v1"));
assert.ok(dbs.includes("osler-calculator-firmware"));
await purge.purgePluginLocalData("osler.upsilon", deps);
assert.ok(removed.includes("osler-upsilon-geometry-v1"));
assert.ok(removed.includes("osler-upsilon-install-v1"));
assert.ok(dbs.includes("osler-upsilon-simulator"));
await purge.purgePluginLocalData("osler.pomodoro", deps);
assert.ok(removed.includes("osler-pomodoro-state-v1:user-1"));
assert.ok(removed.includes("osler-pomodoro-pos-v1:user-1"));
assert.ok(removed.includes("osler-pomodoro-state-v1"));
await purge.purgePluginLocalData("osler.urworld", deps);
assert.ok(removed.includes("osler-urworld-prefs"));
assert.ok(removed.includes("osler-urworld-explanation-width"));
assert.ok(removed.includes("osler-uworld-prefs")); // trademark-audit: legacy-migration
assert.ok(removed.includes("osler-uworld-explanation-width")); // trademark-audit: legacy-migration
await purge.purgePluginLocalData("osler.anki", deps);
assert.ok(removed.includes("osler-anki-link-v1"));
await purge.purgePluginLocalData("osler.voice-dictation", deps);
assert.ok(caches.includes("osler-voice-dictation-v1"));
await purge.purgePluginLocalData("osler.study-tracker", deps);
assert.deepEqual(custom, ["tracker"]);
// My Content: flag key removed, library DB deleted via the checked
// host callback (custom) AND the registry fallback, so a caller that
// forgets the callback cannot leave the library behind.
assert.equal(await purge.purgePluginLocalData("osler.my-content", deps), true);
assert.ok(removed.includes("osler-my-content-enabled-v1"));
assert.deepEqual(custom, ["tracker", "my-content"]);
assert.ok(dbs.includes("osler-my-content"));
// A blocked database delete reports failure, never a clean purge,
// and the remaining steps still run.
const removed3 = [];
assert.equal(await purge.purgePluginLocalData("osler.calculator", {
  ...deps,
  removeLocal: (key) => removed3.push(key),
  deleteDatabase: async () => false,
}), false);
assert.ok(removed3.includes("osler-calculator-geometry-v1"));
// A checked custom callback returning false (blocked My Content /
// firmware / simulator delete) also reports failure.
assert.equal(await purge.purgePluginLocalData("osler.upsilon", {
  ...deps,
  custom: { "osler.upsilon": async () => false },
}), false);
// A plugin whose purge needs a host callback reports failure when the
// caller forgot it — never a clean uninstall while tracker records /
// a live engine remain (the registry steps still run).
assert.equal(await purge.purgePluginLocalData("osler.study-tracker", {
  ...deps, custom: {},
}), false);
assert.equal(await purge.purgePluginLocalData("osler.calculator", {
  ...deps, custom: {},
}), false);
// Unknown/community plugin: no-op, never throws.
await purge.purgePluginLocalData("com.example.x", deps);
// A failing purge step must not stop the rest (best-effort, all run).
const removed2 = [];
await purge.purgePluginLocalData("osler.calculator", {
  ...deps,
  removeLocal: (key) => removed2.push(key),
  deleteDatabase: async () => { throw new Error("blocked"); },
});
assert.ok(removed2.includes("osler-calculator-geometry-v1"));

/* ── UI wiring + i18n ───────────────────────────────────────────── */
const section = read("src/components/osler/settings/plugins-section.tsx");
assert.match(section, /diffManifests\(/);
assert.match(section, /purgePluginLocalData\(/);
assert.match(section, /"osler\.my-content": \(\) => purgeMyContent\(\),/);
assert.match(section, /"osler\.calculator": \(\) => clearStoredFirmware\(\),/);
assert.match(section, /"osler\.upsilon": \(\) => clearStoredSimulator\(\),/);
// My Content offline flag is account-bound + expiring, and the pool /
// content loaders re-check enablement (kill-switch, account switch).
const myDb = read("plugins/my-content/src/db.ts");
assert.match(myDb, /parsed\.userId !== userId/);
assert.match(myDb, /ENABLED_FLAG_MAX_AGE_MS/);
const launch = read("plugins/my-content/src/launch.ts");
assert.match(launch, /setMyContentEnabledFlag\(enabled, userId\)/);
assert.equal((launch.match(/await myContentEnabled\(\)/g) ?? []).length, 2);
// The old partial diff (domains/events/author/quota only) is gone.
assert.doesNotMatch(section, /pendingUpdate\.manifest\.networkDomains\.join/);
const en = read("src/lib/osler/i18n/en.ts");
const ar = read("src/lib/osler/i18n/ar.ts");
for (const key of ["plugins.diffTitle", "plugins.diffAdded", "plugins.diffRemoved",
  "plugins.diffChanged", "plugins.diffUnchanged", "plugins.diffName",
  "plugins.diffDescription", "plugins.diffAuthor", "plugins.diffSurfaces",
  "plugins.diffVersion", "plugins.diffApiVersion", "plugins.diffDefaultInstalled",
  "plugins.diffYes", "plugins.diffNo",
  "plugins.reason.description", "plugins.reason.default_installed",
  "plugins.reason.api_version"]) {
  assert.match(en, new RegExp(`"${key.replaceAll(".", "\\.")}":`), `en missing ${key}`);
  assert.match(ar, new RegExp(`"${key.replaceAll(".", "\\.")}":`), `ar missing ${key}`);
}

console.log("test-plugins-sec-r2: ok");
