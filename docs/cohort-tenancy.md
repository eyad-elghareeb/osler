# Cohorts

One deployment, several batches. A **cohort** is one batch — 2026, 2027 — and it
is the tenant inside an instance: its own content tree, its own guest
credentials, its own publishes, its own subdomain. The instance itself stays one
school: one Worker, one core database, one exams database, one content bucket.

Several years, each with several content types, is therefore **cohort ×
category**, not a deployment per year. A second deployment per batch would cost
two D1 databases each and a second copy of the update routine, and the free tier
holds ten databases in total.

## Turning it on

In the instance config (`_osler.config.json`, the `worker.cohorts` section):

```json
{
  "worker": {
    "cohorts": {
      "default": "default",
      "hosts": { "d2027.example.com": "2027", "d2028.example.com": "2028" }
    }
  }
}
```

- `hosts` maps a hostname to a cohort id. A request whose host is not in the map
  resolves to `default`, which is the behaviour every instance had before
  cohorts existed — an unmapped host is never an error and never an empty site.
- `default` names the cohort the bare host serves. Leave it out and it is
  `default`.
- Cohort ids become part of storage and cache keys, so they are lowercase
  letters, digits and dashes, at most 63 characters. An entry that cannot be a
  hostname or cannot be a cohort id is **dropped, not trusted**, and the rest of
  the map still applies: a typo must not be able to lock a running instance.
- The map rides the same cached config read as the plan flag and invite-only
  mode, so a change reaches every isolate within a minute and needs no deploy.

## What a cohort owns

| Surface | Scoped by | How |
| --- | --- | --- |
| Content files, manifests, the version stamp | storage prefix | `tenants/<cohort>/content-files/…`, applied once by wrapping the bucket binding |
| Edge cache | cache key | `/c/<cohort>/…` in front of the path; the default cohort keeps the bare path |
| Guest and media credentials | claim in the signed token | a credential minted for 2027 opens 2027 and nothing else |
| Publishing | `content_objects.cohort_id` | the registry's unique key is (cohort, published path), so two batches can publish the same path |
| Search index | `search_docs.cohort_id`, `search_state` keyed by (cohort, category) | one index, sliced: every read, rebuild, withdrawal and typo-correction is scoped to the caller's cohort |
| Scheduled publishes, search refresh (cron) | one pass per cohort | each pass runs with that cohort's bucket |
| Curriculum doc | storage prefix | `tenants/<cohort>/_osler.curriculum.json` when it exists, else the instance curriculum |

The **instance config is never prefixed**. It is the file that says which
cohorts exist, so a cohort host reading its own prefix would find nothing and
fall back to defaults — which is how invite-only would silently switch itself
off on a subdomain.

## Question banks

The D1 question-bank registry carries a cohort too, so a bank belongs to a batch
the way content does. `0038_question_banks_cohort.sql` adds `question_banks.cohort_id`
(default `'default'`, so every existing row belongs to the cohort that created
it and no backfill pass is needed) and moves slug uniqueness from the column to
`(cohort_id, slug)`: two batches may each have a "cardiology" bank, and the same
batch may not have two.

That one is a table rebuild rather than an `ADD COLUMN`, and deliberately: the
old `slug TEXT NOT NULL UNIQUE` is a column constraint SQLite cannot drop, and
the uniqueness that matters now is per cohort. The registry is a handful of
rows, so the rebuild is cheap — the search index's `doc_key` went the other way
(qualified rather than rebuilt) because that table is large and hot.

The admin routes are scoped by it: a bank created on a cohort's host belongs to
that cohort, a list answers for the request's cohort, `?cohort=<id>` reads one
cohort by name and `?cohort=all` is the cross-cohort view staff work in. A bank
outside the scope answers "not found" — not "forbidden", which would confirm
the id exists in another cohort — for the list, the patch, the questions read
and the backfill. A present-but-blank or malformed cohort name is refused
with a 400 (round 80): it used to widen to every cohort or silently answer
for the home cohort, a list lying about its scope.

The analysis routes follow the bank, not a second column: a run names its
`bank_id` and nothing else, so the run's cohort is the bank's, and every run
route — read, flags, flag status, step, pause — loads it through a join on the
bank and answers "not found" outside the scope. The step route matters most:
it spends the admin's own model quota, so an id from another cohort must not be
steppable. The bank list on that screen is scoped the same way, with the same
`?cohort=` and `?cohort=all` forms.

## Scoped staff: batch admins and content admins

Staff power is bound to a batch by a `staff_grants` row, resolved once per
request (`staff-scope.ts`) and asked by every surface — panel, MCP and the AI
assistant alike:

| Tier | Grant | Reach |
|---|---|---|
| `instance_admin` | global (`cohort_id IS NULL`), or legacy `users.role='admin'` | every batch + instance surfaces (config, audit, analytics, AI settings/keys/caps, billing plan terms, email, health) |
| `batch_admin` | one cohort, optionally one semester of it | that slice only, autonomously: people, invites, review queue, publishing, exams, question banks, announcements, support tickets, paid grants for its students (plans read-only), scoped dashboard stats, granting `content_admin` inside the slice, and their own MCP token (see below). Whole-batch only: bulk storage/pipeline, search reindex, curriculum writes, access-request queue, exam folders, creating semesters |
| `content_admin` | one cohort, optionally one semester of it (legacy `user_scopes` row = global) | authoring in that slice: own shelf, submit for review; no publishing, no people |

A grant may bind to ONE semester of the batch (`staff_grants.semester_id`,
migration 0073; `NULL` keeps the historical whole-batch reach, so existing
grants are unchanged). The actor scope then carries `(cohort, semester)`
pairs and every surface confines to them: content, exams (stamped from their
pack, exams migration 0007), question banks, people (students whose current
semester pointer is that semester), entitlements, invites, semester-access
requests into that semester, dashboard stats, MCP and the AI assistant.
Batch-wide rows (`semester_id IS NULL` content/banks/exams/entitlements/
invites) belong to the whole-batch tier alone — a semester admin neither
lists nor publishes nor revokes them. Tickets carry no semester stamp, so a
semester admin works tickets whose reporter is currently in that semester;
guest tickets and reporters who moved on stay with the whole-batch tier. The
request seam refuses a sibling semester for a semester-bound holder and
defaults their slice to the grant's semester, not their enrolled one.

Granting is strictly downward (instance grants anything in the panel, a
batch_admin grants only `content_admin` inside their slice — a semester
admin only in their semester — a content_admin grants nothing; over MCP
`grant_staff` mints cohort-bound grants only and `revoke_staff_grant`
cannot revoke an instance-admin grant, so global grants stay
panel-deliberate in both directions), via
**Batches & semesters → Batch staff** in the panel, `GET/POST/DELETE
/v1/admin/staff-grants`, or the MCP `list_staff_grants` / `grant_staff` /
`revoke_staff_grant` tools. Granting a cohort-bound role clears the holder's
legacy global content tier, so the separation is a boundary, not a label.

A scoped grantor may only appoint from inside the slice: the grant alone
opens that slice to its holder, member or not, so a batch_admin naming an
account from another batch (or one with no membership anywhere) would pull
them in past the membership checklist. A semester admin must appoint someone
currently in that semester; a whole-batch admin may appoint any member of
the batch into a semester grant. The panel route and the MCP `grant_staff` /
`update_user` paths refuse that with `grant_target_not_member`; membership is
a live `user_cohorts` row, with the legacy `users.cohort_id` mirror answering
on an instance that predates the membership tables (a left membership is a
removal the mirror cannot resurrect). An instance admin controls membership
itself and may still appoint staff who hold none — an external teacher acting
outside a membership is a modelled state — and grants already minted, global
legacy tiers included, keep working untouched.

For a scoped actor `?cohort=all` means "all of my batches" (an `IN` clause,
never unfiltered), naming another batch is `403 cohort_forbidden`, and by-id
reads/writes outside their batches are refused. New content stamps the active
cohort and semester (`/c/<batch>/s/<semester>/`); MCP drafts/packs accept a
validated `semesterId` inside the active cohort, and `list_cohorts` reports
the caller's batches, semesters and active scope. Only a global instance
admin holds MCP `admin` scope or approves it over OAuth; a batch_admin token
is `content_admin` scope confined to their batches with publish rights there.
General AI/System live outside every batch workspace, super admin only
(Eyad, 2026-12-28): AI settings/keys/caps/usage, config, audit, analytics, health/version, email, webhooks, content
backup, billing-plan writes, cohort creation and question-flag
settings refuse a cohort admin and refuse even a super admin inside a
named batch workspace (`instance_door_required`, echo `instance`) —
the explicit pathless instance door is the only way in. Billing-plan
reads stay reachable in a workspace (the entitlement form needs the
terms), and dashboard stats confine to the named batch instead of
aggregating the instance under a batch URL. The assistant is the
workspace tool, not config: every staff tier keeps it in their batch,
its instance tools refuse inside it, and it echoes the batch.

A batch_admin runs their batch without the instance admin in the loop. The
surfaces above were opened to the publish/manage tier and confined by the
same predicates as the people surfaces: bulk content routes operate on the
resolved cohort's bucket prefix (`tenants/<batch>/…`), so a batch_admin's
storage, pipeline and search-reindex calls cannot name another batch's
bytes; tickets answer for the batch stamped on the support thread at
filing (falling back to the reporter's live membership for legacy rows);
entitlement grants must name one of their batches and a member of it, and
the access lookup answers inside one batch. Their MCP token is minted from
**Settings → API tokens** like any staff token — asking for `admin` scope
downgrades to `content_admin` — and carries publish rights, ticket triage
and published-content deletion inside their batches only; pointing it at
another batch's `/c/<batch>/v1/mcp` path grants nothing there.

## Batch workspace binding at the seam

On staff surfaces (`/v1/admin/*`, `/v1/mcp`) the seam selects the
workspace among the caller's grants before any route runs: the batch
named by `/c/<batch>/…` or `?cohort=<batch>` (validated against
grants — a selection, never a widening), else the session's active
batch when a grant covers it, else a single grant's own batch. A
grant-only batch_admin therefore works pathless, and a dual-role
holder's student membership in another batch does not scope their staff
work; student surfaces still resolve by membership.

Explicit and named are separate selections. **Explicit** (named, a
grant-covered active batch, or one unambiguous grant batch) is what
every mutating MCP tool and every authoring admin write requires: a
multi-grant holder pathless and a global/legacy identity's home/active
batch are not explicit, and their writes refuse with
`workspace_required` rather than landing in home/`shared`. **Named**
(the URL named the batch) confines even a super admin's lists, by-id
access and body cohort ids to that batch; pathless is the separate
instance/global read door. `/c/<batch>` combined with a different
`?cohort=` (including `all`) refuses as `cohort_conflict`, and a blank,
malformed or phantom selector refuses as `cohort_unknown` — handlers
never split authority between two spellings. `?cohort=all` is a
cross-batch read view: authoring writes under it refuse, by-id target
writes keep staff-view semantics (the row names its batch), and
instance/people writes (cohort creation, config, billing, tokens, AI)
need no workspace at all. The panel transport strips `cohort=all` on
mutations to match.

Named confinement covers the people/access surfaces, not only content:
in a named workspace the panel ticket list/thread/PATCH/DELETE, nav
badges (pending, ticket and semester-request counts), access and
semester request queues and decisions, entitlements and the paid-access
view, the users list (guest rows hide — guest presence carries no
cohort stamp the writer fills, so a batch page shows none rather than
every batch's anonymous tier) and users by-id, and the staff-grants
list (the global-grant row belongs to the pathless/all door only) all
answer for that batch alone. A body cohort id naming another batch —
invite mint/revoke, staff grant/revoke (including the null/global
spelling), semester creation, access approval, entitlement grant,
user cohort move — refuses instead of escaping the workspace the URL
named, on the panel and on MCP alike; MCP `list_users` likewise
refuses a body `cohortId` that would override the named workspace,
and get/update/revoke-user confine to accounts in the named batch.
Access approval with no body/request cohort lands in the selected
workspace, never the config default. The cohort/semester registry and
own-token management stay reachable (the switcher and the agent door);
the AI/System surfaces above refuse inside a named workspace, and
stats answer for the named batch alone.

A named semester confines consistently, one slice down: the batch
workspace Eyad chose (`/c/<batch>/…`, super admin switches batches at
the top) answers whole-batch, and `/c/<batch>/s/<semester>/…` answers
for that semester alone on every surface the named batch confines —
content list/pending/by-id, users list/by-id, tickets, badges,
invites, staff grants, semester requests, entitlements/billing,
question flags, stats, announcements placement, and the MCP
lists/by-id/body equivalents — as exams/banks already did. The
confinement is an intersection with the actor's own pairs, never a
replacement: a semester admin naming only the batch stays in their
grant's slice, and a super admin naming only the batch is not sliced
by their own active/enrolled semester pointer (only a semester the
URL names confines). Batch-wide rows (`semester_id NULL`) belong to
the batch workspace and do not appear in a semester slice — people
whose current pointer is another semester or none, guest/batch-wide
tickets, batch-wide content/invites/grants/entitlements — with one
documented exception: question flags also show batch-wide flags in a
semester slice, because shared content is that semester's to fix too.
Access requests carry no semester stamp, so their queue stays
batch-scoped, but an approval inside a named semester mints its
invite into that semester unless the body names it, and a sibling
body/query semester refuses everywhere instead of widening the slice;
a batch-wide act (whole-batch grant/entitlement, creating a semester)
refuses inside a named semester and belongs to the batch workspace.
Reads in a named semester also carry `x-osler-semester`, so the echo
never claims the whole batch over a semester answer.

A named semester is registry-checked like a named batch:
`/c/<batch>/s/<semester>/…` refuses (`semester_forbidden`) unless the
semester exists under that batch or the caller's own grant, membership
or semester history already proves that exact slice. `shared` and
`default` get no exemption here — `shared` is the batch-wide library
(a semester under it exists only if the registry says so) and a typo'd
semester under `default` would bind the same phantom prefix as under
any other batch. A present-but-unusable path segment (`/c/!!!/`,
`/s/!!!/`) is a selector that named nothing usable and refuses, never
a silent pathless/batch-wide fallback.

A content row with a NULL/blank `cohort_id` is the **default** cohort
on every surface — panel and MCP by-id, lists, pending queue, badges,
shelf/overview counts and scoped stats all spell it the same way, so a
legacy row is reachable from the default workspace and from no other
batch URL. By-id content actions rebind the bucket to the row's own
(batch, semester) prefix before touching bytes: a pathless or
`?cohort=all` target write by a global admin whose home batch differs
from the row's batch writes, unpublishes and deletes under the row's
prefix, never the caller's home prefix.

Admin responses echo honestly in `x-osler-cohort`: workspace-bound and
named-confined people/access writes claim their batch (announcements
POST and question-flag status/recompute included; question-flag
settings stay `instance`), truly instance writes echo `instance`,
target writes under `all` echo `all`, and confined reads (tickets,
access/semester requests, entitlements, billing access, badges,
question flags) echo the named batch or `all` pathless. The legacy global content_admin tier authors in any explicitly
named workspace and publishes nowhere. MCP by-id content tools answer
out-of-slice ids exactly like missing ones. The parity matrix and the
remaining gaps (token batch/capability binding, human approval, audit
dimensions, legacy global tiers, publish batches without a cohort
column) are recorded in
`docs/mcp.md`.

## What is not scoped yet

**Semester-bound grants exist; a few surfaces stay whole-batch.** Bulk
storage/pipeline and search reindex operate on the batch's bucket prefix, so
they remain whole-batch (a semester admin has no `bulkStorage` capability).
The same holds for curriculum writes, the access-request queue, exam-folder
trees (folders are cohort-wide; a semester admin schedules unfiled exams),
creating semesters or batches, and moving a student between batches.
Batch-wide rows and legacy exams with no semester stamp stay whole-batch
tier, as do guest tickets and tickets whose reporter left the semester.

Also still instance-wide, by design or by missing dimension: site config
and branding, AI settings/keys/caps (a batch_admin's students
draw on the instance key), billing plan definitions (read-only for a
batch_admin), analytics and the audit log (events carry no cohort
column), email, webhooks, health/version, content backup, guest-session
revocation, and folder icons. A batch_admin sees none of those; the
instance admin keeps them through the pathless instance door only.

Nothing else in the tenant data itself. Every admin list that carries a cohort now
takes `?cohort=` — the bank list and the qbank analysis runs, and the content
list, pending review, users, invites and the exam list — and the parameter only
ever narrows (for a global actor; a scoped actor is confined as above):

| Request | What the list returns |
|---|---|
| no `?cohort=` | every cohort's rows — exactly what these lists returned before the parameter existed |
| `?cohort=<id>` | that cohort's rows |
| `?cohort=all` | every cohort's rows, spelled out |
| a blank/malformed name | refused with a 400; the selectors also fail closed (match nothing) |

That default is deliberate and it is what the admin Content Studio opens on:
staff read across cohorts on purpose, so those screens are not filtered rather
than pretending to be. Every admin response also carries `x-osler-cohort`, the
cohort the READ answered for (`<id>`, `all`, or `instance` for a read with no
cohort dimension), and the panel's cohort control carries that answer in its
title rather than repeating the selection — so a Worker that predates the
parameter still reports the cohort it actually used instead of a control
claiming a scope it never applied. There is no visible answered-for label
beside the dropdown: the owner had the "all cohorts" text hidden on
2026-12-27, in the top bar and the mobile drawer alike, while the dropdown
and the scope it sets are unchanged.

What is left is per-cohort *presentation*: remembering the chosen cohort between
screens. Today the selection lives in the URL, so a link keeps its filter and a
refresh does not widen it, but nothing carries it across a navigation.

A search that genuinely cannot run — the index tables are missing, or the
publication state cannot be read — still answers `503` with
`code: "search_unavailable"`. That is the failure path, and the client renders
it as a retry line, never as "no results".

The admin Content Studio lists every cohort's rows. Staff read across cohorts on
purpose, and the quick search behind it (`GET /v1/search`) keeps that view for
them. For a student it is cohort-scoped: a student searching on a cohort's host
finds that cohort's published titles and no other's, and a student whose cohort
is not that host's finds nothing there, which is the answer the content gate
already gives them. On the default cohort the clause is empty, so a
single-cohort deployment runs exactly the query it always ran.

## Subdomains

A cohort can be served on its own hostname. The Worker answers on any origin in
its allowed set, and the set is configuration:

```json
{
  "worker": {
    "cohorts": { "default": "default", "hosts": { "d2027.example.com": "2027" } },
    "origins": ["https://osler.example.com", "https://d2027.example.com"]
  }
}
```

`ALLOWED_ORIGIN` stays the deployment's primary origin and is always allowed.
`worker.origins` adds the rest. An entry that is not a bare origin — a path, a
query, plain http, or a host with no scheme — is dropped rather than
normalized into something wider, and the comparison is exact string equality,
never a prefix or suffix: `https://d2027.example.com.evil.test` and
`https://xd2027.example.com` are different origins. An origin outside the set
is refused, not defaulted.

**The https wall, and what it looks like when you hit it.** A public origin that
is not `https` normalizes to nothing, so it is dropped from the set. If that was
the primary `ALLOWED_ORIGIN`, the set is empty and the deployment serves no
browser at all. That is deliberate: the session bearer and the refresh token
ride on every request, so a plain-http public origin leaks them, and it is not a
configuration choice worth honouring. The failure is loud but not
self-explanatory. Every browser request gets
`403 {"error":"Origin is not allowed"}`, preflight included, so the console
shows a CORS error and nothing about `ALLOWED_ORIGIN`. A request with no
`Origin` header — curl, a health check — clears the origin gate and instead
answers `503 {"error":"ALLOWED_ORIGIN must use https for a public host"}`, which
is the message to look for when the browser error is all you can see. Loopback
is exempt (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`), so `wrangler dev`
over http keeps working. To serve a host, give it a certificate and set it as
`https://`.

The five places that compare an origin all read that one set: CORS, the OAuth
return URL, the Google error redirect, the Turnstile hostname and the static OG
image redirect. A request with no `Origin` header (curl, a health check, a cron
poke) keeps the primary origin, exactly as before, because there is no browser
session to protect.

**A credential belongs to the cohort that minted it.** A guest credential and a
media token both carry a cohort, and the content gate accepts either on that
claim alone — a guest has no account for it to consult. So the mint is where the
rule has to hold: a device renewing 2026's credential on 2027's host, or a
student signed in to 2026 asking 2027 for a media token, is refused rather than
handed a credential re-stamped for the host it asked. Staff mint anywhere,
because they read across cohorts; a student mints on their own cohort's host and
on the default host, which is where the gate admits them. The refusal is one
sentence, the same for a guest and a session, so it is not an oracle for which
cohorts exist.

**A weak credential never shadows a stronger one.** A device can hold both a
guest credential and a session — a student who browsed as a guest, then signed
in to a non-default batch — and the stored credential belongs to the batch it
was minted for, not the member's. Presenting it on the member's batch pages
read the member as a guest of another batch and refused their own content
(`cohort_forbidden`, with the bundled demo manifest served instead). So the
client presents the session whenever the stored credential's claim does not
cover the page scope, mints the media token through the page scope, and never
attaches a mismatched claim to a scoped URL; the Worker's reader likewise lets
a mismatched guest/media claim fall through to the session, and only when
nothing stronger answers does the mismatched identity stand for the scope
seam's refusal. Nothing is widened: a guest of one cohort still cannot read
another, and a session is still judged by its own memberships. The media mint
stamps the resolved scope's cohort and semester — the batch the seam just
authorized — not the account's home/active batch, which may name a different
batch the member also belongs to. And under a non-default batch or semester
scope, a manifest that is not published (404) is an empty tree and a failed
manifest is an error: the bundled manifest is the instance's own content and
must not stand in for another batch's.

**One canonical auth host.** Google redirects to `<WORKER_URL>/v1/auth/google/callback`,
which is the Worker's own hostname, never a cohort's. The cohort a student came
from rides the OAuth state as the return URL, which is validated against the
same allowed set at `/start` and used by the callback to send them back to the
host they started on. A return URL outside the set is refused there, so a
callback can never bounce a signed-in student to a host the deployment does not
serve.

The MCP OAuth redirect check is deliberately left on the canonical host alone:
widening an OAuth redirect allowlist is not something to do on the way past.

What still needs a real domain, and cannot be proved from the repository:

- a wildcard DNS record and one Worker route, `*.example.com/*`, reaching this
  Worker on a subdomain — so adding a cohort is a config row, not a deploy;
- a certificate for the cohort host. Universal SSL covers the root and
  first-level subdomains (`d2027.example.com` yes, `2027.med.example.com` no);
- a browser completing Google sign-in from a cohort host and landing back on it,
  and a Turnstile challenge solved there. One widget covers every cohort:
  adding `example.com` to a widget's hostnames authorizes its subdomains;
- cookies. Osler sets none — sessions live in per-tab storage and guest
  credentials in `localStorage` — so there is no cookie-domain work, and also no
  shared sign-in: the same student on two cohorts signs in twice.

## Migrations

`0033_cohort_scope.sql` adds `content_objects.cohort_id` (default `default`, so
existing rows need no backfill) and replaces the published-key unique index with
one scoped to the cohort. `0034_search_cohorts.sql` adds `search_docs.cohort_id`
and rebuilds `search_state` with `(cohort_id, category)` as its key, carrying the
existing rows across as the default cohort. `0038_question_banks_cohort.sql`
rebuilds `question_banks` with a `cohort_id` and a `(cohort_id, slug)` unique
index, carrying the existing rows across as the default cohort. The deploy workflow refuses to deploy
with migrations pending, so apply them first:

```bash
npm run db:migrate --prefix cloudflare/worker
```

## Tests

Almost all of cohort + qid is testable locally, and now is: the suites below
run in the `prebuild` gate (so `merge:dev` and the CI build both run them),
and the Worker suite's end-to-end file runs in CI's worker job.

```bash
npm run test:cohort-tenancy
npm run test:cohort-origins
npm run test:search-cohorts
npm run test:search-cohorts-scope
npm run test:cohort-mint
npm run test:question-banks-cohorts
npm run test:cohort-qid-local
npm run test:cohort-legacy-upgrade
npm run test:migrations
npm run test:qid
npm run test:qid-roundtrip
cd cloudflare/worker && npx vitest run src/__tests__/cohort-qid-local-e2e.test.ts
```

`scripts/test-cohort-qid-local.mjs` is the no-Worker-runtime half: every
migration set (core, exams, sync, telemetry) applied from zero into fresh
SQLite with integrity and foreign-key checks; a pre-cohort core database
(built only to `0018`, seeded with a legacy admin, students and a pack
published at its legacy R2 key) upgraded to head in place — rows land in
the default cohort, the published key is untouched, the same logical path
becomes publishable by a second cohort while staying unique inside one,
and the `content_admin` grant that `users.role` could never store derives,
grants and revokes through `user_scopes`; a pre-cohort exams database
upgraded the same way; and the tenant bucket wrapper over a legacy key
layout, including a crafted `tenants/<other>/…` key, which is quarantined
under the caller's own prefix rather than resolved into the other cohort.

`cloudflare/worker/src/__tests__/cohort-qid-local-e2e.test.ts` is the other
half: the real fetch handler under workerd, against local D1 and local R2
(miniflare), schema built by applying the real core + exams migrations from
zero. It publishes the same pack path with the same question number on the
default host and a cohort host through the real admin routes, runs the
cron's search/qid index refresh once per cohort, then reads as students:
each cohort gets its own body, manifest and answer to a typed number, a
number that exists only in one cohort resolves only there, and another
cohort's student is refused at the content gate before any bytes — for the
pack, the manifest, text search and the number lookup alike.

The qid index lifecycle is pinned in the question-reference section of
`cloudflare/worker/src/__tests__/search-index.test.ts`: every item is keyed
additively — bare number, stored form verbatim (a legacy `Q-1042`, a JSON
number), and the pre-numbering path alias — the same keys the bundled
manifest generator emits, so a ref resolves identically on both. Withdrawing
the last pack in a category empties the index at withdrawal time, and a
refresh that finds the manifest gone empties it too; the file is served to
students directly, so a stale one would keep naming unpublished packs.

`scripts/test-cohort-tenancy.mjs` bundles `tenant.ts` and `guest-credential.ts`
and checks the five properties the wall rests on: host resolution, the default
cohort's untouched keys, two cohorts never sharing a storage key, a credential
never opening another cohort, and the cache key carrying the cohort.

`scripts/test-search-cohorts.mjs` runs the real `refreshCategory`,
`syncPublishedState` and `searchContent` against a real SQLite database
(`node:sqlite`, FTS5 included) with the real migrations applied, through a
D1-shaped shim. It checks that two cohorts can publish the same pack path and
still never see each other's stem, that a rebuild for one cohort leaves the
other's state row exactly where it was, that a withdrawal deletes only its own
cohort's rows, and that the default cohort's keys and state are what they were
before cohorts existed.

`scripts/test-question-banks-cohorts.mjs` drives the real admin routes against a
real SQLite database built from the real migrations: the migration puts every
pre-cohort row in the default cohort, two cohorts may use one slug, a list
answers for the request's cohort with `?cohort=<id>` and `?cohort=all` as the
explicit wider views, a bank outside the scope is not found for patch, questions
and backfill, a malformed cohort name matches nothing rather than widening, and a fresh
schema built by `ensureQuestionBankSchema` has the same columns and the same
per-cohort uniqueness as a migrated one.

`scripts/test-cohort-origins.mjs` drives the origin rule with real `Request`
objects and the same resolution the fetch handler performs: each configured
host resolves to its own cohort, an unlisted host and every lookalike is
refused, the single-origin deployment admits exactly its primary origin and
still resolves to the default cohort, and a config entry with a path, a query,
plain http or no scheme is dropped.

## What still needs a real deploy, and why

Local proof covers the code; it cannot cover Cloudflare's edge, DNS, or a
third party's servers. The remaining list is short and each item is there
because the thing being proved lives outside this repository:

- **Wildcard DNS + the Worker route + the certificate** (see Subdomains
  above): a local test can prove the Worker resolves a host to a cohort,
  not that `d2027.<domain>` reaches it over TLS.
- **Google sign-in and Turnstile on a cohort host**: both are third-party
  flows keyed to real hostnames; locally only the return-URL validation
  and hostname set are provable, and they are.
- **Static asset behaviour, `_redirects` included.** The app shell answers
  under `/c/<batch>` and `/c/<batch>/s/<semester>`; only the reserved
  `shared` cohort is prerendered. The placeholder rules in
  `public/_redirects` serve that shell on Pages and the Worker serves it
  itself on Worker-only hosting (`static-assets.ts`) — the earlier `/c/*`
  splat rule was rejected by Cloudflare as an infinite loop and switching
  cohorts landed on Page Not Found. A local build proves the export emits
  `c/shared/index.html`
  and a local server proves the shell renders there, but only the real
  Pages/Worker-assets edge proves the rewrite, the RSC payload rules above
  it, and the service worker's cache keys behave the same on a real
  hostname.
- **Real D1/R2 semantics under load and across colos**: local D1 is the
  same SQLite engine and local R2 the same key model, so schema, keys and
  isolation are proved; what is not is production latency, quota behaviour,
  and the per-colo edge cache (a purge in one colo can leave another
  serving stale bytes — accepted as-is by the owner, and by construction
  unobservable from one machine).
- **Email delivery** (verification, password reset, invites into a cohort):
  the routes and templates are local; deliverability is a provider and a
  domain's reputation.
- **The first disposable-instance trial deploy itself**: applying the
  migrations to a real (throwaway) D1 and publishing a pack into a real R2
  bucket remains the one rehearsal that exercises wrangler's remote paths,
  bindings and secrets end to end. It is now a confirmation step, not a
  discovery step: everything it would run has already run locally.

## Cohort-native seam (shape B): merged locally, launch deferred

The scope seam from PRs #369/#370 is on `dev`: one resolution before any
route (`request-scope.ts`) turns the reader — session, guest, MCP API
token, realtime ticket, exam-asset ticket or support token, classified
centrally in `seam-identities.ts` — into a batch and semester from
`user_cohorts` + `staff_grants`, binds `tenants/<batch>/` storage for
every cohort (default included), and the app shell answers under
`/c/<batch>`. The MCP OAuth surface and `POST /v1/access/request` are the
explicit pre-auth exemptions. Design record:
`docs/cohort-native-schema/decisions.md`.

**Operational launch is deferred by the owner's decision: there is no
deploy soon, and `dev` has never met a real instance.** Merging this to
`dev` changes nothing that is running. Before the first deploy that
carries it, in order:

1. **Apply migration 0044** (`0044_cohort_native_scope.sql`) to the
   instance D1. It creates the seam's tables on the incremental chain and
   backfills memberships/grants from `users.cohort_id`, `users.role` and
   `user_scopes`. Proven locally by `npm run test:cohort-legacy-upgrade`
   (a 0043 database with legacy admins, grants, sessions and threads).
2. **Copy legacy R2 objects** under `tenants/default/`: every unprefixed
   key that is not an instance document (`_osler.*`). The seam binds the
   prefixed namespace for the default batch too, so uncopied objects are
   invisible, not shared — simulated in `scripts/test-cohort-qid-local.mjs`.
   Copy, verify counts, deploy, then delete the legacy keys.
3. **Rehearse on a disposable instance** (the postponed trial deploy):
   migrations on a real D1, a pack published into a real R2, `/c/<batch>`
   through the real `_redirects` edge, Google/Turnstile on the cohort
   host, email delivery. The list under "What still needs a real deploy"
   is the checklist.
4. Only then point a real instance at it. `osler-mu61` stays untouched
   until the owner says otherwise.

Known app-side remainder, documented in the route itself: internal links
do not carry the `/c/<batch>` prefix yet, so navigating away from the
scoped home drops the prefix and the session's batch decides — correct
for the reader's own batch, but the semester scope is lost until shell
routing is rebuilt around the prefix.

## Not built yet

- Per-cohort config, engines and branding: the config document is instance-wide
  by design for now.
- Per-cohort config/branding (above) is the remaining piece; creating a
  cohort/semester and minting invites into one are built (below).

## Creating cohorts and semesters

Admin → Batches & semesters (`/admin/cohorts`), backed by the registry:

| call | what it does |
| --- | --- |
| `GET /v1/admin/cohorts` | config ids unioned with the registry; `registry` nests each cohort's semesters and live member count |
| `POST /v1/admin/cohorts` | `{ id, label?, kind?, listed?, guestOpen?, sortOrder? }` — `shared` is refused |
| `PATCH /v1/admin/cohorts/<id>` | label / status (`active`/`archived`) / listed / guestOpen / dates / sortOrder |
| `POST /v1/admin/cohorts/<id>/semesters` | `{ slug, label?, … }`; the global semester id defaults to `<cohort>-<slug>` |
| `PATCH /v1/admin/semesters/<id>` | same editable fields as a cohort |
| `GET /v1/cohorts` | public guest-picker list: only active, listed, guest-open cohorts/semesters |
| `GET /v1/auth/signup-cohorts` | public signup-picker list: active, listed **batches** (never groups) with their active, listed semesters; guest-open does not gate enrolment |

An invite carries both halves of enrolment: `POST /v1/admin/invites`
accepts `{ cohortId, semesterId? }`, validated against the registry (the
semester must belong to that cohort and both must be active), and the
account it creates lands in that batch and semester
(`users.semester_id` + `user_semesters`). Approving an access request
accepts the same target in the decide body, falling back to the cohort
the request asked for, then the default.

A supplied invite code is enforced on **open** registration too, not only
in invite-only mode: the code is the enrolment instruction, so a bad code
refuses instead of silently creating a default-batch account. The same
holds on the Google path — a parked invite is honoured in open mode, and
an existing account never spends one. Migration
`0051_invite_semester_and_cohort_repair.sql` adds `invites.semester_id`
and repairs `content_objects` rows whose `cohort_id` was written as the
published key by the adopt path's off-by-one bind.

## Choosing a batch at signup

Without an invite, the student picks their own batch on the register
form (`cohortId` / `semesterId` on `POST /v1/auth/register`, planned by
`planSignupChoice` in `cohort-admin.ts`). The semester is optional —
whole-batch, like the guest picker — and must be on offer inside the
chosen batch. The cases are deliberate: no listed batch hides the
picker and lands in `default` as before; exactly one listed batch
arrives pre-picked and an older client naming none takes it; several
listed batches refuse a registration that names none
(`cohort_required`) rather than guessing a student's year. A pick that
is not on offer — a group cohort, an archived or unlisted batch, a
semester of another batch — refuses, and a pick beside an invite code
that names a different batch or semester refuses without spending the
code. Unlisting `default` is how an instance with real batches takes it
off the picker without touching anyone already in it. The membership
lands as the primary (`source = 'self'`), the semester pointers
(`users.semester_id`, `user_cohorts.semester_id`, `user_semesters`) are
written together, and the first session stands in the chosen batch.

Google sign-up carries the same pick: the register form's choice rides
the OAuth state (`oauth_states.signup_cohort_id` /
`signup_semester_id`, migration `0073_oauth_state_signup_cohort.sql`)
and the callback re-checks it against the registry before creating the
account, refusing with `cloudAuthError=cohort` when the pick is missing
between several batches or no longer on offer. An existing account
signing in is untouched by the pick, exactly as it is by an invite.

Changing a student's batch later stays the admin checklist's job (below):
replacing the batch moves live sessions standing in it onto the new
primary and clears a switched-to semester that no longer belongs;
moving only the primary flag repoints `users.semester_id` at the new
primary membership's semester while leaving the live session where the
student is studying. Progress and results stay keyed to the cohort they
were earned in — a move never carries scores across.

## Semester isolation, proven on the TEST shape

The trial instance's model — `test-batch-61` with `test61-s9` /
`test61-s10` — is rebuilt through the real routes in
`cloudflare/worker/src/__tests__/semester-isolation-e2e.test.ts`: admin
creates the batch and semesters, invites enrol into each semester, a bad
code is refused at open registration, content published under
`/c/<batch>/s/<semester>` serves only that semester, and the guest picker
lists both. Two gaps that proof exposed are closed:

- **D1 banks stopped at the batch.** A semester-10 bank was listed, read
  and answered by semester-9 students. Migration
  `0052_question_banks_semester.sql` adds `question_banks.semester_id`
  (NULL = batch-wide, every existing bank unchanged), slug uniqueness
  moves to (cohort, semester, slug), the admin create/patch validates the
  semester against the registry, student list/questions/answer narrow to
  batch-wide plus the reader's semester, and Admin → Question banks
  picks the semester on create and per bank. The fresh chain already
  modelled the column; it also gains the `paid_pack_id` it was missing.
- **The content registry stopped at the batch.** Semester packs at the
  same logical path collided in the publish ownership guard and the
  unique index, so the second semester's publish was refused. Migration
  `0053_content_objects_semester.sql` adds `content_objects.semester_id`
  (NULL = batch-wide), the unique index becomes
  (cohort, semester, published key) as the fresh chain already had it,
  creates stamp the request's semester, and the clash/ownership guards
  compare inside one semester.

Deploy order on an existing instance: apply migrations 0051–0053 before
or with the Worker that carries them. The bank and content writes heal a
missing column where they can, but the guards only narrow once the
columns exist.

## Several cohorts per student: the checklist and the switcher

A student may belong to **several cohorts at once** — their batch plus
shared-content **group cohorts** an admin checks for them. The shape this
was built for: MRCP is its own cohort (`kind = 'group'`), and students in
batch 61 and batch 62 are both checked into it. Each of them studies in
one **active** cohort at a time and switches with a small dropdown in the
top bar; content, search, banks, exams and announcements resolve against
the active cohort (plus the instance-wide `shared` library, as always).

The division of labour is strict:

| who | what they can do |
| --- | --- |
| admin | create batch/group cohorts; set a student's exact cohort set with the checklist on the user page (`PUT /v1/admin/users/<id>/cohorts`) |
| student | switch the active cohort among the ones checked for them (`PUT /v1/me/cohort`); never add or remove one |
| guest | pick one guest-open batch at the door, as before; group cohorts start closed to guests |

Rules the checklist enforces server-side (`planMembershipChecklist`), not
just in the panel: at least one cohort, the **primary** is one of the
checked ones, `shared` is never a membership, unknown ids are refused by
name, and an archived cohort may be kept but not newly added. Removing a
cohort with an in-progress exam attempt in it is refused with the exam
named, exactly like a move. Unchecking closes the membership row
(`left_at`); the student's attempts, cards and scores in that cohort stay
as history and access ends.

The primary is the home batch: a fresh session lands there, the legacy
mirrors (`users.cohort_id`, entitlement cohort) keep reading it, and moving
the primary does **not** strip the other memberships — only the checklist
removes one. The admin people list (panel and MCP `list_users`) is not a
mirror: it filters by live membership (`user_cohorts` with `left_at IS
NULL`), so a second membership lists the student in that batch too, with
the home column covering pre-membership rows and a database that has not
applied the cohort chain. Each membership carries its
own semester pointer (`user_cohorts.semester_id`), so switching into MRCP
never drags batch 61's semester along, and a URL naming 61's semester
while acting in MRCP is refused.

**Progress and results are separate per cohort** because they were always
keyed that way: `attempt_items`, `pack_scores`, `score_buckets`, `cards`
and exam attempts all carry `cohort_id` (and semester), and every read
scopes to the active cohort. The same pack studied in 61 and in MRCP
scores twice, independently. Content is likewise per cohort: publish
MRCP material once, under the `mrcp` cohort, and both batches reach it by
switching — no copies, no cross-batch reads.

Schema: migration `0059_multi_cohort_memberships.sql` (fresh chain
`0008`) drops the one-live-membership index and aligns the per-membership
semester column. Apply it before or with the Worker; the code tolerates
its absence (single-membership behaviour) but the checklist needs it.

## Switching, reworked: both pointers persist

A cohort switch always moved `sessions.active_cohort_id`, but picking
another **open semester of the same cohort** was URL-only
(`/c/<batch>/s/<semester>/`). Internal links name views, not scopes, so
the first navigation dropped the prefix and the student silently
resolved back to their enrolled semester — "switching seems to have
problems", with nothing on screen saying which semester they were in.

The switch now moves both pointers in one statement
(`PUT /v1/me/cohort { cohort, semesterId }`, migration
`0070_session_active_semester.sql` adds `sessions.active_semester_id`).
The semester pointer is the student's own, distinct from
`users.semester_id` (the enrolment pointer staff alone move), and it
grants nothing: `planActiveSemesterSwitch` allows only a semester
already open to the student in that cohort (enrolled, or approved by an
admin), and the seam honours a stored pointer only while it is still
open there, falling back to the enrolled semester otherwise. A
single-membership student may switch too — the semester is the switch.
On the client the chosen scope is also remembered per tab
(`scope-path.ts`), so internal links and every API path stay scoped and
cache keys keep naming one cohort/semester; the Worker re-verifies
membership on every request, `fetchMyCohorts` drops a remembered scope
the account no longer covers, and sign-out clears it.

Three separation leaks closed with it:

- **Exam folders are cohort-owned** (exams migration
  `0006_exam_folders_cohort.sql`, matching the fresh chain's model). The
  tree was instance-wide: a batch admin listed every batch's folder
  names, could rename/delete another batch's empty folders, file an exam
  into another batch's folder, and two batches could not both have a
  "Finals" folder. Lists, create, rename/move, delete and exam filing
  are now scoped to the folder's cohort; sibling-name uniqueness is per
  cohort. Existing folders backfill from the exams inside them.
- **Client progress is keyed by scope.** The same pack uid published in
  two cohorts/semesters merged into one `uid:qid` record locally, and
  the sync export rebuilt that key, collapsing both cohorts into one
  entry. Records now carry `cohortId`/`semesterId` and a scoped key;
  aggregates count only the current scope; legacy unscoped records are
  adopted into the primary cohort on first membership read.
- **The legacy mirror cannot resurrect a removal.** The people-list
  predicate, the admin target-in-scope check, push recipients and the
  realtime content poke all read `users.cohort_id OR live-membership`,
  so a student unchecked from a batch still listed (and was notified)
  there. The home column now answers only when no membership row exists
  for that cohort — a left row is a removal.

And a signed-in session is always the identity presented: a guest
credential held from pre-login browsing used to win whenever its claim
covered the page scope, so the member read as a guest (paid packs
refused, attempts against nobody). The guest credential presents only
when there is no session.

Proof: `cloudflare/worker/src/__tests__/cohort-switching-isolation.test.ts`
(session semester resolution, staff semester drag, switch plans, the
people-list predicate against real D1, exam-folder routes for two
batches), `npm run test:cohort-progress`, and the remembered-scope and
session-identity cases in `npm run test:cohort-identity`.
