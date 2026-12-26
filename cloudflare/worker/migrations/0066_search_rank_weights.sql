-- Search query path orders by FTS5's `rank` column with a bounded pool
-- (efficiency round 9): a top-k walk billing ~2 rows_read per candidate
-- instead of bm25() over every match billing five per match (40,034
-- rows_read for one common term's 20-row page on an 8,000-doc index).
-- The title/body weights bm25(8.0, 2.0) used to carry inline move into
-- the table's rank config so `rank` is the same score. Idempotent:
-- re-running sets the same config again.
INSERT INTO search_fts(search_fts, rank) VALUES('rank', 'bm25(8.0, 2.0)');
