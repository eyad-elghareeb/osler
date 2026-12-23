#!/usr/bin/env node
/**
 * Analytics path normalisation: `npm run test:analytics-path`.
 *
 * `normalizePath` in `src/lib/osler/analytics.ts` is the only thing standing
 * between a real URL and the analytics table: it strips the query, the hash,
 * control characters and every identifying segment (uuids, numeric ids, emails,
 * JWTs, long tokens) before the path is sent. When it misses a case nobody
 * sees it happen — the id of a pack someone is studying, or an address that
 * ended up in a URL, simply travels to the server.
 *
 * These assertions pin each rule and the order they run in, plus the boundary
 * either side of it (19 hex characters stay, 20 are replaced).
 */
import { createRequire } from "node:module";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/lib/osler/analytics.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.analytics.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { normalizePath, isBenignJsError } = requireBundle("../out/.analytics.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

// --- shape -----------------------------------------------------------------
eq(normalizePath(""), "/", "an empty path is the root");
eq(normalizePath("/"), "/", "the root stays the root");
eq(normalizePath("qbank"), "/qbank", "a missing leading slash is added");
eq(normalizePath("//qbank///hub//"), "/qbank/hub", "repeated and trailing slashes are collapsed");
eq(normalizePath("/qbank?uid=abc#top"), "/qbank", "the query and the hash are dropped");
eq(normalizePath("/a\nb\tc\u0000d"), "/abcd", "control characters are stripped");
eq(normalizePath("/\u0000"), "/", "a path of control characters only is the root");
eq(normalizePath("/\u0645\u0642\u0627\u0644\u0627\u062a/\u0627\u0644\u0642\u0644\u0628"), "/\u0645\u0642\u0627\u0644\u0627\u062a/\u0627\u0644\u0642\u0644\u0628", "an Arabic path is kept as written");

// --- identifying segments --------------------------------------------------
eq(normalizePath("/admin/content/9f8e7d6c-1234-4a5b-8c9d-0e1f2a3b4c5d"), "/admin/content/:id", "a uuid becomes :id");
eq(normalizePath("/qbank/0123456789abcdef0123"), "/qbank/:id", "a 20-character hex id becomes :id");
eq(normalizePath("/qbank/0123456789abcdef012"), "/qbank/0123456789abcdef012", "a 19-character hex id is left alone");
eq(normalizePath("/qbank/42"), "/qbank/:n", "a numeric segment becomes :n");
eq(normalizePath("/qbank/42/notes/7"), "/qbank/:n/notes/:n", "every numeric segment is replaced");
eq(normalizePath("/qbank/42x"), "/qbank/42x", "a segment that only starts with digits is not numeric");
eq(normalizePath("/users/john@example.com"), "/users/:email", "an email segment becomes :email");
eq(normalizePath("/users/john%40example.com"), "/users/john%40example.com", "an encoded email is not decoded here, and is not an email segment");
eq(normalizePath("/callback/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"), "/callback/:token", "a JWT becomes :token");
eq(normalizePath(`/share/${"Z".repeat(48)}`), "/share/:token", "a long base64-like segment becomes :token");
eq(normalizePath(`/share/${"Z".repeat(39)}`), `/share/${"Z".repeat(39)}`, "a 39-character segment is below the token threshold");
eq(normalizePath(`/share/${"A".repeat(48)}`), "/share/:id", "an all-hex segment is caught by the id rule first");
eq(normalizePath(`/library/pack/${"Z".repeat(48)}`), "/library/pack/:token", "a token is replaced without eating the route that leads to it");
eq(normalizePath(`/qbank/hub/${"9".repeat(40)}`), "/qbank/hub/:id", "a long numeric run is an id, and the route in front of it survives");

// A long run of digits is a hex id, and the id rule runs first: worth pinning
// so a reordering of the rules is a test failure rather than a silent change.
eq(normalizePath("/x/1234567890123456789012"), "/x/:id", "a 22-digit run is caught by the id rule, not the numeric one");

// --- the whole thing -------------------------------------------------------
eq(
  normalizePath("/admin/content/9f8e7d6c-1234-4a5b-8c9d-0e1f2a3b4c5d/edit?tab=2#top"),
  "/admin/content/:id/edit",
  "a realistic admin URL keeps its shape and loses everything identifying",
);
eq(
  normalizePath("/qbank/session/42/review?attempt=abc"),
  "/qbank/session/:n/review",
  "a realistic qbank URL keeps its shape",
);

// --- stability -------------------------------------------------------------
const samples = [
  "/qbank", "/qbank/:n", "/admin/content/:id", "/users/:email", "/a/b/c", "/",
];
for (const sample of samples) {
  eq(normalizePath(sample), sample, `normalising an already-normalised path is a no-op: ${sample}`);
}

// --- benign js_error notices ------------------------------------------------
// The ResizeObserver loop notice the admin analytics panel was showing: a
// browser delivery notice, not a defect, so it must never reach js_error.
// A real failure that merely mentions resizing must still be recorded.
eq(isBenignJsError("ResizeObserver loop completed with undelivered notifications."), true, "the ResizeObserver loop notice is benign");
eq(isBenignJsError("ResizeObserver loop limit exceeded"), true, "the older Chrome wording is benign");
eq(isBenignJsError("Skipping view transition because skipTransition() was called"), true, "a view-transition skip is benign");
eq(isBenignJsError("Cannot read properties of undefined (reading 'ethereum')"), true, "an extension global failure is benign");
eq(isBenignJsError("ResizeObserver is not defined"), false, "a real ResizeObserver failure is recorded");
eq(isBenignJsError("TypeError: chart data is not iterable"), false, "a real chart failure is recorded");
eq(isBenignJsError(""), false, "an empty message is not classified benign");

if (failures.length) {
  console.error(`test:analytics-path - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:analytics-path - ok");
