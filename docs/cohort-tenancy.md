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
purpose; only the publish paths and the index are cohort-scoped.

## Subdomains

- **DNS and routing.** One wildcard DNS record and one Worker route,
  `*.example.com/*`, send every cohort to the same Worker, so adding a cohort is
  a config row and not a deploy.
- **TLS.** Cloudflare's Universal SSL covers the root and first-level
  subdomains: `d2027.example.com` is covered, `2027.med.example.com` is not and
  needs Total TLS or an advanced certificate.
- **Cookies.** Osler sets none — sessions live in per-tab storage and guest
  credentials in `localStorage` — so there is no cookie-domain work. The cost is
  that there is no shared sign-in either: the same student on two cohorts signs
  in twice.
- **Turnstile.** One widget covers every cohort: adding `example.com` to a
  widget's hostnames authorizes its subdomains.
- **Sign-in.** The Worker allows exactly one origin today, and the Google
  callback is derived from `WORKER_URL`. Serving cohorts on their own subdomains
  therefore needs an origin allowlist and one canonical auth host — that is the
  next slice, not this one.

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

## Not built yet

- Per-cohort config, engines and branding: the config document is instance-wide
  by design for now.
- The admin screens for creating a cohort and minting invites into one. The
  invite already carries a cohort; the queue still approves into `default`.
- Cohort-scoped question banks: they are on `v1.1/upgrade-path`, and the note
  above says what they need when the branches meet.
