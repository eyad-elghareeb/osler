/**
 * The "keep cloud's data" backup must cover everything the wipe removes.
 *
 * The wipe (`storage.resetAll`) deletes the whole IndexedDB, active session
 * included, and every `osler-*` localStorage key except the session mirrors.
 * The old backup captured synced kinds only, so a mid-merge failure restored a
 * device missing its active session and its non-synced settings while the error
 * said the data was "left as it was".
 *
 * Runs the real `src/lib/osler/storage.ts` against an in-memory IndexedDB
 * stand-in (`scripts/lib/fake-idb.mjs`) and the real swap against those ports.
 * Run: npm run test:local-backup
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { installFakeIndexedDb } from "./lib/fake-idb.mjs";

const fake = installFakeIndexedDb();
const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const DIR = ".local-backup-build";

function build(entry) {
  return esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "cjs",
    platform: "node",
    outdir: DIR,
    logLevel: "silent",
  });
}

let storageMod = null;
let swapMod = null;
try {
  await build("src/lib/osler/storage.ts");
  storageMod = require(path.resolve(DIR, "storage.js"));
  await build("src/lib/osler/cloud-swap.ts");
  swapMod = require(path.resolve(DIR, "cloud-swap.js"));
} catch (e) {
  console.log("  FAIL modules missing or unbuildable:", String(e.message).split("\n")[0]);
} finally {
  fs.rmSync(DIR, { recursive: true, force: true });
}
if (!storageMod || !swapMod) process.exit(1);

const { storage } = storageMod;
const { swapLocalWithCloud, CloudSwapError } = swapMod;

let failures = 0;
const check = (n, c, d) => {
  if (c) console.log(`  ok   ${n}`);
  else {
    failures++;
    console.log(`  FAIL ${n}${d ? " :: " + d : ""}`);
  }
};

const DB_NAME = "osler-db-v1";
const dbRecord = () => fake.records.get(DB_NAME);
const storeRows = (name) => {
  const rec = dbRecord();
  if (!rec) throw new Error("fake IndexedDB is not open yet");
  const store = rec.stores.get(name);
  if (!store) throw new Error(`fake IndexedDB has no store ${name}`);
  return store.rows;
};
const rowValue = (name, key) => storeRows(name).get(key)?.value;
const hasKey = (name, key) => storeRows(name).has(key);

/** Seed a `{ key, value }` row straight into the fake IndexedDB. */
function seed(name, key, value) {
  storeRows(name).set(key, { key, value });
}

/** Seed a store whose keyPath is the record's own id (notes, noteFolders). */
function seedRaw(name, key, record) {
  storeRows(name).set(key, record);
}

/** The app's merge path writes through storage, which re-opens the wiped DB. */
async function openDbLikeTheApp() {
  await storage.ensureCacheHydrated();
}

/** A device with synced data, an active session, and local-only state. */
const ACTIVE_SESSION = {
  id: "__active__",
  uid: "pack-1",
  answers: [{ qid: "q1", choice: "B" }],
  startedAt: 1_700_000_000_000,
};
const LOCAL_ONLY_SETTING = { dismissedIds: ["a"], seenAnnouncementIds: ["b"] };
const SYNCED_SETTING = { questionAlign: "left" };

async function seedDevice() {
  await storage.resetAll();
  // resetAll deletes the whole database; re-open it so the stores exist again.
  await storage.ensureCacheHydrated();
  seed("sessions", "session:__active__", ACTIVE_SESSION);
  seed("sessions", "session:saved-1", { id: "saved-1", uid: "pack-1", answers: [] });
  seed("settings", "osler-notifications-v1", LOCAL_ONLY_SETTING);
  seed("settings", "quiz-settings-v1", SYNCED_SETTING);
  seed("progress", "pack-1:q1", { uid: "pack-1", qid: "q1", timestamp: 10 });
  seedRaw("notes", "n1", { id: "n1", text: "mine", updatedAt: 10 });
  seedRaw("noteFolders", "f1", { id: "f1", name: "Folder", parentId: null });
  fake.localStorage.setItem("osler-local-session", JSON.stringify({ name: "Eyad" }));
  fake.localStorage.setItem("osler-article-bookmarks", JSON.stringify({ "/a": { a: 1 } }));
  fake.localStorage.setItem("unrelated-app-key", "keep me");
}

// 1. capture scope matches the wipe scope
await seedDevice();
const backup = await storage.snapshotLocal();
check("capture: active session is in the backup", hasKey("sessions", "session:__active__") || backup.stores.sessions.some((r) => r.key === "session:__active__"), JSON.stringify(backup.stores.sessions));
check("capture: non-synced settings key is in the backup", backup.stores.settings.some((r) => r.key === "osler-notifications-v1"));
check("capture: synced settings key is in the backup", backup.stores.settings.some((r) => r.key === "quiz-settings-v1"));
for (const store of ["progress", "notes", "noteFolders", "sessions"]) {
  check(`capture: store "${store}" is in the backup`, (backup.stores[store] ?? []).length > 0);
}
check("capture: wiped localStorage key is in the backup", !!backup.ls["osler-article-bookmarks"]);
check("capture: preserved session mirror is not in the backup", !("osler-local-session" in backup.ls));
check("capture: non-osler localStorage key is not in the backup", !("unrelated-app-key" in backup.ls));

// 2. the backup is a deep copy, not live record references
const liveSession = rowValue("sessions", "session:__active__");
const liveSetting = rowValue("settings", "osler-notifications-v1");
liveSession.answers.push({ qid: "q2", choice: "C" });
liveSetting.dismissedIds.push("c");
const backedSession = backup.stores.sessions.find((r) => r.key === "session:__active__");
const backedSetting = backup.stores.settings.find((r) => r.key === "osler-notifications-v1");
check(
  "capture: backup is a deep copy (live session edit after capture does not reach it)",
  backedSession.value.answers.length === 1,
  JSON.stringify(backedSession.value.answers),
);
check(
  "capture: backup is a deep copy (live settings edit after capture does not reach it)",
  backedSetting.value.dismissedIds.length === 1,
  JSON.stringify(backedSetting.value.dismissedIds),
);

// 3. restoreLocal puts a captured device back exactly
await seedDevice();
const backup2 = await storage.snapshotLocal();
await storage.resetAll();
{
  // resetAll deletes the whole database, so the record itself is gone here.
  const wiped = dbRecord();
  const noRows = !wiped || [...wiped.stores.values()].every((s) => s.rows.size === 0);
  check("restore: wipe really emptied the device", noRows && !fake.localStorage.getItem("osler-article-bookmarks"));
}
await storage.restoreLocal(backup2);
check("restore: active session is back", hasKey("sessions", "session:__active__"));
check("restore: non-synced settings key is back", hasKey("settings", "osler-notifications-v1"));
check("restore: synced settings key is back", hasKey("settings", "quiz-settings-v1"));
check("restore: local-only folder store is back", hasKey("noteFolders", "f1"));
check("restore: wiped localStorage key is back", !!fake.localStorage.getItem("osler-article-bookmarks"));
check("restore: session mirror survived the wipe untouched", !!fake.localStorage.getItem("osler-local-session"));

// 4. forced mid-merge failure through the real swap: device comes back intact
await seedDevice();
const before = {
  sessions: [...storeRows("sessions").keys()].sort().join(","),
  settings: [...storeRows("settings").keys()].sort().join(","),
  notes: [...storeRows("notes").keys()].join(","),
  folders: [...storeRows("noteFolders").keys()].join(","),
};
const CLOUD = { qbank: { records: { "pack-9:q9": { uid: "pack-9", qid: "q9", timestamp: 99 } } } };
let swapErr = null;
try {
  await swapLocalWithCloud(CLOUD, {
    capture: () => storage.snapshotLocal(),
    wipe: () => storage.wipeAllKeepSession(),
    // Write one cloud record, then fail the way a quota error would.
    merge: async (snap) => {
      await openDbLikeTheApp();
      for (const [kind, doc] of Object.entries(snap)) {
        for (const [k, v] of Object.entries(doc.records ?? {})) seed(kind === "qbank" ? "progress" : kind, k, v);
      }
      throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
    },
    restore: (b) => storage.restoreLocal(b),
  });
} catch (e) {
  swapErr = e;
}
check("mid-merge failure: typed error, reported as rolled back", swapErr instanceof CloudSwapError && swapErr.rolledBack === true);
check("mid-merge failure: active session survived", hasKey("sessions", "session:__active__"), [...storeRows("sessions").keys()].join(","));
check("mid-merge failure: saved sessions survived", hasKey("sessions", "session:saved-1"));
check("mid-merge failure: non-synced settings key survived", hasKey("settings", "osler-notifications-v1"), [...storeRows("settings").keys()].join(","));
check("mid-merge failure: notes and folders survived", hasKey("notes", "n1") && hasKey("noteFolders", "f1"));
check("mid-merge failure: wiped localStorage key restored", !!fake.localStorage.getItem("osler-article-bookmarks"));
check("mid-merge failure: partially merged cloud record is gone", !hasKey("progress", "pack-9:q9"), [...storeRows("progress").keys()].join(","));
check(
  "mid-merge failure: device is byte-identical to before the swap",
  before.sessions === [...storeRows("sessions").keys()].sort().join(",") &&
    before.settings === [...storeRows("settings").keys()].sort().join(",") &&
    before.notes === [...storeRows("notes").keys()].join(",") &&
    before.folders === [...storeRows("noteFolders").keys()].join(","),
);
check("mid-merge failure: cause preserved", swapErr?.cause?.name === "QuotaExceededError");
check(
  "mid-merge failure: error copy says the device was put back, not left alone",
  /put back/.test(swapErr?.message ?? "") && !/left as it was/.test(swapErr?.message ?? ""),
  swapErr?.message,
);

// 5. success path still ends as wipe-then-merge did
await seedDevice();
await swapLocalWithCloud(CLOUD, {
  capture: () => storage.snapshotLocal(),
  wipe: () => storage.wipeAllKeepSession(),
  merge: async (snap) => {
    await openDbLikeTheApp();
    for (const [kind, doc] of Object.entries(snap)) {
      for (const [k, v] of Object.entries(doc.records ?? {})) seed(kind === "qbank" ? "progress" : kind, k, v);
    }
  },
  restore: (b) => storage.restoreLocal(b),
});
check("success: cloud record landed", hasKey("progress", "pack-9:q9"));
check("success: old local records are gone", !hasKey("progress", "pack-1:q1") && !hasKey("notes", "n1"));
check("success: session mirror still present", !!fake.localStorage.getItem("osler-local-session"));

// 6. wiring: pullAllFromCloud passes the full-local backup and restore ports
{
  const src = fs.readFileSync("src/lib/osler/cloud.ts", "utf8");
  const fn = src.slice(src.indexOf("export async function pullAllFromCloud"), src.indexOf("export async function mergeNow"));
  check("wiring: capture is storage.snapshotLocal()", fn.includes("capture: () => storage.snapshotLocal()"));
  check("wiring: restore is storage.restoreLocal", /restore:\s*\(?\w+\)?\s*=>\s*storage\.restoreLocal\(/.test(fn));
  check("wiring: the old synced-kinds capture is gone", !fn.includes("storage.exportSyncSnapshot()"));
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
