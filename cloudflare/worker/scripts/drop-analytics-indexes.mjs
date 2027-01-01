#!/usr/bin/env node
// One-time index retirement for analytics_events.
//
// WHY THIS IS A SCRIPT AND NOT A MIGRATION: D1 bills INDEX MAINTENANCE as rows
// written. analytics_events carried 5 secondary indexes, so an insert billed
// ~6.4 rows written against a free tier of 100K/day (account-wide, hard-failing
// since 2026-09-01). Three of those indexes serve no query (see memory #311);
// dropping them takes an insert from ~6.4 to ~4 rows written.
//
// But Cloudflare documents DDL as "may contribute a mix of read rows and write
// rows" and does not say how many, and DROP INDEX on a 200K-row table could in
// principle bill the index's entries. A migration (or the worker's per-isolate
// schema bootstrap) would spend that blind, on whatever day a deploy happened to
// run. This script instead drops ONE index per statement and prints D1's own
// reported rows_written after each, so the bill is observed before the next one
// is paid — and it stops by itself if a single drop turns out to be expensive.
//
// USAGE (from cloudflare/worker):
//   node scripts/drop-analytics-indexes.mjs                    # dry run: list what exists
//   node scripts/drop-analytics-indexes.mjs --confirm          # drop all three, measured
//   node scripts/drop-analytics-indexes.mjs --confirm --max-writes 5000
//   node scripts/drop-analytics-indexes.mjs --confirm --only analytics_events_path
//
// OVERRIDES: --db <name|id> (default osler-telemetry), --config <toml>,
// --local (default is --remote), --max-writes <n> (default 25000).
//
// RUN IT ON A FRESH UTC DAY: free-tier counters reset at 00:00 UTC, and the run
// is irreversible (an index can be recreated, but only by paying for the CREATE).

import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

/** See backfill-analytics-day-stats.mjs for why this resolves wrangler's dist
 *  CLI directly: bin/wrangler.js inherits stdio (so --json cannot be captured)
 *  and npx needs a shell on Windows (which splits SQL on its spaces). */
function wranglerCommand(args) {
  try {
    const pkg = require.resolve("wrangler/package.json");
    const cli = path.join(path.dirname(pkg), "wrangler-dist", "cli.js");
    return [process.execPath, ["--no-warnings", cli, ...args]];
  } catch {
    return ["npx", ["--no-install", "wrangler", ...args], process.platform === "win32"];
  }
}

/**
 * The three indexes no query serves, in drop order.
 *
 * - type_metric_time (event_type, metric_name, created_at): the metric and path
 *   filters in the admin panel run inside a small typed, time-bounded window,
 *   which (event_type, created_at) already narrows.
 * - session (session_id): session_id is only ever COUNT(DISTINCT)-ed over a
 *   bounded window, which the created_at index serves.
 * - path (path): the error panel groups paths over a bounded window too.
 */
const RETIRE = [
  { name: "analytics_events_type_metric_time", saves: "metric/type composite" },
  { name: "analytics_events_session", saves: "session_id lookup" },
  { name: "analytics_events_path", saves: "path lookup" },
];

const DEFAULT_MAX_WRITES = 25_000;

function parseArgs(argv) {
  const opts = { confirm: false, remote: true, db: "osler-telemetry", config: null, only: null, maxWrites: DEFAULT_MAX_WRITES };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--confirm") opts.confirm = true;
    else if (arg === "--local") opts.remote = false;
    else if (arg === "--db") opts.db = argv[++i];
    else if (arg === "--config") opts.config = argv[++i];
    else if (arg === "--only") opts.only = argv[++i];
    else if (arg === "--max-writes") opts.maxWrites = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isFinite(opts.maxWrites) || opts.maxWrites < 0) throw new Error("--max-writes must be a number >= 0");
  return opts;
}

async function d1(sql, opts) {
  const args = ["d1", "execute", opts.db, opts.remote ? "--remote" : "--local", "--json", "--command", sql];
  if (opts.config) args.push("--config", opts.config);
  let raw;
  try {
    const [cmd, argv, shell] = wranglerCommand(args);
    ({ stdout: raw } = await execFileAsync(cmd, argv, { ...(shell ? { shell: true } : {}), maxBuffer: 32 * 1024 * 1024 }));
  } catch (error) {
    throw new Error(`wrangler d1 execute failed:\n${(error.stderr || error.stdout || error.message || "").trim()}`);
  }
  const start = raw.indexOf("[");
  if (start < 0) throw new Error(`Unexpected wrangler output:\n${raw.slice(0, 400)}`);
  const first = JSON.parse(raw.slice(start))[0];
  if (first?.success === false) throw new Error(`Statement failed: ${JSON.stringify(first).slice(0, 400)}`);
  return { rows: first?.results ?? [], read: Number(first?.meta?.rows_read) || 0, written: Number(first?.meta?.rows_written) || 0 };
}

function printHelp() {
  process.stdout.write(`Retire the three unserved analytics_events indexes, one measured statement at a time.

  --confirm           actually drop them (default: dry run, lists what exists)
  --only <name>       drop a single index by name
  --max-writes N      abort before the next drop if one cost more than N rows written (default ${DEFAULT_MAX_WRITES})
  --db <name|id>      target database (default osler-telemetry)
  --config <toml>     wrangler config file
  --local             use the local D1 instead of --remote
`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return printHelp();

  const wanted = opts.only ? RETIRE.filter((i) => i.name === opts.only) : RETIRE;
  if (wanted.length === 0) throw new Error(`--only ${opts.only} is not one of: ${RETIRE.map((i) => i.name).join(", ")}`);

  process.stdout.write(`\nanalytics_events index retirement\n  database : ${opts.db} (${opts.remote ? "remote" : "local"})\n  mode     : ${opts.confirm ? "DROP" : "dry run (pass --confirm to drop)"}\n\n`);

  const existing = await d1("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'analytics_events' ORDER BY name", opts);
  const present = new Set(existing.rows.map((r) => r.name));
  const targets = wanted.filter((i) => present.has(i.name));
  for (const index of wanted) {
    process.stdout.write(`  ${present.has(index.name) ? "present" : "already gone"}  ${index.name.padEnd(34)} (${index.saves})\n`);
  }
  // Anything beyond these three staying put is fine — say so, so a future
  // reader does not "tidy up" an index a panel does depend on.
  const others = [...present].filter((n) => !RETIRE.some((i) => i.name === n));
  if (others.length) process.stdout.write(`\n  kept (still served): ${others.join(", ")}\n`);

  if (targets.length === 0) return process.stdout.write("\n  nothing to drop.\n\n");
  if (!opts.confirm) return process.stdout.write(`\n  would drop ${targets.length} index(es). Re-run with --confirm.\n\n`);

  let spentWrites = 0;
  for (const index of targets) {
    const result = await d1(`DROP INDEX IF EXISTS ${index.name}`, opts);
    spentWrites += result.written;
    process.stdout.write(`  dropped ${index.name.padEnd(34)} rows_written=${result.written.toLocaleString()}\n`);
    if (result.written > opts.maxWrites) {
      throw new Error(
        `${index.name} cost ${result.written.toLocaleString()} rows written, above --max-writes ${opts.maxWrites.toLocaleString()}. ` +
        "Stopped before the remaining drops; re-run on a fresh UTC day (or raise --max-writes if that cost was acceptable).",
      );
    }
  }

  const after = await d1("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'analytics_events' ORDER BY name", opts);
  process.stdout.write(
    `\n  done — ${targets.length} index(es) dropped, ${spentWrites.toLocaleString()} rows written total.\n` +
    `  remaining: ${after.rows.map((r) => r.name).join(", ") || "(none)"}\n` +
    `  an event insert now bills ~4 rows written instead of ~6.4.\n\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`\n  FAILED: ${error.message}\n\n`);
  process.exitCode = 1;
});
