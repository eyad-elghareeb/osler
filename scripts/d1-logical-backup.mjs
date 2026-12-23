#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerRoot = path.join(repoRoot, "cloudflare", "worker");
const wranglerBin = path.join(workerRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const coreMigrations = path.join(workerRoot, "migrations");
const examsMigrations = path.join(workerRoot, "migrations-exams");

function parseArgs(argv) {
  const [action, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--remote" || arg === "--local") options.mode = arg.slice(2);
    else if (arg === "--no-verify") options.no_verify = true;
    else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = rest[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      options[key.replaceAll("-", "_")] = value;
      i += 1;
    } else throw new Error(`Unexpected argument: ${arg}`);
  }
  return { action, ...options };
}

function commandArgs(args, context) {
  const globalArgs = context.config
    ? ["--config", context.config, "--cwd", context.cwd]
    : ["--config", path.join(workerRoot, "wrangler.toml"), "--cwd", workerRoot];
  return [...globalArgs, ...args];
}

async function confirmRemote(account, database, command) {
  if (!account) throw new Error("Remote operations require --account-name.");
  console.log(`Cloudflare account: ${account}`);
  console.log(`Exact D1 target: ${database}`);
  console.log(`Command: wrangler ${command.join(" ")}`);
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(`Owner confirmation required. Type BACKUP ${database} to continue: `);
    if (answer !== `BACKUP ${database}`) throw new Error("Remote operation cancelled; confirmation did not match.");
  } finally {
    rl.close();
  }
}

async function wrangler(args, context, database, label = "local command") {
  const command = commandArgs(args, context);
  if (context.mode === "remote") await confirmRemote(context.account_name, database, command);
  const result = spawnSync(process.execPath, [wranglerBin, ...command], {
    cwd: context.cwd ?? workerRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    input: context.input,
    env: process.env,
  });
  if (result.status !== 0) {
    if (result.stdout) process.stderr.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    throw new Error(`${label} failed with exit ${result.status ?? result.signal}.`);
  }
  return result.stdout.trim();
}

function jsonRows(output) {
  let value;
  try {
    value = JSON.parse(output);
  } catch {
    throw new Error(`Could not parse Wrangler JSON output: ${output.slice(0, 300)}`);
  }
  const blocks = Array.isArray(value) ? value : [value];
  return blocks.flatMap((block) => {
    if (block.success === false) throw new Error("D1 query returned success=false.");
    return block.results ?? [];
  });
}

function migrationHashes(directory) {
  return readdir(directory, { withFileTypes: true }).then(async (entries) =>
    Promise.all(entries
      .filter((entry) => entry.isFile() && /^\d+_.+\.sql$/.test(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => {
        const content = await readFile(path.join(directory, entry.name));
        return { name: entry.name, sha256: createHash("sha256").update(content).digest("hex") };
      })),
  );
}

function topologicalTables(rows) {
  const tables = new Map(rows
    .filter(({ name }) => name !== "d1_migrations" && name !== "content_fts" && !name.startsWith("content_fts_"))
    .map((row) => [row.name, row.sql ?? ""]));
  const dependencies = new Map([...tables.keys()].map((name) => [name, new Set()]));
  const reference = /\bREFERENCES\s+(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][\w]*))/gi;
  for (const [child, sql] of tables) {
    for (const match of sql.matchAll(reference)) {
      const parent = match[1] ?? match[2] ?? match[3] ?? match[4];
      if (parent !== child && tables.has(parent)) dependencies.get(child).add(parent);
    }
  }
  const ordered = [];
  const remaining = new Set(tables.keys());
  while (remaining.size) {
    const ready = [...remaining].filter((table) => [...dependencies.get(table)].every((parent) => !remaining.has(parent))).sort();
    if (!ready.length) throw new Error(`Foreign-key dependency cycle among tables: ${[...remaining].join(", ")}`);
    for (const table of ready) {
      ordered.push(table);
      remaining.delete(table);
    }
  }
  return ordered;
}

function schemaObjectsForVerification(objects) {
  const virtualTables = new Set(objects
    .filter(({ type, sql }) => type === "table" && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(sql ?? ""))
    .map(({ name }) => name));
  const shadowPattern = /_(data|idx|content|docsize|config)$/i;
  const shadowTables = new Set(objects
    .filter(({ type, name }) => type === "table" && shadowPattern.test(name) && [...virtualTables].some((base) => name.startsWith(`${base}_`)))
    .map(({ name }) => name));
  return objects.filter(({ name, tbl_name }) =>
    !virtualTables.has(name) && !virtualTables.has(tbl_name) && !shadowTables.has(name) && !shadowTables.has(tbl_name),
  );
}

function canonicalSchemaObjects(objects) {
  return objects
    .map(({ type, name, tbl_name, sql }) => ({ type, name, tbl_name, sql }))
    .sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
}

async function querySchema(database, context) {
  const output = await wrangler([
    "d1", "execute", database, context.mode === "remote" ? "--remote" : "--local",
    "--json", "--command",
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table','index','view','trigger') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name",
  ], context, database, `list tables for ${database}`);
  const rawObjects = jsonRows(output);
  const objects = schemaObjectsForVerification(rawObjects);
  const tables = topologicalTables(objects.filter(({ type, name }) =>
    type === "table" && name !== "d1_migrations" && name !== "content_fts" && !name.startsWith("content_fts_"),
  ));
  if (!tables.length) return { tables, objects, rawObjects, rowCounts: {} };
  const counts = await wrangler([
    "d1", "execute", database, context.mode === "remote" ? "--remote" : "--local",
    "--json", "--command",
    `SELECT ${tables.map((table, index) => `(SELECT COUNT(*) FROM "${table.replaceAll('"', '""')}") AS "count_${index}"`).join(", ")}`,
  ], context, database, `count authoritative tables for ${database}`);
  const row = jsonRows(counts)[0] ?? {};
  const rowCounts = Object.fromEntries(tables.map((table, index) => [table, Number(row[`count_${index}`] ?? 0)]));
  return { tables, objects, rawObjects, rowCounts };
}

function requiredTablePolicy(migrations) {
  const directory = path.resolve(migrations);
  if (directory === path.resolve(coreMigrations)) return { required: ["users"], nonEmpty: ["users"] };
  if (directory === path.resolve(examsMigrations)) return { required: ["exams"], nonEmpty: [] };
  return { required: [], nonEmpty: [] };
}

function observedSchemaHash(objects) {
  return createHash("sha256").update(JSON.stringify(canonicalSchemaObjects(objects))).digest("hex");
}

function compareSchemaObjects(expected, actual) {
  const expectedByKey = new Map(expected.map((object) => [`${object.type}:${object.name}`, object]));
  const actualByKey = new Map(actual.map((object) => [`${object.type}:${object.name}`, object]));
  const differences = [];
  for (const key of new Set([...expectedByKey.keys(), ...actualByKey.keys()])) {
    const expectedObject = expectedByKey.get(key);
    const actualObject = actualByKey.get(key);
    if (!expectedObject) differences.push(`unexpected ${key}`);
    else if (!actualObject) differences.push(`missing ${key}`);
    else if (expectedObject.tbl_name !== actualObject.tbl_name || expectedObject.sql !== actualObject.sql) {
      differences.push(`changed ${key}`);
    }
  }
  return differences;
}

function verifyRestoredSnapshot(database, manifest, schemaObjects, rowCounts) {
  const errors = [];
  if (Array.isArray(manifest.schemaObjects)) {
    const actualSchemaHash = observedSchemaHash(schemaObjects);
    const schemaDifferences = compareSchemaObjects(
      canonicalSchemaObjects(manifest.schemaObjects),
      canonicalSchemaObjects(schemaObjects),
    );
    if (schemaDifferences.length) errors.push(`schema objects: ${schemaDifferences.join(", ")}`);
    if (manifest.observedSchemaSha256 && actualSchemaHash !== manifest.observedSchemaSha256) {
      errors.push(`schema SHA-256 expected ${manifest.observedSchemaSha256}, got ${actualSchemaHash}`);
    }
  } else if (manifest.observedSchemaSha256) {
    console.warn(`Compatibility warning: ${database} is a pre-fix v1 manifest whose schema hash includes FTS objects; schema hash comparison is skipped, while available table counts are still checked.`);
  }

  if (manifest.tableRowCounts && typeof manifest.tableRowCounts === "object" && Array.isArray(manifest.tables)) {
    const mismatches = manifest.tables.flatMap((table) => {
        const expected = manifest.tableRowCounts[table];
        const actual = rowCounts[table];
        return expected === undefined || actual === undefined || Number(expected) !== Number(actual)
          ? [`${table}: expected ${expected ?? "missing"}, got ${actual ?? "missing"}`]
          : [];
      });
    if (mismatches.length) errors.push(`row counts: ${mismatches.join(", ")}`);
  }

  if (errors.length) throw new Error(`Restore verification failed for ${database}: ${errors.join("; ")}.`);
  const skipped = [];
  if (!manifest.observedSchemaSha256) skipped.push("schema hash absent");
  if (!manifest.tableRowCounts) skipped.push("table row counts absent");
  if (skipped.length) console.warn(`Compatibility warning: ${database} manifest predates verification metadata (${skipped.join(", ")}); available checks passed.`);
}

function assertRequiredRows(database, tables, rowCounts, requiredTables, nonEmptyTables = requiredTables) {
  for (const table of requiredTables) {
    if (!tables.includes(table)) throw new Error(`${database} is missing required authoritative table ${table}.`);
    if (nonEmptyTables.includes(table) && rowCounts[table] === 0) {
      throw new Error(`${database}.${table} is empty; refusing a backup that should contain data.`);
    }
  }
  return requiredTables.filter((table) => rowCounts[table] === 0);
}

async function backupDatabase({ database, migrations, output, context }) {
  if (!database || !migrations || !output) throw new Error("backup requires --database, --migrations, and --output.");
  const { tables, objects, rowCounts } = await querySchema(database, context);
  if (!tables.length) throw new Error(`${database} has no authoritative tables; refusing an empty backup.`);
  const { required: requiredTables, nonEmpty: nonEmptyTables } = requiredTablePolicy(migrations);
  const emptyRequiredTables = assertRequiredRows(database, tables, rowCounts, requiredTables, nonEmptyTables);
  if (emptyRequiredTables.length) {
    console.warn(`WARNING: required tables are empty in ${database}: ${emptyRequiredTables.join(", ")}; backup continues and records the warning.`);
  }
  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(output, { recursive: false });
  const dataFile = `${database}-data.sql`;
  const file = path.join(output, dataFile);
  await wrangler([
    "d1", "export", database,
    context.mode === "remote" ? "--remote" : "--local",
    "--no-schema", ...tables.flatMap((table) => ["--table", table]), "--output", file,
  ], context, database, `export authoritative tables for ${database}`);
  const dataSha256 = createHash("sha256").update(await readFile(file)).digest("hex");
  const manifest = {
    format: "osler-d1-logical-backup-v1",
    database,
    capturedAt: new Date().toISOString(),
    schemaSource: "committed migrations",
    migrations: await migrationHashes(migrations),
    tables,
    tableRowCounts: rowCounts,
    observedSchemaSha256: observedSchemaHash(objects),
    schemaObjects: canonicalSchemaObjects(objects),
    requiredNonEmptyTables: nonEmptyTables,
    emptyRequiredTables,
    dataFile,
    dataSha256,
  };
  await writeFile(path.join(output, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`Logical backup complete: one data-only snapshot of ${tables.length} tables -> ${path.resolve(output)}`);
}

async function restoreDatabase({ database, migrations, backup, context }) {
  if (context.mode !== "local") throw new Error("Restore is deliberately local-only; use the documented Time Travel runbook for production recovery.");
  if (!database || !migrations || !backup) throw new Error("restore requires --database, --migrations, and --backup.");
  const manifest = JSON.parse(await readFile(path.join(backup, "manifest.json"), "utf8"));
  if (manifest.format !== "osler-d1-logical-backup-v1") throw new Error("Unsupported logical backup format.");
  const actualMigrations = await migrationHashes(migrations);
  if (JSON.stringify(actualMigrations) !== JSON.stringify(manifest.migrations)) {
    throw new Error("Committed migrations do not match the backup manifest.");
  }

  await wrangler(["d1", "migrations", "apply", database, "--local"], context, database, `apply migrations to ${database}`);
  const tableNames = new Set(manifest.tables);
  const dataFile = path.join(backup, manifest.dataFile);
  const content = await readFile(dataFile);
  if (createHash("sha256").update(content).digest("hex") !== manifest.dataSha256) throw new Error(`Checksum mismatch: ${manifest.dataFile}`);
  const rowCountExpression = manifest.tables.map((table) => `(SELECT COUNT(*) FROM "${table}")`).join(" + ");
  const existingRows = jsonRows(await wrangler([
    "d1", "execute", database, "--local", "--json", "--command", `SELECT ${rowCountExpression} AS row_count`,
  ], context, database, `check empty restore target ${database}`))[0]?.row_count;
  if (Number(existingRows) !== 0) throw new Error(`Restore target ${database} is not empty.`);
  await wrangler(["d1", "execute", database, "--local", "--file", dataFile], context, database, `load data into ${database}`);

  if (tableNames.has("content_objects")) {
    await wrangler([
      "d1", "execute", database, "--local", "--command",
      "DELETE FROM content_fts; INSERT INTO content_fts (rowid, content_id, title, body) SELECT rowid, id, title, '' FROM content_objects;",
    ], context, database, `rebuild content_fts in ${database}`);
  }
  if (context.no_verify) {
    console.warn(`WARNING: restore verification was skipped (--no-verify); schema objects and per-table row counts were not compared for ${database}.`);
  } else {
    const snapshot = await querySchema(database, context);
    verifyRestoredSnapshot(database, manifest, snapshot.objects, snapshot.rowCounts);
  }
  const violations = jsonRows(await wrangler([
    "d1", "execute", database, "--local", "--json", "--command", "PRAGMA foreign_key_check",
  ], context, database, `check foreign keys in ${database}`));
  if (violations.length) throw new Error(`${database} restore has ${violations.length} foreign-key violation(s).`);
  console.log(`Logical restore complete: ${manifest.tables.length} tables -> ${database}`);
}

async function selfTest() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "osler-d1-backup-test-"));
  const names = ["osler-core-source", "osler-exams-source", "osler-core-restore", "osler-exams-restore"];
  const configs = [
    { name: names[0], binding: "DB_SOURCE", migrations: coreMigrations },
    { name: names[1], binding: "EXAMS_SOURCE", migrations: examsMigrations },
    { name: names[2], binding: "DB_RESTORE", migrations: coreMigrations },
    { name: names[3], binding: "EXAMS_RESTORE", migrations: examsMigrations },
    { name: "osler-core-empty", binding: "DB_EMPTY", migrations: coreMigrations },
    { name: "osler-core-bad-count", binding: "DB_BAD_COUNT", migrations: coreMigrations },
    { name: "osler-core-legacy", binding: "DB_LEGACY", migrations: coreMigrations },
    { name: "osler-core-drift", binding: "DB_DRIFT", migrations: coreMigrations },
    { name: "osler-core-no-verify", binding: "DB_NO_VERIFY", migrations: coreMigrations },
    { name: "osler-exams-empty", binding: "EXAMS_EMPTY", migrations: examsMigrations },
  ];
  const config = path.join(cwd, "wrangler.toml");
  const configText = [
    'name = "osler-logical-backup-selftest"',
    'compatibility_date = "2026-07-23"',
    ...configs.flatMap(({ name, binding, migrations }) => [
      "[[d1_databases]]",
      `binding = "${binding}"`,
      `database_name = "${name}"`,
      `database_id = "${randomUUID()}"`,
      `migrations_dir = "${migrations.replaceAll("\\", "/")}"`,
    ]),
    "",
  ].join("\n");
  await writeFile(config, configText, "utf8");
  const context = { mode: "local", config, cwd };
  const backupRoot = path.join(cwd, "backup");
  await mkdir(backupRoot);
  try {
    for (const { name } of configs.slice(0, 2).concat(configs.slice(4))) {
      await wrangler(["d1", "migrations", "apply", name, "--local"], context, name, `apply test migrations to ${name}`);
    }
    await wrangler(["d1", "execute", names[0], "--local", "--command", [
      "INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at, updated_at)",
      "VALUES ('backup-user', 'backup-user', 'Backup Test User', 'hash', 'salt', 1, 1);",
      "INSERT INTO content_objects (id, r2_key_base, content_type, title, created_by, created_at, updated_at)",
      "VALUES ('backup-content', 'backup-content', 'article', 'logicalbackupneedle', 'backup-user', 1, 1);",
    ].join(" ")], context, names[0], "seed core test rows");
    await wrangler(["d1", "execute", names[1], "--local", "--command", [
      "INSERT INTO exams (id, content_id, title, duration_minutes, created_by, created_at, updated_at)",
      "VALUES ('backup-exam', 'pack', 'Backup exam', 60, 'backup-user', 1, 1);",
      "INSERT INTO exam_attempts (id, exam_id, user_id, attempt_number, status, started_at, deadline_at, answers)",
      "VALUES ('backup-attempt', 'backup-exam', 'backup-user', 1, 'in_progress', 1, 999999, CAST('{\"q1\":1}' AS BLOB));",
    ].join(" ")], context, names[1], "seed exams test rows");

    const coreBackup = path.join(backupRoot, "core");
    const examsBackup = path.join(backupRoot, "exams");
    await backupDatabase({ database: names[0], migrations: coreMigrations, output: coreBackup, context });
    await backupDatabase({ database: names[1], migrations: examsMigrations, output: examsBackup, context });
    const emptyExamsBackup = path.join(backupRoot, "empty-exams");
    await backupDatabase({ database: "osler-exams-empty", migrations: examsMigrations, output: emptyExamsBackup, context });
    const coreManifest = JSON.parse(await readFile(path.join(coreBackup, "manifest.json"), "utf8"));
    const examsManifest = JSON.parse(await readFile(path.join(examsBackup, "manifest.json"), "utf8"));
    const emptyExamsManifest = JSON.parse(await readFile(path.join(emptyExamsBackup, "manifest.json"), "utf8"));
    if (coreManifest.tableRowCounts.users !== 1 || !/^[a-f0-9]{64}$/.test(coreManifest.observedSchemaSha256)) {
      throw new Error("Core backup manifest did not record its user row count and observed schema hash.");
    }
    if (examsManifest.tableRowCounts.exams !== 1 || examsManifest.tableRowCounts.exam_attempts !== 1 || !/^[a-f0-9]{64}$/.test(examsManifest.observedSchemaSha256)) {
      throw new Error("Exams backup manifest did not record its exam/attempt row counts and observed schema hash.");
    }
    if (JSON.stringify(emptyExamsManifest.emptyRequiredTables) !== JSON.stringify(["exams"])) {
      throw new Error("Empty exams backup did not record its required-table warning.");
    }
    await expectReject(
      () => backupDatabase({ database: "osler-core-empty", migrations: coreMigrations, output: path.join(backupRoot, "empty"), context }),
      "osler-core-empty.users is empty",
    );

    const badCountBackup = path.join(backupRoot, "bad-count");
    await cloneBackup(coreBackup, badCountBackup, (manifest) => ({
      ...manifest,
      tableRowCounts: { ...manifest.tableRowCounts, users: 0 },
    }));
    const mismatch = await captureReject(
      () => restoreDatabase({ database: "osler-core-bad-count", migrations: coreMigrations, backup: badCountBackup, context }),
      "row counts: users: expected 0, got 1",
    );
    console.log(`PASS wrong-row-count demonstration: ${mismatch.message}`);

    const noVerifyContext = { ...context, no_verify: true };
    await restoreDatabase({ database: "osler-core-no-verify", migrations: coreMigrations, backup: badCountBackup, context: noVerifyContext });

    const legacyBackup = path.join(backupRoot, "legacy");
    await cloneBackup(coreBackup, legacyBackup, (manifest) => {
      const legacy = { ...manifest };
      delete legacy.schemaObjects;
      return legacy;
    });
    // A pre-fix v1 manifest hashed all sqlite_master objects, including FTS internals.
    const legacyManifest = JSON.parse(await readFile(path.join(legacyBackup, "manifest.json"), "utf8"));
    const sourceSnapshot = await querySchema(names[0], context);
    legacyManifest.observedSchemaSha256 = observedSchemaHash(sourceSnapshot.rawObjects);
    await writeFile(path.join(legacyBackup, "manifest.json"), `${JSON.stringify(legacyManifest, null, 2)}\n`, "utf8");
    await restoreDatabase({ database: "osler-core-legacy", migrations: coreMigrations, backup: legacyBackup, context });

    await wrangler(["d1", "migrations", "apply", "osler-core-drift", "--local"], context, "osler-core-drift", "apply drift test migrations");
    await wrangler(["d1", "execute", "osler-core-drift", "--local", "--command", "CREATE TABLE verification_drift (id TEXT PRIMARY KEY)"], context, "osler-core-drift", "add schema drift test object");
    await expectReject(
      () => restoreDatabase({ database: "osler-core-drift", migrations: coreMigrations, backup: coreBackup, context }),
      "unexpected table:verification_drift",
    );
    await restoreDatabase({ database: names[2], migrations: coreMigrations, backup: coreBackup, context });
    await restoreDatabase({ database: names[3], migrations: examsMigrations, backup: examsBackup, context });

    const searchRows = jsonRows(await wrangler([
      "d1", "execute", names[2], "--local", "--json", "--command",
      "SELECT content_id FROM content_fts WHERE content_fts MATCH 'logicalbackupneedle'",
    ], context, names[2], "verify restored FTS search"));
    if (searchRows.length !== 1 || searchRows[0].content_id !== "backup-content") throw new Error("Restored content_fts search did not find the synthetic article.");
    const attempts = jsonRows(await wrangler([
      "d1", "execute", names[3], "--local", "--json", "--command",
      "SELECT status, deadline_at, CAST(answers AS TEXT) AS answers FROM exam_attempts WHERE id='backup-attempt'",
    ], context, names[3], "verify restored in-progress attempt"));
    if (attempts.length !== 1 || attempts[0].status !== "in_progress" || Number(attempts[0].deadline_at) !== 999999 || attempts[0].answers !== '{"q1":1}') {
      throw new Error("Restored in-progress attempt did not retain status, deadline, and answers.");
    }
    console.log("PASS local logical backup self-test: both schemas rebuilt from migrations; authoritative table snapshots loaded; FTS search and in-progress attempt verified.");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function expectReject(run, expectedMessage) {
  try {
    await run();
  } catch (error) {
    if (error.message.includes(expectedMessage)) return;
    throw error;
  }
  throw new Error(`Expected backup to fail with: ${expectedMessage}`);
}

async function captureReject(run, expectedMessage) {
  try {
    await run();
  } catch (error) {
    if (error.message.includes(expectedMessage)) return error;
    throw error;
  }
  throw new Error(`Expected operation to fail with: ${expectedMessage}`);
}

async function cloneBackup(source, destination, updateManifest) {
  await mkdir(destination, { recursive: false });
  const manifestPath = path.join(source, "manifest.json");
  const manifest = updateManifest(JSON.parse(await readFile(manifestPath, "utf8")));
  await writeFile(path.join(destination, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await copyFile(path.join(source, manifest.dataFile), path.join(destination, manifest.dataFile));
}

function manifestSelfTest() {
  const schema = [
    { type: "table", name: "users", tbl_name: "users", sql: "CREATE TABLE users(id TEXT)" },
    { type: "index", name: "users_email", tbl_name: "users", sql: "CREATE INDEX users_email ON users(email)" },
  ];
  const hash = observedSchemaHash(schema);
  if (!/^[a-f0-9]{64}$/.test(hash) || observedSchemaHash([...schema].reverse()) !== hash) {
    throw new Error("Observed schema hash is not a deterministic SHA-256.");
  }
  assertRequiredRows("core", ["users"], { users: 1 }, ["users"]);
  let rejectedEmpty = false;
  try {
    assertRequiredRows("core", ["users"], { users: 0 }, ["users"]);
  } catch (error) {
    rejectedEmpty = error.message.includes("users is empty");
  }
  if (!rejectedEmpty) throw new Error("Manifest guard did not reject an empty required table.");
  const emptyExamTables = assertRequiredRows("exams", ["exams"], { exams: 0 }, ["exams"], []);
  if (JSON.stringify(emptyExamTables) !== JSON.stringify(["exams"])) {
    throw new Error("Manifest guard did not record an empty exams table as a warning.");
  }
  console.log("PASS backup manifest checks: per-table counts enforce required rows; observed schema hash is deterministic SHA-256.");
}

const BACKUP_USAGE = `d1-logical-backup — logical, table-by-table D1 backup/restore.
Usage:
  node scripts/d1-logical-backup.mjs backup --database <name> --output <dir>
      [--migrations <dir>] [--local|--remote] [--account-name <name>]
  node scripts/d1-logical-backup.mjs restore --database <name> --backup <dir>
      [--migrations <dir>] --local [--no-verify]
  node scripts/d1-logical-backup.mjs self-test
  osler backup d1 --output <dir> [--live] · osler restore d1 --backup <dir> [--live]
Remote backup asks for typed confirmation. Restore is local-only. Exit 0/1.`;

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) { console.log(BACKUP_USAGE); return; }
  const args = parseArgs(process.argv.slice(2));
  if (args.action === "self-test") return selfTest();
  if (args.action === "manifest-self-test") return manifestSelfTest();
  const context = { mode: args.mode ?? "local", account_name: args.account_name, no_verify: args.no_verify === true, cwd: workerRoot };
  if (!(["local", "remote"].includes(context.mode))) throw new Error("Select --local or --remote.");
  if (args.action === "backup") {
    if (!args.output) throw new Error("backup requires --output.");
    return backupDatabase({
      database: args.database,
      migrations: path.resolve(repoRoot, args.migrations ?? "cloudflare/worker/migrations"),
      output: path.resolve(repoRoot, args.output ?? ""),
      context,
    });
  }
  if (args.action === "restore") {
    if (!args.backup) throw new Error("restore requires --backup.");
    return restoreDatabase({
      database: args.database,
      migrations: path.resolve(repoRoot, args.migrations ?? "cloudflare/worker/migrations"),
      backup: path.resolve(repoRoot, args.backup ?? ""),
      context,
    });
  }
  throw new Error(BACKUP_USAGE + "\nUsage: d1-logical-backup.mjs self-test | backup --database NAME --migrations DIR --output DIR [--local|--remote] [--account-name NAME] | restore --database NAME --migrations DIR --backup DIR --local [--no-verify]");
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
