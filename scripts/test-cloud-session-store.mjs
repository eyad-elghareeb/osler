#!/usr/bin/env node
/**
 * Cloud session store: the storage rules around the access bearer, the refresh
 * token and the cross-tab channel - `npm run test:cloud-session-store`.
 *
 * These helpers were moved out of cloud.ts verbatim. The rules they hold are
 * the ones a refactor can quietly break:
 *  - a corrupted or tampered entry is never trusted (a bad value would send
 *    `Bearer undefined` to the Worker);
 *  - the refresh token never rides along inside the per-tab access session;
 *  - a silent background rotation does not broadcast a "login" to other tabs;
 *  - the legacy localStorage mirror only migrates when it is the sole
 *    credential;
 *  - clear() removes every key it owns and notifies the other tabs unless the
 *    caller asks it not to.
 *
 * Runs the real module against fake storages instead of grepping source.
 */
import { runNpx } from "./lib/npx.mjs";
import { createRequire } from "node:module";

const OUT = "out/.cloud-session-store.cjs";
runNpx(
  ["esbuild", "src/lib/osler/cloud/session-store.ts", "--bundle", "--platform=node", "--format=cjs", `--outfile=${OUT}`, "--log-level=error"],
);

// ─── browser surface ────────────────────────────────────────────────────────
function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
    _map: map,
  };
}

const sessionStorage = makeStorage();
const localStorage = makeStorage();
const dispatched = [];
globalThis.sessionStorage = sessionStorage;
globalThis.localStorage = localStorage;
globalThis.CustomEvent = class {
  constructor(type) {
    this.type = type;
  }
};
/** The module graph under test (storage.ts) touches window and indexedDB at
 *  import time. Neither is exercised by these rules, so they are inert stubs:
 *  the IndexedDB open never settles, which leaves the cache cold and quiet. */
globalThis.indexedDB = { open: () => new Promise(() => {}) };
globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: "visible" };
globalThis.window = {
  dispatchEvent: (e) => void dispatched.push(e.type),
  addEventListener() {},
  removeEventListener() {},
};

/** Every channel opened by the module, so a test can play "the other tab". */
const channels = [];
globalThis.BroadcastChannel = class {
  constructor(name) {
    this.name = name;
    this.sent = [];
    this.listeners = new Set();
    channels.push(this);
  }
  postMessage(msg) {
    this.sent.push(msg);
  }
  addEventListener(type, fn) {
    if (type === "message") this.listeners.add(fn);
  }
  removeEventListener(type, fn) {
    if (type === "message") this.listeners.delete(fn);
  }
  /** Deliver an event as if a sibling tab had posted it. */
  deliver(data) {
    for (const fn of this.listeners) fn({ data });
  }
};

const store = createRequire(import.meta.url)(`../${OUT}`);
const {
  saveCloudSession,
  readStoredCloudSession,
  readCloudSession,
  currentCloudUserId,
  readRefreshToken,
  clearCloudSession,
  subscribeSessionChanges,
  sessionNeedsRefresh,
  REFRESH_AHEAD_MS,
  sessionEpochNow,
  trackRefreshRequest,
  releaseRefreshRequest,
} = store;

const SESSION_KEY = "osler-cloud-session-v1";
const REFRESH_KEY = "osler-cloud-refresh-v1";
const DIRTY_KEY = "osler-dirty-sync-kinds";

const failures = [];
function check(name, cond, detail = "") {
  if (cond) console.log(`  ok   ${name}`);
  else failures.push(`${name}${detail ? ` - ${detail}` : ""}`);
}

const user = { id: "u1", username: "eyad", displayName: "Eyad", role: "user" };
const session = (over = {}) => ({ token: "access-token-1", expiresAt: Date.now() + 3_600_000, user, ...over });
const reset = () => {
  sessionStorage._map.clear();
  localStorage._map.clear();
  for (const c of channels) c.sent.length = 0;
};

// ─── the per-tab access session ─────────────────────────────────────────────
console.log("per-tab access session");
reset();
check("no stored session reads as null", readStoredCloudSession() === null);

sessionStorage.setItem(SESSION_KEY, "{not json");
check("corrupted JSON reads as null", readStoredCloudSession() === null);

sessionStorage.setItem(SESSION_KEY, JSON.stringify({ expiresAt: Date.now() + 1e6, user }));
check("a session with no token is rejected", readStoredCloudSession() === null);

sessionStorage.setItem(SESSION_KEY, JSON.stringify(session({ token: "" })));
check("an empty token is rejected", readStoredCloudSession() === null);

sessionStorage.setItem(SESSION_KEY, JSON.stringify(session()));
check("a well-formed session round-trips", readStoredCloudSession()?.token === "access-token-1");

// ─── the refresh token stays out of the access session ──────────────────────
console.log("refresh token separation");
reset();
saveCloudSession(session({ refreshToken: "r".repeat(40), refreshExpiresAt: Date.now() + 86_400_000 }));
const written = JSON.parse(sessionStorage.getItem(SESSION_KEY));
check("access session written to sessionStorage", written?.token === "access-token-1");
check("refreshToken stripped from the access session", !("refreshToken" in written) && !("refreshExpiresAt" in written));
check("refresh token stored separately", JSON.parse(localStorage.getItem(REFRESH_KEY))?.token === "r".repeat(40));
check("login broadcast to other tabs", channels.some((c) => c.sent.some((m) => m.kind === "login" && m.username === "Eyad")));

reset();
saveCloudSession(session({ token: "access-token-2", refreshToken: "r".repeat(40), refreshExpiresAt: Date.now() + 86_400_000 }), { silent: true });
check("silent save does not broadcast", channels.every((c) => c.sent.length === 0), JSON.stringify(channels.map((c) => c.sent)));

// A plain access-token rotation carries no refresh token: the stored one must
// survive, only its expiry is updated.
const rotatedExpiry = Date.now() + 172_800_000;
saveCloudSession(session({ token: "access-token-3", refreshExpiresAt: rotatedExpiry }), { silent: true });
const keptRefresh = JSON.parse(localStorage.getItem(REFRESH_KEY));
check("rotation keeps the stored refresh token", keptRefresh?.token === "r".repeat(40));
check("rotation updates the refresh expiry", keptRefresh?.expiresAt === rotatedExpiry);

// ─── refresh token validation ───────────────────────────────────────────────
console.log("refresh token validation");
reset();
localStorage.setItem(REFRESH_KEY, JSON.stringify({ token: "short", expiresAt: 0 }));
check("a token shorter than 32 chars is ignored", readRefreshToken() === null);

localStorage.setItem(REFRESH_KEY, JSON.stringify({ token: "r".repeat(40), expiresAt: Date.now() - 1 }));
check("an expired token is ignored", readRefreshToken() === null);

localStorage.setItem(REFRESH_KEY, "{nope");
check("corrupted refresh JSON is ignored", readRefreshToken() === null);

localStorage.setItem(REFRESH_KEY, JSON.stringify({ token: "r".repeat(40), expiresAt: Date.now() + 1e6 }));
check("a valid token is returned", readRefreshToken() === "r".repeat(40));

// ─── legacy mirror migration ────────────────────────────────────────────────
console.log("legacy mirror migration");
reset();
localStorage.setItem(SESSION_KEY, JSON.stringify(session({ token: "legacy-token" })));
check("legacy mirror migrates when it is the only credential", readStoredCloudSession()?.token === "legacy-token");
check("migrated into sessionStorage", JSON.parse(sessionStorage.getItem(SESSION_KEY))?.token === "legacy-token");
check("mirror removed from localStorage", localStorage.getItem(SESSION_KEY) === null);

reset();
localStorage.setItem(SESSION_KEY, JSON.stringify(session({ token: "legacy-token" })));
localStorage.setItem(REFRESH_KEY, JSON.stringify({ token: "r".repeat(40), expiresAt: Date.now() + 1e6 }));
check("mirror ignored when a refresh token exists", readStoredCloudSession() === null);
check("mirror still removed", localStorage.getItem(SESSION_KEY) === null);

reset();
localStorage.setItem(SESSION_KEY, JSON.stringify(session({ expiresAt: Date.now() - 1 })));
check("an expired mirror is not migrated", readStoredCloudSession() === null);

// ─── clear ──────────────────────────────────────────────────────────────────
console.log("clear");
reset();
saveCloudSession(session({ refreshToken: "r".repeat(40), refreshExpiresAt: Date.now() + 1e6 }));
localStorage.setItem(DIRTY_KEY, JSON.stringify(["notes"]));
clearCloudSession();
check("access session removed", sessionStorage.getItem(SESSION_KEY) === null);
check("refresh token removed", localStorage.getItem(REFRESH_KEY) === null);
check("dirty-kinds mirror removed", localStorage.getItem(DIRTY_KEY) === null);
check("logout broadcast", channels.some((c) => c.sent.some((m) => m.kind === "logout")));

saveCloudSession(session({ refreshToken: "r".repeat(40), refreshExpiresAt: Date.now() + 1e6 }));
reset();
clearCloudSession({ notify: "none" });
check("notify:none stays silent", channels.every((c) => c.sent.length === 0));

// ─── expiry window ──────────────────────────────────────────────────────────
console.log("refresh window");
check("null session needs no refresh", sessionNeedsRefresh(null) === false);
check("session inside the window needs refresh", sessionNeedsRefresh(session({ expiresAt: Date.now() + 60_000 })) === true);
check("session outside the window does not", sessionNeedsRefresh(session({ expiresAt: Date.now() + REFRESH_AHEAD_MS + 60_000 })) === false);

// ─── cross-tab channel ──────────────────────────────────────────────────────
console.log("cross-tab channel");
reset();
const seen = [];
const unsubscribe = subscribeSessionChanges((kind, username) => seen.push([kind, username]));
const channel = channels[0];
check("subscription opened a channel", Boolean(channel), "no BroadcastChannel was created");
if (channel) {
  channel.deliver({ kind: "expired", username: null });
  check("an expired event is delivered", seen.length === 1 && seen[0][0] === "expired");
  channel.deliver({ kind: "bogus" });
  channel.deliver(null);
  check("unknown payloads are ignored", seen.length === 1);
  unsubscribe();
  channel.deliver({ kind: "logout", username: "Eyad" });
  check("unsubscribe stops delivery", seen.length === 1);
}

// ─── readCloudSession ───────────────────────────────────────────────────────
console.log("readCloudSession");
reset();
sessionStorage.setItem(SESSION_KEY, JSON.stringify(session({ expiresAt: Date.now() - 1 })));
check("an expired access session is not returned", readCloudSession() === null);
reset();
sessionStorage.setItem(SESSION_KEY, JSON.stringify(session()));
check("a live access session is returned", readCloudSession()?.token === "access-token-1");

// currentCloudUserId: the account-binding door for plugin persistence.
// It reads the per-tab sessionStorage session — a localStorage copy of
// the same key (the removed legacy mirror) must never name the account
// when a refresh token exists, and expiry reads as signed out.
console.log("currentCloudUserId");
reset();
check("signed out reads as null", currentCloudUserId() === null);
sessionStorage.setItem(SESSION_KEY, JSON.stringify(session()));
check("live session names its account", currentCloudUserId() === "u1");
reset();
localStorage.setItem(SESSION_KEY, JSON.stringify(session()));
localStorage.setItem(REFRESH_KEY, JSON.stringify({ token: "r".repeat(40), expiresAt: Date.now() + 1e6 }));
check("localStorage mirror alone does not name an account", currentCloudUserId() === null);
reset();
sessionStorage.setItem(SESSION_KEY, JSON.stringify(session({ expiresAt: Date.now() - 1 })));
check("expired session reads as signed out", currentCloudUserId() === null);
check("account scope set on read", dispatched.includes("osler-account-scope-changed"), JSON.stringify(dispatched));

// ─── rotation epoch and abort ───────────────────────────────────────────────
// `persistRotatedSession` refuses to write when the epoch moved while its
// request was in flight, and `clearCloudSession` aborts what is still running.
// Between them, a rotation that lands after a sign-out cannot restore the
// session the user just ended - the bug that showed up as "the login page is
// showing while the bearer is still in storage".
console.log("rotation epoch");
reset();
const epochAtStart = sessionEpochNow();
saveCloudSession(session());
check("a real sign-in moves the epoch", sessionEpochNow() > epochAtStart, `${epochAtStart} -> ${sessionEpochNow()}`);
const epochAfterLogin = sessionEpochNow();
saveCloudSession(session(), { silent: true });
check("a silent rotation does not move it", sessionEpochNow() === epochAfterLogin);

const rotation = new AbortController();
trackRefreshRequest(rotation);
check("a tracked refresh starts unaborted", rotation.signal.aborted === false);
releaseRefreshRequest(rotation);
clearCloudSession();
check("an untracked refresh is not aborted by sign-out", rotation.signal.aborted === false);

const inFlight = new AbortController();
trackRefreshRequest(inFlight);
clearCloudSession();
check("sign-out aborts the refresh in flight", inFlight.signal.aborted === true);
check("sign-out moves the epoch", sessionEpochNow() > epochAfterLogin);

const epochAfterLogout = sessionEpochNow();
saveCloudSession(session());
check("signing back in moves it again", sessionEpochNow() > epochAfterLogout,
  "a rotation started before the new sign-in must not write over it");

if (failures.length) {
  console.error(`\ntest:cloud-session-store - FAILED (${failures.length})`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("\nOK  - cloud session store keeps its storage rules");
