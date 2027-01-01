#!/usr/bin/env node
/**
 * Every synced kind must travel in a device-move backup - `npm run audit:backup-coverage`.
 *
 * There are two ways data leaves a device: the cloud (a kind per entry in
 * `SYNC_KINDS`) and the transfer payload a student downloads or beams to a new
 * phone (`buildExportPayload` in `src/lib/osler/sync/sync-helpers.ts`, restored
 * by `storage.importData`). The two drifted: bookmarks and ink annotations were
 * cloud-only, so moving devices with a backup file silently dropped a reader's
 * handwriting and their bookmarked articles - the payload's own copy called
 * itself a backup, and nothing said those two were missing.
 *
 * The rule this enforces: every kind in SYNC_KINDS is either carried by the
 * transfer payload or named below with the reason it is not. A new kind lands
 * in the payload, or it lands here with a justification.
 */
import { readFileSync } from "node:fs";

const failures = [];
const read = (p) => readFileSync(p, "utf8");
const check = (ok, msg) => { if (!ok) failures.push(msg); };

/** Kinds deliberately absent from the transfer payload. */
const EXEMPT = {
  // Session-bound: written drafts and qbank highlights ride inside the
  // `sessions` records that the payload already carries.
  qbank: "rides inside the synced sessions records",
  sessions: "carried as one osler_sessions_<id> key per session",
  videos: "carried as osler_video_watch",
  videoProgress: "carried as osler_video_progress",
  tracker: "carried as osler_tracker_records",
  settings: "carried as osler_settings; the restore fills only keys this device has no value for",
};

// Drawing pages (osler.excalidraw): the note record (kind/title/folder)
// rides the notes kind above, but the scene lives in plugin.data on the
// account and is deliberately NOT in the transfer payload or P2P sync.
// That gap must stay explicit — documented and told to the student —
// never a silent pass.
check(
  read("plugins/excalidraw/NOTES-SPIKE.md").includes("not in device backups"),
  "drawing scenes are absent from backups but plugins/excalidraw/NOTES-SPIKE.md no longer says so",
);
check(
  read("src/lib/osler/i18n/en.ts").includes("not in device backups"),
  "drawing scenes are absent from backups but the student-facing copy no longer says so",
);

const storage = read("src/lib/osler/storage.ts");
const helpers = read("src/lib/osler/sync/sync-helpers.ts");

const kindsMatch = storage.match(/export const SYNC_KINDS = \[([\s\S]*?)\] as const;/);
check(!!kindsMatch, "SYNC_KINDS not found in src/lib/osler/storage.ts");
const kinds = kindsMatch ? [...kindsMatch[1].matchAll(/"([\w-]+)"/g)].map((m) => m[1]) : [];
check(kinds.length > 5, `expected the full kind list, parsed ${kinds.length}`);

/** The payload key each carried kind writes (exported) and reads (imported). */
const CARRIED = {
  qbank: "osler_raw_progress",
  flashcards: "osler_flashcard_reviews",
  notes: "osler_notes",
  articleHighlights: "osler_article_highlights_",
  bookmarks: "osler_bookmarks",
  achievements: "osler_achievements",
  annotations: "osler_annotations",
  tracker: "osler_tracker_records",
  settings: "osler_settings",
  videos: "osler_video_watch",
  videoProgress: "osler_video_progress",
  sessions: "osler_sessions_",
};

for (const kind of kinds) {
  if (CARRIED[kind]) {
    check(
      helpers.includes(`"${CARRIED[kind]}`) || helpers.includes(`\`${CARRIED[kind]}`),
      `kind "${kind}" is exported by neither the payload nor EXEMPT`,
    );
    continue;
  }
  check(
    Object.prototype.hasOwnProperty.call(EXEMPT, kind),
    `kind "${kind}" is not carried by buildExportPayload and is not in EXEMPT`,
  );
}

// Settings carry epub positions and highlights, so they are restored, but only
// into keys the device has no value for.
check(/data\["osler_settings"\] = syncedSettings/.test(helpers), "the payload must carry settings");
check(
  /const settingsRecords = data\["osler_settings"\]/.test(storage),
  "importData must read osler_settings",
);
// getCached answers null for a missing key, so the guard is `!= null`:
// the old `!== undefined` form read every key as present and the restore
// imported no settings at all (behaviour pinned in test-sync-delta).
check(
  /if \(getCached<unknown>\("settings", key\) != null\) continue;/.test(storage),
  "the settings restore must not overwrite a value this device already has",
);

// The two that used to be cloud-only: exported, restored, and the restore path
// must use the same merge rules the cloud path uses (union for bookmarks,
// newest-updatedAt-wins with tombstones for annotations).
check(/data\["osler_bookmarks"\] = bookmarks/.test(helpers), "the payload must carry bookmarks");
check(/data\["osler_annotations"\] = annotationRecords/.test(helpers), "the payload must carry annotations");
check(
  /const bookmarkState = data\["osler_bookmarks"\]/.test(storage) && /articleBookmarks\.merge\(bookmarkState/.test(storage),
  "importData must union-merge osler_bookmarks",
);
check(
  /const annotationRecords = data\["osler_annotations"\]/.test(storage) && /annotationsStore\.mergeRecords\(annotationRecords/.test(storage),
  "importData must merge osler_annotations",
);

// Ink over the payload cap must be reported, not silently dropped.
check(
  /osler_annotations_omitted/.test(helpers),
  "an oversized annotation block must leave a marker in the payload",
);
check(
  /sync\.file\.successAnnotationsOmitted/.test(read("src/components/osler/sync/file-sync-panel.tsx")),
  "the export screen must say when ink was left out of the backup",
);
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"sync.file.successAnnotationsOmitted"'), `${dict} is missing sync.file.successAnnotationsOmitted`);
}

// The restore card has to show what is in the file before a merge, and it used
// to count only the kinds the payload carried - so annotations and bookmarks
// would have arrived invisibly, and an omission marker would have been silent.
const fileSync = read("src/lib/osler/sync/file-sync.ts");
const panel = read("src/components/osler/sync/file-sync-panel.tsx");
for (const field of ["bookmarksCount", "annotationsCount", "annotationsOmitted"]) {
  check(fileSync.includes(`${field}:`), `BackupPreview must report ${field}`);
  check(new RegExp(`${field} =`).test(fileSync), `previewBackupFile must compute ${field}`);
}
check(fileSync.includes('key === "osler_bookmarks"'), "previewBackupFile must count osler_bookmarks");
check(fileSync.includes('key === "osler_annotations"'), "previewBackupFile must count osler_annotations");
check(fileSync.includes('key === "osler_annotations_omitted"'), "previewBackupFile must read the omission marker");
check(panel.includes('t("sync.file.previewAnnotations")'), "the restore card must show the annotation count");
check(panel.includes('t("sync.file.previewBookmarks")'), "the restore card must show the bookmark count");
check(panel.includes('t("sync.file.previewAnnotationsOmitted"'), "the restore card must warn when ink was left out");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  for (const key of ["sync.file.previewAnnotations", "sync.file.previewBookmarks", "sync.file.previewAnnotationsOmitted"]) {
    check(read(dict).includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

// The client's SYNC_KINDS is a hand-copied mirror of the worker's list. A kind
// on one side only either loses the write (client pushes what the worker
// rejects) or never restores (worker stores what the client never merges), and
// nothing else in the repo compares them.
const worker = read("cloudflare/worker/src/sync-docs.ts");
const workerMatch = worker.match(/export const SYNC_KINDS = \[([\s\S]*?)\] as const;/);
check(!!workerMatch, "SYNC_KINDS not found in cloudflare/worker/src/sync-docs.ts");
const workerKinds = workerMatch ? [...workerMatch[1].matchAll(/"([\w-]+)"/g)].map((m) => m[1]) : [];
for (const kind of kinds) {
  check(workerKinds.includes(kind), `the worker does not accept kind "${kind}", so pushing it loses the write`);
}
for (const kind of workerKinds) {
  check(kinds.includes(kind), `the worker accepts kind "${kind}" but the client never pushes or merges it`);
}

// Every kind must be exported into the cloud snapshot and merged back out of
// it; an accepted-but-unmerged kind restores nothing on a new device.
const mergeStart = storage.indexOf("async mergeCloudSnapshot(");
const mergeBody = mergeStart === -1 ? "" : storage.slice(mergeStart, storage.indexOf("\n  },", mergeStart));
check(!!mergeBody, "mergeCloudSnapshot not found");
for (const kind of kinds) {
  check(storage.includes(`shouldExport("${kind}")`), `exportSnapshot never exports kind "${kind}"`);
  check(
    mergeBody.includes(`snapshot.${kind}`) || mergeBody.includes(`"${kind}"`),
    `mergeCloudSnapshot never merges kind "${kind}"`,
  );
}

// The P2P accept dialog is the other place a transfer is described before the
// user commits. It used to say "N packs, M sessions will be merged", which was
// true and incomplete: notes, ink, bookmarks and settings merged too and were
// never named.
const protocol = read("src/lib/osler/sync/sync-protocol.ts");
const transport = read("src/lib/osler/sync/network-transport.ts");
const netPanel = read("src/components/osler/sync/network-sync-panel.tsx");
for (const field of ["noteCount", "annotationCount", "bookmarkCount", "settingsCount", "annotationsOmitted"]) {
  check(protocol.includes(`${field}:`), `SyncPreview must report ${field}`);
  check(transport.includes(`${field}:`), `SyncPreviewSummary must report ${field}`);
  check(new RegExp(`preview\\.${field}`).test(protocol), `preview() must compute ${field}`);
  check(new RegExp(`summary\\?\\.${field}`).test(transport), `the transport must forward ${field}`);
}
check(netPanel.includes('t("sync.network.incomingAlso"'), "the accept dialog must name the other kinds");
check(netPanel.includes('t("sync.network.incomingAnnotationsOmitted"'), "the accept dialog must warn about omitted ink");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  for (const key of ["sync.network.incomingAlso", "sync.network.incomingAnnotationsOmitted"]) {
    check(read(dict).includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

// The account-switch / guest-upgrade prompt compares a local summary with the
// cloud's. Its kind list decides whether the prompt appears at all and what it
// offers to keep, and "keep the cloud copy" wipes the device - so a kind that
// is the student's work but missing from the summary is work wiped without ever
// being mentioned.
const dialog = read("src/components/osler/account-conflict-dialog.tsx");
const cloud = read("src/lib/osler/cloud.ts");
const SUMMARY_KINDS = ["annotations", "bookmarks", "tracker"];
for (const kind of SUMMARY_KINDS) {
  check(
    new RegExp(`\\n  ${kind}: DataSummaryKind;`).test(storage),
    `DataSummary must count ${kind}`,
  );
  check(new RegExp(`${kind}: \\{ count:`).test(storage), `getLocalDataSummary must compute ${kind}`);
  check(new RegExp(`\\b${kind}: pick\\("${kind}"\\)`).test(cloud), `the cloud summary must ask for ${kind}`);
  check(dialog.includes(`summary.${kind}.count`), `the conflict dialog must show the ${kind} count`);
}
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  for (const key of ["conflict.kindAnnotations", "conflict.kindBookmarks", "conflict.kindTracker"]) {
    check(read(dict).includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}
check(
  /async getLocalDataSummary\(\): Promise<DataSummary>/.test(storage),
  "getLocalDataSummary must await the annotation store before counting it",
);

// Settings holds work as well as layout: reading positions, epub highlights,
// quiz settings and the daily goal. "Keep the cloud copy" wipes the device, so
// those have to be counted or the prompt invites losing them.
check(/\n  settings: DataSummaryKind;/.test(storage), "DataSummary must count work-bearing settings");
check(/settings: \{ count: settingsCount/.test(storage), "getLocalDataSummary must compute the settings count");
check(/export function isWorkBearingSettingsKey/.test(storage), "the work-bearing settings keys need one named predicate");
for (const key of ["epub-progress:", "epub-highlights:", "QUIZ_SETTINGS_KEY", "DAILY_GOAL_SETTINGS_KEY"]) {
  const fn = storage.slice(storage.indexOf("export function isWorkBearingSettingsKey"));
  check(fn.slice(0, 600).includes(key), `isWorkBearingSettingsKey must cover ${key}`);
}
check(/settings: pick\("settings"\)/.test(cloud), "the cloud summary must ask for the settings count");
check(dialog.includes("summary.settings.count"), "the conflict dialog must show the settings count");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"conflict.kindSettings"'), `${dict} is missing conflict.kindSettings`);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} backup-coverage problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`OK  - all ${kinds.length} synced kinds travel in a backup or are exempt with a reason`);
