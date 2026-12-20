// Proof for the exams schema check.
//
// Builds a real SQLite database from the real migrations-exams files and runs
// the check against it, so the thing being proved is the comparison an operator
// will see, not a mock of it.
//
//   node --test scripts/exams-schema-check-sqlite.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

register("./ts-extension-resolve.mjs", import.meta.url);
const { checkExamsSchema, describeExamsSchema } = await import("../src/exams-schema.ts");
const { instanceHealth } = await import("../src/instance-health.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const EXAMS_MIGRATIONS = path.join(here, "..", "migrations-exams");

function migrationFiles(upTo) {
  return fs
    .readdirSync(EXAMS_MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .filter((f) => !upTo || f.slice(0, 4) <= upTo);
}

/** The slice of D1 the check uses: prepare(sql).all(). */
function d1Over(db) {
  return {
    prepare(sql) {
      return { all: async () => ({ results: db.prepare(sql).all() }) };
    },
  };
}

function openDb(upTo) {
  const db = new DatabaseSync(":memory:");
  for (const file of migrationFiles(upTo)) db.exec(fs.readFileSync(path.join(EXAMS_MIGRATIONS, file), "utf8"));
  return db;
}

test("a database built from every exams migration matches", async () => {
  const report = await checkExamsSchema(d1Over(openDb()));
  assert.deepEqual(report, { ok: true, checked: true, divergences: [] });
  assert.equal(describeExamsSchema(report), null);
});

test("a database stopped at 0001 names what is missing and which migration supplies it", async () => {
  const report = await checkExamsSchema(d1Over(openDb("0001")));
  assert.equal(report.ok, false);
  assert.equal(report.checked, true);
  assert.ok(report.divergences.some((d) => d.kind === "table" && d.table === "exam_folders" && d.migration === "0002_exam_folders.sql"));
  assert.ok(report.divergences.some((d) => d.kind === "column" && d.table === "exams" && d.column === "cohort_id" && d.migration === "0003_exam_cohort_id.sql"));
  const line = describeExamsSchema(report);
  assert.match(line, /exam_folders/);
  assert.match(line, /npm run db:migrate:exams/);
});

test("an empty exams database reports every table and never throws", async () => {
  const report = await checkExamsSchema(d1Over(openDb("0000")));
  assert.equal(report.ok, false);
  const tables = report.divergences.filter((d) => d.kind === "table").map((d) => d.table);
  assert.deepEqual(tables, ["exams", "exam_attempts", "exam_question_stats", "exam_folders"]);
});

test("no exams database bound is not a failure", async () => {
  assert.deepEqual(await checkExamsSchema(undefined), { ok: true, checked: false, divergences: [] });
  assert.equal(describeExamsSchema(await checkExamsSchema(null)), null);
});

test("a broken probe reports itself instead of throwing", async () => {
  const report = await checkExamsSchema({ prepare() { throw new Error("D1_ERROR: no such connection"); } });
  assert.equal(report.ok, false);
  assert.equal(report.checked, true);
  assert.match(report.error, /D1_ERROR/);
  assert.match(describeExamsSchema(report), /exams schema check failed/);
});

test("health still answers when the exams database is behind", async () => {
  // The whole point of the non-blocking design: a behind exams database must
  // show up in health, not take health down.
  const core = {
    prepare(sql) {
      return { first: async () => (/users/.test(sql) ? { n: 3 } : { n: 1 }) };
    },
  };
  const health = await instanceHealth({ DB: core, EXAMS_DB: d1Over(openDb("0001")) });
  assert.equal(health.database.ok, true);
  assert.equal(health.examsSchema.ok, false);
  assert.ok(health.examsSchema.divergences.length > 0);
});

test("health reports exams schema as unchecked when exam mode is off", async () => {
  const core = { prepare() { return { first: async () => ({ n: 0 }) }; } };
  const health = await instanceHealth({ DB: core });
  assert.deepEqual(health.examsSchema, { ok: true, checked: false, divergences: [] });
});
