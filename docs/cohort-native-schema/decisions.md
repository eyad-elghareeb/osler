# Decisions that are his, not the schema's

Every row below is a place where the schema supports more than one answer and
the answer changes what gets built. The column **Blocks** says whether the
choice has to be made before code is written (`schema`), before the import runs
(`import`), or can be made any time before the feature ships (`feature`).

The recommendation is the one the design is built around. It is a
recommendation, not a decision.

## The five that actually change the shape

### 1. Content URLs carry the cohort — `/c/<cohort>/…`

**Blocks:** every URL the client builds.

Recommended: yes. It is the only option where the edge cache, the browser cache
and the service worker are all correct by construction (§4 of the design).

Cost, stated plainly: content paths change. On an instance built empty that
costs nothing — there are no old deep links and no saved progress keyed by the
old paths, because nothing comes across from the current instance. The cohort is
in the path because it is what makes the caches correct, not because anything is
being migrated.

The alternative — keep today's paths and make every cache credential-aware — is
not available for the browser cache and the service worker, which key on the
URL. The failure it produces is the silent one: the wrong lecture opens and
nothing anywhere records it.

### 2. Is there college-wide content?

**Blocks:** schema (where the material lands).

Recommended: yes, and it is why `shared` exists. The library, a shared question
bank, an announcement everyone sees. A reader sees their cohort plus `shared`.

If the answer is no, nothing changes structurally — the `shared` row simply
holds nothing, and the read clause stays the same.

### 3. Does a semester inherit its batch's content?

**Blocks:** schema (the read clause).

Recommended: no, for now. `cohorts.parent_id` groups a semester under its batch
for admin screens and reports, and it does **not** make content inherit.

If semesters should see their batch's material, that is a read-clause change
(reader sees cohort + parent + shared) and a caching question (a parent's
content served under a child's URL). Worth deciding before the first semester is
created, because retrofitting it changes what students can already read.

### 4. Can a student belong to more than one cohort at once?

**Blocks:** schema (nothing — `user_cohorts` supports both), but it decides the
UI.

Recommended: yes. Repeating a year, or an elective semester in another batch,
should not need a second account. The session carries the active cohort, so the
student picks at sign-in and can switch.

If the answer is no, the picker and the switch never get built, and
`is_primary` is simply always 1.

### 5. Progress: per cohort or per user?

**Blocks:** schema (it is the sync primary key).

Recommended: per cohort — `(user_id, cohort_id, kind)`. A student repeating a
year must not have last year's qbank progress merged over this year's records
with the same keys.

Cost: for the 99% of users in one cohort it is one extra column; for a
multi-cohort user it is separate progress, which is what they want.

## The rest

| # | Decision | Recommended | Blocks | Why it matters |
|---|---|---|---|---|
| 6 | FSRS: cards authoritative on the server, or on the device with the server as a mirror? | server | schema (done) + feature | Server-side is what makes cohort-level study analytics and a server-built `.apkg` possible. It also means an offline review has to queue, so the client needs a review outbox — a real piece of work, not a detail. |
| 7 | Close the loop: every wrong answer becomes a card, or only the ones a student taps "make a card" on? | tapped by default; an optional per-cohort auto rule | feature | Auto-on-everything creates a card per wrong answer per student — thousands of rows and a review queue nobody can clear. Tapped keeps it intentional and needs no volume guard. |
| 8 | Percentile: which peers, and is it shown at all? | same cohort + same pack; hidden under 30 students | feature | A percentile over six students is noise, and showing one cohort its distribution against another is a comparison he may not want. The schema stores buckets per cohort, so this is a query and a gate, not a table. |
| 9 | Question analysis: per cohort only, or also pooled instance-wide? | per cohort only at first | feature | Pooling needs a second key (a `shared` rollup written by the same ingest). Per-cohort is correct for the college case and is what the schema does. |
| 10 | What happens to a cohort at the end of its term? | `status = 'archived'`: hidden from every picker, content read-only, students keep reading what they had and keep their cards | feature | The alternative — deleting or freezing — decides whether a graduated student can still revise. `archived` is reversible; the others are not. |
| 11 | Guests: any listed cohort, or only those an admin opens to guests? | only guest-open ones | feature | Two flags exist (`listed`, `guest_open`) precisely so an exam cohort can be visible to students and closed to guests. If every cohort is open to guests, `guest_open` stays 1 and nothing changes. |
| 12 | Exam attempts when a student changes cohort: stay with the cohort they were sat in, or move? | stay | schema (done: `exam_attempts.cohort_id` snapshot) | The current code already answers this way (`exams.ts:1647`, "cohort changes preserve attempt ownership"). The schema records it instead of relying on code. |
| 13 | Invites: single-use, or a multi-use link? Does an invite carry a plan/pack? | single-use default, multi-use allowed; no entitlement on the invite at first | feature | `max_uses` and `role` are on the invite. Entitlements already support a cohort subject, so a cohort-wide plan is a row, not an invite field. |
| 14 | Access policy: a database row, or the R2 config file? | database row | schema (done) | The admin has to close the door without publishing a file, and a config typo must never be an access rule. The config document keeps site/theme/engines. |
| 15 | Email verification: is an unverified account blocked from everything, or allowed to browse like a guest? | blocked past the verification screen | feature | `require_email_verified` is a switch; this decides what the refusal does. Blocking is the safer reading of "verified", and it is what the seam's `email_unverified` code assumes. |
| 16 | Video: is Stream the default for a new instance, and are signed URLs on? | R2 default, Stream opt-in, signed URLs on | feature | Signed URLs mean every playback mints a token; unsigned means anyone with the URL can watch. For paid content, signed. |
| 17 | Which modules are in the first build? | `cohorts, accounts, content, sync` plus whatever he wants on day one; `video` only once a Stream account exists | build | Chosen in the native Instance Manager (§9 of the design) and recorded in `module_installs`. This is the bundle-size and attack-surface lever: each module is code that is in or out, and the schema is unconditional either way. |
| 18 | Announcements: who may publish, and do guests see them? | instance admin + cohort staff, scoped to their cohort; guests see `shared` ones only | feature | A cohort teacher publishing to the whole college is the mistake this prevents. |
| 19 | `.apkg`: which cards, and is media included? | all due + all cards, by deck; media included with a size cap | feature | Media makes the file tens of MB and the build slow; it is the difference between a 200 KB export and a 40 MB one. |
| 20 | A card made from a question: if the question is edited, refresh the card text or keep the snapshot? | keep the snapshot, offer a refresh | feature | `cards.front/back` are a snapshot with a `content_version`. Silently swapping the text under a schedule rewrites what the student memorised. |

## One thing that is not a decision, just a fact

There is no import. The new instance is built empty and has no relationship to
`osler-mu61`: no content, no students, no progress. The two variants this
document used to describe (content only, content plus students and progress) are
gone, along with the redirect map and the path-key rewriting they implied. §5 of
the design says what that changes: nothing structural, and less work.

---

# Answers

He answered the checklist. The code, exactly as the page produced it:

```
SCHEMA:1a,2a,3a,4b,5a,6a,7a,8a,9a,10a,11a,12a,13a,14a,15b
```

## What each pick says

1. **1a** — content URLs carry the cohort: `/c/<cohort>/…`.
2. **2a** — there is college-wide content, owned by the reserved `shared` cohort.
3. **3a** — a semester does not inherit its batch's content; `parent_id` groups for admin and reports only.
4. **4b** — one membership per account (see the open question below).
5. **5a** — the server owns FSRS scheduling: cards and reviews in the database.
6. **6a** — progress is stored per (user, cohort, kind).
7. **7a** — a card is made when the student taps "make a card", not for every wrong answer.
8. **8a** — percentile against the same cohort and the same pack, hidden under 30 students.
9. **9a** — question analysis per cohort only, no pooled instance-wide rollup.
10. **10a** — a finished cohort is archived: out of every picker, content read-only, students keep their cards.
11. **11a** — guests pick only from cohorts marked guest-open.
12. **12a** — an exam attempt stays with the cohort it was sat in.
13. **13a** — R2 is the default video provider, Stream is opt-in, playback URLs are signed.
14. **14a** — `.apkg` exports include media, with a size cap.
15. **15b** — the first build carries the three mandatory modules plus his features (see the corrections below).

Everything except 4b matches the recommendation in this file. **15b is the
recommended option in the checklist**, not a departure from it.

## Open: 4b is broader than the question it answers

Decision 4 asked whether a *student* can be in more than one cohort at once.
The option he picked says **"one membership per account"** — per account, not
per student. Taken literally it also stops a teacher or a content admin from
belonging to two batches, and the question's own subtitle names that case
("a teacher who teaches two years").

The schema is not changed either way. `user_cohorts` is a many-to-many table
and stays one; "one membership" is a constraint on top of it, so the two
readings differ by one partial unique index:

```sql
-- every account
CREATE UNIQUE INDEX user_cohorts_one_live ON user_cohorts(user_id) WHERE left_at IS NULL;
-- or students only
CREATE UNIQUE INDEX user_cohorts_one_live ON user_cohorts(user_id)
  WHERE left_at IS NULL AND role = 'student';
```

Held until he answers, because the two are not interchangeable: a teacher who
teaches two batches is a real case, and a constraint added for everyone cannot
be relaxed later without deleting a membership someone is using.

Also noted: with one membership, the cohort switch (`PATCH /v1/me/cohort`) and
`sessions.active_cohort_id` lose their purpose. They stay, because the session
still needs a cohort to anchor the request, and because the students-only
reading keeps the switch meaningful for staff.

## Two corrections to 15b, both because the option text was mine

- **`sync` is in the build even though the option did not name it.** Without it
  nothing a student does persists. It is not a feature to opt into.
- **`question-analysis` is in the build.** It is one of his own nine and the
  option text dropped it.

With those two, the default build in `scripts/modules/registry.mjs` is:
`cohorts, accounts, content, sync, exams, cram, search, question-banks, fsrs,
attempts, question-analysis, percentile, announcements, apkg`.
`video`, `ai`, `analytics`, `support` and `mcp` are off: each needs an external
account or is not in his list.

Nothing upstream breaks from 15b. The migration chain is unconditional, so the
module set decides code only; what changes is `DEFAULT_MODULES` and the
`compose()` output the build consumes.

## Update: 3a is superseded, and 4b is now coherent

He clarified the model in his own terms: year 4 holds semester 7 and semester 8,
and the content of one is not the content of the other. Read against the
checklist, that is answer 3 flipped: a semester **does** see the batch's
material, and adds its own on top.

- **3 (inheritance) is superseded.** It is not "every cohort is independent".
  The batch is the container; the semester is a content scope inside it, and
  `semester_id NULL` on a content row means "the whole batch".
- **4b is coherent as answered.** One live membership per account is the batch.
  The semester is a pointer on the user (`users.semester_id`) plus a history
  (`user_semesters`), not a second membership, so it moves as the student
  progresses without touching the membership rule.
- **Most content is per-semester, not batch-wide.** That is his emphasis, and it
  shapes the read clause and the URL: the common address is
  `/c/<batch>/s/<semester>/…`.
- **8a is refined, not changed:** the peer set is cohort + semester + pack.
  Pooling semester 7 and 8 would compare students who sat different content.

Design in §2b of the design doc. The migration is deliberately not written
until he says go: it is the one change that is cheap now and expensive after an
instance exists.

## Staff scope: the choice, stated as a choice

Main asked for admins scoped to a batch, with a global role above them, and for
the cost of each shape rather than a silent pick. Two shapes were available:

**A. Keep the role on `user_cohorts` and a global flag on `users`.**
Cost: no new table. But privileges are coupled to membership (removing a member
silently removes their admin rights), one role per batch per person, no global
content admin who is not an instance admin, and two sources of truth for "is
this person an admin" — which is exactly the shape that makes a forgotten scope
check invisible in review.

**B. A `staff_grants` table with `cohort_id NULL` meaning global.**
Cost: one table and one guard module (`staffScope`). It decouples privileges
from membership, allows a different role per batch, expresses a global content
admin, keeps a revoked-at trail, and is the only shape where "a scoped admin
cannot widen their own scope" is expressible at all.

Built as B, because the requirement's stated failure mode — an endpoint that
checks the role and forgets the scope — is a security hole, and A cannot
represent the scope as data. Reversible now (the chain has never been applied)
at the price of a migration; expensive after the first college is on it.

---

# Still open: credentials the scope seam does not recognise

Measured 2026-12-22 on `feat/cohort-native-on-dev`: authz-matrix 15 failed /
84 passed, and every remaining failure is the same refusal —
`401 no_identity` from `resolveRequestScope`, before the route that owns the
credential can run. The seam knows guest, media and session identities. It
does not know:

- **MCP API tokens** (`POST /v1/mcp`) — 9 cells: publish/delete/read-draft
  scope refusals, cross-cohort authoring, author-reads-own. The token's
  cohort today comes from the legacy `users.cohort_id` column
  (`mcp/auth.ts`), and `authoringCohort` (`mcp/tools.ts`) compares it against
  `env.COHORT`, which used to be the host's cohort.
- **The MCP OAuth token endpoint** (`POST /v1/mcp/oauth/token`) — 3 cells.
  A code exchange has no session by design; PKCE is the credential.
- **The realtime ticket** (`GET /v1/realtime?ticket=`) — 1 cell. The ticket
  plus the session row behind it are verified inside the route.
- **The support access token** (thread read as guest) — 1 cell.
- **A self-service MCP token used at `/v1/mcp`** — 1 cell, same door as the
  first item.

Two shapes, and the choice changes what `env.COHORT` means for those routes:

**A. Exempt the paths, each route enforces cohort itself.** Add the four
paths to `PUBLIC_API`. Every one already authenticates its own credential.
But `env.COHORT` is then unset for them, so `authoringCohort` falls back to
`DEFAULT_COHORT`: a content_admin token would author into the default batch
whatever batch its account belongs to, unless the MCP layer is taught to
derive the cohort from the token's memberships. The exemption is one line;
making the cohort right inside each route is the work, and it is four
separate places to forget.

**B. Teach the seam those identities.** `requestReader` learns to resolve an
API token / ticket / support token to an account (or a scoped guest), and the
scope resolves from memberships exactly as a session does. One place decides,
`env.COHORT` is always the reader's batch, and the authoring check keeps its
meaning. Cost: the seam now reads `api_tokens` on MCP calls (it already reads
memberships for sessions), the OAuth token endpoint still has no identity to
resolve (it mints one), so that path needs an exemption under either shape,
and a support token is not an account — it would resolve as a guest scoped
to the thread's cohort, which is a new identity kind.

Recommendation: B for MCP tokens and the realtime ticket, exemption for the
OAuth token endpoint only, and the support token decided with B's guest
shape. Not built: this is the owner's call, because A and B disagree about
where a forgotten check becomes a hole.

---

# Decided and built: shape B

He picked **B**. Built on `feat/cohort-native-on-dev` (PR #369):

- **One central classifier**, `cloudflare/worker/src/seam-identities.ts`,
  consulted by `resolveRequestScope` only when the session/guest/media
  reader left the request anonymous. A valid MCP API token (at `/v1/mcp`
  and `/v1/mcp/upload`) and a valid realtime ticket (at the upgrade, with
  its live session row) become the same account identity a session becomes,
  so the batch resolves from memberships and grants in the one resolution
  and `env.COHORT` is always the reader's batch. `verifyApiToken` now
  reports the live membership as the token's cohort, so `authoringCohort`
  compares against the same batch the seam bound.
- **A credential is only an identity on its own door.** An MCP token or a
  realtime ticket presented anywhere else classifies as nothing; a narrow
  credential never widens into a general session.
- **The support access token is a guest scoped to its thread's batch**
  (the thread's `cohort_id`, else the owner's membership, else `shared`
  for a guest-filed thread that names no batch — `shared` reads no batch's
  content, and the token stays the whole grant). The body-token list and
  receipt-status reads classify the same way; anonymous filing scopes to
  `shared` (pre-auth by design), and filing now stores the resolved batch
  on the thread where the column exists.
- **The OAuth surface is exempt explicitly** (`/v1/mcp/oauth/` in
  `PUBLIC_API`): the token endpoint mints an identity and has none of its
  own, registration and the authorize redirect are anonymous by design,
  authorize-POST checks the web session itself, and none of it touches
  cohort-scoped state. The token it mints is scoped by the seam when used.
- **An absent or invalid credential is the route's refusal, not the
  seam's** (`route-owned` in the classifier): MCP keeps its 405 and its
  401-with-`WWW-Authenticate` (OAuth discovery depends on that header),
  realtime its 401, support its 404/empty list. Only a caller who
  established nothing reaches a route unscoped, and the route gives them
  nothing; a valid credential whose account covers no batch is refused by
  the seam (`no_membership` / `cohort_forbidden`) before any route runs.

Measured after: authz-matrix **99 passed / 0 failed** (was 84/15), the
seam suites and dispatch-routes green.

Security-review follow-up (same branch): the two pre-auth doors are closed
the shape-B way, and classification is no longer free work for anonymous
callers.

- **`POST /v1/access/request` is exempt explicitly** (`PUBLIC_API`), on the
  OAuth surface's terms: pre-auth by design, grants nothing, and safe only
  while the handler keeps its per-IP rate limit, Turnstile check and
  uniform duplicate answer.
- **The exam-asset ticket (`?t=`) is an account at the asset door**, like
  the realtime ticket at the upgrade — not a raw exemption, because the
  handler reads `env.CONTENT` with keys from the database and must get the
  student's batch bucket. The handler still re-verifies the ticket and the
  attempt; a forged ticket keeps the route's 401.
- **Support classification charges a per-IP budget first**
  (`seam:ticket`, before any body read or D1), body reads are byte-capped
  clones (48KB), and the entry/token caps are one shared set
  (`support-token-caps.ts`: 20 entries, token length 16–512, id ≤ 64) that
  the seam and the routes both import — a credential the seam did not
  check is a credential the route does not honour. Body-token verification
  is one batched D1 read for the whole set, not one per entry.

Update (merged to `dev` with the app route): migration
`0044_cohort_native_scope.sql` bridges existing instances onto this
schema — the seam's tables on the incremental chain, memberships and
grants backfilled from the legacy columns — and registration/admin edits
sync those rows (`scope-sync.ts`). What remains open is operational, and
deferred with the deploy itself: copying legacy unprefixed R2 objects
under `tenants/default/` on a real bucket, and the disposable-instance
rehearsal. See "Cohort-native seam (shape B)" in `docs/cohort-tenancy.md`.
