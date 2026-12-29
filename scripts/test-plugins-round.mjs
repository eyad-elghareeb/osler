#!/usr/bin/env node
/**
 * Round guard for the plugin/Anki surfaces that have no component harness:
 * consent must bind to the manifest the student actually reviewed, webhook
 * secrets/drafts stay on their own plugin card, and AnkiConnect export must
 * fail closed instead of duplicating notes or referencing missing media.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

const settings = read("src/components/osler/settings/plugins-section.tsx");
assert.match(settings, /fresh\.manifestHash !== consent\.manifestHash/);
assert.match(settings, /setConsent\(fresh\)/);
assert.match(settings, /installPlugin\(consent\.sourceId, consent\)/);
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

console.log("OK  - plugin consent, webhook scoping and AnkiConnect fail-closed guards");
