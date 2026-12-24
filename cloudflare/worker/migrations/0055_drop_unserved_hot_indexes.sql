-- 0055_drop_unserved_hot_indexes.sql
--
-- Drops only, like 0047/0048. DROP INDEX is metadata-only in SQLite (no
-- table scan, no per-row rewrite), so this stays cheap on a live database
-- however many rows the tables below hold. All statements are IF EXISTS:
-- an instance whose schema never carried one of these has nothing to
-- drop. No runtime bootstrap recreates any of them (grep finds these
-- names in no src/ DDL), so the drops stick. The fresh-instance chain
-- stops creating the same indexes in the same commit; it never runs
-- this file, which is why dropping `sessions_user_active` is safe even
-- though migrations-fresh reuses that name for the composite below.
--
-- D1 bills index maintenance as rows written, so every index below cost
-- ~1 billed write on every insert/update of its table while answering
-- no query in the worker (verified by grepping every FROM/UPDATE/DELETE
-- against each table):
--
-- 1. attempt_items is insert-only in the worker — nothing reads it.
--    user_time and scope_time served no query; scope_item stays (it is
--    the cohort/semester foreign-key check and the plausible per-item
--    aggregate), and the UNIQUE key's leading user_id serves the
--    account-deletion cascade. A 40-item session drops from ~240 to
--    ~160 billed rows for the item inserts alone.
DROP INDEX IF EXISTS attempt_items_user_time;
DROP INDEX IF EXISTS attempt_items_scope_time;
--
-- 2. card_reviews_cohort_time: no query filters reviews by cohort.
--    card_reviews_card stays for the card cascade. cards_cohort_due:
--    no cohort due-queue query exists, and due_at changes on every
--    review, so this index paid on every card update; cards_cohort_source
--    still leads with cohort_id for the foreign-key check. A 100-review
--    batch saves ~200 billed rows across the two.
DROP INDEX IF EXISTS card_reviews_cohort_time;
DROP INDEX IF EXISTS cards_cohort_due;
--
-- 3. sessions_user_active (user_id, expires_at) is subsumed by
--    sessions_user_active_v2 (user_id, revoked_at, expires_at,
--    created_at): every per-user session query names revoked_at or
--    only user_id. sessions_cohort: no query filters by
--    active_cohort_id (it is read off the row the session lookup
--    already fetched), and sessions are few enough that the cohort
--    foreign-key check scans cheaply. A session insert drops from
--    ~7 billed rows to ~5 — that is every login and every refresh
--    rotation.
DROP INDEX IF EXISTS sessions_user_active;
DROP INDEX IF EXISTS sessions_cohort;
--
-- 4. refresh_tokens_lookup (token_hash, expires_at),
--    auth_handoffs_active (ticket_hash, expires_at) and
--    email_verify_active (token_hash, expires_at) each duplicate the
--    UNIQUE index on the hash column alone: every lookup is an exact
--    hash match, and the expiry predicate is checked on the one row
--    that match returns.
DROP INDEX IF EXISTS refresh_tokens_lookup;
DROP INDEX IF EXISTS auth_handoffs_active;
DROP INDEX IF EXISTS email_verify_active;
--
-- 5. admin_audit_chain (created_at DESC WHERE row_hash != ''): the
--    chain is walked by rowid (makeAuditEntry, verifyAuditChain),
--    never by created_at, and admin_audit_recent already serves the
--    created_at ordering. Every audit insert — admin actions and
--    assistant tool calls — drops from ~6 billed rows to ~5.
DROP INDEX IF EXISTS admin_audit_chain;
--
-- 6. question_bank_attempts_question (bank_id, question_id): the only
--    read is the answering student's own per-bank rate, served by
--    question_bank_attempts_user_bank. This table takes one insert per
--    answered bank question, so the dead index billed on every answer.
DROP INDEX IF EXISTS question_bank_attempts_question;
