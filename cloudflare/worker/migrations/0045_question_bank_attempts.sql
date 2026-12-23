-- What a student answered in a D1 question bank.
--
-- His decision: stats are per bank, never merged across banks. So every row
-- carries its bank_id and every rate is computed from a bank-filtered query.
-- There is no cross-bank view to build later - the filter is the answer.
--
-- The chosen answer is stored as a JSON array of indices (multi-select banks
-- exist), and `correct` is the verdict at the time of answering, so a later
-- edit to a question cannot rewrite history.
CREATE TABLE IF NOT EXISTS question_bank_attempts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  bank_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  chosen TEXT NOT NULL,
  correct INTEGER NOT NULL,
  answered_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS question_bank_attempts_user_bank ON question_bank_attempts(user_id, bank_id, answered_at DESC);
CREATE INDEX IF NOT EXISTS question_bank_attempts_question ON question_bank_attempts(bank_id, question_id);
