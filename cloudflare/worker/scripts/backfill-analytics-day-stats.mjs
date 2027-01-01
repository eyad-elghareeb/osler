#!/usr/bin/env node
// One-time backfill: analytics_day_stats (per-day distinct tab counts).
//
// WHY: the admin analytics overview sums per-day distinct sessions from
// analytics_day_stats instead of scanning every raw event in range (the
// unbounded COUNT(DISTINCT session_id) that read ~100K rows per 30d call —
// see memory #311 / commit 9e544e4). The table only starts collecting on the
// first cron run after deploy, so range totals for earlier days report 0
// sessions even though their raw events are still inside the 30-day window.
// This script fills those days from the raw rows that are still retained.
//
// WHAT IT COSTS: one indexed range scan per day (~that day's event rows, read
// against the free tier's 5M rows-read/day) and ONE row written per day
// (upsert into analytics_day_stats). It never touches analytics_events,
// analytics_daily, or the rollup marker, so it cannot disturb the hourly cron.
//
// SAFETY DEFAULTS: dry run unless --write is passed; --remote unless --local;
// skips days already recorded (unless --force); upserts with MAX() so a day can
// never be lowered; stops on the first wrangler failure instead of half-writing
// a range. Idempotent — re-running it is always safe.
//
// USAGE (from cloudflare/worker):
//   node scripts/backfill-analytics-day-stats.mjs                 # dry run, last 30 days
//   node scripts/backfill-analytics-day-stats.mjs --write         # apply
//   node scripts/backfill-analytics-day-stats.mjs --days 7 --write
//   node scripts/backfill-analytics-day-stats.mjs --from 2026-09-28 --to 2026-10-29 --write
//
// OVERRIDES: --db <name|id> (default osler-telemetry), --config <toml>,
// --local (default is --remote).

import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

/**
 * Resolve wrangler's real CLI entry (wrangler-dist/cli.js) and run it with THIS
 * node binary. Two traps this avoids:
 *  - `bin/wrangler.js` inherits stdio from a child process, so its output can
 *    never be captured for the `--json` parse.
 *  - going through `npx` needs `shell: true` on Windows, and a shell splits
 *    the SQL argument on its spaces ("Unknown arguments: name, FROM, …").
 */
function wranglerCommand(args) {
  try {
    // Resolve through wrangler's package.json: its "exports" map does not
    // expose wrangler-dist/cli.js as a subpath, so resolving it directly throws.
    const pkg = require.resolve("wrangler/package.json");
    const cli = path.join(path.dirname(pkg), "wrangler-dist", "cli.js");
    return [process.execPath, ["--no-warnings", cli, ...args]];
  } catch {
    return ["npx", ["--no-install", "wrangler", ...args], process.platform === "win32"];
  }
}

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 30;

function parseArgs(argv) {
  const opts = {
    write: false,
    remote: true,
    force: false,
    db: "osler-telemetry",
    config: null,
    days: DEFAULT_DAYS,
    from: null,
    to: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--write") opts.write = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--local") opts.remote = false;
    else if (a === "--remote") opts.remote = true;
    else if (a === "--db") opts.db = argv[++i];
    else if (a === "--config") opts.config = argv[++i];
    else if (a === "--days") opts.days = Number(argv[++i]);
    else if (a === "--from") opts.from = argv[++i];
    else if (a === "--to") opts.to = argv[++i];
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function isoDay(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

function dayStart(iso) {
  const t = Date.parse(`${iso}T00:00:00.000Z`);
  if (!Number.isFinite(t)) throw new Error(`Not a UTC date (YYYY-MM-DD): ${iso}`);
  return t;
}

/**
 * Run one statement through wrangler.
 *
 * Returns the statement's rows plus D1's own billing counters for the call, so
 * the script can report exactly what it spent against the free tier.
 *
 * `--command` (not `--file`) because file mode answers with a summary instead
 * of the SELECT rows. That needs no shell — the CLI runs directly under node —
 * so a SQL string with spaces survives intact.
 */
async function d1(sql, opts) {
  const args = ["d1", "execute", opts.db, opts.remote ? "--remote" : "--local", "--json", "--command", sql];
  if (opts.config) args.push("--config", opts.config);
  let raw;
  try {
    const [cmd, argv, shell] = wranglerCommand(args);
    ({ stdout: raw } = await execFileAsync(cmd, argv, {
      ...(shell ? { shell: true } : {}),
      maxBuffer: 32 * 1024 * 1024,
    }));
  } catch (error) {
    const detail = (error.stderr || error.stdout || error.message || "").trim();
    throw new Error(`wrangler d1 execute failed:\n${detail}`);
  }
  // wrangler prints a banner before the JSON payload on some versions.
  const start = raw.indexOf("[");
  if (start < 0) throw new Error(`Unexpected wrangler output:\n${raw.slice(0, 400)}`);
  const parsed = JSON.parse(raw.slice(start));
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (first?.success === false) throw new Error(`Statement failed: ${JSON.stringify(first).slice(0, 400)}`);
  return {
    rows: first?.results ?? [],
    read: Number(first?.meta?.rows_read) || 0,
    written: Number(first?.meta?.rows_written) || 0,
  };
}

function printHelp() {
  process.stdout.write(`Backfill analytics_day_stats from retained raw events.

  --write          apply the upserts (default: dry run)
  --force          recompute days that already have a recorded count
  --days N         how many closed days back to cover (default ${DEFAULT_DAYS})
  --from YYYY-MM-DD --to YYYY-MM-DD   explicit UTC day range (inclusive start)
  --db <name|id>   target database (default osler-telemetry)
  --config <toml>  wrangler config file
  --local          use the local D1 instead of --remote
`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return printHelp();

  const todayIso = isoDay(Date.now());
  const todayStart = dayStart(todayIso);
  // Closed days only: the hourly cron finalizes today (and recomputes from the
  // persisted marker), so writing today here would be overwritten harmlessly —
  // but skipping it keeps the script strictly additive.
  const toIso = opts.to ?? todayIso;
  const toStart = dayStart(toIso);
  const fromIso = opts.from ?? isoDay(todayStart - opts.days * DAY_MS);
  const fromStart = dayStart(fromIso);
  if (toStart < fromStart) throw new Error("--to is before --from");
  if (toStart > todayStart) throw new Error("--to is in the future; only closed days are backfilled");

  process.stdout.write(
    `\nanalytics_day_stats backfill\n` +
    `  database : ${opts.db} (${opts.remote ? "remote" : "local"})\n` +
    `  range    : ${fromIso} .. ${isoDay(toStart > todayStart ? todayStart : toStart)} (closed days)\n` +
    `  mode     : ${opts.write ? "WRITE" : "dry run (pass --write to apply)"}\n\n`,
  );

  // Schema guard: on an instance that has not run the new worker yet, the new
  // tables do not exist. Fail loudly instead of writing into nothing. Note the
  // CORE database still carries legacy analytics_events/daily_counters tables
  // from before the telemetry shard split, so "the table is missing" here does
  // not prove the db name is wrong — the message says both.
  const tables = await d1(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('analytics_events', 'analytics_day_stats') ORDER BY name",
    opts,
  );
  const have = new Set(tables.rows.map((r) => r.name));
  if (!have.has("analytics_events")) {
    throw new Error(`${opts.db} has no analytics_events table — is that the telemetry shard? (default: osler-telemetry)`);
  }
  if (!have.has("analytics_day_stats")) {
    throw new Error(
      `analytics_day_stats is missing on ${opts.db}. Deploy the worker once (the shard bootstrap creates it) ` +
      "and re-run; the migration also ships as migrations-telemetry/0005_analytics_presence.sql. " +
      "If you passed --db, check it: the core database keeps legacy analytics tables from before the shard split, " +
      "and this script belongs on the telemetry shard (osler-telemetry).",
    );
  }

  // What is already recorded, so re-runs only touch what changed (and --force
  // can recompute a day whose raw rows grew after the cron finalized it).
  const existingRows = await d1(
    `SELECT day, sessions FROM analytics_day_stats WHERE day >= '${fromIso}' AND day < '${toIso}'`,
    opts,
  );
  const existing = new Map(existingRows.rows.map((r) => [r.day, Number(r.sessions) || 0]));

  // Today's write counters, surfaced so the operator can see the budget this
  // run is spending (each day costs 1 row written).
  const counters = await d1(
    `SELECT name, n FROM daily_counters WHERE day = '${todayIso}' ORDER BY name`,
    opts,
  ).catch(() => ({ rows: [] }));
  if (counters.rows.length) {
    process.stdout.write("  today's write counters: " + counters.rows.map((c) => `${c.name}=${c.n}`).join(", ") + "\n\n");
  }

  let processed = 0;
  let written = 0;
  let skipped = 0;
  let totalSessions = 0;
  let rowsRead = 0;
  let rowsWritten = 0;
  const startedAt = Date.now();

  for (let dayStartTs = fromStart; dayStartTs < toStart; dayStartTs += DAY_MS) {
    const day = isoDay(dayStartTs);
    const end = dayStartTs + DAY_MS;
    if (existing.has(day) && !opts.force) {
      skipped += 1;
      continue;
    }
    // One indexed range scan against (created_at) — only this day's rows.
    const counted = await d1(
      `SELECT COUNT(DISTINCT session_id) AS sessions, COUNT(*) AS events
         FROM analytics_events
        WHERE created_at >= ${dayStartTs} AND created_at < ${end}`,
      opts,
    );
    rowsRead += counted.read;
    rowsWritten += counted.written;
    const row = counted.rows[0] ?? {};
    const sessions = Number(row.sessions) || 0;
    const events = Number(row.events) || 0;
    processed += 1;
    totalSessions += sessions;

    if (events === 0) {
      process.stdout.write(`  ${day}  no retained events — skipped\n`);
      continue;
    }
    if (!opts.write) {
      process.stdout.write(`  ${day}  ${events} events, ${sessions} distinct tabs (dry run)\n`);
      continue;
    }
    // MAX() so a re-run can never lower a day the cron already recorded.
    const upsert = await d1(
      `INSERT INTO analytics_day_stats (day, sessions) VALUES ('${day}', ${sessions})
       ON CONFLICT(day) DO UPDATE SET sessions = MAX(sessions, excluded.sessions)`,
      opts,
    );
    rowsRead += upsert.read;
    rowsWritten += upsert.written;
    written += 1;
    process.stdout.write(`  ${day}  ${events} events → ${sessions} distinct tabs  written\n`);
  }

  const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
  process.stdout.write(
    `\n  done in ${secs}s — ${processed} day(s) scanned, ${written} written, ${skipped} already recorded\n` +
    `  distinct tabs summed: ${totalSessions}\n` +
    `  D1 reported: ${rowsRead.toLocaleString()} rows read, ${rowsWritten.toLocaleString()} rows written\n` +
    (opts.write ? "" : "  (dry run — nothing was written; re-run with --write)\n") +
    `\n  Note: range totals before ${fromIso} stay 0 (raw rows already pruned); that is expected.\n\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`\n  FAILED: ${error.message}\n\n`);
  process.exitCode = 1;
});
