#!/usr/bin/env node
/**
 * Round guard for the plugin/Anki surfaces that have no component harness:
 * consent must bind to the manifest the student actually reviewed, webhook
 * secrets/drafts stay on their own plugin card, and AnkiConnect export must
 * fail closed instead of duplicating notes or referencing missing media.
 *
 * CLAIM: source: plugins-section.tsx, anki-export-dialog.tsx,
 * anki-connect.ts, plugins/api.ts and the i18n files contain the consent,
 * webhook-scoping, fail-closed and .apkg-independence facts named below.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLAIM = "source: plugins-section.tsx, anki-export-dialog.tsx, anki-connect.ts, plugins/api.ts and the i18n files contain the consent, webhook-scoping, fail-closed and .apkg-independence facts named below";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

const settings = read("src/components/osler/settings/plugins-section.tsx");
assert.match(settings, /fresh\.manifestHash !== consent\.manifestHash/);
assert.match(settings, /setConsent\(fresh\)/);
assert.match(settings, /installPlugin\(consent\.sourceId, consent, \{[\s\S]*?acceptedPermissions: consent\.manifest\.permissions/);
assert.doesNotMatch(settings, /manifestHash: fresh\.manifestHash, manifest: fresh\.manifest/);
assert.match(settings, /webhookSecrets\[install\.pluginId\]/);
assert.match(settings, /webhookUrls\[install\.pluginId\]/);
assert.doesNotMatch(settings, /const \[webhookSecret, setWebhookSecret\]/);

const en = read("src/lib/osler/i18n/en.ts");
const ar = read("src/lib/osler/i18n/ar.ts");
assert.match(en, /"plugins\.manifestChanged":/);
assert.match(ar, /"plugins\.manifestChanged":/);

const ankiConnect = read("plugins/anki/src/anki-connect.ts");
// The timeout covers reading the body too, not only response headers.
assert.match(ankiConnect, /payload = await response\.json\(\)[\s\S]*?finally \{\s*clearTimeout\(timer\);/);
assert.match(ankiConnect, /if \(!response\.ok \|\| !payload \|\| payload\.error\)/);
// Existing-note lookup is what makes update/skip safe; an error there must
// not be read as "no existing note" and turn into a duplicate.
assert.doesNotMatch(ankiConnect, /catch \{\s*ids = \[\];\s*\}/);
// Media is only remembered after AnkiConnect stored it, so a later note
// sharing the file retries instead of referencing a missing attachment.
assert.match(
  ankiConnect,
  /await ankiInvoke\("storeMediaFile"[\s\S]*?storedMedia\.add\(media\.filename\);/,
);
assert.doesNotMatch(
  ankiConnect,
  /storedMedia\.add\(media\.filename\);\s*const blob = await input\.fetchMedia/,
);
// An identity found under another note type is not an update target, and
// tag/deck failures are reported instead of counted as a clean update.
assert.match(ankiConnect, /target\.modelName !== modelName/);
assert.doesNotMatch(ankiConnect, /addTags[\s\S]*?\.catch\(\(\) => undefined\)/);
assert.doesNotMatch(ankiConnect, /changeDeck[\s\S]*?\.catch\(\(\) => undefined\)/);

const dialog = read("plugins/anki/src/export-dialog.tsx");
// Completion is per reservation: an earlier batch's failure must not mark
// every later, successful batch as failed.
assert.match(dialog, /const batchFailed = outcomes\.filter/);
assert.match(dialog, /completeAnkiExport\(reservation\.reservationId, outcomes, batchFailed === 0\)/);

// .apkg is independent of AnkiConnect: export entries are not gated on a
// connection test or a Settings switch, the dialog installs/enables the
// official plugin inline when needed, the optional desktop probe does not
// hold the loading state, desktop sends preflight before reserving quota,
// and the download anchor is attached so mobile browsers honour it.
const ankiApi = read("plugins/anki/src/api.ts");
const pluginApi = read("plugins/_host/api.ts");
assert.match(pluginApi, /export \* from "@plugins\/anki\/src\/api"/);
assert.match(ankiApi, /export function ankiExportVisible\(\): boolean \{\s*return true;\s*\}/);
assert.doesNotMatch(ankiApi, /link\.enabled && \(link\.desktopVerifiedAt/);
assert.match(dialog, /errorCode === "anki_not_enabled"/);
assert.match(dialog, /previewPlugin\("official", "osler\.anki"\)/);
assert.match(dialog, /installPlugin\("official", entry, \{[\s\S]*?acceptedPermissions: entry\.manifest\.permissions/);
assert.match(dialog, /setLoading\(false\);[\s\S]*?if \(next && readAnkiLink\(\)\.desktopVerifiedAt\)/);
assert.match(dialog, /const tested = await testAnkiConnect\(\)[\s\S]*?for \(const batch of preview\.batches\)/);
assert.match(dialog, /document\.body\.appendChild\(anchor\);\s*anchor\.click\(\);\s*anchor\.remove\(\);/);
assert.match(dialog, /const refsKey = JSON\.stringify\(refs\);/);
assert.match(dialog, /\}, \[refsKey, verifyTracker, resolution, t\]\);/);
assert.doesNotMatch(settings, /anki\.enableLink|anki\.enableMobile/);
const quizView = read("src/components/osler/qbank/quiz-view.tsx");
assert.match(quizView, /title=\{t\("anki\.export"\)\}\s*disabled=\{!submitted\}/);

// Consent completeness, plain permission labels, declared-only marking,
// link/page/destructive action handling, pending diff + reject, carry-over.
assert.match(settings, /plugins\.license/);
assert.match(settings, /plugins\.secretFields/);
assert.match(settings, /plugins\.carryoverWarn/);
assert.match(settings, /DECLARED_ONLY_PERMISSIONS/);
assert.match(settings, /result\?\.kind === "link"/);
assert.match(settings, /result\?\.kind === "page"/);
assert.match(settings, /action\.destructive/);
assert.match(settings, /rejectPluginUpdate/);
assert.match(settings, /pendingUpdate\.reasons/);
for (const key of ["plugins.perm.content.read", "plugins.perm.ai.provider", "plugins.trust.community", "plugins.reason.downgrade", "plugins.rejectUpdate", "plugins.declaredOnly"]) {
  assert.match(en, new RegExp(`"${key.replace(/\./g, "\\.")}":`));
  assert.match(ar, new RegExp(`"${key.replace(/\./g, "\\.")}":`));
}
assert.match(pluginApi, /export function getPluginData/);
assert.match(pluginApi, /export function putPluginData/);
assert.match(pluginApi, /export function deletePluginData/);
assert.match(pluginApi, /export function readPluginContent/);
assert.match(pluginApi, /confirmUpdate: true/);

// Host surfaces re-read installs in-session: every install/enable/
// uninstall/settings mutation broadcasts, and the Pomodoro widget
// listens and removes itself when its install goes away.
assert.match(pluginApi, /PLUGINS_CHANGED_EVENT/);
assert.equal((pluginApi.match(/changed\(cloudApiRequest/g) ?? []).length, 10);
// Local install + surfaces wiring stays present.
assert.match(pluginApi, /previewLocalPlugin/);
assert.match(pluginApi, /installLocalPlugin/);
assert.match(pluginApi, /setPluginSurfaces/);
assert.match(settings, /localPackage|LocalPackage|drop/i);
const pomodoroWidget = read("plugins/pomodoro/src/widget.tsx");
assert.match(pomodoroWidget, /addEventListener\(PLUGINS_CHANGED_EVENT, refresh\)/);
assert.match(pomodoroWidget, /if \(!install\) \{[\s\S]{0,240}setSettings\(null\);/);
assert.match(pomodoroWidget, /useEscapeLayer\(expanded/);

console.log("OK  - plugin consent, webhook scoping and AnkiConnect fail-closed guards");

// Clearing a number setting stages null (reset to default on save);
// the field must show empty, not fall through ?? to the stored value.
assert.match(settings, /field\.key in props\.settingValues/);
assert.doesNotMatch(settings, /props\.settingValues\[field\.key\] \?\? install\.settings/);

// Source switching: act() refreshes after add/remove, and a refresh
// keyed on the render's stale sourceId overwrote the new source's
// catalog with the old one's (or an empty one after removal). The
// refresh reads a ref updated at choose time, and only the latest
// refresh may land. Staged settings (secrets included) clear after a
// successful save instead of lingering in state. A refused Anki
// preview disables the export buttons instead of failing at reserve.
assert.match(settings, /sourceIdRef\.current = next/);
assert.match(settings, /refreshSeqRef/);
assert.match(settings, /delete next\[install\.pluginId\]/);
assert.match(dialog, /!preview\?\.count \|\| !!preview\.refusal/);

// Pomodoro pill: a tap must not move it (position only changes once
// the drag threshold passes), and its resting spot rides the shared
// floating-surface token instead of a hardcoded 5.5rem that can sit
// on a taller pinned bar. Settings reconcile outside a state updater.
assert.match(pomodoroWidget, /if \(!drag\.moved\) return;/);
assert.match(pomodoroWidget, /--osler-float-bottom/);
assert.doesNotMatch(pomodoroWidget, /5\.5rem/);
assert.match(pomodoroWidget, /settingsRef/);

// ── Security hardening round ─────────────────────────────────────────
// Consent integrity: install helpers require explicit accepted
// permissions + confirm flags; no silent auto-accept from the manifest.
assert.match(pluginApi, /acceptedPermissions: options\.acceptedPermissions/);
assert.doesNotMatch(pluginApi, /acceptedPermissions: entry\.manifest\.permissions/);
assert.match(pluginApi, /confirmProgressWrite: options\.confirmProgressWrite === true/);
assert.match(settings, /confirmProgressWrite: progressWriteOk/);
assert.match(settings, /pendingProgressOk/);
assert.match(settings, /DECLARED_ONLY_SLOTS/);
assert.match(settings, /clearPluginDrafts/);
assert.match(dialog, /anki\.disabledByYou/);
assert.match(dialog, /consentOk/);
assert.doesNotMatch(dialog, /installPlugin\("official", entry\);/);

// Context menu: copy protection, attribution, explicit confirm (never
// confirm derived from destructive), round-robin cap.
const ctxMenu = read("src/components/osler/content-context-menu.tsx");
assert.match(ctxMenu, /ui\.contextMenu/);
// Selection-sending items hide under copy protection — including the
// Google Translate widget, which sends the selection to Google.
assert.match(ctxMenu, /protection\.copy && hasSelection && sendsSelection\(action\)/);
assert.match(ctxMenu, /action\.target === "google-translate"/);
assert.match(ctxMenu, /getPaidState\(\)\.protection\.copy && selection/);
assert.doesNotMatch(ctxMenu, /confirm: action\.destructive/);
assert.match(ctxMenu, /runPluginItem\(action, true\)/);
const dashCard = read("plugins/_host/plugin-dashboard-card.tsx");
assert.doesNotMatch(dashCard, /confirm: action\?\.destructive/);
assert.match(dashCard, /plugins\.nothingQueued/);
const surfaces = read("plugins/_host/surfaces.ts");
assert.match(surfaces, /ACCOUNT_SCOPE_EVENT/);
assert.match(surfaces, /generation \+= 1/);
assert.match(surfaces, /SURFACES_TTL_MS/);
assert.match(surfaces, /PluginActionNeedsConfirmError/);
assert.match(surfaces, /HOST_WIDGET_OPEN_EVENT/);
for (const key of ["plugins.nothingQueued", "plugins.actionConfirm", "anki.disabledByYou", "plugins.localError.multipleManifests"]) {
  assert.match(en, new RegExp(`"${key.replace(/\./g, "\\.")}":`));
  assert.match(ar, new RegExp(`"${key.replace(/\./g, "\\.")}":`));
}

// Local ZIP: real capped inflation. A lying central directory (small
// declared size, huge actual deflate output) must abort at the cap;
// two manifest candidates refuse; a stored manifest reads fine.
{
  const { runNpx } = await import("./lib/npx.mjs");
  const zlib = await import("node:zlib");
  runNpx(["esbuild", "plugins/_host/local-package.ts", "--bundle", "--platform=node",
    "--format=cjs", "--outfile=out/.local-package.cjs", "--log-level=error"]);
  const { createRequire } = await import("node:module");
  const { readLocalPluginPackage, LocalPackageError } =
    createRequire(import.meta.url)("../out/.local-package.cjs");
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const zipOf = (entries) => {
    const locals = []; const centrals = []; let offset = 0;
    for (const e of entries) {
      const name = Buffer.from(e.name);
      const data = e.data; const crc = crc32(e.raw ?? data);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
      local.writeUInt16LE(e.method, 8); local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(e.declared ?? (e.raw ?? data).length, 22);
      local.writeUInt16LE(name.length, 26);
      locals.push(local, name, data);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 6);
      central.writeUInt16LE(e.method, 10); central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(data.length, 20);
      central.writeUInt32LE(e.declared ?? (e.raw ?? data).length, 24);
      central.writeUInt16LE(name.length, 28);
      central.writeUInt32LE(offset, 42);
      centrals.push(central, name);
      offset += 30 + name.length + data.length;
    }
    const centralSize = centrals.reduce((n, b) => n + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, ...centrals, eocd]);
  };
  const asFile = (buf) => new File([buf], "plugin.zip", { type: "application/zip" });
  const manifest = Buffer.from(JSON.stringify({ id: "com.example.x" }));
  const ok = await readLocalPluginPackage(asFile(zipOf([
    { name: "manifest.json", method: 0, data: manifest },
  ])));
  assert.equal(ok.manifest.id, "com.example.x");
  // Lying central directory: declares 10 bytes, inflates past 256 KiB.
  const huge = Buffer.alloc(300 * 1024, 0x61);
  await assert.rejects(
    readLocalPluginPackage(asFile(zipOf([
      { name: "manifest.json", method: 8, data: zlib.deflateRawSync(huge), raw: huge, declared: 10 },
    ]))),
    (err) => err instanceof LocalPackageError && err.code === "manifestTooLarge",
  );
  await assert.rejects(
    readLocalPluginPackage(asFile(zipOf([
      { name: "manifest.json", method: 0, data: manifest },
      { name: "folder/manifest.json", method: 0, data: manifest },
    ]))),
    (err) => err instanceof LocalPackageError && err.code === "multipleManifests",
  );
  console.log("OK  - local ZIP capped inflation + multiple-manifest refusal");
}

// Toggle/settings feedback: a tap must move the switch at once
// (optimistic patch + spinner + rollback), never wait for the
// mutation plus a full state+catalog+Anki refresh before moving.
assert.match(settings, /function PendingSwitch/);
assert.match(settings, /animate-spin/);
assert.match(settings, /disabled=\{props\.pending\}/);
assert.match(settings, /optimistic: \(\) => patchInstall\(install\.pluginId, \{\s*enabled,/);
assert.match(settings, /rollback: \(\) => patchInstall\(install\.pluginId, previous\)/);
assert.match(settings, /skipRefresh: true/);
assert.doesNotMatch(
  settings,
  /onCheckedChange=\{\(enabled\) => void act\(`toggle-/,
);
assert.match(en, /"plugins\.saving":/);
assert.match(ar, /"plugins\.saving":/);
console.log("OK  - plugin toggles/settings optimistic with pending spinner");

// ── Security QC round 2 (2027-01-01) ────────────────────────────────
// Account binding for device-local plugin state: calculator firmware
// and Pomodoro timer/position must not cross accounts
// on a shared device; legacy unbound records are refused, not claimed.
const calcLogic = read("plugins/calculator/src/calculator.ts");
assert.match(calcLogic, /value\.userId !== currentCloudUserId\(\)/);
assert.match(calcLogic, /value instanceof Uint8Array\) return null/);
const upsilonLogic = read("plugins/upsilon/src/upsilon.ts");
// Graphing calculator is the official NumWorks embed now: no stored
// package crosses accounts because none is stored; legacy DB purge only.
assert.match(upsilonLogic, /NUMWORKS_EMBED_URL/);
assert.doesNotMatch(upsilonLogic, /loadSimulatorPackage|storeSimulatorPackage/);
assert.match(pomodoroWidget, /LEGACY_STATE_KEY.*:\$\{userId\}|`\$\{LEGACY_STATE_KEY\}:\$\{userId\}`/);
assert.match(pomodoroWidget, /removeLocal\(LEGACY_STATE_KEY\)/);
assert.doesNotMatch(pomodoroWidget, /readLocal\(STATE_KEY\)|writeLocal\(STATE_KEY/);
// AnkiConnect: an existing note type is verified by templates + styling,
// not fields alone (planted-template script must not render exports).
assert.match(ankiConnect, /"modelTemplates"/);
assert.match(ankiConnect, /"modelStyling"/);
assert.match(ankiConnect, /different card templates/);
console.log("OK  - security QC2: account-bound device state + Anki template verification");

// ── Security fixes 2027-01-01 (plugins lane) ─────────────────────────
// Account binding reads the per-tab session, never localStorage.
for (const src of [calcLogic, pomodoroWidget]) {
  assert.match(src, /currentCloudUserId/);
  assert.doesNotMatch(src, /readLocal\("osler-cloud-session-v1"\)/);
}
// Cross-tab account switch: gates/settings/dashboard clear + refetch.
assert.match(settings, /key=\{accountId \?\? "guest"\}/);
assert.match(settings, /ACCOUNT_SCOPE_EVENT/);
const surfacesSrc = read("plugins/_host/surfaces.ts");
assert.match(surfacesSrc, /known\.kind === "link"/);
assert.match(surfacesSrc, /known\.kind === "webhook"/);
assert.match(surfacesSrc, /surfaceActionHost/);
const dashboardCard = read("plugins/_host/plugin-dashboard-card.tsx");
assert.match(dashboardCard, /ACCOUNT_SCOPE_EVENT/);
assert.match(dashboardCard, /setSummary\(null\)/);
for (const gate of [
  "plugins/calculator/src/install.ts",
  "plugins/upsilon/src/install.ts",
  "plugins/pomodoro/src/widget.tsx",
  "plugins/google-translate/src/panel.tsx",
  "plugins/voice-dictation/src/dictation-button.tsx",
  "plugins/notion-library/src/library-section.tsx",
  "plugins/_host/plugin-page.tsx",
  "src/components/osler/notes-studio.tsx",
]) {
  assert.match(read(gate), /ACCOUNT_SCOPE_EVENT/, gate);
}
// Kill-switch modal: page/settings/webhook gated on effectiveEnabled +
// consented permission; quarantined installs keep disable/uninstall.
assert.match(settings, /canShowPages = install\.effectiveEnabled && install\.permissions\.includes\("ui\.page"\)/);
assert.match(settings, /canShowSettings = install\.effectiveEnabled && install\.permissions\.includes\("plugin\.settings"\)/);
assert.match(settings, /canShowWebhooks = install\.effectiveEnabled && install\.permissions\.includes\("webhooks\.send"\)/);
assert.doesNotMatch(settings, /manifest\.permissions\.includes\("webhooks\.send"\)/);
assert.match(settings, /plugins\.quarantinedHint/);
assert.match(en, /"plugins\.quarantined":/);
assert.match(ar, /"plugins\.quarantined":/);
assert.match(en, /"plugins\.notActiveHint":/);
assert.match(ar, /"plugins\.notActiveHint":/);
// Notion manifest declares the wildcard it actually embeds.
const notionManifest = JSON.parse(read("plugins/notion-library/manifest.json"));
assert.deepEqual(notionManifest.networkDomains, ["*.notion.site"]);
console.log("OK  - security 2027-01-01 plugins: account scope, confirm, kill-switch, notion domain");
