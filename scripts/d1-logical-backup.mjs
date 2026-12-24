#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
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
  // A local instance that lives under an explicit --persist-to (the local
  // trial, a rehearsal scratch dir) is invisible to wrangler's default state
  // directory, so every local call carries the same directory through.
  // `d1 export` is the exception: it has no --persist-to flag and resolves
  // local state from `.wrangler/state` beside its config file, so export
  // runs from a scratch config whose state directory is a symlink to the
  // persist directory. The minimal config names only this database; local
  // D1 identity is by database name, so it opens the same file.
  let scratch = null;
  try {
    let command;
    let cwd = context.cwd ?? workerRoot;
    if (context.mode !== "remote" && context.persist_to && args[0] === "d1" && args[1] === "export") {
      scratch = await mkdtemp(path.join(os.tmpdir(), "osler-d1-export-"));
      await mkdir(path.join(scratch, ".wrangler"), { recursive: true });
      await symlink(context.persist_to, path.join(scratch, ".wrangler", "state"), "dir");
      // Local D1 file identity includes the binding name: exporting
      // osler-exams through a binding called DB opens a different, empty
      // database than the instance's EXAMS_DB. Carry the binding the real
      // config declares for this database.
      const sourceConfig = await readFile(context.config ?? path.join(workerRoot, "wrangler.toml"), "utf8").catch(() => "");
      let binding = "DB";
      for (const block of sourceConfig.split("[[d1_databases]]").slice(1)) {
        const declaredBinding = block.match(/^\s*binding\s*=\s*"([^"]+)"/m)?.[1];
        const declaredName = block.match(/^\s*database_name\s*=\s*"([^"]+)"/m)?.[1];
        if (declaredName === database && declaredBinding) binding = declaredBinding;
      }
      const config = path.join(scratch, "wrangler.toml");
      await writeFile(config, [
        'name = "osler-logical-backup-export"',
        'compatibility_date = "2026-07-23"',
        "[[d1_databases]]",
        `binding = ${JSON.stringify(binding)}`,
        `database_name = ${JSON.stringify(database)}`,
        "",
      ].join("\n"), "utf8");
      command = ["--config", config, "--cwd", scratch, ...args];
      cwd = scratch;
    } else {
      const localArgs = context.mode !== "remote" && context.persist_to
        ? [...args, "--persist-to", context.persist_to]
        : args;
      command = commandArgs(localArgs, context);
    }
    if (context.mode === "remote") await confirmRemote(context.account_name, database, command);
    const result = spawnSync(process.execPath, [wranglerBin, ...command], {
      cwd,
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
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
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
    if (ready.length) {
      for (const table of ready) {
        ordered.push(table);
        remaining.delete(table);
      }
      continue;
    }
    // The real schema has a genuine cycle: users.semester_id references
    // semesters, and semesters.created_by references users (migration
    // 0044). No insert order satisfies both, so refusing here made every
    // core backup fail. Break the cycle at the table with the fewest
    // unmet parents and let restore defer foreign keys during the load;
    // the foreign_key_check after the load still proves integrity.
    const [broken] = [...remaining].sort((a, b) => {
      const unmet = (table) => [...dependencies.get(table)].filter((parent) => remaining.has(parent)).length;
      return unmet(a) - unmet(b) || a.localeCompare(b);
    });
    ordered.push(broken);
    remaining.delete(broken);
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

/** Column definitions from a CREATE TABLE statement, in declaration order.
 *  Table-level constraints (PRIMARY KEY (...), FOREIGN KEY, CHECK, UNIQUE)
 *  are not columns and are skipped. */
function parseTableColumns(sql) {
  const open = (sql ?? "").indexOf("(");
  const close = (sql ?? "").lastIndexOf(")");
  if (open < 0 || close <= open) return [];
  const body = sql.slice(open + 1, close);
  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of body) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current);
  const columns = [];
  for (const part of parts) {
    const definition = part.trim().replace(/\s+/g, " ");
    const match = definition.match(/^(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][\w]*))\s*(.*)$/);
    if (!match) continue;
    const name = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (["PRIMARY", "FOREIGN", "CHECK", "UNIQUE", "CONSTRAINT"].includes(name.toUpperCase())) continue;
    columns.push({ name, definition });
  }
  return columns;
}

function sameTableShape(expectedSql, actualSql) {
  // Column order in the stored CREATE TABLE text depends on whether a
  // column arrived inline, by migration ALTER, or by runtime ALTER; the
  // shape that matters is the same columns with the same definitions.
  const shape = (sql) => parseTableColumns(sql)
    .map((column) => `${column.name.toLowerCase()}:${column.definition.toLowerCase()}`)
    .sort()
    .join("\n");
  return shape(expectedSql) === shape(actualSql);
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
    else if (expectedObject.tbl_name !== actualObject.tbl_name
      || (expectedObject.type === "table"
        ? !sameTableShape(expectedObject.sql, actualObject.sql)
        : expectedObject.sql !== actualObject.sql)) {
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
    // The hash is over the stored CREATE TABLE text, whose column order
    // legitimately differs when a column arrived by ALTER instead of
    // inline. It only adds information when the shape comparison already
    // found a difference; on its own it is not a failure.
    if (!schemaDifferences.length && manifest.observedSchemaSha256 && actualSchemaHash !== manifest.observedSchemaSha256) {
      console.warn(`Schema text differs from the backup for ${database} (column order from ALTERs); column shapes match.`);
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
  const exported = await readFile(file, "utf8");
  const totalRows = Object.values(rowCounts).reduce((sum, count) => sum + count, 0);
  if (totalRows > 0 && !/INSERT INTO/i.test(exported)) {
    throw new Error(`Export of ${database} produced no rows although ${totalRows} were counted; refusing an empty backup.`);
  }
  const dataSha256 = createHash("sha256").update(exported).digest("hex");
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

  // The empty-target check runs BEFORE migrations, because migrations
  // themselves seed rows (the default cohorts and the instance_settings
  // singleton since 0044): a target checked after migrating is never
  // empty, which made every core restore refuse itself. What must be
  // refused is a target that already holds somebody's data; rows the
  // migrations seed into a verified-empty target are cleared below,
  // before the backup's own copies of them load.
  const preExisting = jsonRows(await wrangler([
    "d1", "execute", database, "--local", "--json", "--command",
    // FTS virtual tables and their shadow tables hold internal rows from
    // the moment they are created; they are index, not instance data.
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' AND name NOT LIKE '%\\_fts' ESCAPE '\\' AND name NOT LIKE '%\\_fts\\_%' ESCAPE '\\'",
  ], context, database, `list pre-restore tables ${database}`)).map((row) => row.name);
  if (preExisting.length) {
    const counts = jsonRows(await wrangler([
      "d1", "execute", database, "--local", "--json", "--command",
      `SELECT ${preExisting.map((table, index) => `(SELECT COUNT(*) FROM "${table.replaceAll('"', '""')}") AS "count_${index}"`).join(", ")}`,
    ], context, database, `check empty restore target ${database}`))[0] ?? {};
    // A merely-migrated target holds only seed rows, never more than the
    // backup itself carries, and never rows in the tables that define an
    // instance's data (users, exams). Anything beyond that is somebody's
    // data and restore refuses to overwrite it.
    const { required } = requiredTablePolicy(migrations);
    const populated = preExisting.filter((table, index) => {
      const rows = Number(counts[`count_${index}`] ?? 0);
      return rows > 0 && (required.includes(table) || rows > Number(manifest.tableRowCounts?.[table] ?? 0));
    });
    if (populated.length) {
      throw new Error(`Restore target ${database} is not empty: ${populated.join(", ")} already hold rows.`);
    }
  }

  await wrangler(["d1", "migrations", "apply", database, "--local"], context, database, `apply migrations to ${database}`);
  // Some tables are created at runtime, not by migrations — the AI worker's
  // key tables (`ai_instance_keys`, `ai_user_keys`) live in the core database
  // and are created lazily on first use. A backup of any instance that ever
  // configured AI contains them, so restore recreates exactly the manifest
  // tables the migrations did not, from the schema the manifest recorded,
  // before counting or loading rows. Without this the data load dies on
  // "no such table" and the backup is unrestorable. The manifest comes from
  // the same backup directory as the data file being loaded, so this adds no
  // new trust boundary; the statement shape is still checked.
  const existing = new Set(jsonRows(await wrangler([
    "d1", "execute", database, "--local", "--json", "--command",
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ], context, database, `list restore target tables ${database}`)).map((row) => row.name));
  if (Array.isArray(manifest.schemaObjects)) {
    const runtimeTables = manifest.schemaObjects.filter((object) =>
      object.type === "table" && manifest.tables.includes(object.name) && !existing.has(object.name));
    for (const table of runtimeTables) {
      if (!/^\s*CREATE\s+TABLE\s+/i.test(table.sql ?? "") || table.sql.includes(";")) {
        throw new Error(`Refusing to recreate runtime table ${table.name}: manifest schema is not a single CREATE TABLE.`);
      }
      await wrangler([
        "d1", "execute", database, "--local", "--command", table.sql,
      ], context, database, `recreate runtime table ${table.name} in ${database}`);
    }
    const runtimeNames = new Set(runtimeTables.map((table) => table.name));
    for (const index of manifest.schemaObjects.filter((object) =>
      object.type === "index" && runtimeNames.has(object.tbl_name) && object.sql)) {
      if (!/^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+/i.test(index.sql) || index.sql.includes(";")) {
        throw new Error(`Refusing to recreate runtime index ${index.name}: manifest schema is not a single CREATE INDEX.`);
      }
      await wrangler([
        "d1", "execute", database, "--local", "--command", index.sql,
      ], context, database, `recreate runtime index ${index.name} in ${database}`);
    }
    if (runtimeTables.length) {
      console.log(`Recreated ${runtimeTables.length} runtime table(s) the migrations do not own: ${runtimeTables.map((table) => table.name).join(", ")}`);
      for (const table of runtimeTables) existing.add(table.name);
    }
  }
  const missingTables = manifest.tables.filter((table) => !existing.has(table));
  if (missingTables.length) {
    throw new Error(
      `Restore cannot recreate table(s) ${missingTables.join(", ")}: the backup manifest records no schema for them `
      + "(a pre-schema manifest, or a runtime table the manifest did not describe). Take a fresh backup with the current script.",
    );
  }
  // Runtime schema drift is not only whole tables: the exams worker adds
  // `exams.shuffle_choices` and `exam_attempts.option_order` through
  // guarded ALTERs that no migration carries (a migration ALTER would fail
  // on every instance the runtime already healed). A backup of a live
  // instance therefore names columns a migration-built target lacks, and
  // the data load dies on them. Add exactly the missing columns, with the
  // definitions the manifest recorded, before loading.
  if (Array.isArray(manifest.schemaObjects)) {
    // Live columns from the stored CREATE TABLE text: D1 refuses
    // pragma_table_info joins (SQLITE_AUTH), and the stored text is what
    // the manifest recorded for the source anyway.
    const liveColumns = new Map();
    for (const object of (await querySchema(database, context)).objects) {
      if (object.type !== "table") continue;
      liveColumns.set(object.name, new Set(parseTableColumns(object.sql).map((column) => column.name)));
    }
    for (const object of manifest.schemaObjects) {
      if (object.type !== "table" || !manifest.tables.includes(object.name)) continue;
      const have = liveColumns.get(object.name) ?? new Set();
      for (const column of parseTableColumns(object.sql)) {
        if (have.has(column.name)) continue;
        if (/PRIMARY\s+KEY|UNIQUE/i.test(column.definition)) {
          throw new Error(`Restore cannot add missing column ${object.name}.${column.name}: its definition carries a key constraint.`);
        }
        await wrangler([
          "d1", "execute", database, "--local", "--command",
          `ALTER TABLE "${object.name.replaceAll('"', '""')}" ADD COLUMN ${column.definition}`,
        ], context, database, `add runtime column ${object.name}.${column.name} in ${database}`);
        console.log(`Added runtime column ${object.name}.${column.name} the migrations do not own`);
      }
    }
  }
  const tableNames = new Set(manifest.tables);
  const dataFile = path.join(backup, manifest.dataFile);
  const content = await readFile(dataFile);
  if (createHash("sha256").update(content).digest("hex") !== manifest.dataSha256) throw new Error(`Checksum mismatch: ${manifest.dataFile}`);
  // Clear the rows migrations seeded into the verified-empty target, so
  // the backup's copies load without primary-key conflicts. Only manifest
  // tables are touched, and only after the pre-migration check above.
  await wrangler([
    "d1", "execute", database, "--local", "--command",
    `PRAGMA defer_foreign_keys = ON; ${manifest.tables.map((table) => `DELETE FROM "${table.replaceAll('"', '""')}";`).join(" ")}`,
  ], context, database, `clear migration seed rows in ${database}`);
  // The schema's foreign-key graph has a real cycle (users <-> semesters),
  // so no insert order is valid at every step. Defer enforcement for the
  // load itself; the foreign_key_check below is what proves the result.
  // The backup directory is never mutated: the pragma rides a temp copy.
  const loadDir = await mkdtemp(path.join(os.tmpdir(), "osler-d1-restore-load-"));
  try {
    const loadFile = path.join(loadDir, "load.sql");
    await writeFile(loadFile, `PRAGMA defer_foreign_keys = ON;\n${content.toString("utf8")}`, "utf8");
    await wrangler(["d1", "execute", database, "--local", "--file", loadFile], context, database, `load data into ${database}`);
  } finally {
    await rm(loadDir, { recursive: true, force: true });
  }

  if (tableNames.has("content_objects")) {
    // content_fts was dropped in migration 0047 (nothing read it; its
    // triggers taxed every content write). Rebuild it only when the
    // target schema still carries it — a pre-0047 database restoring an
    // old backup — so a current-schema restore does not die on a table
    // that no longer exists.
    const fts = jsonRows(await wrangler([
      "d1", "execute", database, "--local", "--json", "--command",
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'content_fts'",
    ], context, database, `check content_fts in ${database}`));
    if (fts.length) {
      await wrangler([
        "d1", "execute", database, "--local", "--command",
        "DELETE FROM content_fts; INSERT INTO content_fts (rowid, content_id, title, body) SELECT rowid, id, title, '' FROM content_objects;",
      ], context, database, `rebuild content_fts in ${database}`);
    }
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
      // A runtime-created table, the shape the AI worker's key tables have:
      // in the database and in the backup, but in no migration, so restore
      // has to recreate it from the manifest before loading its rows.
      "CREATE TABLE runtime_probe (id TEXT PRIMARY KEY, note TEXT NOT NULL);",
      "CREATE INDEX runtime_probe_note_idx ON runtime_probe (note);",
      "INSERT INTO runtime_probe (id, note) VALUES ('probe-1', 'created at runtime');",
      // The schema's real foreign-key cycle, with rows on both sides:
      // users.semester_id -> semesters and semesters.created_by -> users.
      // Backup used to refuse this graph outright; restore must load it
      // with deferred foreign keys and pass foreign_key_check.
      "INSERT INTO cohorts (id, label, created_at, updated_at) VALUES ('backup-cohort', 'Backup cohort', 1, 1);",
      "INSERT INTO semesters (id, cohort_id, slug, label, created_at, updated_at, created_by) VALUES ('backup-semester', 'backup-cohort', 's1', 'Semester 1', 1, 1, 'backup-user');",
      "UPDATE users SET semester_id = 'backup-semester' WHERE id = 'backup-user';",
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
      // A pre-schema manifest also predates runtime tables in the backup:
      // it cannot describe runtime_probe, so a faithful legacy backup
      // would not contain it at all.
      legacy.tables = legacy.tables.filter((table) => table !== "runtime_probe");
      legacy.tableRowCounts = { ...legacy.tableRowCounts };
      delete legacy.tableRowCounts.runtime_probe;
      return legacy;
    });
    // A pre-fix v1 manifest hashed all sqlite_master objects, including FTS internals.
    const legacyManifest = JSON.parse(await readFile(path.join(legacyBackup, "manifest.json"), "utf8"));
    const sourceSnapshot = await querySchema(names[0], context);
    legacyManifest.observedSchemaSha256 = observedSchemaHash(sourceSnapshot.rawObjects);
    const legacyDataFile = path.join(legacyBackup, legacyManifest.dataFile);
    const legacyData = (await readFile(legacyDataFile, "utf8"))
      .split("\n").filter((line) => !line.includes("runtime_probe")).join("\n");
    await writeFile(legacyDataFile, legacyData, "utf8");
    legacyManifest.dataSha256 = createHash("sha256").update(legacyData).digest("hex");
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

    // Migration 0047 dropped content_fts: the restored schema must not
    // carry it, and the synthetic article is verified on the table that
    // actually holds it.
    const searchRows = jsonRows(await wrangler([
      "d1", "execute", names[2], "--local", "--json", "--command",
      "SELECT id FROM content_objects WHERE title = 'logicalbackupneedle'",
    ], context, names[2], "verify restored content"));
    if (searchRows.length !== 1 || searchRows[0].id !== "backup-content") throw new Error("Restored content_objects did not find the synthetic article.");
    const ftsRows = jsonRows(await wrangler([
      "d1", "execute", names[2], "--local", "--json", "--command",
      "SELECT name FROM sqlite_master WHERE name LIKE 'content_fts%'",
    ], context, names[2], "verify content_fts dropped"));
    if (ftsRows.length) throw new Error("Restored schema still carries content_fts after migration 0047.");
    const attempts = jsonRows(await wrangler([
      "d1", "execute", names[3], "--local", "--json", "--command",
      "SELECT status, deadline_at, CAST(answers AS TEXT) AS answers FROM exam_attempts WHERE id='backup-attempt'",
    ], context, names[3], "verify restored in-progress attempt"));
    if (attempts.length !== 1 || attempts[0].status !== "in_progress" || Number(attempts[0].deadline_at) !== 999999 || attempts[0].answers !== '{"q1":1}') {
      throw new Error("Restored in-progress attempt did not retain status, deadline, and answers.");
    }
    const probe = jsonRows(await wrangler([
      "d1", "execute", names[2], "--local", "--json", "--command",
      "SELECT note FROM runtime_probe WHERE id = 'probe-1'",
    ], context, names[2], "verify restored runtime table"));
    if (probe.length !== 1 || probe[0].note !== "created at runtime") {
      throw new Error("Restored runtime table did not retain its row.");
    }
    console.log("PASS local logical backup self-test: both schemas rebuilt from migrations; authoritative table snapshots loaded; restored content and in-progress attempt verified.");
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
      [--persist-to <dir>]  (local only: the wrangler state directory)
  node scripts/d1-logical-backup.mjs restore --database <name> --backup <dir>
      [--migrations <dir>] --local [--no-verify] [--persist-to <dir>]
  node scripts/d1-logical-backup.mjs self-test
  osler backup d1 --output <dir> [--live] · osler restore d1 --backup <dir> [--live]
Remote backup asks for typed confirmation. Restore is local-only. Exit 0/1.`;

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) { console.log(BACKUP_USAGE); return; }
  const args = parseArgs(process.argv.slice(2));
  if (args.action === "self-test") return selfTest();
  if (args.action === "manifest-self-test") return manifestSelfTest();
  const context = {
    mode: args.mode ?? "local",
    account_name: args.account_name,
    no_verify: args.no_verify === true,
    cwd: workerRoot,
    persist_to: args.persist_to ? path.resolve(repoRoot, args.persist_to) : undefined,
  };
  if (!(["local", "remote"].includes(context.mode))) throw new Error("Select --local or --remote.");
  if (context.persist_to && context.mode === "remote") {
    throw new Error("--persist-to names a local state directory; it cannot be combined with --remote.");
  }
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
