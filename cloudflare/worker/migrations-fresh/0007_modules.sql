-- 0007_modules.sql — the module ledger, and the instance's own record of what
-- it was built with.
--
-- This chain is applied IN FULL on every deploy, whatever the module set. That
-- is the rule that makes modules safe (see scripts/modules/registry.mjs): a
-- module contributes code, not DDL, so dropping one from a build can never
-- leave a half-migrated schema or a migration a later build trips over.
--
-- Two records exist for the module set, and they answer different questions:
--
--   1. THE BUILD MANIFEST, baked into the bundle at build time and served by
--      GET /v1/instance/modules. It says what code is actually in the graph —
--      the DECLARED set. It cannot drift from the code, because it is generated
--      from the same composition that produced the entries.
--
--   2. THIS TABLE, written at deploy time. It says what has actually run here,
--      including modules that ran once and are no longer in the bundle — the
--      ACTUAL history. A module absent from the current build keeps its row
--      with state = 'absent'; that is how "never had video" and "had video,
--      rebuilt without it" stay distinguishable.
--
-- The native Instance Manager holds the DESIRED set in instances.json. The
-- three are reconciled, never assumed (docs/cohort-native-schema.md §9): a
-- mismatch between declared and actual means the deploy did not finish, and a
-- mismatch between desired and declared means a rebuild is needed. The app
-- shows the difference; nothing flips a module on by inference.
--
-- It is a LEDGER, not a switch. Nothing reads it to decide whether to run a
-- migration, mount a route or serve a table.

PRAGMA foreign_keys = ON;

CREATE TABLE module_installs (
  module_id          TEXT PRIMARY KEY,
  version            TEXT NOT NULL,
  state              TEXT NOT NULL DEFAULT 'installed'
                     CHECK (state IN ('installed', 'absent')),
  -- 1 when the bundle that last deployed here contained this module. This is
  -- the column the app compares against the build manifest; `state` is the
  -- longer history.
  declared           INTEGER NOT NULL DEFAULT 1 CHECK (declared IN (0, 1)),
  first_installed_at INTEGER NOT NULL,
  last_seen_at       INTEGER NOT NULL,
  -- The build identity of the last deploy that included it (a git sha or a
  -- tag), and when. Free text on purpose: the build id is the deploy's, not a
  -- schema concern.
  build_id           TEXT,
  built_at           INTEGER,
  note               TEXT
);
CREATE INDEX module_installs_state ON module_installs(state, declared);
