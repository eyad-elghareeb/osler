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
const { checkExamsSchema, describeExamsSchema, reportExamsSchemaDrift } = await import("../src/exams-schema.ts");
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
  // All five findings, not the two that were easy to name: a column check that
  // silently stopped reporting one of them would still pass on the pair above.
  assert.ok(report.divergences.some((d) => d.kind === "column" && d.table === "exams" && d.column === "folder_id" && d.migration === "0002_exam_folders.sql"));
  assert.ok(report.divergences.some((d) => d.kind === "column" && d.table === "exam_attempts" && d.column === "answer_key" && d.migration === "0005_exam_attempt_answer_key.sql"));
  assert.ok(report.divergences.some((d) => d.kind === "column" && d.table === "exams" && d.column === "semester_id" && d.migration === "0007_exam_semester_id.sql"));
  assert.equal(report.divergences.length, 5, JSON.stringify(report.divergences));
  const line = describeExamsSchema(report);
  assert.match(line, /exam_folders/);
  assert.match(line, /npm run db:migrate:exams/);
});

test("reads the shape on a surface that refuses PRAGMA", async () => {
  // The first version of this check read columns with PRAGMA table_info, and
  // wrangler's local D1 refuses it with `not authorized: SQLITE_AUTH` - so on
  // the surface that matters the column half reported its own failure instead
  // of the database's shape. Nothing caught that, because node:sqlite happily
  // runs a pragma. This shim refuses one, the way D1 does.
  const db = openDb("0001");
  const refusing = {
    prepare(sql) {
      if (/^\s*PRAGMA\b/i.test(sql)) throw new Error("not authorized: SQLITE_AUTH");
      return { all: async () => ({ results: db.prepare(sql).all() }) };
    },
  };
  const report = await checkExamsSchema(refusing);
  assert.equal(report.ok, false);
  assert.equal(report.checked, true);
  assert.ok(
    report.divergences.some((d) => d.kind === "column" && d.table === "exams" && d.column === "cohort_id"),
    "the column half must still report a real finding when the pragma is refused",
  );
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
      // The health count folds users and invites into one statement
      // answering both; the per-table fallback counts one.
      return {
        first: async () =>
          /FROM users/.test(sql) && /FROM invites/.test(sql)
            ? { users: 3, invites: 1 }
            : { n: /users/.test(sql) ? 3 : 1 },
      };
    },
  };
  const health = await instanceHealth({ DB: core, EXAMS_DB: d1Over(openDb("0001")) });
  assert.equal(health.database.ok, true);
  assert.equal(health.examsSchema.ok, false);
  assert.ok(health.examsSchema.divergences.length > 0);
});

test("health reports exams schema as unchecked when exam mode is off", async () => {
  const core = { prepare() { return { first: async () => ({ users: 0, invites: 0 }) }; } };
  const health = await instanceHealth({ DB: core });
  assert.deepEqual(health.examsSchema, { ok: true, checked: false, divergences: [] });
});

/** A D1-shaped adapter over a real SQLite database, with bind(). */
function d1Bindable(db) {
  const run = (sql, params) => {
    const statement = db.prepare(sql);
    const rows = statement.all(...params);
    return { results: rows };
  };
  return {
    prepare(sql) {
      const handle = (params) => ({
        all: async () => run(sql, params),
        first: async () => run(sql, params).results[0] ?? null,
        run: async () => {
          db.prepare(sql).run(...params);
          return { success: true };
        },
      });
      const bound = handle([]);
      return { ...bound, bind: (...params) => handle(params) };
    },
  };
}

function stateDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE analytics_job_state (name TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)");
  return db;
}

test("a database that stays behind is logged once, not every run", async () => {
  const exams = d1Over(openDb("0001"));
  const state = stateDb();
  const lines = [];
  const log = (message) => lines.push(message);

  assert.equal(await reportExamsSchemaDrift(exams, d1Bindable(state), log), "logged");
  assert.equal(await reportExamsSchemaDrift(exams, d1Bindable(state), log), "silent");
  assert.equal(await reportExamsSchemaDrift(exams, d1Bindable(state), log), "silent");
  assert.equal(lines.length, 1, "one line for one unchanged divergence set");
  assert.match(lines[0], /exam_folders/);
});

test("a different divergence set is logged again, and coming back into step is said once", async () => {
  const state = d1Bindable(stateDb());
  const lines = [];
  const log = (message) => lines.push(message);

  assert.equal(await reportExamsSchemaDrift(d1Over(openDb("0001")), state, log), "logged");
  // 0003 applied: fewer things missing, so this is a different set.
  assert.equal(await reportExamsSchemaDrift(d1Over(openDb("0003")), state, log), "logged");
  // Every migration applied: back in step, said once.
  assert.equal(await reportExamsSchemaDrift(d1Over(openDb()), state, log), "recovered");
  assert.equal(await reportExamsSchemaDrift(d1Over(openDb()), state, log), "silent");
  assert.equal(lines.length, 3);
  assert.match(lines[2], /back in step/);
});

test("no state store still reports, and never throws", async () => {
  const lines = [];
  assert.equal(await reportExamsSchemaDrift(d1Over(openDb("0001")), null, (m) => lines.push(m)), "logged");
  assert.equal(lines.length, 1);
  assert.equal(await reportExamsSchemaDrift(undefined, null, () => assert.fail("should not log")), "unavailable");
});

test("the check reads sqlite_master and never a pragma", async () => {
  // Learned the hard way: wrangler's local D1 refuses PRAGMA with SQLITE_AUTH,
  // so a check built on PRAGMA would report its own failure instead of the
  // database's shape. This pins the query the check is allowed to make.
  const seen = [];
  const db = openDb();
  const adapter = {
    prepare(sql) {
      seen.push(sql);
      return { all: async () => ({ results: db.prepare(sql).all() }) };
    },
  };
  assert.equal((await checkExamsSchema(adapter)).ok, true);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /sqlite_master/);
  assert.doesNotMatch(seen[0], /pragma/i);
});
