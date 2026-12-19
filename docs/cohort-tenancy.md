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

## What is not scoped yet

The D1 question-bank registry. It lives on the `v1.1/upgrade-path` branch rather
than this one, so scoping it here would mean reaching across two branches that
have not met. The index already carries `kind`, `category` and `pack_uid`, which
is the shape a bank extractor needs; when the branches merge, the banks get a
`cohort_id` on the registry row and the same column check in their picker.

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
existing rows across as the default cohort. The deploy workflow refuses to deploy
with migrations pending, so apply them first:

```bash
npm run db:migrate --prefix cloudflare/worker
```

## Tests

```bash
npm run test:cohort-tenancy
npm run test:cohort-origins
npm run test:search-cohorts
```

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

`scripts/test-cohort-origins.mjs` drives the origin rule with real `Request`
objects and the same resolution the fetch handler performs: each configured
host resolves to its own cohort, an unlisted host and every lookalike is
refused, the single-origin deployment admits exactly its primary origin and
still resolves to the default cohort, and a config entry with a path, a query,
plain http or no scheme is dropped.

## Not built yet

- Per-cohort config, engines and branding: the config document is instance-wide
  by design for now.
- The admin screens for creating a cohort and minting invites into one. The
  invite already carries a cohort; the queue still approves into `default`.
- Cohort-scoped question banks: they are on `v1.1/upgrade-path`, and the note
  above says what they need when the branches meet.
