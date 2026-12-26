-- access_requests.cohort_id existed only in the fresh baseline; incremental
-- DBs never got it, so cohort-scoped list/decide queries failed there.
ALTER TABLE access_requests ADD COLUMN cohort_id TEXT;
