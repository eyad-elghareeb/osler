#!/usr/bin/env node
/**
 * A D1 backup and restore drill that runs, rather than a paragraph saying one
 * would work.
 *
 * Why it exists: `wrangler d1 export` refuses a database that has a virtual
 * table, and this schema has one — `content_fts`, an FTS5 index over the
 * content table. So the export the Instance Generator has been offering cannot
 * produce a file on a real instance, and its restore refuses to run because the
 * safety export in front of it fails first. The only undo left is D1 Time
 * Travel, which is 7 days on the free plan and 30 on paid.
 *
 * The way through is to export table by table and leave the virtual table out,
 * then rebuild the index after the restore. That is what this rehearses, with
 * `--local` in place of `--remote`:
 *
 *   wrangler d1 export  <db> --table <t> --no-schema --output <t>.sql
 *   wrangler d1 execute <db> --file <migration>        (schema, into scratch)
 *   wrangler d1 execute <db> --file <t>.sql            (data, into scratch)
 *   INSERT INTO content_fts(content_fts) VALUES('rebuild')
 *
 * Then it compares the two databases table by table: row counts and a hash over
 * the rows themselves. Anything that did not come back identical fails the run
 * and is named.
 *
 * Run: node scripts/restore-drill.mjs [--all] [--keep]
 *   --all    export every real table, not only the ones this drill seeds
 *   --keep   leave the temporary databases in place to look at
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workerDir = join(here, "..");
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const allTables = args.includes("--all");

/** The schema an instance has, in the order it got it. */
const MIGRATIONS = [
  "0001_schema.sql",
  "0013_content_uploads.sql",
  "0019_user_cohort_id.sql",
  "0025_ai_assistant_proposals.sql",
  "0026_ai_assistant_conversations.sql",
  "0027_instance_version.sql",
];

/** Tables this drill puts rows in, so the comparison is about data and not
 *  about two empty schemas agreeing with each other. */
const SEEDED = [
  "users",
  "sessions",
  "content_objects",
  "ai_assistant_proposals",
  "ai_assistant_conversations",
  "instance_meta",
  "instance_upgrades",
];

const work = mkdtempSync(join(tmpdir(), "osler-restore-drill-"));
const configPath = join(work, "wrangler.toml");
writeFileSync(
  configPath,
  `name = "osler-restore-drill"
main = ${JSON.stringify(join(workerDir, "src/index.ts"))}
compatibility_date = "2026-07-23"

[[d1_databases]]
binding = "DB"
database_name = "drill-source"
database_id = "00000000-0000-0000-0000-000000000001"

[[d1_databases]]
binding = "DB_SCRATCH"
database_name = "drill-scratch"
database_id = "00000000-0000-0000-0000-000000000002"
`,
);

function wrangler(argv, label, { quiet = true } = {}) {
  const result = spawnSync("npx", ["wrangler", ...argv, "--config", configPath], {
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

console.log(`drill workspace: ${work}`);

// 1. The schema, both sides.
for (const migration of MIGRATIONS) {
  const path = join(workerDir, "migrations", migration);
  if (!existsSync(path)) {
    console.error(`missing migration ${migration}`);
    process.exit(1);
  }
  for (const database of ["drill-source", "drill-scratch"]) {
    wrangler(["d1", "execute", database, "--local", "--file", path], `migrate ${database} ${migration}`);
  }
}
console.log(`schema: ${MIGRATIONS.length} migrations applied to both databases`);

// 2. Rows an instance would actually have, including the ones an upgrade writes.
const seeds = [
  `INSERT INTO users (id, username, display_name, password_hash, password_salt, role, created_at, updated_at) VALUES ('u1','eyad','Eyad','h1','s1','admin',1,1),('u2','sara','Sara','h2','s2','student',2,2)`,
  `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s1','u1','tok-1',9999999999,1)`,
  `INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at) VALUES ('c1','qbank/pack-1','qbank','Pack one','u1',1,1)`,
  `INSERT INTO ai_assistant_proposals (id, user_id, tool, args_hash, created_at, expires_at) VALUES ('p1','u1','publish_content','abc',1,2)`,
  `INSERT INTO ai_assistant_conversations (user_id, conversation_id, messages, updated_at) VALUES ('u1','default','[]',5)`,
  `INSERT INTO instance_meta (key, value, updated_at) VALUES ('app_version','v1.0.3',1)`,
  `INSERT INTO instance_upgrades (id, from_version, to_version, recorded_at, actor, status, detail) VALUES ('g1',NULL,'v1.0.3',1,'drill','ok',NULL),('g2','v1.0.3','v1.1.0',2,'drill','ok','restore drill')`,
];
for (const statement of seeds) {
  wrangler(["d1", "execute", "drill-source", "--local", "--command", statement], `seed ${statement.slice(0, 40)}`);
}
console.log(`rows: seeded ${seeds.length} statements into drill-source`);

// 3. Which tables to round-trip.
const listed = query(
  "drill-source",
  "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT LIKE '_cf_%'",
);
const realTables = listed.map((row) => row.name).filter((name) => name !== "content_fts");
const targets = allTables ? realTables : SEEDED.filter((name) => realTables.includes(name));
console.log(`tables: ${targets.length} of ${realTables.length}${allTables ? " (all)" : " (the seeded ones; --all for every table)"}`);

// 4. Export each table's data, leaving the virtual table out entirely.
const files = [];
for (const table of targets) {
  const path = join(work, `${table}.sql`);
  wrangler(["d1", "export", "drill-source", "--local", "--table", table, "--no-schema", "--output", path], `export ${table}`);
  if (existsSync(path) && readFileSync(path, "utf8").includes("INSERT")) files.push({ table, path });
}
console.log(`export: ${files.length} table(s) had rows to write`);

// 5. Restore the data, then rebuild the index the export could not carry.
for (const file of files) {
  wrangler(["d1", "execute", "drill-scratch", "--local", "--file", file.path], `restore ${file.table}`);
}
query("drill-scratch", "INSERT INTO content_fts(content_fts) VALUES('rebuild')");
console.log("restore: data applied, content_fts rebuilt");

// 6. Compare.
function fingerprint(database, table) {
  const rows = query(database, `SELECT * FROM ${table} ORDER BY rowid`);
  return { count: rows.length, hash: createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16) };
}

let failures = 0;
for (const table of targets) {
  const before = fingerprint("drill-source", table);
  const after = fingerprint("drill-scratch", table);
  const same = before.count === after.count && before.hash === after.hash;
  console.log(`${same ? "ok  " : "FAIL"} ${table.padEnd(28)} rows ${String(before.count).padStart(3)} -> ${String(after.count).padStart(3)}`);
  if (!same) failures += 1;
}

const sourceFts = query("drill-source", "SELECT COUNT(*) AS n FROM content_fts")[0]?.n ?? 0;
const scratchFts = query("drill-scratch", "SELECT COUNT(*) AS n FROM content_fts")[0]?.n ?? 0;
console.log(`ok   ${"content_fts (rebuilt)".padEnd(28)} rows ${String(sourceFts).padStart(3)} -> ${String(scratchFts).padStart(3)}`);
if (sourceFts !== scratchFts) failures += 1;

if (failures > 0) {
  console.error(`\n${failures} check(s) did not survive the restore`);
  process.exit(1);
}
console.log("\nrestore drill: every table came back identical, and the FTS index rebuilt to the same size");
if (!keep) rmSync(work, { recursive: true, force: true });
