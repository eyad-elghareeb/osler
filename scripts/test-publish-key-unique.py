"""Prove migrations/0014 against real SQLite with seeded duplicates.

Passes, each in its own in-memory database:
  1. the index ALONE   -> must FAIL (the control: proves the seed really has
                          duplicates, so pass 2 succeeding means something)
  2. the dedupe+index  -> must succeed, keeping the right survivors
  3. re-running dedupe -> must be a no-op (idempotent)
  4. a new duplicate   -> must be rejected
  5. a NULL key        -> must still be accepted (drafts are unconstrained)

Pass 2 exists because the first draft of this migration used a bare
`id NOT IN (...)`: the subquery only selects rows that HAVE a key, so every
draft's id was "not a survivor" and the DELETE wiped every unpublished object
on the instance. A migration that looks obviously right is not evidence.

Usage: python scripts/test-publish-key-unique.py
"""

import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIG = ROOT / "cloudflare/worker/migrations/0014_content_published_key_unique.sql"

SCHEMA = """
CREATE TABLE content_objects (
  id TEXT PRIMARY KEY,
  r2_key_base TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL,
  title TEXT,
  language TEXT NOT NULL DEFAULT 'en',
  status TEXT NOT NULL DEFAULT 'draft',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  published_r2_key TEXT,
  origin_r2_key TEXT
);
CREATE INDEX content_objects_published_key ON content_objects(published_r2_key);
"""

# a/b: clean published packs. c/d: a published and a draft racing on a's key.
# e/f/g: drafts with no published key at all. h/i: two published racing on one
# article key.
SEED = """
INSERT INTO content_objects VALUES ('a','base/a','quiz','A','en','published','u',100,100,'content-files/qbank/x/pack.json',NULL);
INSERT INTO content_objects VALUES ('b','base/b','quiz','B','en','published','u',200,200,'content-files/qbank/x/other.json',NULL);
INSERT INTO content_objects VALUES ('c','base/c','quiz','C','en','published','u',300,300,'content-files/qbank/x/pack.json',NULL);
INSERT INTO content_objects VALUES ('d','base/d','quiz','D','en','draft','u',150,150,'content-files/qbank/x/pack.json',NULL);
INSERT INTO content_objects VALUES ('e','base/e','quiz','E','en','draft','u',400,400,NULL,NULL);
INSERT INTO content_objects VALUES ('f','base/f','quiz','F','en','draft','u',500,500,NULL,NULL);
INSERT INTO content_objects VALUES ('g','base/g','quiz','G','en','draft','u',600,600,NULL,NULL);
INSERT INTO content_objects VALUES ('h','base/h','library','H','en','published','u',700,700,'content-files/library/y/a.md',NULL);
INSERT INTO content_objects VALUES ('i','base/i','library','I','en','published','u',800,800,'content-files/library/y/a.md',NULL);
"""

seed_sql = SCHEMA + SEED
mig_sql = MIG.read_text(encoding="utf8")

# Strip `--` comments BEFORE splitting: the migration's own prose contains
# semicolons, so a naive split on ";" shreds the first statement.
stripped = "\n".join(l for l in mig_sql.splitlines() if not l.strip().startswith("--"))
statements = [s.strip() for s in stripped.split(";") if s.strip()]
index_stmt = next(s for s in statements if "CREATE UNIQUE INDEX" in s)
dedupe_stmt = next(s for s in statements if s.lstrip().upper().startswith("DELETE"))
assert len(statements) == 2, f"expected 2 executable statements, got {statements}"

failures = []


def fresh() -> sqlite3.Connection:
    con = sqlite3.connect(":memory:")
    con.executescript(seed_sql)
    return con


# ── 1. CONTROL: index alone must fail on the seeded duplicates ────────────
con = fresh()
try:
    con.execute(index_stmt)
    failures.append("CONTROL FAILED: index alone succeeded, so the seed has no duplicates")
    print("control: index alone SUCCEEDED (unexpected)")
except sqlite3.IntegrityError as e:
    print(f"control: index alone correctly rejected -> {e}")

# ── 2. dedupe + index must succeed and keep the right survivors ───────────
con = fresh()
con.execute(dedupe_stmt)
con.execute(index_stmt)
rows = con.execute("SELECT id, status, published_r2_key FROM content_objects ORDER BY id").fetchall()
survivors = {r[0]: r for r in rows}
print("\nafter migration:")
for r in rows:
    print("  ", r)

def expect(cond, msg):
    if not cond:
        failures.append(msg)

# 'a' (published, earliest) beats 'c' (published, later) and 'd' (draft) for
# the same content-files/qbank/x/pack.json key.
expect("a" in survivors, "survivor for pack.json should be the published 'a', not 'c'/'d'")
expect("c" not in survivors, "'c' (later published duplicate) should have been deleted")
expect("d" not in survivors, "'d' (draft duplicate) should have been deleted")
# Untouched packs.
expect("b" in survivors, "unrelated published pack 'b' must survive")
expect("e" in survivors and "f" in survivors and "g" in survivors, "NULL published_key drafts must all survive")
# 'h' is the older of two published duplicates on an article key.
expect("h" in survivors and "i" not in survivors, "'h' (earlier) should win over 'i' on the article key")

# ── 3. the dedupe is idempotent ──────────────────────────────────────────
before = survivors.keys()
con.execute(dedupe_stmt)
after = {r[0] for r in con.execute("SELECT id FROM content_objects")}
expect(before == after, f"second dedupe changed the survivor set: {before} -> {after}")

# ── 4. a new duplicate is now rejected at write time ──────────────────────
try:
    con.execute(
        "INSERT INTO content_objects (id, r2_key_base, content_type, created_by, created_at, updated_at, published_r2_key) "
        "VALUES ('z','base/z','quiz','u',1,1,'content-files/qbank/x/pack.json')"
    )
    failures.append("a duplicate published_r2_key was ACCEPTED after the migration")
    print("\npost-migration duplicate: ACCEPTED (unexpected)")
except sqlite3.IntegrityError as e:
    print(f"\npost-migration duplicate correctly rejected -> {e}")

# ── 5. a NULL published_r2_key is still allowed (drafts must work) ────────
try:
    con.execute(
        "INSERT INTO content_objects (id, r2_key_base, content_type, created_by, created_at, updated_at, published_r2_key) "
        "VALUES ('z2','base/z2','quiz','u',1,1,NULL)"
    )
    print("post-migration NULL duplicate: accepted (expected — drafts are unconstrained)")
except sqlite3.IntegrityError as e:
    failures.append(f"NULL published_r2_key was rejected: {e}")

print()
if failures:
    print("FAILED")
    for f in failures:
        print("  -", f)
    sys.exit(1)
print("OK - 0014 dedupes deterministically, is idempotent, and enforces uniqueness")
