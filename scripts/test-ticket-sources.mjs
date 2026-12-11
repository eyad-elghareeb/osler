#!/usr/bin/env node
/**
 * Ticket source allowlists: `npm run test:ticket-sources`.
 *
 * A support ticket carries a `source` that the worker validates against its own
 * copy of the list. The two copies live on opposite sides of an HTTP boundary
 * and cannot check each other at runtime, so a drift is silent: the worker
 * normalises the unknown value to null, the whole payload is refused with
 * "Invalid ticket payload", and the user sees a generic failure with nothing
 * pointing at the allowlist. This pins the client copy to the worker's.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runNpx } from "./lib/npx.mjs";

runNpx([
  "esbuild", "src/lib/osler/support-ticket-sources.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.ticket-sources-client.cjs", "--log-level=error",
]);
runNpx([
  "esbuild", "cloudflare/worker/src/support-ticket-sources.ts", "--bundle", "--platform=node", "--format=cjs",
  "--outfile=out/.ticket-sources-worker.cjs", "--log-level=error",
]);

const requireBundle = createRequire(import.meta.url);
const { TICKET_SOURCES } = requireBundle("../out/.ticket-sources-client.cjs");
const { TICKET_SOURCE_VALUES, asTicketSource } = requireBundle("../out/.ticket-sources-worker.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};
const ok = (value, label) => { if (!value) failures.push(`${label}: expected truthy, got ${JSON.stringify(value)}`); };

/** Pull the array literal out of a source file, so a value added to only one
 *  side is caught even if the other side's constant is renamed. */
const listInSource = (path, name) => {
  const source = readFileSync(path, "utf-8");
  const match = source.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\]`));
  if (!match) return null;
  return [...match[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]);
};

const CLIENT_PATH = "src/lib/osler/support-ticket-sources.ts";
const WORKER_PATH = "cloudflare/worker/src/support-ticket-sources.ts";

// --- the client list -------------------------------------------------------
ok(TICKET_SOURCES.length > 0, "the client has a source list");
eq(new Set(TICKET_SOURCES).size, TICKET_SOURCES.length, "with no duplicates");
for (const source of TICKET_SOURCES) {
  ok(typeof source === "string" && source.length > 0, `${source}: is a non-empty string`);
  eq(source, source.toLowerCase(), `${source}: is lower case`);
  ok(!/\s/.test(source), `${source}: has no whitespace`);
}

// --- the two files agree ---------------------------------------------------
eq(listInSource(CLIENT_PATH, "TICKET_SOURCES"), [...TICKET_SOURCES], "the client file's literal matches what the module exports");
const workerList = listInSource(WORKER_PATH, "TICKET_SOURCE_VALUES");
ok(workerList, "the worker file still declares its list where this test can read it");
eq([...TICKET_SOURCES], workerList, "the client and the worker offer exactly the same sources, in the same order");

// --- the worker's validator agrees with the client -------------------------
for (const source of TICKET_SOURCES) {
  eq(asTicketSource(source), source, `the worker accepts "${source}"`);
}
for (const value of ["", "settings ", "Settings", "notes", "unknown", "library\n"]) {
  eq(asTicketSource(value), null, `the worker refuses ${JSON.stringify(value)}`);
}
eq(asTicketSource(undefined), null, "and refuses a missing source");
eq(asTicketSource(42), null, "and a non-string");

if (failures.length) {
  console.error(`test:ticket-sources - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:ticket-sources - ok");
