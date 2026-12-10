#!/usr/bin/env node
/**
 * Network Information wrapper: `npm run test:network-info`.
 *
 * `native/network-info.ts` feeds the sync panel's network line and the
 * "is peer-to-peer sync worth trying" advice. Every wrong value here is silent:
 * a missing `connection` object must read as "unknown" rather than as a good
 * network, a downgraded effective type must not still show the fast icon, and a
 * 0 Mbps reading must render as a dash rather than as "0.0 Mbps".
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/native/network-info.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.network-info.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const {
  readNetworkInfo, networkTypeLabel, effectiveTypeLabel, formatDownlink, formatRtt,
  networkQualityBand, isNetworkGoodForSync, subscribeNetworkInfo,
} = requireBundle("../out/.network-info.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

// --- environment helpers ---------------------------------------------------
const setNavigator = (value) => Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
const listeners = { window: new Map(), connection: new Map() };
const makeTarget = (bucket) => ({
  addEventListener: (type, fn) => { bucket.set(fn, type); },
  removeEventListener: (type, fn) => { bucket.delete(fn); },
  fire: (type) => { for (const [fn, kind] of [...bucket.entries()]) if (kind === type) fn(); },
  count: () => bucket.size,
});
const win = makeTarget(listeners.window);
globalThis.window = win;

// --- no connection object --------------------------------------------------
Object.defineProperty(globalThis, "navigator", { value: undefined, configurable: true, writable: true });
delete globalThis.navigator;
eq(readNetworkInfo(), {
  available: false, type: "unknown", effectiveType: "unknown", downlink: 0, rtt: 0, saveData: false, online: true,
}, "without a navigator the reading is the unknown fallback");

setNavigator({ onLine: false });
eq(readNetworkInfo(), {
  available: false, type: "unknown", effectiveType: "unknown", downlink: 0, rtt: 0, saveData: false, online: false,
}, "a browser without the API still reports being offline");

// --- a real connection object ---------------------------------------------
const conn = makeTarget(listeners.connection);
Object.assign(conn, { type: "wifi", effectiveType: "4g", downlink: 8.25, rtt: 42.6, saveData: true });
setNavigator({ onLine: true, connection: conn });
eq(readNetworkInfo(), {
  available: true, type: "wifi", effectiveType: "4g", downlink: 8.25, rtt: 42.6, saveData: true, online: true,
}, "a full reading is passed through");

// An unknown type string is not a network type: it must read as unknown while
// still reporting the API as available.
Object.assign(conn, { type: "5g-ish", effectiveType: "9g" });
eq(readNetworkInfo(), {
  available: true, type: "unknown", effectiveType: "unknown", downlink: 8.25, rtt: 42.6, saveData: true, online: true,
}, "unrecognised type strings fall back to unknown");

// Missing or non-numeric fields must not become NaN in the panel.
Object.assign(conn, { type: "cellular", effectiveType: "3g", downlink: undefined, rtt: "50", saveData: undefined });
eq(readNetworkInfo(), {
  available: true, type: "cellular", effectiveType: "3g", downlink: 0, rtt: 0, saveData: false, online: true,
}, "missing numbers read as 0 and a missing saveData as false");

// Older Firefox exposes mozConnection instead.
setNavigator({ onLine: true, mozConnection: { type: "ethernet", effectiveType: "4g", downlink: 100, rtt: 5 } });
const moz = readNetworkInfo();
eq({ available: moz.available, type: moz.type }, { available: true, type: "ethernet" }, "mozConnection is used when connection is absent");

// --- labels ----------------------------------------------------------------
eq(
  ["wifi", "cellular", "ethernet", "bluetooth", "wimax", "none", "other", "unknown"].map(networkTypeLabel),
  ["Wi-Fi", "Cellular", "Ethernet", "Bluetooth", "WiMAX", "Offline", "Other", "Unknown"],
  "every network type has its label",
);
eq(
  ["slow-2g", "2g", "3g", "4g", "unknown"].map(effectiveTypeLabel),
  ["Slow 2G", "2G", "3G", "4G", "Unknown"],
  "every effective type has its label",
);

// --- number formatting -----------------------------------------------------
eq(formatDownlink(0), "—", "0 Mbps is a dash, not a number");
eq(formatDownlink(-1), "—", "a negative reading is a dash");
eq(formatDownlink(0.5), "500 Kbps", "under 1 Mbps is shown in Kbps");
eq(formatDownlink(0.08), "80 Kbps", "small readings keep their Kbps value");
eq(formatDownlink(1), "1.0 Mbps", "1 Mbps keeps one decimal");
eq(formatDownlink(8.25), "8.3 Mbps", "and larger readings round to one decimal");
eq(formatRtt(0), "—", "0 ms is a dash");
eq(formatRtt(-5), "—", "a negative RTT is a dash");
eq(formatRtt(12.4), "12 ms", "RTT is rounded to whole ms");
eq(formatRtt(12.6), "13 ms", "and rounds up");

// --- quality band and sync advice -----------------------------------------
const info = (patch) => ({
  available: true, type: "wifi", effectiveType: "4g", downlink: 10, rtt: 20, saveData: false, online: true, ...patch,
});
eq(networkQualityBand(info({ effectiveType: "4g" })), 4, "4g is the top band");
eq(networkQualityBand(info({ effectiveType: "3g" })), 3, "3g is band 3");
eq(networkQualityBand(info({ effectiveType: "2g" })), 2, "2g is band 2");
eq(networkQualityBand(info({ effectiveType: "slow-2g" })), 1, "slow-2g is band 1");
eq(networkQualityBand(info({ effectiveType: "unknown", type: "wifi" })), 4, "an unknown effective type on Wi-Fi is still good");
eq(networkQualityBand(info({ effectiveType: "unknown", type: "ethernet" })), 4, "and on Ethernet");
eq(networkQualityBand(info({ effectiveType: "unknown", type: "cellular" })), 0, "but on cellular with no effective type it is not");
eq(networkQualityBand(info({ online: false })), 0, "offline is band 0 whatever the connection says");
eq(networkQualityBand(info({ type: "none" })), 0, "and so is a connection of type none");

eq(isNetworkGoodForSync(info({ effectiveType: "4g" })), true, "4g is good enough to sync");
eq(isNetworkGoodForSync(info({ effectiveType: "2g" })), true, "2g is the floor that still syncs");
eq(isNetworkGoodForSync(info({ effectiveType: "slow-2g" })), false, "slow-2g is not");
eq(isNetworkGoodForSync(info({ online: false, effectiveType: "4g" })), false, "and neither is being offline");

// --- subscription ----------------------------------------------------------
setNavigator({ onLine: true, connection: conn });
let calls = 0;
const unsubscribe = subscribeNetworkInfo(() => { calls += 1; });
eq(conn.count(), 1, "a connection change listener is registered");
eq(win.count(), 2, "and both online and offline listeners");
conn.fire("change");
win.fire("online");
win.fire("offline");
eq(calls, 3, "each event reaches the callback");
unsubscribe();
eq(conn.count(), 0, "unsubscribing removes the connection listener");
eq(win.count(), 0, "and both window listeners");
conn.fire("change");
eq(calls, 3, "after which no event reaches the callback");

// A browser with no connection object still reports online/offline changes.
setNavigator({ onLine: true });
let bare = 0;
const stop = subscribeNetworkInfo(() => { bare += 1; });
eq(win.count(), 2, "without the API the online listeners are still registered");
win.fire("offline");
eq(bare, 1, "and still fire");
stop();
eq(win.count(), 0, "until unsubscribed");

// --- offline advice --------------------------------------------------------
eq(isNetworkGoodForSync({ available: false, type: "unknown", effectiveType: "unknown", downlink: 0, rtt: 0, saveData: false, online: true }), false,
  "an unreadable network is not advertised as good for sync");

if (failures.length) {
  console.error(`test:network-info - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:network-info - ok");
