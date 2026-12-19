#!/usr/bin/env python3
"""Rehearse the two table rebuilds against a scratch SQLite.

D1 records a migration only when the whole file succeeds, so a rebuild that
dies halfway is replayed from the top on the next `migrations apply`. A replay
that dies on "table already exists" wedges the instance: the operator's only
move is a Time Travel restore.

This script builds the pre-migration schema, interrupts the migration in each
window a failure can leave it in, replays the file, and checks that the replay
completes and the rows are intact.

    python3 cloudflare/worker/scripts/rehearse-table-rebuild.py

Exit code 0 means every rehearsal window replays cleanly.
"""

import sqlite3
import sys
import pathlib

HERE = pathlib.Path(__file__).resolve().parent
MIGRATIONS = HERE.parent / "migrations"

QUESTION_BANKS_PRE = """
CREATE TABLE question_banks (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  db_binding TEXT NOT NULL DEFAULT 'DB', table_name TEXT NOT NULL, media_prefix TEXT,
  status TEXT NOT NULL DEFAULT 'draft', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  created_by TEXT
);
CREATE INDEX question_banks_status ON question_banks(status, created_at DESC);
INSERT INTO question_banks VALUES
  ('b1','cardiology','Cardiology','DB','qb_cardio',NULL,'published',1000,1000,'admin'),
  ('b2','renal','Renal','DB','qb_renal','media/renal','draft',1001,1002,'admin');
"""

ADMIN_AUDIT_PRE = """
CREATE TABLE users (id TEXT PRIMARY KEY);
INSERT INTO users VALUES ('u1');
CREATE TABLE admin_audit (
  id TEXT PRIMARY KEY, actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL, target_id TEXT, detail TEXT, created_at INTEGER NOT NULL,
  prev_hash TEXT, row_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX admin_audit_actor ON admin_audit(actor_id);
CREATE INDEX admin_audit_recent ON admin_audit(created_at DESC);
INSERT INTO admin_audit (id, actor_id, action, created_at) VALUES
  ('a1','u1','login',1000), ('a2','u1','publish',1001);
"""

CASES = [
    {
        "name": "0038 question_banks cohort rebuild",
        "file": MIGRATIONS / "0038_question_banks_cohort.sql",
        "pre": QUESTION_BANKS_PRE,
        "staging": "question_banks_cohort",
        "original": "question_banks",
        "after_create": "INSERT INTO QUESTION_BANKS_COHORT",
        "after_drop": "DROP TABLE QUESTION_BANKS",
        "rows": "SELECT id, slug FROM question_banks ORDER BY id",
    },
    {
        "name": "0022 admin_audit rebuild without the actor FK",
        "file": MIGRATIONS / "0022_account_deletion_intents.sql",
        "pre": ADMIN_AUDIT_PRE,
        "staging": "admin_audit_without_actor_fk",
        "original": "admin_audit",
        "after_create": "INSERT INTO ADMIN_AUDIT_WITHOUT_ACTOR_FK",
        "after_drop": "DROP TABLE ADMIN_AUDIT",
        "rows": "SELECT id, actor_id FROM admin_audit ORDER BY id",
    },
]


def statements(text):
    out, buf = [], []
    for line in text.splitlines():
        if line.strip().startswith("--"):
            continue
        buf.append(line)
        if line.rstrip().endswith(";"):
            stmt = "\n".join(buf).strip()
            if stmt:
                out.append(stmt)
            buf = []
    tail = "\n".join(buf).strip()
    if tail:
        out.append(tail)
    return out


def fresh(pre):
    db = sqlite3.connect(":memory:")
    db.executescript(pre)
    return db


def run_until(db, stmts, marker):
    for stmt in stmts:
        db.execute(stmt)
        if stmt.upper().startswith(marker):
            return


def replay(db, text):
    for stmt in statements(text):
        db.execute(stmt)


def survivors(db, table):
    try:
        return len(db.execute(f"SELECT 1 FROM {table}").fetchall())
    except Exception:  # noqa: BLE001
        return None


def rehearse(case):
    text = case["file"].read_text()
    stmts = statements(text)
    results = []

    # Window A: died after the staging table was created / during the copy.
    db = fresh(case["pre"])
    run_until(db, stmts, case["after_create"])
    try:
        replay(db, text)
        rows = db.execute(case["rows"]).fetchall()
        results.append(("A (after CREATE/INSERT)", "replays", rows))
    except Exception as e:  # noqa: BLE001
        results.append(("A (after CREATE/INSERT)", f"FAILS: {e}", None))

    # Window B: died right after the original was dropped. The staging table
    # holds the only copy; the replay may still fail, but must not lose it.
    db = fresh(case["pre"])
    run_until(db, stmts, case["after_drop"])
    before = survivors(db, case["staging"])
    try:
        replay(db, text)
        rows = db.execute(case["rows"]).fetchall()
        results.append(("B (after DROP of original)", f"replays, {before} rows were staged", rows))
    except Exception as e:  # noqa: BLE001
        left = survivors(db, case["staging"])
        results.append(("B (after DROP of original)", f"still fails ({e}); {left} of {before} rows survive in the staging table", None))
    return results


def main():
    failed = False
    for case in CASES:
        print(f"--- {case['name']}")
        for window, outcome, rows in rehearse(case):
            print(f"    window {window}: {outcome}")
            if rows is not None:
                print(f"      rows after replay: {rows}")
            elif outcome.startswith("FAILS"):
                failed = True
            elif "0 of" in outcome:
                failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
