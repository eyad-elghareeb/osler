-- 0050_question_banks_paid.sql - a D1 bank can be paid content.
--
-- `paid_pack_id` names the pack whose entitlement unlocks this bank: the same
-- id an operator lists in `worker.billing.paidPacks` and grants directly or
-- through a plan's `packIds`. Null (every existing bank) stays open to its
-- whole cohort exactly as before. When it is set, the student routes refuse
-- anyone holding no live grant for that pack, so importing a paid pack's
-- questions into a bank is no longer a free door onto paid content
-- (see docs/paid-access.md).
ALTER TABLE question_banks ADD COLUMN paid_pack_id TEXT;
