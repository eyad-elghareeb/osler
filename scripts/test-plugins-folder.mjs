#!/usr/bin/env node
/**
 * Guard for the top-level plugins/ layout: one folder per plugin, the
 * folder root is the installable package, and official plugins use the
 * exact same manifest/surfaces/permissions system as community ones.
 *
 * CLAIM: runs: every plugins/<name>/manifest.json validates through the
 * Worker's validatePluginManifest and the offline validator, ids are
 * unique, official manifests deep-equal the Worker's OFFICIAL_PLUGINS,
 * webhooks lists every PLUGIN_EVENTS entry, and packing each folder
 * with plugin:pack yields a ZIP whose entries are only the
 * drag-and-drop allowlist (manifest.json/README/LICENSE) with the
 * folder's exact manifest bytes; reads: no plugin code or old-path
 * imports remain under src/, and every official plugin id is listed
 * in the EN README, the AR README and plugins/README.md catalogues.
 */
const CLAIM = "runs: every plugins/<name>/manifest.json validates through the Worker's validatePluginManifest and the offline validator, ids are unique, official manifests deep-equal OFFICIAL_PLUGINS, webhooks lists every PLUGIN_EVENTS entry, and packing each folder yields an allowlist-only ZIP with the exact manifest bytes; reads: no plugin code or old-path imports remain under src/, and every official plugin id is listed in the EN README, the AR README and plugins/README.md catalogues";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";
import { validateManifest } from "./validate-plugin-manifest.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

// Bundle the Worker's plugin platform (it imports the official
// manifests from plugins/*/manifest.json) and use its real validator.
mkdirSync(join(ROOT, "out"), { recursive: true });
runNpx([
  "esbuild", "cloudflare/worker/src/plugin-platform.ts", "--bundle",
  "--platform=node", "--format=cjs", "--outfile=out/.plugin-platform.cjs",
  "--log-level=error",
]);
const platform = createRequire(import.meta.url)("../out/.plugin-platform.cjs");

const folders = readdirSync(join(ROOT, "plugins"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
  .map((entry) => entry.name)
  .sort();
assert.ok(folders.length >= 6, "expected the official plugins + sample under plugins/");

const ALLOWED = new Set([
  "manifest.json", "readme", "readme.md", "readme.txt",
  "license", "license.md", "license.txt", "licence", "licence.md", "licence.txt",
]);
const ids = new Map();
const manifests = new Map();
for (const folder of folders) {
  assert.ok(existsSync(join(ROOT, "plugins", folder, "README.md")), `plugins/${folder}/README.md is required`);
  const manifestPath = join(ROOT, "plugins", folder, "manifest.json");
  assert.ok(existsSync(manifestPath), `plugins/${folder}/manifest.json is required (folder root = package root)`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifests.set(folder, manifest);
  assert.ok(!ids.has(manifest.id), `duplicate plugin id ${manifest.id} (${ids.get(manifest.id)} and ${folder})`);
  ids.set(manifest.id, folder);
  // Same validator, same surface->permission rules, official or not.
  const verdict = platform.validatePluginManifest(manifest);
  assert.ok(verdict.ok, `plugins/${folder}/manifest.json fails Worker validation: ${(verdict.errors ?? []).join("; ")}`);
  assert.deepEqual(validateManifest(manifest), [], `plugins/${folder}/manifest.json fails offline validation`);
  // Packing the folder yields a valid drag-and-drop ZIP: allowlist
  // entries only, manifest bytes identical to the folder's.
  const zipPath = join(ROOT, "out", `.plugins-folder-${folder}.zip`);
  execFileSync("node", ["scripts/plugin-pack.mjs", "pack", `plugins/${folder}`, "--zip", zipPath], { cwd: ROOT, stdio: "pipe" });
  const zip = readFileSync(zipPath);
  const names = [];
  let manifestBytes = null;
  for (let offset = 0; offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50;) {
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const size = zip.readUInt32LE(offset + 18);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    names.push(name);
    if (name === "manifest.json") manifestBytes = zip.subarray(offset + 30 + nameLen + extraLen, offset + 30 + nameLen + extraLen + size);
    offset += 30 + nameLen + extraLen + size;
  }
  assert.ok(names.includes("manifest.json"), `plugins/${folder} ZIP has no manifest.json`);
  for (const name of names) {
    assert.ok(ALLOWED.has(name.split("/").pop().toLowerCase()), `plugins/${folder} ZIP entry ${name} is outside the drag-and-drop allowlist`);
  }
  assert.ok(manifestBytes && manifestBytes.equals(readFileSync(manifestPath)), `plugins/${folder} ZIP manifest bytes differ from the folder manifest`);
}

// Official manifests on disk are exactly what the Worker serves.
const officialIds = platform.OFFICIAL_PLUGINS.map((manifest) => manifest.id);
assert.equal(new Set(officialIds).size, officialIds.length, "OFFICIAL_PLUGINS ids are unique");
for (const official of platform.OFFICIAL_PLUGINS) {
  const folder = ids.get(official.id);
  assert.ok(folder, `official plugin ${official.id} has no plugins/<name>/ folder`);
  assert.deepEqual(manifests.get(folder), official, `plugins/${folder}/manifest.json drifted from OFFICIAL_PLUGINS`);
  assert.equal(official.trust, "first-party", `${official.id} must declare first-party trust in its manifest`);
}
const webhooks = manifests.get(ids.get("osler.webhooks"));
assert.deepEqual(webhooks.contributes.webhookEvents,
  platform.PLUGIN_EVENTS.filter((e) => !platform.DECLARED_ONLY_EVENTS.includes(e)),
  "plugins/webhooks/manifest.json webhookEvents must list every live PLUGIN_EVENTS entry (declared-only events are refused)");

// The sample's source index pins its manifest bytes.
const sampleManifest = readFileSync(join(ROOT, "plugins/sample/manifest.json"));
const sampleIndex = JSON.parse(read("plugins/sample/index.json"));
assert.equal(sampleIndex.plugins[0].sha256, createHash("sha256").update(sampleManifest).digest("hex"),
  "plugins/sample/index.json sha256 must match its manifest.json bytes");

// No plugin code left nested in the site, no old-path imports anywhere.
for (const dir of ["src/components/osler/plugins", "src/lib/osler/plugins"]) {
  assert.ok(!existsSync(join(ROOT, dir)), `${dir} must not exist; plugins live in top-level plugins/`);
}
const walk = (dir) => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? walk(path) : [path];
});
for (const file of [...walk("src"), ...walk("plugins")]) {
  if (!/\.(ts|tsx)$/.test(file) || !statSync(join(ROOT, file)).isFile()) continue;
  const source = read(file);
  assert.ok(!source.includes("@/lib/osler/plugins") && !source.includes("@/components/osler/plugins"),
    `${file} still imports from an old plugin path`);
}
// The public catalogues list every official plugin, EN and AR alike:
// a plugin added to OFFICIAL_PLUGINS without its catalogue rows is
// doc drift a student reads as "this plugin does not exist" (the AR
// README missed the newest plugin this way).
for (const catalogue of ["README.md", "docs/README-ar.md", "plugins/README.md"]) {
  const text = read(catalogue);
  for (const id of officialIds) {
    assert.ok(text.includes(id), `${catalogue} does not list official plugin ${id}`);
  }
}
console.log(`plugins-folder guard ok: ${folders.join(", ")} (${officialIds.length} official, all pack to allowlist ZIPs, all listed EN+AR)`);
