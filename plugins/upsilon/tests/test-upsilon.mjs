#!/usr/bin/env node
/**
 * Guard for the graphing-calculator plugin (official NumWorks embed).
 *
 * CLAIM: source: manifest is off-by-default, declares exactly
 * www.numworks.com and online-only; the surface frames only the
 * official embed URL in a sandboxed cross-origin iframe and never
 * loads NumWorks' embed.js into the Osler page; CSP frame-src names
 * the host while script-src/connect-src stay closed to it; no
 * simulator package/artwork is bundled and no epsilon.js upload
 * remains; legacy stored-package deletion on uninstall/reset stays;
 * EN+AR strings ship together.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "source: the graphing plugin manifest, embed surface and CSP source text";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

const manifest = JSON.parse(read("plugins/upsilon/manifest.json"));
assert.equal(manifest.id, "osler.upsilon", "id kept so installs survive");
assert.equal(manifest.trust, "first-party");
assert.ok(!manifest.defaultInstalled, "off by default");
assert.deepEqual(manifest.networkDomains, ["www.numworks.com"]);
assert.equal(manifest.offline.mode, "online-only", "embed needs the internet");
assert.deepEqual(manifest.contributes.settings, [], "no file/language settings left");
for (const permission of ["ui.action", "ui.page", "ui.navigation", "ui.search", "ui.contextMenu", "plugin.settings", "network.declared"]) {
  assert.ok(manifest.permissions.includes(permission), `missing ${permission}`);
}
const slots = manifest.contributes.actions.map((a) => `${a.slot}:${a.kind}:${a.target}`);
assert.ok(slots.includes("floating.widgets:widget:upsilon"));
assert.ok(slots.includes("context.menu:widget:upsilon"));
assert.ok(slots.includes("settings.sections:widget:upsilon"));
assert.ok(manifest.name.en.includes("NumWorks") && manifest.name.ar.includes("NumWorks"));

// Nothing bundled, no upload route left.
const walk = (dir) => readdirSync(join(ROOT, dir), { withFileTypes: true })
  .flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
for (const file of walk("plugins/upsilon")) {
  assert.ok(!/\.(zip|jpg|jpeg|png|bin|wasm)$/i.test(file), `${file} must not bundle simulator assets`);
  assert.ok(!file.endsWith("epsilon.js"), "epsilon.js must never be bundled");
}
const core = read("plugins/upsilon/src/upsilon.ts");
assert.ok(core.includes('NUMWORKS_EMBED_URL = "https://www.numworks.com/simulator/embed/"'));
assert.ok(core.includes("720 / 368"), "official 368x720 aspect");
assert.ok(!core.includes("inspectSimulatorFile") && !core.includes("buildSimulatorDocument"),
  "student-package machinery is gone");
const surface = read("plugins/upsilon/src/surface.tsx");
assert.ok(surface.includes("src={NUMWORKS_EMBED_URL}"));
assert.ok(surface.includes('sandbox="allow-scripts allow-same-origin allow-popups allow-forms"'),
  "sandboxed cross-origin frame");
assert.ok(!surface.includes("embed.js\"") && !surface.includes("<script"),
  "companion embed.js never loads in the Osler page");
assert.ok(surface.includes('referrerPolicy="strict-origin-when-cross-origin"'));
// The embed is a control surface: a drag must never paint it as a
// text selection or pop the iOS callout (Eyad, 2027-01-01).
assert.ok(surface.includes("select-none") && surface.includes("[-webkit-touch-callout:none]"),
  "surface is not text-selectable");
assert.ok(surface.includes("draggable={false}") && surface.includes("[-webkit-user-drag:none]"),
  "frame cannot be drag-selected");
assert.ok(read("plugins/upsilon/src/widget.tsx").includes("select-none"),
  "floating widget is not text-selectable");
// Not available in exams (README: it includes Python): the widget
// refuses to open and force-closes in a restricted attempt, the
// surface never mounts its frame there, and the context menu hides
// every plugin item except the scientific calculator while one runs.
const widget = read("plugins/upsilon/src/widget.tsx");
assert.ok(widget.includes("isRestrictedSession()") && widget.includes("useRestrictedSession()"),
  "widget gates on the restricted-attempt signal");
assert.ok(surface.includes("useRestrictedSession()") && surface.includes("if (restricted) return null"),
  "surface never mounts the frame in a restricted attempt");
const studio = read("src/components/osler/qbank-studio/index.tsx");
assert.ok(studio.includes("setRestrictedSession(restrictedAttempt)"),
  "studio publishes the restricted-attempt signal");
const menu = read("src/components/osler/content-context-menu.tsx");
assert.ok(menu.includes("allowedWhileRestricted") && menu.includes('action.target === "calculator"'),
  "context menu keeps only the scientific calculator while restricted");
assert.ok(menu.includes("isRestrictedSession() && !allowedWhileRestricted(action)"),
  "context menu re-checks restriction at action time");
// Global search is a library surface mounted in the shell, outside
// the runner: opened before the attempt, it must close and never
// render while a restricted attempt runs (popover, sheet and the
// floating search bar alike — three render gates).
const shell = read("src/components/osler/app-shell.tsx");
assert.ok(shell.includes("useRestrictedSession()")
  && (shell.match(/searchOpen && !restricted\b/g) ?? []).length >= 3,
  "global search closes and never renders in a restricted attempt");

const settingsSection = read("plugins/upsilon/src/settings.tsx");
assert.ok(!settingsSection.includes('type="file"'), "no epsilon.js upload in settings");
assert.ok(settingsSection.includes("NUMWORKS_EMBED_DOCS_URL"));

// CSP: frame-src names the host; script/connect stay closed to it.
const csp = read("scripts/build-csp-headers.mjs");
assert.ok(csp.includes('"https://www.numworks.com"'), "frame-src allows the embed host");
const headers = read("public/_headers");
const policy = headers.split("\n").find((l) => l.includes("Content-Security-Policy: default-src")) ?? "";
assert.ok(policy.includes("frame-src") && policy.includes("https://www.numworks.com"));
for (const directive of ["script-src", "connect-src"]) {
  const part = policy.split(";").find((p) => p.trim().startsWith(directive)) ?? "";
  assert.ok(!part.includes("numworks"), `${directive} stays closed to NumWorks`);
}

// Docs state the terms route and the offline trade-off.
const pkgDoc = read("plugins/upsilon/PACKAGE.md");
assert.ok(pkgDoc.includes("https://www.numworks.com/simulator/embed/how-to/"));
assert.ok(pkgDoc.includes("online-only") && pkgDoc.includes("embed.js"));
assert.ok(read("plugins/upsilon/README.md").includes("does not work offline"));

// Host wiring + legacy purge stay.
assert.ok(read("cloudflare/worker/src/plugin-platform.ts").includes("upsilonManifest"));
assert.ok(read("plugins/_host/official-pages.tsx").includes("osler.upsilon.page"));
assert.ok(read("plugins/upsilon/src/page.tsx").includes("UpsilonSurface"), "page shape lives in the plugin folder");
assert.ok(read("src/components/osler/app-shell.tsx").includes("<FloatingPluginWidgets"),
  "shell mounts the gated floating widgets");
assert.ok(read("plugins/_host/lazy-surfaces.tsx").includes("<UpsilonWidget />"),
  "graphing widget is a lazy chunk behind the install gate");
const purgeRegistry = read("plugins/_host/local-purge.ts");
assert.ok(purgeRegistry.includes('"osler.upsilon"'), "purge registry connects osler.upsilon");
const purgeEntry = read("plugins/upsilon/src/purge.ts");
for (const marker of ['"osler-upsilon-simulator"',
  '"osler-upsilon-geometry-v1"', '"osler-upsilon-install-v1"']) {
  assert.ok(purgeEntry.includes(marker), `plugin purge entry names ${marker}`);
}
assert.ok(read("src/lib/osler/storage.ts").includes('"osler-upsilon-simulator"'));
assert.ok(core.includes("clearStoredSimulator"), "legacy DB delete kept");

// i18n parity.
const count = (path) => (read(path).match(/"graphCalc\./g) ?? []).length;
assert.ok(count("src/lib/osler/i18n/en.ts") > 0);
assert.equal(count("src/lib/osler/i18n/en.ts"), count("src/lib/osler/i18n/ar.ts"),
  "graphCalc keys ship EN+AR together");
assert.ok(!existsSync(join(ROOT, "plugins/upsilon/src/font.ts")), "shell font gone with the shell");

// Offline install snapshot must expire even with a future stamp:
// a clock-skewed/corrupted `at` must not make a revoked or
// kill-switched install immortal offline.
assert.ok(read("plugins/upsilon/src/install.ts").includes("age < -60_000"),
  "snapshot rejects future stamps");

console.log("upsilon guard ok: official NumWorks embed, declared domain, online-only, no embed.js in page, nothing bundled");
