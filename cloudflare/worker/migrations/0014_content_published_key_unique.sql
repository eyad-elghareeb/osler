-- 0014_content_published_key_unique.sql - make `published_r2_key` unique.
--
-- Two content_objects can legitimately END UP publishing to the same
-- content-files/ key: the adopt registry is read first and the row written
-- later, so two concurrent runs (an MCP agent and a UI click, or two admins)
-- both judged one raw pack unadopted and both inserted. `r2_key_base` never
-- caught it because that is derived from a freshly minted id.
--
-- The application now guards the INSERT with
-- `… SELECT … WHERE NOT EXISTS (SELECT 1 … WHERE published_r2_key = ?)`, so
-- new duplicates cannot be created through any known path. This migration adds
-- the database-level backstop, so a future code path that forgets the guard
-- fails loudly at write time instead of silently shadowing a published pack.
--
-- DEDUPE FIRST. The DELETE runs before the index, because creating the index
-- over existing duplicates would abort the migration and leave the database in
-- exactly the half-applied state we are trying to leave.
--
-- Which row survives: the one that owns the published copy, then the oldest.
-- `status = 'published'` first because a draft never serves students, so
-- dropping it in favour of a published sibling can never take a live pack
-- offline. Ties break on created_at then id, which is total and deterministic
-- — re-running the migration must never pick a different survivor.
--
-- The losers' managed working copies (`content/<type>/<uuid>/…`) become
-- unreferenced and are swept by the existing gc-orphans endpoint. Nothing in
-- content-files/ is touched: that key is still served from the survivor.

-- The `published_r2_key IS NOT NULL` guard on the DELETE is load-bearing, not
-- a filter: the subquery only selects rows that HAVE a key, so a bare
-- `id NOT IN (...)` also matches every draft (whose id is never a survivor)
-- and would wipe every unpublished object on the instance.
DELETE FROM content_objects
WHERE published_r2_key IS NOT NULL
  AND id NOT IN (
    SELECT id FROM (
      SELECT
        id,
        ROW_NUMBER() OVER (
          PARTITION BY published_r2_key
          ORDER BY (status = 'published') DESC, created_at ASC, id ASC
        ) AS rn
      FROM content_objects
      WHERE published_r2_key IS NOT NULL
    )
    WHERE rn = 1
  );

-- Partial: rows with no published key yet (every draft) are unconstrained, so
-- the index stays small and NULL handling never becomes the failure mode.
CREATE UNIQUE INDEX IF NOT EXISTS content_objects_published_key_uniq
  ON content_objects(published_r2_key)
  WHERE published_r2_key IS NOT NULL;
