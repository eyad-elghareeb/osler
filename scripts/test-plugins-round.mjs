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
assert.match(settings, /installPlugin\(consent\.sourceId, consent, \{ confirmCarryover: carryoverOk \}\)/);
assert.doesNotMatch(settings, /manifestHash: fresh\.manifestHash, manifest: fresh\.manifest/);
assert.match(settings, /webhookSecrets\[install\.pluginId\]/);
assert.match(settings, /webhookUrls\[install\.pluginId\]/);
assert.doesNotMatch(settings, /const \[webhookSecret, setWebhookSecret\]/);

const en = read("src/lib/osler/i18n/en.ts");
const ar = read("src/lib/osler/i18n/ar.ts");
assert.match(en, /"plugins\.manifestChanged":/);
assert.match(ar, /"plugins\.manifestChanged":/);

const ankiConnect = read("src/lib/osler/plugins/anki-connect.ts");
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

const dialog = read("src/components/osler/plugins/anki-export-dialog.tsx");
// Completion is per reservation: an earlier batch's failure must not mark
// every later, successful batch as failed.
assert.match(dialog, /const batchFailed = outcomes\.filter/);
assert.match(dialog, /completeAnkiExport\(reservation\.reservationId, outcomes, batchFailed === 0\)/);

// .apkg is independent of AnkiConnect: export entries are not gated on a
// connection test or a Settings switch, the dialog installs/enables the
// official plugin inline when needed, the optional desktop probe does not
// hold the loading state, desktop sends preflight before reserving quota,
// and the download anchor is attached so mobile browsers honour it.
const pluginApi = read("src/lib/osler/plugins/api.ts");
assert.match(pluginApi, /export function ankiExportVisible\(\): boolean \{\s*return true;\s*\}/);
assert.doesNotMatch(pluginApi, /link\.enabled && \(link\.desktopVerifiedAt/);
assert.match(dialog, /errorCode === "anki_not_enabled"/);
assert.match(dialog, /previewPlugin\("official", "osler\.anki"\)/);
assert.match(dialog, /installPlugin\("official", entry\)/);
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
assert.equal((pluginApi.match(/changed\(cloudApiRequest/g) ?? []).length, 7);
// Local install + surfaces wiring stays present.
assert.match(pluginApi, /previewLocalPlugin/);
assert.match(pluginApi, /installLocalPlugin/);
assert.match(pluginApi, /setPluginSurfaces/);
assert.match(settings, /localPackage|LocalPackage|drop/i);
const pomodoroWidget = read("src/components/osler/plugins/pomodoro-widget.tsx");
assert.match(pomodoroWidget, /addEventListener\(PLUGINS_CHANGED_EVENT, refresh\)/);
assert.match(pomodoroWidget, /if \(!install\) \{[\s\S]{0,80}setSettings\(null\);/);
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
