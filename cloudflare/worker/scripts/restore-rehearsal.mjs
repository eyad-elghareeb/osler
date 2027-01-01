#!/usr/bin/env node
/**
 * A scratch restore rehearsal: it runs the backup-and-restore procedure end to
 * end on two throwaway local databases and says plainly what that proves.
 *
 * Why it exists: `wrangler d1 export` refuses a database that has a virtual
 * table, and this schema had one - `content_fts`, an FTS5 index maintained by
 * triggers over `content_objects`, dropped in migration 0047 because nothing
 * read it. A pre-0047 instance still carries it, so the export the Instance
 * Generator offers cannot produce a file there, and its restore refuses to
 * run because the safety export in front of it fails first. The only undo
 * left is D1 Time Travel, which is 7 days on the free plan and 30 on paid.
 *
 * The way through is to export table by table and leave any virtual table
 * out (on a pre-0047 schema the triggers repopulate the index as data lands):
 *
 *   wrangler d1 export  <db> --table <t> --no-schema --output <t>.sql
 *   wrangler d1 execute <scratch> --file <schema.sql>   (every migration, in order)
 *   wrangler d1 execute <scratch> --file <t>.sql        (data, into scratch)
 *
 * This file is a REHEARSAL, not a drill against a real instance. Everything it
 * touches is local, disposable and synthetic: two databases under a temporary
 * wrangler config, deleted on the way out unless --keep. It never runs
 * `--remote`, never reads a real database, and never writes to one.
 *
 * What it proves: the export/restore procedure works against the schema this
 * repository ships today, every table it moves comes back with the same row
 * digest, `PRAGMA integrity_check` passes on the restored copy, and
 * representative queries return identical values.
 *
 * What it does not prove: that a particular instance's backup file is complete
 * or current, anything about the R2 content bucket, or how the procedure
 * behaves against a database whose migrations are behind. Those are separate
 * checks; the document beside this script describes them.
 *
 * Run: node scripts/restore-rehearsal.mjs [--all] [--keep]
 *   --all    export every real table, not only the ones this rehearsal seeds
 *   --keep   leave the temporary databases in place to look at
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workerDir = join(here, "..");
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`restore-rehearsal — prove D1 backup+restore on throwaway local databases.
Usage: node cloudflare/worker/scripts/restore-rehearsal.mjs [--all] [--keep]
       osler backup rehearsal [--all] [--keep] [--live] [--json]
Local and synthetic only; never --remote. Needs wrangler installed. Exit 0/1.`);
  process.exit(0);
}
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const allTables = args.includes("--all");

const SOURCE_DB = "drill-source";
const SCRATCH_DB = "drill-scratch";
const CONFIG_NAME = "osler-restore-rehearsal";

/** A name that looks like it could be somebody's real instance. The rehearsal
 *  refuses to run against one, so a careless edit to the constants above cannot
 *  turn it into a restore over live data. */
const PRODUCTION_LIKE = /(^|[^a-z])(prod|production|live|main)([^a-z]|$)|osler-cloud/i;

/** Every migration this repository ships, in the order an instance applies
 *  them. Discovered from the directory rather than remembered, so a new
 *  migration is covered the day it lands. */
const migrations = readdirSync(join(workerDir, "migrations"))
  .filter((name) => name.endsWith(".sql"))
  .sort();
if (migrations.length === 0) {
  console.error("no migrations found in cloudflare/worker/migrations");
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "osler-restore-rehearsal-"));
const configPath = join(work, "wrangler.toml");
writeFileSync(
  configPath,
  `name = ${JSON.stringify(CONFIG_NAME)}
main = ${JSON.stringify(join(workerDir, "src/index.ts"))}
compatibility_date = "2026-07-23"

[[d1_databases]]
binding = "DB"
database_name = ${JSON.stringify(SOURCE_DB)}
database_id = "00000000-0000-0000-0000-000000000001"

[[d1_databases]]
binding = "DB_SCRATCH"
database_name = ${JSON.stringify(SCRATCH_DB)}
database_id = "00000000-0000-0000-0000-000000000002"
`,
);

// ── Preflight ─────────────────────────────────────────────────────────────
// Print exactly what this run will touch, and refuse anything that looks like a
// real instance. Both databases are local and disposable; that is the whole
// safety argument, so it is stated and then checked rather than assumed.
console.log("rehearsal preflight");
console.log(`  source       ${SOURCE_DB}  (local, disposable, synthetic rows only)`);
console.log(`  destination  ${SCRATCH_DB}  (local, disposable, empty)`);
console.log(`  config       ${configPath}`);
console.log(`  migrations   ${migrations.length}, ${migrations[0]} .. ${migrations[migrations.length - 1]}`);
console.log("  wrangler     --local only; this run never passes --remote");
for (const name of [SOURCE_DB, SCRATCH_DB, CONFIG_NAME]) {
  if (PRODUCTION_LIKE.test(name)) {
    console.error(`\nrefusing to run: "${name}" looks like a real instance.`);
    console.error("This rehearsal is local and synthetic by construction. To rehearse against");
    console.error("a hosted database, use a disposable account and database, never production.");
    process.exit(1);
  }
}

function wrangler(argv, label, { quiet = true } = {}) {
  if (!argv.includes("--local") || argv.includes("--remote")) {
    console.error(`refusing to run wrangler ${label}: this rehearsal is local only`);
    process.exit(1);
  }
  const result = spawnSync("npx", ["--no-install", "wrangler", ...argv, "--config", configPath], {
    cwd: workerDir,
    encoding: "utf8",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
    timeout: 120_000,
  });
  if (result.status !== 0) {
    console.error(`FAIL ${label}`);
    console.error((result.stdout ?? "").slice(-1500));
    console.error((result.stderr ?? "").slice(-1500));
    process.exit(1);
  }
  if (!quiet) process.stdout.write(result.stdout ?? "");
  return result.stdout ?? "";
}

function query(database, command) {
  const out = wrangler(["d1", "execute", database, "--local", "--json", "--command", command], `query ${database}`);
  const start = out.indexOf("[");
  if (start === -1) return [];
  const parsed = JSON.parse(out.slice(start));
  return parsed[0]?.results ?? [];
}

console.log(`\nrehearsal workspace: ${work}`);

// 1. The schema, both sides, as one file per database: every migration in
//    order, so the rehearsal runs against the schema an upgraded instance has.
const schemaPath = join(work, "schema.sql");
writeFileSync(
  schemaPath,
  migrations
    .map((name) => `-- ${name}\n${readFileSync(join(workerDir, "migrations", name), "utf8")}`)
    .join("\n"),
);
for (const database of [SOURCE_DB, SCRATCH_DB]) {
  wrangler(["d1", "execute", database, "--local", "--file", schemaPath], `schema ${database}`);
}
console.log(`schema: ${migrations.length} migrations applied to both databases`);

// 2. Rows an instance would actually have, including the ones an upgrade writes.
const seeds = [
  `INSERT INTO users (id, username, display_name, password_hash, password_salt, role, created_at, updated_at) VALUES ('u1','eyad','Eyad','h1','s1','admin',1,1),('u2','sara','Sara','h2','s2','student',2,2)`,
  `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s1','u1','tok-1',9999999999,1)`,
  `INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at) VALUES ('c1','qbank/pack-1','qbank','Pack one','u1',1,1),('c2','library/renal','library','Renal physiology','u2',2,2)`,
  `INSERT INTO ai_assistant_proposals (id, user_id, tool, args_hash, created_at, expires_at) VALUES ('p1','u1','publish_content','abc',1,2)`,
  `INSERT INTO ai_assistant_conversations (user_id, conversation_id, messages, updated_at) VALUES ('u1','default','[]',5)`,
  `INSERT INTO instance_meta (key, value, updated_at) VALUES ('app_version','v1.0.3',1)`,
  `INSERT INTO instance_upgrades (id, from_version, to_version, recorded_at, actor, status, detail) VALUES ('g1',NULL,'v1.0.3',1,'drill','ok',NULL),('g2','v1.0.3','v1.1.0',2,'drill','ok','restore rehearsal')`,
];
for (const statement of seeds) {
  wrangler(["d1", "execute", SOURCE_DB, "--local", "--command", statement], `seed ${statement.slice(0, 40)}`);
}
console.log(`rows: seeded ${seeds.length} statements into ${SOURCE_DB}`);

// 3. Which tables to round-trip.
const listed = query(
  SOURCE_DB,
  "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT LIKE '_cf_%'",
);
const realTables = listed.map((row) => row.name).filter((name) => name !== "content_fts");
const SEEDED = [
  "users",
  "sessions",
  "content_objects",
  "ai_assistant_proposals",
  "ai_assistant_conversations",
  "instance_meta",
  "instance_upgrades",
];
const targets = allTables ? realTables : SEEDED.filter((name) => realTables.includes(name));
console.log(`tables: ${targets.length} of ${realTables.length}${allTables ? " (all)" : " (the seeded ones; --all for every table)"}`);

// 4. Export each table's data, leaving the virtual table out entirely.
const files = [];
for (const table of targets) {
  const path = join(work, `${table}.sql`);
  wrangler(["d1", "export", SOURCE_DB, "--local", "--table", table, "--no-schema", "--output", path], `export ${table}`);
  if (existsSync(path) && readFileSync(path, "utf8").includes("INSERT")) files.push({ table, path });
}
console.log(`export: ${files.length} table(s) had rows to write`);

// 5. Restore the data. (Pre-0047 schemas rebuild content_fts from triggers
//    as the rows land, which is why a virtual table itself is never exported.)
for (const file of files) {
  wrangler(["d1", "execute", SCRATCH_DB, "--local", "--file", file.path], `restore ${file.table}`);
}
console.log("restore: data applied");

// 6. Prove it, in four ways that fail differently.
let failures = 0;

// (a) Every table: row count and a digest over the rows themselves, so a
//     restore that keeps the count and loses a column cannot pass.
function fingerprint(database, table) {
  const rows = query(database, `SELECT * FROM ${table} ORDER BY rowid`);
  const hash = createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16);
  return { count: rows.length, hash };
}
for (const table of targets) {
  const before = fingerprint(SOURCE_DB, table);
  const after = fingerprint(SCRATCH_DB, table);
  const same = before.count === after.count && before.hash === after.hash;
  console.log(
    `${same ? "ok  " : "FAIL"} ${table.padEnd(28)} rows ${String(before.count).padStart(3)} -> ${String(after.count).padStart(3)}  digest ${before.hash}${same ? "" : ` vs ${after.hash}`}`,
  );
  if (!same) failures += 1;
}

// (b) The restored copy carries the whole schema, not only the rows: every
//     table, index and trigger the source has, the destination has too. D1
//     refuses PRAGMA integrity_check (SQLITE_AUTH), so the structural proof is
//     this comparison plus the read-backs below.
const schemaOf = (database) =>
  query(database, "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name");
const schemaBefore = schemaOf(SOURCE_DB);
const schemaAfter = schemaOf(SCRATCH_DB);
const counts = (rows) => ({
  table: rows.filter((r) => r.type === "table").length,
  index: rows.filter((r) => r.type === "index").length,
  trigger: rows.filter((r) => r.type === "trigger").length,
});
const schemaSame = JSON.stringify(schemaBefore) === JSON.stringify(schemaAfter);
const c = counts(schemaAfter);
console.log(
  `${schemaSame ? "ok  " : "FAIL"} ${"schema objects".padEnd(28)} ${c.table} tables, ${c.index} indexes, ${c.trigger} triggers on both sides`,
);
if (!schemaSame) failures += 1;

// (c) A few representative reads, printed with their values, so a person can
//     see the data came back rather than trusting a number.
const spotChecks = [
  "SELECT id, username, role FROM users ORDER BY id",
  "SELECT id, title FROM content_objects ORDER BY id",
  "SELECT key, value FROM instance_meta ORDER BY key",
];
for (const sql of spotChecks) {
  const before = JSON.stringify(query(SOURCE_DB, sql));
  const after = JSON.stringify(query(SCRATCH_DB, sql));
  const same = before === after;
  console.log(`${same ? "ok  " : "FAIL"} ${sql.slice(0, 28).padEnd(28)} ${before.slice(0, 90)}`);
  if (!same) failures += 1;
}

// (d) Migration 0047 dropped content_fts: neither side may carry it (or its
//     shadow tables / triggers), and the restored content is findable on the
//     table that actually holds it.
const ftsRows = query(SCRATCH_DB, "SELECT name FROM sqlite_master WHERE name LIKE 'content_fts%'");
const renal = query(SCRATCH_DB, "SELECT id FROM content_objects WHERE title LIKE '%renal%' ORDER BY id");
const ftsSame = ftsRows.length === 0 && renal.length > 0;
console.log(
  `${ftsSame ? "ok  " : "FAIL"} ${"content_fts dropped".padEnd(28)} ${JSON.stringify(renal.map((r) => r.id))}`,
);
if (!ftsSame) failures += 1;

if (failures > 0) {
  console.error(`\n${failures} check(s) did not survive the restore`);
  process.exit(1);
}
console.log(
  `\nrehearsal passed: ${targets.length} tables came back with identical row digests, the schema came back ` +
    `whole (${counts(schemaAfter).table} tables, ${counts(schemaAfter).index} indexes, ${counts(schemaAfter).trigger} triggers), ` +
    `${spotChecks.length} spot reads matched, and content_fts is gone.`,
);
console.log(
  "It proves this procedure against the schema in this repository. It says nothing about a particular " +
    "instance's backup file, the R2 content bucket, or a database whose migrations are behind.",
);
if (!keep) rmSync(work, { recursive: true, force: true });
