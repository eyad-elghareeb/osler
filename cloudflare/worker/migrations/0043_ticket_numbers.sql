-- Question and ticket numbers, part 2: the ticket counter.
--
-- A support ticket has always had an id — a random string the client mints —
-- which is fine as a database key and useless in a conversation: nobody can
-- read it out over the phone, and nothing prints it. A ticket gets a number
-- now, from its own counter, in its own space.
--
-- The numbers are bare digits, like question numbers, and they will collide
-- with question numbers numerically. That is accepted and handled in
-- presentation: the word beside the number ("تذكرة 1042" / "Ticket 1042") is
-- what says which space it belongs to, and the two counters never share a
-- sequence.
--
-- Guarantees the counter gives:
--   · monotonic — `next` only ever grows;
--   · unique per instance — a unique index enforces it;
--   · never reused — deleting a ticket does not lower `next`.
--
-- The counter is a row in `counters`, allocated with a single atomic
-- `UPDATE ... RETURNING`, so two simultaneous filings cannot take the same
-- number. Deriving `MAX(ticket_no) + 1` at insert time would allow exactly
-- that race.

CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  next INTEGER NOT NULL
);

ALTER TABLE support_tickets ADD COLUMN ticket_no INTEGER;

-- Existing tickets are numbered in the order they were filed. This is the one
-- place numbers are assigned outside the counter: it runs once, and the
-- counter is seeded from the result below.
UPDATE support_tickets
SET ticket_no = (
  SELECT n FROM (
    SELECT id, ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS n
    FROM support_tickets
  ) ordered
  WHERE ordered.id = support_tickets.id
)
WHERE ticket_no IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_support_tickets_ticket_no
  ON support_tickets(ticket_no)
  WHERE ticket_no IS NOT NULL;

-- The guest-visible thread row carries the number too: a guest who filed a
-- ticket before signing up has no other way to quote it.
ALTER TABLE support_threads ADD COLUMN ticket_no INTEGER;

UPDATE support_threads
SET ticket_no = (
  SELECT t.ticket_no FROM support_tickets t
  WHERE t.thread_id = support_threads.id AND t.ticket_no IS NOT NULL
  ORDER BY t.created_at ASC
  LIMIT 1
)
WHERE ticket_no IS NULL;

-- Seed from what is on disk, so the next filing continues the sequence rather
-- than colliding with a backfilled number.
INSERT INTO counters (name, next)
VALUES ('ticket', (SELECT COALESCE(MAX(ticket_no), 0) + 1 FROM support_tickets))
ON CONFLICT(name) DO UPDATE SET next = MAX(counters.next, excluded.next);
