-- Question-bank analysis: runs, per-question checks, and the flags a run produces.
--
-- Numbering note: dev's chain runs 0032_search, 0033_cohort_scope and
-- 0034_search_cohorts; 0035 is the next free number in the real directory, so the
-- chain stays linear when this lands. (0032_question_bank_attempts lives on a
-- branch that has not landed; it does not affect this number.)
--
-- The analysis is read-only against content: it never writes to a bank table,
-- never publishes, and never reads a deployed instance. It reads the bank's
-- questions from D1, asks the Decision model closed questions about each one,
-- and stores what came back so an admin can work through the flags later.
--
-- Two tables, not one, because "checked and clean" and "checked and flagged"
-- are different facts. `qbank_analysis_checks` is the resume marker (one row
-- per question the run has looked at, whether or not it found anything), and
-- `qbank_analysis_flags` holds one row per finding. Without the first, a
-- resumed run would re-ask the model about every clean question and pay twice.
CREATE TABLE IF NOT EXISTS qbank_analysis_runs (
  id TEXT PRIMARY KEY,
  bank_id TEXT NOT NULL,
  bank_slug TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  -- running: a step can be called. paused: a step is refused until resumed.
  -- done: every question checked. failed: the last step threw and said why.
  status TEXT NOT NULL DEFAULT 'running',
  model TEXT NOT NULL,
  classes TEXT NOT NULL,
  thresholds TEXT NOT NULL,
  item_total INTEGER NOT NULL DEFAULT 0,
  item_done INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  est_tokens INTEGER,
  est_usd REAL,
  -- Free-tier pacing: the tokens this run has spent inside the current
  -- one-minute window, and when that window started. The step route refuses to
  -- spend past the budget instead of letting the upstream 429 arrive.
  window_tokens INTEGER NOT NULL DEFAULT 0,
  window_started_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS qbank_analysis_runs_bank ON qbank_analysis_runs(bank_id, created_at DESC);

CREATE TABLE IF NOT EXISTS qbank_analysis_checks (
  run_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, question_id)
);

CREATE TABLE IF NOT EXISTS qbank_analysis_flags (
  run_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  -- Machine code: answer_key, lecture_misfit, near_duplicate, item_defect,
  -- no_explanation, duplicate_option, same_wording.
  code TEXT NOT NULL,
  -- A flag is a probability crossing a stated threshold, never a verdict.
  probability REAL,
  -- Answer-key flags only: how far the model's preferred option beat the keyed
  -- one. A near-zero margin is a hard question, not a defect.
  margin REAL,
  -- Composed in code from the model's answers. The model returns no text.
  reason TEXT NOT NULL,
  payload TEXT,
  -- open: not dealt with. agreed: an admin accepts the finding. ignored: an
  -- admin looked and disagreed or decided not to act.
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (run_id, question_id, code)
);
CREATE INDEX IF NOT EXISTS qbank_analysis_flags_status ON qbank_analysis_flags(run_id, status, code);
