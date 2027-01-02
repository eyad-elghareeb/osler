#!/usr/bin/env node
/**
 * Notification center: `npm run test:notifications`.
 *
 * `notifications.ts` decides what the student is told about content, tickets,
 * announcements and exam results, and every one of its rules fails SILENTLY:
 * a wrong deterministic id makes a dismissal stop working, a wrong roster diff
 * either floods the panel or hides new content forever, a wrong status
 * aggregation labels an open thread "Resolved". None of that throws, so it is
 * pinned here.
 *
 * The module is a leaf of the cloud/storage layer; this test stubs those and
 * drives the real `refreshNotifications()` pipeline against fixture state.
 * `groupTicketsIntoThreads`/`ticketThreadId` are the REAL support.ts functions
 * (re-exported through the stub), so the ticket assertions are pinned to the
 * grouping the support hub renders, not to a copy of it.
 */
import { createRequire } from "node:module";
import { writeFileSync, mkdirSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

// `out/` is gitignored, so the stubs are written here instead of committed.
mkdirSync("out", { recursive: true });

const write = (path, lines) => writeFileSync(path, lines.join("\n") + "\n");

write("out/.stub-notif-storage.mjs", [
  "const map = new Map();",
  "export const __store = map;",
  "export const accountScopedKey = (key) => key;",
  "export const getAccountScopedSetting = async (key) => (map.has(key) ? map.get(key) : null);",
  "export const settings = {",
  "  get: async (key) => (map.has(key) ? map.get(key) : null),",
  "  set: async (key, value) => { map.set(key, value); },",
  "  delete: async (key) => { map.delete(key); },",
  "};",
  "export const storage = {",
  "  ensureCacheHydrated: async () => {},",
  "  getRecord: () => null,",
  "  recordsForUids: () => new Map(),",
  "};",
]);

write("out/.stub-notif-cloud.mjs", [
  "export class CloudApiError extends Error {}",
  "export const readCloudSession = () => globalThis.__cloudSession ?? null;",
  "export const fetchExamResults = async () => null;",
  "export const fetchMySupportTickets = async () => [];",
  "export const fetchSupportThreads = async () => null;",
  "export const fetchSupportTicketsStatus = async () => null;",
  "export const submitSupportTicket = async () => null;",
]);

write("out/.stub-notif-config.mjs", [
  "export const getConfig = () => ({ cloud: { enabled: false } });",
  "export const enabledEngines = () => globalThis.__engines ?? [\"quiz\"];",
  "export const loadConfig = async () => getConfig();",
]);

write("out/.stub-notif-content-version.mjs", [
  "export const currentContentVersion = () => globalThis.__contentVersion ?? \"\";",
  "export const onContentVersionChange = () => () => {};",
]);

write("out/.stub-notif-content.mjs", [
  "export const categoryFolder = (type) =>",
  "  [\"quiz\", \"bank\", \"written\", \"mixed\"].includes(type) ? \"qbank\" : type;",
  "export const loadCategoryTree = async (type) => (globalThis.__trees ?? {})[type] ?? [];",
]);

write("out/.stub-notif-articles.mjs", [
  "export const loadArticleTree = async () => globalThis.__library ?? [];",
]);

write("out/.stub-notif-content-edits.mjs", [
  "export const fetchContentEditEvents = async () => ({ events: [], latestId: 0 });",
  "export const selectAnsweredChanges = () => [];",
]);

write("out/.stub-notif-exams.mjs", [
  "export const refreshExamsCache = async () => {};",
]);

// Real thread grouping, fixture ticket list: the hub's semantics, not a copy.
write("out/.stub-notif-support.mjs", [
  "export { groupTicketsIntoThreads, ticketThreadId } from \"../src/lib/osler/support.ts\";",
  "export const listMyTickets = async () => globalThis.__tickets ?? [];",
]);

runNpx([
  "esbuild", "src/lib/osler/notifications.ts", "--bundle", "--platform=node", "--format=cjs",
  "--alias:@=./src",
  "--alias:@/lib/osler/storage=./out/.stub-notif-storage.mjs",
  "--alias:@/lib/osler/cloud=./out/.stub-notif-cloud.mjs",
  "--alias:@/lib/osler/config=./out/.stub-notif-config.mjs",
  "--alias:@/lib/osler/content-version=./out/.stub-notif-content-version.mjs",
  "--alias:@/lib/osler/content=./out/.stub-notif-content.mjs",
  "--alias:@/lib/osler/articles=./out/.stub-notif-articles.mjs",
  "--alias:@/lib/osler/content-edits=./out/.stub-notif-content-edits.mjs",
  "--alias:@/lib/osler/exams=./out/.stub-notif-exams.mjs",
  "--alias:@/lib/osler/support=./out/.stub-notif-support.mjs",
  "--outfile=out/.notifications.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const notifications = requireBundle("../out/.notifications.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => {
  if (!value) failures.push(`${label}: expected a truthy value, got ${JSON.stringify(value)}`);
};

// --- the environment -------------------------------------------------------
if (typeof globalThis.CustomEvent !== "function") {
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  };
}

const localStore = new Map();
const dispatched = [];
globalThis.window = {
  localStorage: {
    getItem: (key) => (localStore.has(key) ? localStore.get(key) : null),
    setItem: (key, value) => { localStore.set(key, value); },
    removeItem: (key) => { localStore.delete(key); },
  },
  dispatchEvent: (event) => { dispatched.push(event); return true; },
  addEventListener: () => {},
  removeEventListener: () => {},
  setInterval: () => 0,
};

globalThis.__cloudSession = { user: { username: "Eyad" } };
globalThis.__tickets = [];
globalThis.__trees = {};
globalThis.__library = [];
globalThis.__contentVersion = "";
globalThis.__engines = ["quiz"];

// Announcements/settings go through the public content endpoint; serve them
// from a fetch stub keyed by path.
process.env.NEXT_PUBLIC_CLOUD_API_URL = "https://api.test/";
let announcementsDoc = [];
const fetchCalls = [];
globalThis.fetch = async (url) => {
  const href = String(url);
  fetchCalls.push(href);
  if (href.endsWith("/notifications/announcements.json")) {
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === "etag" ? '"a1"' : null) },
      json: async () => ({ announcements: announcementsDoc }),
    };
  }
  return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
};

// A controllable clock: the module throttles the announcements file and the
// admin settings file in real time, and a test cannot wait a minute for that.
let now = 1_700_000_000_000;
Date.now = () => now;
const advance = (ms) => { now += ms; };

const list = () => notifications.listNotifications();
const byKind = async (kind) => (await list()).filter((n) => n.kind === kind);

// --- 1. first run seeds silently ------------------------------------------
const rootOpen = {
  id: "t1", createdAt: 1_000, status: "open", subject: "Export crashes the app",
  category: "bug", source: "settings", reply: null, updatedAt: 1_000, version: 1,
};
globalThis.__tickets = [rootOpen];
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();
eq((await list()).length, 0, "first run: no notification flood for existing tickets");

// --- 2. a thread's alert carries the thread's OWN status ------------------
// The student filed a follow-up after the root was resolved: the support hub
// shows that conversation as Open (groupTicketsIntoThreads reads the newest
// message), so the alert that deep-links into the same thread must not say
// Resolved.
const rootResolved = { ...rootOpen, status: "resolved", reply: "Fixed in 1.2.0", updatedAt: 2_000, version: 2 };
const followUp = {
  id: "t2", threadId: "t1", createdAt: 3_000, status: "open", subject: "Re: Export crashes the app",
  category: "bug", source: "settings", reply: null, updatedAt: 3_000, version: 1,
};
globalThis.__tickets = [rootResolved, followUp];
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();

const ticketAlerts = await byKind("ticket");
eq(ticketAlerts.length, 1, "one alert for the resolved root");
eq(ticketAlerts[0]?.ticketStatus, "open", "alert status follows the thread's newest message, not the most advanced row");
eq(ticketAlerts[0]?.link?.threadId, "t1", "alert deep-links to the thread");
eq(ticketAlerts[0]?.ticketSubject, "Export crashes the app", "subject comes from the root, Re: stripped");
eq(ticketAlerts[0]?.id, "ticket-t1-open-2", "deterministic id: thread + thread status + newest row version");

// --- 3. dismissal is sticky across re-polls -------------------------------
const dismissedId = ticketAlerts[0].id;
await notifications.dismissNotification(dismissedId);
eq((await byKind("ticket")).length, 0, "dismissed alert leaves the list");
const rePushed = await notifications.pushNotification({
  id: dismissedId, kind: "ticket", ticketStatus: "open", createdAt: 4_000,
});
eq(rePushed, false, "a dismissed id is never pushed again by a re-poll");

// --- 4. new-content alerts diff the pack roster, not the version stamp ----
const packA = { uid: "uid-a", title: "ACS", type: "quiz", path: "qbank/acs/", items: [] };
globalThis.__trees = { quiz: [packA] };
globalThis.__contentVersion = "v1";
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();
eq((await byKind("content")).length, 0, "first content pass seeds the roster instead of alerting");

// A fix to a known pack moves the version stamp but adds no pack: silence.
globalThis.__contentVersion = "v2";
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();
eq((await byKind("content")).length, 0, "a version move with no new pack raises no alert");

// A genuinely new pack, nested, lands one alert with its folder label.
const packB = { uid: "uid-b", title: "Shock", type: "quiz", path: "qbank/cardio/shock/", items: [] };
const cardiology = { uid: "f1", title: "Cardiology", type: "quiz", path: "qbank/cardio/", items: [packB] };
globalThis.__trees = { quiz: [packA, cardiology] };
globalThis.__contentVersion = "v3";
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();

const contentAlerts = await byKind("content");
eq(contentAlerts.length, 1, "one alert for one new pack");
eq(contentAlerts[0]?.id, "content-v3", "content alert id is keyed to the version that carried it");
eq(contentAlerts[0]?.contentTotal, 1, "total counts only the genuinely new packs");
eq(contentAlerts[0]?.contentEngines, ["qbank"], "alert names the category folder that gained the pack");
eq(contentAlerts[0]?.contentPacks, [{ engine: "qbank", uid: "uid-b", title: "Shock", folder: "Cardiology" }], "pack ref carries engine, uid, title and parent folder");

// Re-polling the same roster must not duplicate the alert.
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();
eq((await byKind("content")).length, 1, "re-poll with an unchanged roster adds nothing");

// --- 5. announcements: one alert per unseen id, targeted ones stay private -
advance(61_000); // past the announcements throttle window
announcementsDoc = [
  { id: "a1", title: "Exam week", body: "Good luck everyone" },
  { id: "a2", title: "Just for you", body: "Private note", targetUsername: "someone-else" },
  // A present-but-unreadable audience (the array a JSON import sends)
  // is a targeted entry, not a broadcast: it must alert nobody.
  { id: "a3", title: "Malformed target", body: "Private too", targetUsername: ["someone-else"] },
];
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();

const announcements = await byKind("announcement");
eq(announcements.length, 1, "one alert for the broadcast announcement");
eq(announcements[0]?.id, "ann-a1", "announcement id is deterministic");
eq(announcements[0]?.body, "Good luck everyone", "body is carried through");
ok(announcements.every((n) => n.id !== "ann-a2"), "an announcement targeted at another user never alerts");
ok(announcements.every((n) => n.id !== "ann-a3"), "an announcement with an unreadable target never alerts as a broadcast");
eq(fetchCalls.filter((u) => u.endsWith("/notifications/settings.json")).length, 1, "the admin settings file is fetched once, then cached");

// A second poll with the same file adds nothing.
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();
eq((await byKind("announcement")).length, 1, "a seen announcement never re-alerts");

// --- 6. muting the device keeps the roster advancing silently ------------
globalThis.__contentVersion = "v4";
const packC = { uid: "uid-c", title: "Renal", type: "quiz", path: "qbank/renal/", items: [] };
globalThis.__trees = { quiz: [packA, cardiology, packC] };
await notifications.setContentMuted(true);
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();
eq((await byKind("content")).length, 1, "a muted device raises no content alert");

await notifications.setContentMuted(false);
globalThis.__contentVersion = "v5";
notifications.invalidateAccountFetchThrottle();
await notifications.refreshNotifications();
eq((await byKind("content")).length, 1, "unmuting does not replay the backlog published while muted");

// --- report ---------------------------------------------------------------
if (failures.length > 0) {
  console.error("test-notifications FAILED");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-notifications: all checks passed");
