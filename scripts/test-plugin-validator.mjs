#!/usr/bin/env node
/**
 * Plugin manifest validator contract: example validates, bad input refuses.
 *
 * CLAIM: runs: scripts/validate-plugin-manifest.mjs on the example source,
 * a bad manifest, --help and no arguments.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "runs: scripts/validate-plugin-manifest.mjs on the example source, a bad manifest, --help and no arguments";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "scripts", "validate-plugin-manifest.mjs");
const run = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8" });

let r = run(["--help"]);
assert.equal(r.status, 0);
assert.match(r.stdout, /Usage:/);

r = run([
  "plugins/sample/manifest.json",
  "--index", "plugins/sample/index.json",
  "--json",
]);
assert.equal(r.status, 0, r.stdout + r.stderr);
assert.equal(JSON.parse(r.stdout).ok, true);

const dir = mkdtempSync(join(tmpdir(), "osler-plugin-validator-"));
const bad = join(dir, "manifest.json");
writeFileSync(bad, JSON.stringify({ id: "Bad Id", version: "1", apiVersion: 2 }));
r = run([bad]);
assert.equal(r.status, 1);
assert.match(r.stdout, /FAIL/);

r = run([]);
assert.equal(r.status, 2);

// ── Parity with the Worker validator (plugin-platform.ts) ──────────────────
const { validateManifest, validateIndex, PERMISSIONS, SLOTS, EVENTS } =
  await import("./validate-plugin-manifest.mjs");
const example = JSON.parse(readFileSync(join(ROOT, "plugins/sample/manifest.json"), "utf8"));
assert.deepEqual(validateManifest(example), []);
const clone = () => structuredClone(example);
const refuses = (mutate, pattern) => {
  const m = clone(); mutate(m);
  assert.match(validateManifest(m).join("; "), pattern);
};
{ const m = clone(); m.version = "1.0.0+build"; m.networkDomains = ["EXAMPLE.com"];
  assert.deepEqual(validateManifest(m), []); } // worker parity: +build semver, domain case-normalized
refuses((m) => { m.contributes.actions.push(structuredClone(m.contributes.actions[0])); }, /must not repeat an id/);
refuses((m) => { m.contributes.pages.push(structuredClone(m.contributes.pages[0])); }, /must not repeat an id/);
refuses((m) => { m.contributes.settings.push(structuredClone(m.contributes.settings[0])); }, /must not repeat a key/);
refuses((m) => { m.contributes.settings = [{ key: "k", type: "secret", label: { en: "K", ar: "ك" }, default: "x" }]; }, /secret field/);
refuses((m) => { m.contributes.exporters = ["csv"]; }, /unknown exporter/);
refuses((m) => { m.contributes.actions[0].target = "anki.exported"; }, /does not declare/);
refuses((m) => { m.contributes.pages[0].blocks.push({ type: "link", href: "https://evil.example.net/x" }); }, /not a declared network domain/);
refuses((m) => { m.homepage = "http://example.com"; }, /https URL/);
refuses((m) => { m.storageQuotaBytes = 2 * 1024 * 1024; }, /storageQuotaBytes/);
refuses((m) => { m.contributes.settings = [{ key: "k", type: "select", label: { en: "K", ar: "ك" }, options: [] }]; }, /select options/);
// Host widgets are official-only: a community manifest cannot claim one.
refuses((m) => { m.contributes.actions.push({ id: "com.example.study-timer.widget", slot: "floating.widgets", label: { en: "Timer", ar: "مؤقت" }, kind: "widget", target: "pomodoro" }); }, /reserved for official/);
refuses((m) => { m.contributes.actions.push({ id: "com.example.study-timer.widget", slot: "settings.sections", label: { en: "Timer", ar: "مؤقت" }, kind: "widget", target: "pomodoro" }); }, /floating\.widgets or command\.palette slot/);
// Drawing host widget: same first-party-only rule, its own slot.
refuses((m) => { m.contributes.actions.push({ id: "com.example.sketch.widget", slot: "notes.actions", label: { en: "Sketch", ar: "رسم" }, kind: "widget", target: "excalidraw" }); }, /reserved for official/);
refuses((m) => { m.id = "osler.excalidraw"; m.contributes.actions.push({ id: "osler.excalidraw.notes", slot: "floating.widgets", label: { en: "Sketch", ar: "رسم" }, kind: "widget", target: "excalidraw" }); }, /notes\.actions slot/);
refuses((m) => { m.id = "osler.excalidraw"; m.contributes.actions.push({ id: "osler.excalidraw.notes", slot: "notes.actions", label: { en: "Sketch", ar: "رسم" }, kind: "widget", target: "whiteboard" }); }, /host widget/);
{ const m = clone(); m.id = "osler.excalidraw";
  m.contributes.actions = [{ id: "osler.excalidraw.notes", slot: "notes.actions", label: { en: "Sketch", ar: "رسم" }, kind: "widget", target: "excalidraw" }];
  m.contributes.searchItems = []; m.contributes.dashboardCards = [];
  assert.deepEqual(validateManifest(m), []); }
// Contextual action surfaces: each slot needs its own permission,
// capped at 3, progress only from question.actions.
for (const permission of ["ui.questionActions", "ui.flashcardActions", "ui.lessonToolbar", "ui.commandPalette", "ui.notesActions", "ui.videoToolbar", "ui.planActions"]) {
  refuses((m) => { m.permissions = m.permissions.filter((p) => p !== permission); },
    new RegExp(permission.replace(".", "\\.")));
}
refuses((m) => {
  for (let i = 0; i < 3; i += 1) m.contributes.actions.push({
    id: `com.example.study-timer.extra-${i}`, slot: "command.palette",
    label: { en: "Extra", ar: "زيادة" }, kind: "page", target: "com.example.study-timer.page",
  });
}, /at most 3 actions in command\.palette/);
refuses((m) => {
  for (let i = 0; i < 3; i += 1) m.contributes.actions.push({
    id: `com.example.study-timer.video-extra-${i}`, slot: "video.toolbar",
    label: { en: "Extra", ar: "زيادة" }, kind: "page", target: "com.example.study-timer.page",
  });
}, /at most 3 actions in video\.toolbar/);
refuses((m) => { m.contributes.actions.push({
  id: "com.example.study-timer.video-flag", slot: "video.toolbar",
  label: { en: "Flag", ar: "علّم" }, kind: "progress", target: "flag",
}); }, /progress actions run only from question\.actions/);
refuses((m) => {
  for (let i = 0; i < 3; i += 1) m.contributes.actions.push({
    id: `com.example.study-timer.plan-extra-${i}`, slot: "plan.actions",
    label: { en: "Extra", ar: "زيادة" }, kind: "page", target: "com.example.study-timer.page",
  });
}, /at most 3 actions in plan\.actions/);
refuses((m) => { m.contributes.actions.push({
  id: "com.example.study-timer.plan-flag", slot: "plan.actions",
  label: { en: "Flag", ar: "علّم" }, kind: "progress", target: "flag",
}); }, /progress actions run only from question\.actions/);
refuses((m) => { m.contributes.actions.push({
  id: "com.example.study-timer.card-flag", slot: "flashcard.actions",
  label: { en: "Flag", ar: "علّم" }, kind: "progress", target: "flag",
}); }, /progress actions run only from question\.actions/);
// Number settings may declare a range; the range itself must be sane.
{ const m = clone(); m.contributes.settings = [{ key: "mins", type: "number", label: { en: "Minutes", ar: "دقائق" }, default: 25, min: 1, max: 180, step: 1 }];
  assert.deepEqual(validateManifest(m), []); }
refuses((m) => { m.contributes.settings = [{ key: "mins", type: "number", label: { en: "M", ar: "د" }, min: 10, max: 5 }]; }, /min must not exceed max/);
refuses((m) => { m.contributes.settings = [{ key: "mins", type: "number", label: { en: "M", ar: "د" }, default: 999, max: 180 }]; }, /default must be within/);
refuses((m) => { m.contributes.settings = [{ key: "name", type: "text", label: { en: "N", ar: "ن" }, min: 1 }]; }, /only number settings/);
refuses((m) => { m.contributes.settings = [{ key: "mins", type: "number", label: { en: "M", ar: "د" }, step: 0 }]; }, /step must be positive/);
refuses((m) => { m.contributes.settings = [{ key: "mins", type: "number", label: { en: "M", ar: "د" }, default: 27, min: 5, step: 5 }]; }, /align to step/);
assert.deepEqual(validateIndex({ version: 1, plugins: [{ id: "com.example.x", version: "1.0.0", manifestUrl: "https://raw.githubusercontent.com/a/b/main/m.json", sha256: "A".repeat(64) }] }), []); // worker lowercases sha256
assert.match(validateIndex({ version: 1, plugins: [{ id: "com.example.x", version: "1.0.0", manifestUrl: "https://example.com/m.json", sha256: "a".repeat(64) }] }).join(";"), /GitHub raw/);

// ── Schema / docs / example drift guards ───────────────────────────────────
const schema = JSON.parse(readFileSync(join(ROOT, "plugins/_schema/manifest.schema.json"), "utf8"));
assert.deepEqual(schema.properties.permissions.items.enum, PERMISSIONS);
assert.deepEqual(schema.properties.contributes.properties.actions.items.properties.slot.enum, SLOTS);
assert.deepEqual(schema.properties.contributes.properties.webhookEvents.items.enum, EVENTS);
const indexSchema = JSON.parse(readFileSync(join(ROOT, "plugins/_schema/index.schema.json"), "utf8"));
assert.equal(indexSchema.properties.version.const, 1);
const workerPlatform = readFileSync(join(ROOT, "cloudflare/worker/src/plugin-platform.ts"), "utf8");
for (const value of [...PERMISSIONS, ...SLOTS, ...EVENTS]) assert.ok(workerPlatform.includes(`"${value}"`), value);
const docs = readFileSync(join(ROOT, "docs/plugins.md"), "utf8");
for (const needle of ["declared-only", "carryover_confirmation_required", "reject-update", "x-osler-signature", "plugin:pack", "manifest.schema.json", "content.published", "Session-only"]) {
  assert.ok(docs.includes(needle), `docs/plugins.md missing ${needle}`);
}
for (const value of PERMISSIONS) assert.ok(docs.includes(value), `docs missing permission ${value}`);
assert.ok(readFileSync(join(ROOT, "docs/README.md"), "utf8").includes("plugins.md"));
assert.ok(readFileSync(join(ROOT, "docs/api-reference.md"), "utf8").includes("/v1/plugins/:id/content"));
assert.ok(readFileSync(join(ROOT, "skills/osler-plugin-authoring/SKILL.md"), "utf8").includes("docs/plugins.md"));

// ── plugin-pack init/pack round trip ───────────────────────────────────────
const PACK = join(ROOT, "scripts/plugin-pack.mjs");
const runPack = (args) => spawnSync(process.execPath, [PACK, ...args], { cwd: ROOT, encoding: "utf8" });
const scaffold = join(dir, "scaffold");
r = runPack(["init", scaffold, "--id", "com.example.scaffold", "--name", "Scaffold"]);
assert.equal(r.status, 0, r.stdout + r.stderr);
r = run([join(scaffold, "manifest.json"), "--index", join(scaffold, "index.json")]);
assert.equal(r.status, 0, r.stdout + r.stderr);
r = runPack(["init", scaffold]);
assert.equal(r.status, 1); // refuses overwrite
r = runPack(["pack", join(scaffold, "manifest.json"), "--index", join(scaffold, "index.json"),
  "--manifest-url", "https://raw.githubusercontent.com/you/repo/main/manifest.json"]);
assert.equal(r.status, 0, r.stdout + r.stderr);
r = runPack(["pack", join(scaffold, "manifest.json"), "--print-sha"]);
assert.match(r.stdout.trim(), /^[0-9a-f]{64}$/);


// ── Surfaces: search/context/dashboard/navigation/progress/quiz theme ──────
refuses((m) => { m.permissions = m.permissions.filter((x) => x !== "ui.search"); }, /ui\.search/);
refuses((m) => { m.contributes.searchItems[0].actionId = "com.example.study-timer.nope"; }, /search item/);
refuses((m) => { m.contributes.searchItems = Array.from({ length: 11 }, (_, i) => ({ ...structuredClone(m.contributes.searchItems[0]), id: `com.example.study-timer.s${i}` })); }, /searchItems/);
refuses((m) => { m.permissions = m.permissions.filter((x) => x !== "ui.contextMenu"); }, /ui\.contextMenu/);
refuses((m) => { m.contributes.actions.push({ id: "com.example.study-timer.extra1", slot: "context.menu", label: { en: "X", ar: "س" }, kind: "progress", target: "dismiss" }, { id: "com.example.study-timer.extra2", slot: "context.menu", label: { en: "Y", ar: "ص" }, kind: "progress", target: "review" }); }, /context menu/);
refuses((m) => { m.contributes.actions.find((a) => a.kind === "progress").target = "correct"; }, /kind progress/);
refuses((m) => { m.permissions = m.permissions.filter((x) => x !== "progress.write"); }, /progress\.write/);
refuses((m) => { m.contributes.dashboardCards.push(structuredClone(m.contributes.dashboardCards[0])); }, /dashboardCards|repeat/);
refuses((m) => { m.permissions = m.permissions.filter((x) => x !== "progress.read"); }, /progress\.read/);
refuses((m) => { m.permissions = m.permissions.filter((x) => x !== "ui.navigation"); }, /ui\.navigation/);
refuses((m) => { m.contributes.pages.push({ id: "com.example.study-timer.page2", path: "two", navigation: true, label: { en: "Two", ar: "اتنين" }, blocks: [] }); }, /navigation/);
refuses((m) => { m.contributes.quizThemes[0].tokens.text = { l: 0.9, c: 0, h: 0 }; }, /contrast/);
// Exact white theme, white accent on dark, near-identical correct/incorrect.
refuses((m) => { m.contributes.quizThemes[0].tokens = {
  background: { l: 1, c: 0, h: 0 }, surface: { l: 1, c: 0, h: 0 },
  text: { l: 0, c: 0, h: 0 }, accent: { l: 1, c: 0, h: 0 },
  correct: { l: 1, c: 0, h: 0 }, incorrect: { l: 1, c: 0, h: 0 },
}; }, /contrast/);
refuses((m) => { m.contributes.quizThemes[0].tokens = {
  background: { l: 0.14, c: 0, h: 0 }, text: { l: 0.97, c: 0, h: 0 },
  accent: { l: 1, c: 0, h: 0 },
}; }, /primary-foreground/);
refuses((m) => {
  m.contributes.quizThemes[0].tokens.correct = { l: 0.45, c: 0.15, h: 150 };
  m.contributes.quizThemes[0].tokens.incorrect = { l: 0.45, c: 0.15, h: 110 };
}, /distinguishable/);
// The Notion wildcard is reserved for the official plugin.
refuses((m) => { m.networkDomains = [...m.networkDomains, "*.notion.site"]; }, /invalid network domain/);
{ const m = clone(); m.id = "osler.notion-library"; m.trust = "first-party";
  m.networkDomains = [...m.networkDomains, "*.notion.site"];
  if (!m.permissions.includes("network.declared")) m.permissions.push("network.declared");
  assert.deepEqual(validateManifest(m).filter((e) => /network domain/.test(e)), []); }
refuses((m) => { m.contributes.quizThemes[0].tokens.background = "red"; }, /oklch|token/);
refuses((m) => { m.contributes.quizThemes[0].layout.density = "huge"; }, /density/);
refuses((m) => { m.permissions = m.permissions.filter((x) => x !== "ui.quizTheme"); }, /ui\.quizTheme/);
refuses((m) => { m.contributes.settings.push({ key: "pw", type: "text", label: { en: "Osler password", ar: "كلمة مرور" } }); }, /credential/);
refuses((m) => { m.contributes.settings.push({ key: "otp", type: "text", label: { en: "Verification code", ar: "رمز التحقق" } }); }, /credential/);
assert.ok(schema.properties.contributes.properties.searchItems);
assert.ok(schema.properties.contributes.properties.dashboardCards);
assert.ok(schema.properties.contributes.properties.quizThemes);
assert.ok(readFileSync(join(ROOT, "docs/plugin-authoring.md"), "utf8").includes("plugin:pack"));
assert.ok(readFileSync(join(ROOT, "README.md"), "utf8").includes("docs/plugin-authoring.md"));
assert.ok(readFileSync(join(ROOT, "docs/README.md"), "utf8").includes("plugin-authoring.md"));

// pack --zip produces an allowlist-only archive; init --surface scaffolds.
const zipPath = join(dir, "scaffold.zip");
r = runPack(["pack", join(scaffold, "manifest.json"), "--zip", zipPath, "--readme", join(scaffold, "README.md")]);
assert.equal(r.status, 0, r.stdout + r.stderr);
const zipBytes = readFileSync(zipPath);
assert.equal(zipBytes.readUInt32LE(0), 0x04034b50);
assert.ok(zipBytes.includes(Buffer.from("manifest.json")));
assert.ok(!zipBytes.includes(Buffer.from("receiver.mjs")));
const themeScaffold = join(dir, "theme-scaffold");
r = runPack(["init", themeScaffold, "--surface", "quiz-theme"]);
assert.equal(r.status, 0, r.stdout + r.stderr);
r = run([join(themeScaffold, "manifest.json")]);
assert.equal(r.status, 0, r.stdout + r.stderr);
r = runPack(["init", join(dir, "bad-surface"), "--surface", "nope"]);
assert.equal(r.status, 2);

console.log("OK  - plugin manifest validator: example valid, bad manifest refused, usage exit 2");
