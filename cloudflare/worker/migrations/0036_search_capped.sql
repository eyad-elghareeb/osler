-- A pack that carries more items than the per-pack document cap is indexed
-- partially. That used to be silent: the sweep simply stopped at the cap and
-- the state row said "indexed, N documents" as if the category were complete.
-- The column makes it visible where an operator looks (the search status
-- endpoint), so "some of this deck is not searchable" is a fact the instance
-- reports rather than one a student discovers.
ALTER TABLE search_state ADD COLUMN capped_packs INTEGER NOT NULL DEFAULT 0;
