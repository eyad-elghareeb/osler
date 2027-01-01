#!/usr/bin/env node
/**
 * Guard for the official Upsilon graphing-calculator plugin.
 *
 * CLAIM: source: manifest is off-by-default with no network domains and
 * the calculator's surfaces; no epsilon.js or upstream body artwork is
 * bundled anywhere in the repo plugin folder (Osler draws its own
 * shell/body in CSS and the student supplies only epsilon.js); the surface
 * runs the student-supplied package only in an opaque-origin
 * sandboxed frame (allow-scripts, never allow-same-origin) whose CSP
 * allows no connections; package validation refuses extra/missing/
 * oversized entries; uninstall and local reset delete the stored
 * package; EN+AR strings ship together.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "source: the upsilon plugin manifest, surface and package-validation source text";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

const manifest = JSON.parse(read("plugins/upsilon/manifest.json"));
assert.equal(manifest.id, "osler.upsilon");
assert.equal(manifest.trust, "first-party");
assert.ok(!manifest.defaultInstalled, "upsilon is off by default");
assert.deepEqual(manifest.networkDomains, []);
for (const permission of ["ui.action", "ui.page", "ui.navigation", "ui.search", "ui.contextMenu", "plugin.settings"]) {
  assert.ok(manifest.permissions.includes(permission), `missing ${permission}`);
}
const slots = manifest.contributes.actions.map((a) => `${a.slot}:${a.kind}:${a.target}`);
assert.ok(slots.includes("floating.widgets:widget:upsilon"));
assert.ok(slots.includes("context.menu:widget:upsilon"));
assert.ok(slots.includes("settings.sections:widget:upsilon"));
assert.equal(manifest.contributes.pages[0].navigation, true);
assert.ok(manifest.contributes.searchItems.length >= 1);
assert.ok(manifest.name.en && manifest.name.ar && manifest.description.en && manifest.description.ar);

// Nothing of the NC-SA simulator is bundled: no package, no compiled
// JS, no body artwork in the plugin folder (src/ is Osler's own code).
const walk = (dir) => readdirSync(join(ROOT, dir), { withFileTypes: true })
  .flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
for (const file of walk("plugins/upsilon")) {
  assert.ok(!/\.(zip|jpg|jpeg|png|bin|wasm)$/i.test(file), `${file} must not bundle simulator assets`);
  assert.ok(!file.endsWith("epsilon.js"), "epsilon.js must never be bundled");
}
assert.ok(existsSync(join(ROOT, "plugins/upsilon/PACKAGE.md")), "PACKAGE.md documents provenance/licence");
const pkgDoc = read("plugins/upsilon/PACKAGE.md");
assert.ok(pkgDoc.includes("CC BY-NC-SA 4.0"), "PACKAGE.md names the licence version");
assert.ok(pkgDoc.includes("https://github.com/UpsilonNumworks/Upsilon"), "PACKAGE.md links the official repo");
assert.ok(pkgDoc.includes("make PLATFORM=simulator TARGET=web"), "PACKAGE.md documents the upstream build");
const upsilonSettings = read("plugins/upsilon/src/settings.tsx");
assert.ok(upsilonSettings.includes("https://github.com/UpsilonNumworks/Upsilon"), "settings link the official repo");
assert.ok(upsilonSettings.includes("https://creativecommons.org/licenses/by-nc-sa/4.0/"), "settings link the licence");
assert.ok(pkgDoc.includes("never uploaded"), "PACKAGE.md states the storage promise");

// Sandbox: opaque origin, no network, exact-frame postMessage only.
const surface = read("plugins/upsilon/src/surface.tsx");
assert.ok(surface.includes('sandbox="allow-scripts"'), "frame is sandboxed");
assert.ok(surface.includes("srcDoc={documentHtml}") && !surface.includes("createObjectURL"),
  "srcDoc frame, not blob: (Safari/iPad never runs a sandboxed blob frame)");
assert.ok(!surface.includes("allow-same-origin"), "frame origin stays opaque");
assert.ok(surface.includes("event.source !== frameRef.current.contentWindow"),
  "postMessage accepted only from the simulator frame");
const core = read("plugins/upsilon/src/upsilon.ts");
assert.ok(core.includes("connect-src data:"), "simulator CSP allows only its embedded wasm data: URL");
assert.ok(!core.includes("connect-src 'self'") && !core.includes("https:"), "simulator CSP allows no network");
assert.ok(core.includes("default-src 'none'"), "simulator CSP defaults to none");
assert.ok(!core.includes("allow-same-origin"));

// Validation shape: bare epsilon.js is the normal route; a legacy
// simulator.zip is accepted but only its epsilon.js is kept, and the
// body is Osler's own CSS shell — no student/upstream artwork is used.
for (const marker of ["epsilon.js", "inspectEpsilonJs", "inspectSimulatorFile",
  "SIMULATOR_ZIP_MAX_BYTES", "parseZipCentralDirectory",
  "inflateZipEntryCapped", "_IonSimulatorKeyboardKeyDown", "LEGENDS"]) {
  assert.ok(core.includes(marker), `upsilon.ts checks ${marker}`);
}
assert.ok(!core.includes("pkg.background"), "shell never uses a supplied background image");
assert.ok(!core.includes("data:image/jpeg"), "shell draws its body, no bundled/supplied artwork");
assert.ok(core.includes("UPSILON_LEGEND_FONT_CSS"), "shell embeds its legend font (no system-font fallback)");
assert.ok(existsSync(join(ROOT, "plugins/upsilon/NUNITO-OFL.txt")), "Nunito OFL licence ships with the plugin");
assert.ok(read("plugins/upsilon/src/font.ts").includes("Open Font License"), "font.ts names its licence");
assert.ok(!core.includes("brand"), "shell carries no brand label");
assert.ok(core.includes('data-icon="paste-clipboard"'), "paste key is a clipboard glyph, not a handled toolbox outline");
assert.ok(upsilonSettings.includes('accept=".js,.zip'), "settings accept a bare epsilon.js");

// Host wiring: worker catalog + slots, offline validator, page,
// widget mount, settings section, uninstall + wipe deletion.
assert.ok(read("cloudflare/worker/src/plugin-platform.ts").includes("upsilonManifest"));
assert.ok(read("cloudflare/worker/src/plugin-platform.ts").includes('upsilon: ["floating.widgets", "context.menu", "settings.sections"]'));
assert.ok(read("scripts/validate-plugin-manifest.mjs").includes('upsilon: ["floating.widgets", "context.menu", "settings.sections"]'));
assert.ok(read("plugins/_host/plugin-page.tsx").includes("osler.upsilon.page"));
assert.ok(read("src/components/osler/app-shell.tsx").includes("<UpsilonWidget />"));
const settings = read("src/components/osler/settings/plugins-section.tsx");
assert.ok(settings.includes("UpsilonSettingsSection"));
// Uninstall purges through the host registry (sec-r2), not a
// hand-rolled clear in the settings section: the registry entry must
// name the stored-simulator database and both local keys, and the
// settings uninstall path must call it. test-plugins-sec-r2 executes
// the purge itself.
assert.ok(settings.includes("purgePluginLocalData(install.pluginId"));
const purgeRegistry = read("plugins/_host/local-purge.ts");
for (const marker of ['"osler.upsilon"', '"osler-upsilon-simulator"',
  '"osler-upsilon-geometry-v1"', '"osler-upsilon-install-v1"']) {
  assert.ok(purgeRegistry.includes(marker), `purge registry names ${marker}`);
}
// The full local wipe deletes the simulator DB too (checked deleteDb loop).
assert.ok(read("src/lib/osler/storage.ts").includes('"osler-upsilon-simulator"'));

// i18n parity for the new prefix.
const count = (path) => (read(path).match(/"graphCalc\./g) ?? []).length;
assert.ok(count("src/lib/osler/i18n/en.ts") > 0);
assert.equal(count("src/lib/osler/i18n/en.ts"), count("src/lib/osler/i18n/ar.ts"),
  "graphCalc keys ship EN+AR together");

console.log("upsilon guard ok: off-by-default, Osler shell + student epsilon.js only, sandboxed, nothing bundled");
