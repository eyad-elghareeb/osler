-- The answer key an attempt was graded against, frozen when it started.
--
-- Grading used to re-read the pack at submit time, so an author who corrected a
-- key (or deleted a question) while a hall was mid-attempt changed the grade of
-- answers that were right when they were given, and could shrink the paper's
-- total under a student who had answered every question. The attempt already
-- freezes its question order and option permutation for the same reason; the
-- key belongs beside them. Existing attempts keep NULL and fall back to the
-- live pack, which is exactly how they were graded before.
ALTER TABLE exam_attempts ADD COLUMN answer_key TEXT;
