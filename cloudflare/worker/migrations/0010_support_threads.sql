-- 0010_support_threads.sql — normalized support threads and messages.
-- The legacy support_tickets table remains the compatibility/source row while
-- callers migrate to these tables. Existing rows are backfilled by thread_id.

CREATE TABLE IF NOT EXISTS support_threads (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  username TEXT,
  access_token_hash TEXT,
  source TEXT NOT NULL,
  category TEXT NOT NULL,
  subject TEXT NOT NULL,
  context TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS support_threads_owner_updated ON support_threads(user_id, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS support_threads_token ON support_threads(access_token_hash) WHERE access_token_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS support_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  author_type TEXT NOT NULL CHECK (author_type IN ('user','admin')),
  author_id TEXT,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS support_messages_thread ON support_messages(thread_id, created_at, id);

INSERT OR IGNORE INTO support_threads
  (id, user_id, username, access_token_hash, source, category, subject, context, status, version, created_at, updated_at, resolved_at, deleted_at)
SELECT
  thread_id,
  MIN(user_id),
  MAX(username),
-- The root message owns the thread capability; follow-up rows may carry their
-- own one-time delivery token, but only the root credential authorizes it.
  COALESCE(MAX(CASE WHEN id = thread_id THEN access_token_hash END), MAX(access_token_hash)),
  MAX(source),
  MAX(category),
  MAX(CASE WHEN id = thread_id THEN subject ELSE subject END),
  MAX(CASE WHEN id = thread_id THEN context ELSE context END),
  CASE MAX(CASE status WHEN 'resolved' THEN 2 WHEN 'in_progress' THEN 1 ELSE 0 END)
    WHEN 2 THEN 'resolved' WHEN 1 THEN 'in_progress' ELSE 'open' END,
  MAX(COALESCE(version, 1)),
  MIN(created_at),
  MAX(updated_at),
  MAX(resolved_at),
  MAX(deleted_at)
FROM support_tickets
WHERE thread_id IS NOT NULL
GROUP BY thread_id;

INSERT OR IGNORE INTO support_messages (id, thread_id, author_type, author_id, message, created_at, deleted_at)
SELECT id, thread_id, 'user', user_id, message, created_at, deleted_at
FROM support_tickets
WHERE thread_id IS NOT NULL AND deleted_at IS NULL;

INSERT OR IGNORE INTO support_messages (id, thread_id, author_type, author_id, message, created_at, deleted_at)
SELECT id || ':reply', thread_id, 'admin', NULL, reply, updated_at, deleted_at
FROM support_tickets
WHERE thread_id IS NOT NULL AND reply IS NOT NULL AND reply != '' AND deleted_at IS NULL;
