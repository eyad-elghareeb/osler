-- Full-text search over published content (slice 1: question text).
--
-- The index lives in the core database because the text it holds is the text
-- the device cannot hold: every published question stem, its options and its
-- explanation, across every pack. Pack titles, the student's own notes and the
-- settings/navigation catalog stay in the client's small in-memory index, which
-- is what keeps search working on a bundled instance with no Worker at all.
--
-- Three tables, each with one job:
--
--   search_docs   the original text and where it came from. This is what the
--                 student sees, what snippets are cut from, and the provenance
--                 the sweep reconciles against (a pack that is gone takes its
--                 rows with it).
--   search_fts    the folded text, indexed. FTS5's tokenizers cannot fold
--                 Arabic letter variants or strip harakat (measured, see
--                 search-normalise.ts), so the folding happens in the Worker
--                 before the text lands here and `search_docs` keeps the
--                 original. `title` holds the stem, `body` the options,
--                 explanation, tags and pack title — bm25 weights them apart.
--   search_state  one row per category: when it was last indexed, how many
--                 documents it holds, whether a publish has since made it
--                 stale, and the last error. A category with no row, or a row
--                 with a null indexed_at, has never been indexed: that is the
--                 "not set up yet" state the API reports, and it is deliberately
--                 different from "indexed and found nothing".
--
-- Deletion is a reconcile, not a hook: every document carries its pack uid, and
-- a sweep deletes the documents of any pack the manifest no longer lists. A
-- missed delete hook therefore cannot leave a phantom hit behind.
CREATE TABLE IF NOT EXISTS search_docs (
  id INTEGER PRIMARY KEY,
  -- Stable identity of one document: `question:<category>:<packUid>:<itemId>`.
  doc_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  category TEXT NOT NULL,
  pack_uid TEXT NOT NULL,
  pack_title TEXT NOT NULL,
  item_id TEXT,
  -- 1-based position inside the pack, so a row can say "Question 12".
  item_index INTEGER,
  lang TEXT,
  -- Display text (the stem, as authored).
  title TEXT NOT NULL,
  -- Folded title, kept so ranking can boost a title-prefix hit without
  -- re-folding every row at query time.
  title_fold TEXT NOT NULL,
  -- The original text a snippet is cut from.
  snippet TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS search_docs_pack ON search_docs(category, pack_uid);
CREATE INDEX IF NOT EXISTS search_docs_kind ON search_docs(kind, category);

-- The folded index. Each row's rowid IS its search_docs.id (written that way),
-- so a hit joins back to its original text by integer and there is no second
-- copy of the mapping to drift.
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- The index's own vocabulary, as a view over search_fts. The typo fallback
-- reads it with a range scan on the first characters of a token (a typo keeps
-- its opening), so a correction never scans the corpus. A virtual table over
-- the FTS index stays in step with it for free.
CREATE VIRTUAL TABLE IF NOT EXISTS search_vocab USING fts5vocab(search_fts, 'row');

CREATE TABLE IF NOT EXISTS search_state (
  category TEXT PRIMARY KEY,
  indexed_at INTEGER,
  doc_count INTEGER NOT NULL DEFAULT 0,
  -- 1 when a publish/unpublish/rename touched this category since indexed_at.
  dirty INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  content_version TEXT
);
