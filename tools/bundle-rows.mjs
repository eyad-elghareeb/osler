/**
 * Read a resource bundle's content tables out of its SQLite file.
 *
 * Node 22 carries `node:sqlite`, so this needs no dependency: nothing to
 * licence, nothing to bundle, and the same code runs for the CLI and for the
 * guard. Only the content tables are read - Tests, logs, flags and Refs are the
 * reader app's own state, not content.
 */
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function readBundleRows(dir, manifest) {
  const dbFile = join(dir, manifest.primaryDb ?? `${manifest.resourceId}.db`);
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const all = (sql) => db.prepare(sql).all();
  const has = (table) => all(`SELECT name FROM sqlite_master WHERE type='table' AND name='${table}'`).length > 0;
  const rows = {
    questions: all("SELECT * FROM Questions ORDER BY id"),
    answers: all("SELECT * FROM Answers ORDER BY qId, answerId"),
    meta: has("QuestionMeta") ? all("SELECT * FROM QuestionMeta") : [],
    subjects: has("Subjects") ? all("SELECT id, name FROM Subjects") : [],
    systems: has("Systems") ? all("SELECT id, name FROM Systems") : [],
  };
  db.close();
  return rows;
}
