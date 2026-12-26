-- A step claim for question-bank analysis runs. Two steps racing on one run
-- (a second tab, a retried request) both read the same resume point and the
-- same pacing window, bought the same batch of model calls twice, and each
-- overwrote item_done/window_tokens with absolutes computed from the stale
-- row. step_claimed_at/step_claim_token are a lease in the push fan-out
-- shape (0065): the step claims the run and reserves its pacing window in
-- one guarded write before spending, releases on settle, and a crashed
-- step's lease expires so the run is never wedged.
ALTER TABLE qbank_analysis_runs ADD COLUMN step_claimed_at INTEGER;
ALTER TABLE qbank_analysis_runs ADD COLUMN step_claim_token TEXT;
