-- The question-bank registry: one row per D1-backed bank.
--
-- A bank is a table (or a small set of tables) inside a database the Worker
-- already has a binding for. The registry is how everything else finds it: the
-- admin entry lists rows, and a student's picker lists rows. Nothing hardcodes
-- a table name at compile time - a bank resolves through its row.
--
-- `db_binding` names the Worker binding that holds the bank. A row naming a
-- binding the Worker does not have is refused by the API rather than falling
-- back to the core database: a silent fallback would put one bank's questions
-- in another bank's tables. Adding a database is an owner task (provision,
-- bind, deploy) that happens before any row can name it.
CREATE TABLE IF NOT EXISTS question_banks (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  db_binding TEXT NOT NULL DEFAULT 'DB',
  table_name TEXT NOT NULL,
  media_prefix TEXT,
  -- draft: being filled in. open: students may pick it. closed: readable,
  -- out of the picker.
  status TEXT NOT NULL DEFAULT 'draft',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  created_by TEXT
);
CREATE INDEX IF NOT EXISTS question_banks_status ON question_banks(status, created_at DESC);
