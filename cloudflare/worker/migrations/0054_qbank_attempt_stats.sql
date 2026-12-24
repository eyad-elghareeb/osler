-- Per-student, per-bank answer counter for D1 question banks.
--
-- The answer route returned the student's bank rate by COUNT/SUM over every
-- attempt they had ever made in that bank, so each answer cost O(history)
-- rows read and a session's total grew with the square of its length (a
-- student 2,000 answers in paid ~2,000 rows read per additional answer).
-- This counter moves with the attempt insert in one batch and answers in
-- one row. The backfill below is the one-time O(attempts) scan that makes
-- the counter exact for history recorded before it existed.
CREATE TABLE IF NOT EXISTS question_bank_attempt_stats (
  user_id TEXT NOT NULL,
  bank_id TEXT NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, bank_id)
);
INSERT OR IGNORE INTO question_bank_attempt_stats (user_id, bank_id, answered, correct_count)
SELECT user_id, bank_id, COUNT(*), COALESCE(SUM(correct), 0)
  FROM question_bank_attempts
 GROUP BY user_id, bank_id;
