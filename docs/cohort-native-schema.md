# The cohort-native instance

Design for the new, empty Osler instance where a cohort is part of the schema
from birth. Branch `feat/cohort-native-schema`, cut from `dev` at `3a087ee2`.
Nothing here is merged, deployed, or applied to the live `osler-mu61` instance.

The short version: **this is not a multi-tenancy rebuild.** A cohort is already
the tenant dimension in the codebase — content, storage keys, cache keys,
search, question banks, credentials, invites and exams all carry one. What is
wrong is *how it is resolved*: the content plane reads the cohort from the Host
header, the account plane reads it from the user's own row, and there is no
cohort record at all — the id is free text in eight tables. On one host that
split collapses the content plane to `default`, and one line in `tenant.ts` then
lets any student read it.

This design keeps the machinery that works and replaces the two things that do
not: the resolution, and the free-text id.

---

## 1. What the current code does

Evidence from `dev @ 3a087ee2`.

**The cohort is real but has no row.** `grep 'CREATE TABLE'` over the three
migration chains finds no cohort table. The id is stored as text in
`users.cohort_id` (0019), `exams.cohort_id` (migrations-exams/0003),
`invites.cohort_id` (0028), `content_objects.cohort_id` (0033),
`search_docs.cohort_id` and `search_state(cohort_id, category)` (0034),
`question_banks.cohort_id` (0038), `content_edit_events.cohort_id` (0040), and
`entitlements.subject_id` where `subject_type = 'cohort'` (0037). A guest or
media token carries it as a signed `coh` claim (`guest-credential.ts`).

**Two resolutions, not one.**

| Plane | Where the cohort comes from | Code |
|---|---|---|
| Content | the Host header, once per request, before routing | `index.ts` ~1265: `env = withCohort(env, cohortForHost(url.hostname, cohortMap), cohortMap)` |
| Account | the user's own row | `pack-access.ts` `resolveReader` → `session.user.cohort_id`; `exams.ts:962` `hasExamCohortAccess`; `entitlements.ts` |

**The line that collapses it.** `tenant.ts:191` `studentCohortAllowed`: if the
request's cohort is the instance default, every student is allowed. That is
correct for a single-cohort instance (it is how the pre-cohort behaviour is
preserved) and it is a cross-tenant read the moment two cohorts share a host.

**The id is unvalidated on the way in.** `tenant.ts:44` constrains a cohort to
`^[a-z0-9][a-z0-9-]{0,62}$`, but that regex runs only when the *tenant layer*
parses a host map. The columns accept anything: `access.ts:307-310` accepts
1–80 characters for an invite's cohort, `exams.ts:970-973` the same for an
exam's. So `"Cardiology 2027"` is a valid invite cohort and an invalid tenant
cohort — the invite places the account in a cohort whose content it can never
read, silently.

**The host mechanism is not reachable on his instance.** It needs a domain with
wildcard DNS and a certificate; `osler-mu61.pages.dev` cannot do it. That is
almost certainly why one instance with tenants inside it is the right call.

**What already works and is reused as-is:** the R2 bucket wrapper
(`tenant.ts:229` `scopedBucket`), the cohort-aware cache key
(`caching.ts:63` `canonicalCacheKey`, namespace `/c/<cohort>/`), the per-cohort
content-key uniqueness (0033), the cohort-aware search index (0034), the
question-bank scoping (0038), the credential `coh` claim, and the cohort-move
planner (`cohort-move.ts`, which already answers "what changes when a student
moves batch").

---

## 2. The model

**A cohort is a row.** `cohorts` (0001) is the registry; every cohort-owned
column is `cohort_id TEXT NOT NULL REFERENCES cohorts(id)`. A cohort id that
does not exist cannot be written by any code path, including one written next
year. The slug rule that used to live only in TypeScript is now also a `CHECK`
on `cohorts.id`, so the invite/exam mismatch cannot recur.

**No `default` cohort.** The old default is the single-tenant escape hatch, and
it is what the one-line collapse keys on. It does not exist here. An instance is
seeded with `shared` (see below) and gets its first real batch from the setup
wizard, together with the first admin's membership.

**`shared` is the instance-wide cohort.** The college library, a shared question
bank, an announcement everyone sees: content that is not a batch's. Rather than
a nullable cohort column that every query has to remember to handle (and one
will not), instance-wide content belongs to the reserved `shared` row
(`kind = 'instance'`, unlisted, no members). A reader sees **their cohort plus
`shared`** — one clause, everywhere. If the college turns out to want no shared
content, the row holds nothing and the clause is the same.

**Membership, not a column.** `user_cohorts(user_id, cohort_id, role,
is_primary, joined_at, left_at)`, with exactly one live row per account: a
cohort is a batch and a person belongs to one. `role` says what they are in that
batch (`student` / `teacher`), not what they may administer — privileges are
grants, see §2c.

**The active cohort is on the session.** `sessions.active_cohort_id`, not on the
user and not in the JWT: a teacher switches cohort with one UPDATE, and a stale
token can never pin a cohort. Two triggers make the database enforce it — a
session cannot point at a cohort the user is not a live member of, and a
membership cannot be deleted out from under a live session.

**A guest picks.** `GET /v1/cohorts` returns the picker (active + listed +
guest-open + not `shared`), `POST /v1/guest/token {cohort}` mints a credential
with that `coh` claim. The server refuses anything not in that set, so the
picker cannot be used to mint a credential into a hidden batch.

**An invite decides.** `invites.cohort_id` is `NOT NULL` with a foreign key, and
carries `role` too. In invite mode there is no picker: the invite names the
cohort, the account lands there, and a client-supplied cohort is ignored rather
than merged.

**The access policy is a row.** `instance_settings` (one row) holds
`access_mode` (`open` | `invite`), `guests` (`open` | `closed`),
`requests_open`, `require_email`, `require_email_verified`. The three states he
described are combinations of the first two switches (`cohort-context.ts`
`accessPreset`), and the fourth (accounts without guests) is legal.

A policy value that is not an unambiguous `1` reads as OFF. A hand-edited or
JSON-seeded `"1"` or `true` is on, because that is what an admin's switch looks
like in a row; `"yes"`, `2`, a missing column or any other corruption is off,
because a corrupt row must not be able to lock a running instance — on a
college instance at 8am on exam day the failure worth having is an unverified
reader, not every unverified student locked out by a typo. `access_mode` keeps
the old chain's rule: only the literal `invite` closes registration. The policy
lives in the database, not in the R2 config document, because the admin has to
be able to close the door without publishing a file — and a typo in that file
must never be an access rule.

**Cohort ids are normalised, not refused.** Mixed case is accepted and
lowercased (`normalizeCohortId`), because the id arrives from a URL someone
typed or pasted and the registry only ever stores the lowercase form — two
spellings that differ only by case can only name one row. What is refused is
anything that could not be a slug at all: a space, a path separator, an empty
string. The database CHECK is the backstop.

**Email verification is one token, two entry points.** `email_verify_tokens`
holds one Crockford-base32 code, hashed, single use, expiring, bound to the
account. The mail shows it as a code to type and as a link to open; both hit one
consume path (`used_at` + `attempts`). The old chain had a long link token in
one table and a `login_codes` row with purpose `verify_address` in another —
two tables for one idea. The link keeps the existing shape
(`index.ts:707`, `/?verify=<token>`), now carrying the short code.

---

## 2b. Semesters: a scope inside the batch, not a second tenant

This section supersedes the semester half of §2, and it is here because the
first version of this design got it wrong: it made a semester a cohort row of
its own (`kind = 'semester'`, `parent_id` for grouping). His clarification
settled it: year 4 holds semester 7 and semester 8, and their content is
different. A semester is not a tenant.

**The model.**

- **The batch is the tenant and the membership unit.** One live membership per
  account. A cohort row is a batch.
- **The semester is a content scope inside the batch**, and the pointer on the
  user moves as they progress. It is not a membership and carries no role.
- **Most content is per-semester, not batch-wide.** The batch holds the students
  and the year-level material; the teaching content lives in the semester.
  `semester_id NULL` means "the whole batch" and is the exception, not the rule.

**The tables** (design only — the migration is held until he says go):

```sql
-- A cohort is a batch. 'semester' leaves the kind CHECK.
-- CHECK (kind IN ('batch', 'group', 'instance'))

CREATE TABLE semesters (
  id          TEXT PRIMARY KEY,
  cohort_id   TEXT NOT NULL REFERENCES cohorts(id) ON DELETE RESTRICT,
  slug        TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 32),
  label       TEXT NOT NULL,
  starts_on   TEXT,
  ends_on     TEXT,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (cohort_id, slug)
);

-- The pointer, on the user. NULL = no semester chosen yet (a fresh account).
ALTER users ADD semester_id TEXT REFERENCES semesters(id);

-- The history, which is NOT a membership: no role, no permission, just "was
-- here". It is what makes last semester's content and data reachable after the
-- pointer moves, without deriving access from activity rows.
CREATE TABLE user_semesters (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE RESTRICT,
  joined_at   INTEGER NOT NULL,
  left_at     INTEGER,
  PRIMARY KEY (user_id, semester_id)
);
```

`semester_id TEXT REFERENCES semesters(id)` (nullable) is added to
`content_objects`, `exams`, `announcements`, `question_banks`, `media_assets`
and `search_docs`. It is `NOT NULL` on the per-student rows, because those are
always recorded against the semester they happened in: `cards`,
`attempt_items`, `pack_scores`, `score_buckets`, and `progress_documents`
(where `''` means "not semester-scoped", for settings and achievements).
`search_state` keys on (cohort, semester, category).

**The read clause** for content and every cohort-scoped list:

```
cohort_id = <my batch>
AND (semester_id IS NULL OR semester_id = <the semester being read>)
OR cohort_id = 'shared'
```

The semester being read is the one in the URL, not always the user's current
one: a student revising semester 7 while in semester 8 reads `/c/4/s/7/…`, and
`user_semesters` is what says they may.

**The URL** gains the segment, as decided in 1a:

- `/c/<batch>/s/<semester>/…` for semester-scoped content (the common case);
- `/c/<batch>/…` for batch-wide content and the batch's own screens.

The edge cache and the service worker key on that URL, so a semester's copy of
batch-wide content is cached per semester. That is a few duplicated entries and
it is the price of the cache being correct by construction.

**Progress and cards stay with the semester they were made in.** This is the
point of the split, so it is spelled out:

- Every write of a card, a review, an attempt or a progress document records
  the semester in force at that moment. When the pointer moves from 7 to 8,
  nothing is rewritten: semester 7's rows still say 7.
- The review queue is **not** filtered to the current semester by default. A
  student in 8 revising for finals still needs 7's cards, so the queue spans
  their own cards across semesters and the UI offers a semester filter.
- **Looking back** is a semester selector on the student's own screens
  (progress, cards, notes, results), defaulting to the current semester and
  listing the ones in `user_semesters`. Past semesters render read-only from
  the same rows that were always there — there is no second copy and no
  migration of last term's data.
- The admin's cohort report groups by semester, and a student appears once per
  semester they studied, which is what makes "how did year 4 do in semester 7"
  answerable.
- The percentile peer set becomes **cohort + semester + pack**, not cohort +
  pack: pooling semester 7 and 8 would compare students who sat different
  content. This is a refinement of answer 8a, in the same direction.
- Moving 7 to 8 is a pointer update plus a `user_semesters` row. It is not a
  cohort move: no entitlement changes, no in-progress exam is stranded, so the
  `cohort-move.ts` machinery is not involved.

**Guests** pick a batch and then a semester, both from the same two flags
(`listed`, `guest_open`) now applied to the semester row. The guest and media
credentials carry the semester beside the cohort (`coh` + `sem`), and
`cohortClaimMatches` becomes a pair match: a credential minted for 4/7 cannot
read 4/8.

**Who sets the pointer.** Settled, and it follows from decisions he already
made rather than adding one: a guest picks the batch and then the semester in
the same picker; an invite carries both; an admin can move a student's semester
at any time. The invite path is what makes enrolment a single action, and the
admin path is what covers a correction.

**What this changes on the branch today:** nothing yet. The chain still has
`kind = 'semester'`, and the migration above is deliberately not written until
he says go, because it is the one change that would be expensive to redo after
an instance exists.

## 2c. Staff scope: a role bound to a batch, one guard

The failure this section designs against is an endpoint that checks the role and
forgets the scope. It looks like it works, and the leak comes out of exactly one
place.

**Privileges are grants, not columns.**

```sql
CREATE TABLE staff_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cohort_id TEXT REFERENCES cohorts(id) ON DELETE CASCADE,  -- NULL = every batch
  semester_id TEXT,  -- NULL = whole batch; else the one semester (migration 0073)
  role TEXT NOT NULL CHECK (role IN ('instance_admin','batch_admin','content_admin')),
  granted_by TEXT, granted_at INTEGER, revoked_at INTEGER, revoked_by TEXT, note TEXT,
  CHECK (role <> 'instance_admin' OR cohort_id IS NULL),
  CHECK (semester_id IS NULL OR cohort_id IS NOT NULL)
);
```

`cohort_id NULL` is the global role, and `instance_admin` may only be global,
because a batch-level instance admin is a contradiction. `teacher` is not here:
teaching is a membership role (what you are in the batch), not a privilege, and
a teacher who needs admin powers gets a grant like anyone else.

**One guard, and it is the only way in.** `staffScope(identity)` in
`cohort-context.ts` resolves the caller's reach once per request and exposes
four questions:

| Call | Answers |
|---|---|
| `scope.covers(cohortId, semesterId?)` | may this reader touch this slice at all? |
| `scope.holds(role, cohortId, semesterId?)` | may they do this, here? |
| `scope.filterClause("cohort_id")` | the SQL fragment a list query must use |
| `scope.mayGrant(role, cohortId, semesterId?)` | may they hand this out? |

Nothing reads `staff_grants` directly. Lists are not exempt: a scoped admin who
can see a list containing another batch has already leaked, even if they cannot
edit anything in it, so the same object answers the filter and an empty scope
returns `1 = 0`, never an unfiltered query.

**A scoped admin cannot widen their own scope.** `mayGrant` allows a grant only
when the caller already holds that role over a scope that contains the target: a
global holder can grant anywhere, a batch holder only inside their batch, and
`instance_admin` only from a global holder. A content admin cannot mint another
content admin.

**What happens to the roles in the current code.**

| Today | On this schema |
|---|---|
| `users.role = 'admin'` (one global role) | a global `instance_admin` grant |
| `user_scopes` (a global content-admin scope) | a `content_admin` grant, global (`cohort_id NULL`) or per batch |
| `user_cohorts.role = 'content_admin'` | a `content_admin` grant on that batch; the membership role becomes `student` or `teacher` |
| `users.is_instance_admin` (first draft of this schema) | removed: one source of truth for privileges, not two |

**What a person with neither sees:** if they are a member, the student view of
their own batch and semester; if they are not a member and hold no grant, only
the public routes — the seam refuses with `no_membership`.

**The alternative, and what it would have cost.** Keeping the role on
`user_cohorts` and a global flag on `users` needs no new table, but it couples
privileges to membership (removing a member silently removes their admin
rights), allows only one role per batch per person, cannot express a global
content admin who is not an instance admin, and leaves two sources of truth for
"is this person an admin" — the exact shape that makes a forgotten scope check
invisible in review. The grant table costs one table and one guard, and it is
the shape where "cannot widen their own scope" is expressible at all.

## 3. The seam

One function, one call site, before anything else runs: `resolveCohortContext`
in `cloudflare/worker/src/cohort-context.ts`.

Order:

1. **No identity** → refused. There is no host fallback and no default cohort,
   so an anonymous request has no cohort at all. Public routes never call this.
2. **Account with an unproven address**, on an instance that requires proof →
   `email_unverified`. They keep their session and go to the verification screen.
3. **Guest** → the credential's claim. A `requested` cohort must equal it; a
   guest who wants another cohort gets a new credential, not a wider one. The
   claim is the batch AND the semester the guest picked, checked once at mint
   against `cohorts.guest_open` / `semesters.guest_open` and the registry's
   `active` status, and never re-derived from the request afterwards. A guest may
   name any batch that is open to guests: the picker exists for guests, and on an
   instance that serves a whole college the guest is choosing which batch they
   belong to. Closing a batch to guests is the exception an admin sets, so the
   column defaults to open; a closed batch refuses the mint with a code that says
   so, rather than handing back a credential for a different batch.
4. **Account** → `requested` if it is a live membership, else the session's
   active cohort if still live, else the primary membership. An instance admin
   with no membership acts in `shared` and may name any known cohort.

**Where the access policy comes from.** The `instance_settings` row wins,
because that is the row an admin actually edits; the worker plan covers an
instance that has never had the row written. One place reads both
(`loadAccessSettings`), so there is nowhere else for the two to disagree, and the
mapping onto the shape the older helpers expect is written out there field by
field.

**What moves the pointers.** The seam reads two of them — `sessions.active_cohort_id`
(which batch this session works in) and `users.semester_id` (which semester this
student studies in) — so something has to write them, or the seam reads a
constant. `PUT /v1/me/cohort` and `PUT /v1/me/semester` do, through two pure
planners in `me-scope.ts`.

The session pointer may be aimed at any batch the reader holds a live membership
in — a pointer is not a permission, and pointing it at a batch you are only a
member of makes you a student there, not an admin. With one live membership per
account this is a staff affordance in practice, so the refusal for the ordinary
one-batch reader is `single_membership` rather than a bare denial: a client can
hide the control instead of showing one that always refuses.

The semester pointer is staff-only. Nobody moves their own: the invite sets it at
enrolment and staff holding the batch move it after. A student who could move
their own pointer could open the next semester's material and exams before the
college publishes them for that group, and a student's access should not depend
on when someone remembered to publish when the enrolment record already knows the
answer. Staff means a role that HOLDS people (`batch_admin` / `instance_admin` in
that batch) — `covers` is not enough, because a content admin covers their
batch's content and does not hold students. Migration 0001's triggers refuse both
writes a second time, so a plan that disagrees with the rule is a loud failed
write rather than a quiet one.

The URL can **ask** for a cohort (`/c/<id>/…`) and can never **grant** one: a
reader who does not cover the requested cohort is refused, never served its
bytes. `cohortFromPath` / `pathWithoutCohort` are the only readers of that
segment, so the route table below sees exactly the paths it saw before.

Every read site then consumes the one answer:

- `withCohort(env, ctx.cohortId)` sets `COHORT`, so the storage prefix, the
  cache key and the credentials all key off it — the same choke point as today,
  fed from a different source.
- `readableCohorts` (`[cohort, shared]`) is what SQL scopes on, via
  `cohortScopeClause`. There is no "empty clause on default" case, which is the
  shortcut that becomes a cross-tenant read.
- `mayWriteInCohort` is the write half: staff of that cohort or an instance
  admin, never a student, never a guest.

**What this deletes:** `cohortForHost`, the host map in `worker.cohorts`, the
`COHORT_DEFAULT` special case, `studentCohortAllowed`'s default-cohort escape,
and the per-cohort prefix carve-out for the default cohort. The storage layout
becomes uniform: `tenants/<cohort>/…`, including `tenants/shared/…`, with one
addition for semesters — see below.

**Where semester-scoped content lives.** Under `tenants/<batch>/s/<semester>/…`,
with batch-wide content at `tenants/<batch>/…`. Two prefixes, because the read
clause is "this semester OR the whole batch" and a content request must not pay a
D1 read to find out which object that is: the key answers it. A read tries the
semester prefix, and asks the batch prefix only when the object is not there.
That fallback is for a MISS only — a refusal never reaches the storage layer,
because the scope was resolved and enforced before any route ran, so "you may not
have it" can never become "here is the batch-wide one". Writes, deletes and
listings stay on the semester prefix: content published from a semester URL
belongs to that semester, and a delete must not reach across into batch-wide
material that a batch-level publish owns.

**What it does not change:** `scopedBucket`, `canonicalCacheKey`, the credential
`coh` claim, the per-cohort published-key uniqueness, the search scoping, the
question-bank scoping. Those were right.

---

## 4. Caching: the thing most likely to bite

Today the URL fully determines the bytes, and that is what makes content cheap:
`cache-control: private, max-age=86400, immutable` for assets, `31536000` for
versioned JSON (`index.ts` ~1730), plus an explicit `caches.default.put` on the
canonical key (`caching.ts:63`, namespace `/c/<cohort>/` for a non-default
cohort).

With a per-user cohort on one host, **the same URL answers differently per
credential**, and three caches key on the URL alone:

| Cache | Key | What breaks |
|---|---|---|
| Edge (`caches.default`) | canonical key; cohort namespace exists but is fed from the host | two cohorts share one entry, one gets the other's bytes |
| Browser HTTP cache | URL (`private`, so per browser) | a shared device, or one device switching cohort, keeps the old cohort's bytes |
| Service worker (`src/sw.ts:175` `contentCacheKey`) | URL **with `g=`/`e=` stripped** | the same — and it is the cache that exists so a pack can be read offline, so it is the one that persists |

**The design puts the cohort in the path, so the URL determines the bytes
again.** Content is addressed as `/c/<cohort>/…` (`/c/shared/…` for
instance-wide). Consequences, all of them good:

- the edge key already contains the cohort, so eviction on publish is exact and
  a purge can target one cohort's namespace;
- the browser cache and the service worker cache are correct by construction —
  a cached URL belongs to exactly one cohort;
- `cache-control: private` stays, and content can still be edge-cached and still
  carries the free tier;
- a link shared between two students of the same cohort still works.

**The semester is in the key too, on both sides.** The client builds every
content URL through one helper (`scope-path.ts`) that prefixes the scope the page
is served under, so a manifest, a pack file and a media file are three different
URLs in semester 7 and semester 8. The server's canonical cache key carries the
semester as well, from the resolved scope rather than from the request path — so
even a client that forgot the prefix cannot make two semesters share an edge
entry. The version stamp the client polls and remembers is keyed by scope for the
same reason.

**Known cost, not a decision:** the content version stamp is instance-level by
design (`_osler.version.json` passes through the scoped bucket unprefixed), so a
publish in one semester invalidates every scope's manifest. That is churn, not
stale content — every client refetches under a new `?v=` and gets correct bytes —
and a publish is a handful of times a day. If it ever matters, the fix is to key
the stamp per scope (`tenants/<batch>/s/<semester>/_osler.version.json`) and have
the client poll the stamp for the scope it is in, which is a change to the
publish path and to one client module, not to the seam.

The manifest builder lists both prefixes: a reader in a semester sees the
batch-wide objects too, so the semester's manifest merges them, with the
semester's own entry winning on a shared path. Two listings rather than one,
because a single R2 `list()` cannot see two prefixes and merging cursors from two
keyspaces is how a page gets dropped.

**The cost is honest, and on this instance it is zero.** Content paths change,
which on an instance built empty costs nothing: there are no old deep links to
keep working and no saved progress keyed by the old paths, because nothing is
coming across from the current instance (§5). The cohort is in the path because
it is what makes the caches correct, not because anything is being migrated.

The alternative — keep today's paths and make every cache credential-aware — is
not available: the browser cache and the service worker key on the URL, and
asking them to do otherwise is how the wrong lecture opens with no trace
anywhere.

Per-cohort version stamps follow the same rule: `tenants/<cohort>/_osler.version.json`
plus one for `shared`; the client takes the max of the cohorts it can see.

---

## 5. Nothing comes across from the current instance

The new instance is its own installation, built empty. It has no relationship to
`osler-mu61` and no data moves from it: no content import, no student import, no
progress import. Content is published into the new instance fresh, by the admin,
through the normal publish path.

This is his correction, and it removes work rather than adding it. Two things
this document had been carrying existed only because an import was assumed:

- **No redirect map.** The cohort in the content path (§4) does change content
  URLs, and on an empty instance that costs nothing: there are no old deep links
  to keep alive. The cohort is in the path because it is what makes the edge
  cache, the browser cache and the service worker correct, not because anything
  is being migrated.
- **No path-key rewriting.** Progress documents on the current instance key some
  of their records by content path. Nothing is carried over, so nothing needs
  rewriting, and the schema does not need a compatibility shape for keys it will
  never see.

What follows for the build order: the publish path, the manifest builder and the
search indexer are the only ways content enters an instance — they already are,
on the current one — so there is no second, privileged entry point to write or to
test. The `published_body_sha1` column in the baseline is still worth keeping,
but for its own reason: it is what lets a re-publish prove it wrote the same
bytes, which is a check every instance wants whether or not anything was ever
imported.

---

### One gap the seam leaves for the cross-batch admin views

The admin client's `req()` and the search/sync clients build `/v1/...` paths
directly, without the scope prefix. For a student that is correct — the session
resolves their own batch — and none of those routes is edge-cached, so it is not
a hole. It becomes real for staff who work across batches: an instance admin
opening batch X's admin needs the URL to say which batch, and today it would
resolve to their own. That belongs with the cross-batch admin views, and it is
recorded here so it is not lost.

## 5b. The review outbox: what a device's queued reviews become

A student reviews offline for a week and the device sends the batch when it gets
signal. `POST /v1/reviews` takes up to 100 at a time, and every review gets one
of three answers, which are different on purpose:

- **duplicate** — the device already sent it and never saw the acknowledgement.
  The answer is success-shaped so the outbox clears the entry instead of retrying
  it for ever. The idempotency key is the device's own id, against the
  `(user_id, client_review_id)` unique index the schema already declares.
- **refused** — the card is gone, is someone else's, or is in a batch this reader
  does not cover. The refusal is permanent: retrying cannot help, so the outbox
  drops it and the history never records it.
- **stale** — a review older than the card's current state. It is recorded in the
  history (it happened, and the log is what makes a schedule explainable) but the
  card is not rewound to it. A week-old review must not overwrite Wednesday's
  schedule, and arrival order is not review order.

The scope rule is the one worth stating: a review is stamped with the **card's**
batch and semester, never the reader's current one. A student in semester 8
reviewing a semester-7 card records it against 7 — otherwise the history says
they studied last term's material this term, and last term's statistics lose the
reviews that belong to them.

The FSRS arithmetic is not on the server. The device computes the schedule (it
has to; it is offline) and sends the post-review state, which is validated before
it reaches the scheduling columns — a NaN due date makes a card never due again.
`resolveFsrsParams` only answers whose parameters apply: user, then cohort, then
instance, then the client's own default, with a malformed row skipped rather than
promoted.

## 5c. Announcements and exports: the two places the seam decides visibility

**Announcements** carry `cohort_id` and a nullable `semester_id` (NULL = the
whole batch). The read clause is the batch's, narrowed by the semester the reader
is in: batch-wide announcements always, semester ones only for that semester. A
list that forgets the semester shows next term's exam notice in week one, which
nobody reports because it looks like the college being early. The write is
stamped with the scope the author is working in — posting from a semester page
posts to that semester — and a body that names another batch is refused rather
than honoured, because the scope already decided which batch this author is
working in and a body field would let them post into another one by typing its
name.

**Exports** (`apkg_exports`) carry the scope they were built in, but that is not
a permission: the only rule that matters is ownership, because the file is a
student's own cards. A batch admin can see a student's statistics and must not be
able to pull their card collection, so an export belonging to someone else
answers `export_unknown` rather than `not yours` — a student should not be able
to probe for other students' export ids. The builder itself is not written; the
queue row and the access rule are.

## 6. What the nine items need

| # | Item | Schema it needs | Already in the baseline |
|---|---|---|---|
| 1 | FSRS | `cards`, `card_reviews`, `fsrs_params` | yes |
| 2 | Close the loop | `attempt_items` (wrong answers), card `source_ref` for the "make a card" tap | yes |
| 3 | Percentile fix | `pack_scores` + `score_buckets` | yes |
| 4 | Question analysis | `question_item_stats`, `question_option_stats`, `attempt_items`, all keyed by cohort | yes |
| 5 | Announcements | `announcements`, `announcement_reads` (replaces the R2 JSON file and the per-device seen list) | yes |
| 6 | .apkg export | `apkg_exports` | yes |
| 7 | Performance | indexes in every file; `attempt_items` is the only high-volume table and it is shard + retention material | yes |
| 8 | Text search | `search_docs` + `search_fts` + `search_state`, cohort-keyed | yes |
| 9 | Multi-tenancy | `cohorts`, `user_cohorts`, `sessions.active_cohort_id` | yes |

Two notes worth carrying:

**The percentile was fake, not just unscoped.** `results-view.tsx:308`,
`tracker-tab.tsx:889` and `session-history.tsx:447` all compute
`Math.round(pct * 0.9 + 5)` — a restatement of the student's own score that
reads as "you beat 92% of students". The fix needs peers, which is what
`score_buckets` is for. It also needs a minimum sample before it is shown at
all: a percentile over six students is noise.

**`attempt_items` is the one table with a real volume bill.** It is one row per
answered item per user, so a cohort of 200 doing 40 items a day is 8,000
rows/day against D1's account-wide 100,000/day. It belongs on the telemetry
shard with a 180-day retention window; the aggregates it feeds are permanent.

---

## 7. Video: R2 or Cloudflare Stream

`media_assets` (0006) is one table with a provider discriminator, not two video
systems.

**Why a sibling table and not more columns on `content_objects`:**
`content_objects.r2_key_base` is `NOT NULL UNIQUE` and is the row's identity. A
Stream video has no R2 key, so carrying one there means making the identity
column nullable and teaching every query, the unique index and the publish path
about "sometimes there is no key". Stream assets also have a different
lifecycle: ingested, asynchronously processed, possibly re-encoded, updated by a
webhook. That does not belong in a table whose status means
draft/pending/published/rejected. So: sibling table, nullable link
(`content_object_id`) back to the registry for a video published inside a pack.

**Configuration:** `instance_settings.video_provider` (`r2` | `stream`),
`stream_account_id`, `stream_customer_code` — none of which are secrets (they
appear in public playback URLs). The **API token is a Worker secret**
(`STREAM_API_TOKEN`), never a database row: a row is readable by every admin
screen, every backup and every `SELECT *` pasted into a ticket.

**Fallback, by state:**

| State | What happens |
|---|---|
| Provider not configured | Video is off. The pack still lists; the asset answers `video_unavailable`. Nothing else on the instance changes. |
| Token missing or revoked | No new signed URL can be minted. Metadata and thumbnails keep serving; playback answers `video_unavailable` with a retryable flag. A signed URL already issued works until its TTL (an hour by default, deliberately short). |
| Asset processing or failed | The row's own status says so, with the provider's error kept for the admin. A pack never fails as a whole because one video did. |

A Stream asset owned by `shared` is how one video is visible to every cohort
without duplicating it — which is why `stream_uid` is unique instance-wide.

---

## 8. Modules: everything is a module

"Everything modular" is taken literally: there is no privileged non-modular
code path. Accounts, cohorts, content and exams are modules of the same shape as
video, FSRS or the AI router — same interface, same registration, same
boundaries. What differs is one field in the manifest: `mandatory` or
`optional`. A mandatory module cannot be excluded from a build; it is still a
module.

`scripts/modules/registry.mjs` holds the registry and `compose()`.

### The module interface

A module is a directory plus a manifest:

```ts
interface ModuleManifest {
  id: string;                    // stable; the ledger key and the flag prefix
  title: string;
  kind: "mandatory" | "optional";
  requires: string[];            // module ids that must be in the build
  provides: ServiceToken[];      // interfaces it publishes for others
  consumes: ServiceToken[];      // interfaces it may call (must be provided)
  owns: { tables: string[]; r2Prefixes?: string[] };
  routes: { method, path, access, handler }[];
  admin: { id, path, title, permission }[];
  config: ConfigKey[];           // instance_settings columns it reads
  jobs: { id, schedule, handler }[];
  events: { emits: string[]; listens: string[] };
  flags: string[];
  migrations: string[];          // the files it OWNS
  entry: string;                 // the one module the build imports
}
```

and it registers through one function that receives exactly this context:

```ts
interface ModuleContext {
  tenant: CohortContext;        // resolved once by the seam
  db: { prepare(sql): Stmt; batch(stmts): Promise<Result[]> };  // its own tables
  services: Record<ServiceToken, unknown>;   // only what `consumes` names
  events: { emit(name, payload): void; on(name, handler): void };
  config: { get(key: ConfigKey): unknown };
  storage: R2Bucket;            // already prefix-scoped to the cohort
  cache: { get(key): Promise<Response | undefined>; put(key, res): void };
  clock: { now(): number };
  log: { info; warn; error };
}
```

Three rules make the boundary real rather than aspirational:

1. **No module reads another module's tables.** It may only name tables in its
   own `owns.tables`. Cross-module data goes through a `provides` service or an
   event. `--check-ownership` enforces this by scanning the module's source for
   SQL that names a table it does not own (a grep, deliberately: the rule is
   about table names after FROM/JOIN/INTO/UPDATE).
2. **No module imports another module's code.** It imports a service token and
   a type; the implementation arrives through `services`. So dropping a module
   cannot leave a dangling import, and a dependency cycle is a build error
   rather than a runtime surprise.
3. **Nothing resolves a cohort except the seam.** `ctx.tenant` is the one
   answer. A module that reads the host or a user row to decide a cohort is
   doing the thing this whole design removes.

`compose()` is loud about every failure that would otherwise produce a quietly
broken site: an unknown module, a mandatory module left out, a missing
requirement, a consumed service nobody provides, two modules claiming one table
or one R2 prefix.

### The boundary: what can never be stripped

**Mandatory: `cohorts`, `accounts`, `content`.** Those three are the floor —
without a cohort registry there is no tenant, without accounts there is no
reader, and without content there is nothing to read.

Everything else is a module that can be left out, including Osler's own
features: `exams`, `cram`, `sync`, `search`, `question-banks`, `fsrs`, `loop`,
`question-analysis`, `percentile`, `announcements`, `apkg`, `video`, `ai`,
`analytics`, `support`, `audit`, `mcp`.

Two notes on where the line falls:

- **Exams and cram are modules, not core.** They were moved out after he said
  so, and it is the right call: a college that only wants to publish material
  should not carry an exam engine.
- **Invites, guests and the access policy are inside `accounts`, not a module
  of their own.** They are the same question — who may enter — and splitting
  them would have produced a fourth mandatory module or an instance with no
  door. `accounts` therefore owns `invites`, `invite_uses`, `access_requests`,
  `guest_presence` and `instance_settings`, and provides `access.policy` and
  `access.guest` for anything that needs to ask.

A minimal college build is therefore `cohorts, accounts, content, sync` — four
entries, no video, no AI, no analytics, no exams, no search. That is a smaller
bundle *and* a smaller attack surface: a route that is not in the graph cannot
be reached at all, which is a stronger statement than a flag that hides it.

### Migrations: owned by a module, applied unconditionally

A module owns its DDL (`migrations` names its files), but the **chain is
unconditional**: every file is applied on every deploy, whatever the build
includes. That is what makes the absent-module trap disappear:

- a dropped module cannot leave a half-migrated schema, because migrations do
  not depend on the module set;
- a later build cannot trip over a missing migration, because it runs the same
  chain;
- nothing deletes data on a rebuild — the tables stay, with nobody reading them;
- pruning them is an explicit, backed-up admin action, never a build side
  effect.

`module_installs` (0007) is a ledger of which module versions an instance has
actually run, so "never had video" and "had video, rebuilt without it" are
distinguishable. It is not a switch.

### The bar: stripping a module has to make the bundle smaller

His rule, and it is a test rather than a preference: if a module is off the
build should be lighter, and if it makes no difference it is a config key, not a
module. A module that is imported unconditionally by anything removes nothing
when it is off. It is a flag wearing a module's clothes, and shipping it is a
switch that lies.

`scripts/modules/measure.mjs` measures it: bundle the worker entry once, then
bundle again with the module's entry aliased to an empty stub, and report the
difference. Zero is a failure (`--gate` exits 1), not a rounding error.

**Cost of the measurement:** one esbuild run per module. esbuild is already a
devDependency (the service worker build uses it) and a Worker bundle is about a
second, so ~20 builds is roughly half a minute in CI. The metafile comes free
with the same run. The measurement is cheap. The refactor it measures is not.

**Today every module measures zero.** Not one of them is separable yet:
`index.ts` imports `exams` (line 164), `question-banks` (166), `search-index`
(167), `qbank-analysis` (168), `ai` (207) and the whole `mcp` tree (147-149) at
the top level, and the analytics and AI paths are reached from the same entry.
Stubbing an entry that nothing imports changes nothing. So the honest statement
is: the modularity is a design and a registry today, not a property of the
bundle. The refactor that makes the numbers real is giving each module its own
entry and having `index.ts` import only `compose().entries`. Until that lands,
`--gate` would fail on every module, which is exactly the signal he wants.

**Two candidates are demoted now, before that refactor, because they can never
clear the bar:**

| Was | Becomes | Why |
|---|---|---|
| `audit` module | part of `accounts`, always on | every admin mutation calls it (`admin.ts`, `exams.ts`, `ai.ts`, `qbank-analysis.ts`, `question-banks.ts`, `cron.ts`). Optional would mean every caller imports it, so turning it off removes nothing. |
| `loop` module | an `attempts` module (the data) plus a `fsrs.autoCards` flag | "make a card from this question" is a branch in the ingest next to `fsrs`, not a body of code. The record it needs (`attempt_items`) is a real module other features read. |

The remaining optional modules are the ones with their own routes and their own
files, which is what gives the measurement something to remove: `sync`,
`search`, `question-banks`, `fsrs`, `attempts`, `question-analysis`,
`percentile`, `announcements`, `apkg`, `video`, `ai`, `analytics`, `support`,
`mcp`, plus `exams` and `cram`.

**Order of work, and why it is stated here:** refactor, then measure, then gate.
A gate added before the refactor is red from day one and gets switched off,
which is how a modularity claim dies.

## 9. The Instance Manager chooses the module set

The native Instance Manager is already the app that creates and updates
instances, so it is the surface where the module set is chosen. That makes three
records of the same fact, and the design keeps them separate on purpose:

| Record | Where | Means |
|---|---|---|
| **Desired** | `instances.json` in the app (`modules.enabled`, `modules.updatedAt`) | what the operator wants this instance to be |
| **Declared** | a build manifest baked into the bundle (`osler-build.json`), served by `GET /v1/instance/modules` | what code is actually in the deployed graph |
| **Actual** | `module_installs` rows, written at deploy | what has ever run on this instance, including modules since dropped |

The app passes the desired set into the build (`OSLER_MODULES=cohorts,accounts,content,sync`
or the manifest file), the build calls `compose()` and writes the declared
manifest from the same composition that produced the entries, so the manifest
cannot disagree with the code. At deploy the app upserts `module_installs`:
present modules `state = 'installed', declared = 1`, dropped ones
`state = 'absent', declared = 0`.

**Reconciliation, when the three disagree:**

| Symptom | Meaning | What the app does |
|---|---|---|
| desired ≠ declared | someone changed the set and has not rebuilt | shows "rebuild needed" with the diff; offers rebuild |
| declared ≠ actual (declared but no row, or `declared = 0` still 1) | the deploy did not finish, or migrations did not apply | shows "deploy incomplete" with the failing step; offers re-deploy. Never marks it healthy |
| module absent from the build, `state = 'installed'` | dropped, data retained | shows "dropped, data retained"; offers prune (explicit, backed up) |

Nothing is inferred and nothing flips automatically: the app displays the real
state of the deployed instance instead of assuming the registry is the truth.
That is the whole point of baking the manifest into the bundle — a registry can
be edited without a deploy, so on its own it can only ever be a wish.

## 10. What was verified

- All seven migration files apply cleanly to an empty SQLite database, in order,
  with `PRAGMA foreign_keys = ON`: 74 tables, `integrity_check` ok, no foreign
  key violations.
- The constraints actually behave: a cohort id with a space or a capital is
  rejected; content, invites and entitlements naming an unknown cohort are
  rejected; a session cannot be created or switched into a cohort the user is
  not a member of; a membership backing a live session cannot be deleted; a
  second primary membership is rejected; two cohorts can publish the same
  logical path while one cohort cannot publish it twice; a duplicate card from
  the same question is rejected; a duplicate attempt row is rejected; a Stream
  asset with no UID, an R2 asset carrying a UID, and a repeated Stream UID are
  all rejected.
- The seam's logic passes a direct smoke run of `cohort-context.ts` under Node's
  type stripping (student, sibling refusal, anonymous, unverified, admin,
  guest claim, slug, picker, path, preset, invite gate, scope clause). The
  vitest suite in `src/__tests__/cohort-context.test.ts` was **not** run: this
  sandbox has no `node_modules` and installing them is not something to do
  inside a design task.

---

## 11. Where this branch is

One page, honest, for someone who has not read the other ten sections. If any of
it is wrong, the code is the authority and this section is the bug.

### What is built

- **The baseline schema, from empty.** `cloudflare/worker/migrations-fresh/`,
  seven files, 71 declared tables — 69 `CREATE TABLE` plus two FTS5 virtual
  tables, `search_fts` and `search_vocab` — which SQLite expands to 76 rows in
  `sqlite_master` with its five shadow tables, or 77 counting its own
  `sqlite_sequence`. With the cohort as the tenant from the first `CREATE
  TABLE`: `cohorts`, `semesters`, `user_cohorts`, `user_semesters`,
  `staff_grants` (a role bound to a batch, one global role above it), and the
  per-user tables the nine items need. A new instance is created by running these
  and nothing else.
- **The seam.** `resolveRequestScope` in `request-scope.ts`, called once per
  request before any route comparison, replacing host resolution entirely. The
  batch and semester come from the path or the credential, never from a default;
  a request with neither is refused. `scripts/check-seam-guard.mjs`
  (`npm run check:seam`) fails if a route comparison appears above the call, a
  second call site is added, the path is not stripped, or host resolution comes
  back.
- **Storage and caching by scope.** `tenants/<batch>/s/<semester>/…` for
  semester content, `tenants/<batch>/…` for batch-wide, with a miss-only read
  fallback. The canonical edge cache key carries the batch and the semester, and
  a publish purges only its own scope.
- **The client's content URLs carry the scope** (`scope-path.ts`), so the edge
  cache, the browser cache and the service worker agree by construction.
- **Credentials.** A guest credential carries a batch and a semester, checked
  once at mint against `guest_open` and the registry, and never re-derived from
  the request afterwards.
- **The two pointers the seam reads** (`sessions.active_cohort_id`,
  `users.semester_id`) and who may move them: staff only for the semester, with a
  role that holds people; the session batch only to a live membership.
- **The access policy** read from `instance_settings` with the worker plan as the
  fallback for an instance that has never had the row written.
- **The review outbox** (`POST /v1/reviews`) and FSRS parameter resolution
  (§5b): duplicate / refused / stale, with the card's scope rather than the
  reader's.
- **The percentile and its ingest** (§5b): `POST /v1/attempts`,
  `GET /v1/stats/percentile?pack=`, and no number at all under 30 peers.
- **Announcements and exports** (§5c): a visibility clause that narrows the batch
  by semester, a write stamped with the author's scope, and exports that belong
  to their owner. The `.apkg` builder itself is not written.
- **Text search per semester**: the index is keyed by (cohort, semester,
  category), a publish marks only its own slice dirty, and the query reads the
  reader's slice plus the batch-wide one.
- **The module registry** with the byte-delta measure (§8).

### What is not built

- **No feature UI.** No cohort picker, no semester picker, no admin screens for
  batches, semesters or grants, no cross-batch admin views. The endpoints that
  exist are the ones the seam needs; the screens are not there.
- **No admin CRUD for cohorts or semesters.** The tables are declared and the
  constraints are enforced, and there is a read-only listing
  (`GET /v1/admin/cohorts`), but no endpoint creates a batch or a semester, sets
  `guest_open`, or moves a student between batches.
- **No per-semester search index.** `search_state` is keyed on
  (cohort, semester, category) in the schema; the indexer still writes the old
  shape.
- **Nothing writes the new tables yet** except the review outbox and the two
  pointer routes. Cards, attempts, scores and buckets exist as tables and as
  planners, not as a running product.
- **The nine items themselves** (§6): apkg export, announcements and text search
  are the next three in the order; performance and the module refactor are last.
- **No import from the current instance** (§5). The new instance is built empty.
- **No upgrade path** from the current instance's migration chain. That is
  deliberate: this is a new instance's baseline, not a migration of the old one.

### What is unverified

- **The worker tests in this branch have run only on the reviewing side**, not
  here: the sandbox has no vitest. The counts reported back were 30 cohort-context
  tests, 16 request-scope, 13 guest-credential, 9 semester-bucket, 9 me-scope, and
  the caching and review tests after them.
- **The client half is type-checked, by the root project.** `npx tsc --noEmit`
  at the repository root covers `src/**`, including `scope-path.ts`,
  `content-url.ts`, `content-version.ts` and `cloud.ts`, and it is a gate step:
  a client-side type error stops a push. (Earlier revisions of this page said the
  client files had never been type-checked. That was true of the build sandbox,
  which cannot install the Next tree, and false of the branch.)
- **Nothing has been deployed, served, or run in a browser.** No wrangler
  dry-run, no `dev` session, no service-worker round trip.
- **The schema has not been applied to a real D1.** It is validated by a SQLite
  constraint suite and by the migration files themselves, not by a deployment.

### A property to know about the search sweep

The sweep rebuilds each dirty slice with an equal share of what is left of the
32-op free-plan budget, so a cohort with two semesters and six categories gives
each slice half the per-category budget it had when there was one index per
cohort. That is correct — every slice still makes progress every run — but it
converges more slowly after a large publish. If the sweep ever looks stuck, the
first thing to check is how many slices are dirty at once, not the per-slice
logic.

### Performance, measured rather than assumed

- **A guest request costs no extra database round trip.** The credential is an
  HMAC check with no I/O; the seam resolves the scope from its claims.
- **An account request costs one extra round trip**: `loadAccountScope` reads
  memberships, grants, semester history, the user row and the session's active
  batch in ONE `DB.batch` (five statements, one round trip). The access policy is
  cached per isolate for 30 seconds, so it is not a per-request read.
- **The client pays 308 bytes** for `scope-path.ts` minified (231 gzipped).
- **The baseline schema is 89 KB of DDL**: 76 tables, 107 indexes, 5 triggers.
  The most-indexed table is `content_objects` at 8; every index is write cost on
  D1, so that is the number to watch if publish throughput ever matters.
- **A search rebuild is bounded by the free plan's 32 ops per pass** — one
  manifest read plus about 31 pack reads — which is why the index is per
  semester (§4 and the note above).

### What a reviewer should not assume

- That a number in the product comes from these tables. Nothing reads them yet.
- That a semester can be created through an API. It cannot, yet.
- That the app routes by scope. The client reads the prefix; the app shell's own
  routing has not been rebuilt around it.
- That the content version stamp is per scope. It is instance-level on purpose
  (§4, "Known cost").
- That `accessSettings()` is gone. It is the fallback source, not a leftover.
- That this is mergeable. It is one branch, never merged and never deployed, and
  the current instance is untouched because of that.
