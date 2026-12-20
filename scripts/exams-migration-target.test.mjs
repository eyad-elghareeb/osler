// Proof for scripts/exams-migration-target.js - the exams half of the deploy's
// migration step. The bug this guards: a present EXAMS_DB binding whose name
// cannot be read used to reach wrangler as `migrations apply null`.
//
//   node --test scripts/exams-migration-target.test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { examsMigrationTarget } = require("./exams-migration-target.js");

const BLOCK = (name) => `[[d1_databases]]\nbinding = "EXAMS_DB"\ndatabase_name = "${name}"\nmigrations_dir = "migrations-exams"\n`;

test("no exams binding means nothing to migrate", () => {
  assert.deepEqual(examsMigrationTarget(`[[d1_databases]]\nbinding = "DB"\ndatabase_name = "osler-cloud"\n`), {
    bindingPresent: false,
    database: null,
    problem: null,
  });
});

test("a bound exams database is the one migrated, by its own name", () => {
  const target = examsMigrationTarget(BLOCK("acme-db-exams"));
  assert.equal(target.database, "acme-db-exams");
  assert.equal(target.problem, null);
});

test("the core database's name is never borrowed for the exams database", () => {
  const toml = `[[d1_databases]]\nbinding = "DB"\ndatabase_name = "acme-db"\n\n${BLOCK("acme-db-exams")}`;
  assert.equal(examsMigrationTarget(toml).database, "acme-db-exams");
});

test("a commented-out binding is not a binding", () => {
  const toml = `# [[d1_databases]]\n# binding = "EXAMS_DB"\n# database_name = "osler-exams"\n`;
  assert.equal(examsMigrationTarget(toml).bindingPresent, false);
});

test("a binding with no readable name reports why instead of migrating null", () => {
  const toml = `[[d1_databases]]\nbinding = "EXAMS_DB"\nmigrations_dir = "migrations-exams"\n`;
  const target = examsMigrationTarget(toml);
  assert.equal(target.bindingPresent, true);
  assert.equal(target.database, null);
  assert.match(target.problem, /database_name could not be read/);
});

test("a name wrangler would refuse is refused here", () => {
  for (const bad of ["with space", "semi;colon", "x".repeat(64)]) {
    const target = examsMigrationTarget(BLOCK(bad));
    assert.equal(target.database, null, `${bad} must not be migrated`);
    assert.match(target.problem, /wrangler will not accept/);
  }
  // An empty name is reported as unreadable rather than as a bad name.
  const empty = examsMigrationTarget(BLOCK(""));
  assert.equal(empty.database, null);
  assert.match(empty.problem, /could not be read/);
});
