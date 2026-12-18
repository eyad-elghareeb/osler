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
| Scheduled publishes, search refresh (cron) | one pass per cohort | each pass runs with that cohort's bucket |
| Curriculum doc | storage prefix | `tenants/<cohort>/_osler.curriculum.json` when it exists, else the instance curriculum |

The **instance config is never prefixed**. It is the file that says which
cohorts exist, so a cohort host reading its own prefix would find nothing and
fall back to defaults — which is how invite-only would silently switch itself
off on a subdomain.

## What is not scoped yet

The search index and the D1 question-bank registry are still instance-wide.
Rather than serve one batch's question text to another, `/v1/search` answers
`503` with `code: "search_unavailable"` and `detail: "cohort_index_pending"` on
any host that is not the default cohort. The client already treats that code as
"search is down, offer a retry" and never as "no results", so the student sees a
retry line instead of a wrong answer.

The admin Content Studio lists every cohort's rows. Staff read across cohorts on
purpose; only the publish paths are cohort-scoped.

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
one scoped to the cohort. The deploy workflow refuses to deploy with migrations
pending, so apply it first:

```bash
npm run db:migrate --prefix cloudflare/worker
```

## Tests

```bash
npm run test:cohort-tenancy
```

`scripts/test-cohort-tenancy.mjs` bundles `tenant.ts` and `guest-credential.ts`
and checks the five properties the wall rests on: host resolution, the default
cohort's untouched keys, two cohorts never sharing a storage key, a credential
never opening another cohort, and the cache key carrying the cohort.

## Not built yet

- The search index and question banks get their cohort column in the next slice;
  until then they are refused on cohort hosts rather than shared.
- Per-cohort config, engines and branding: the config document is instance-wide
  by design for now.
- The admin screens for creating a cohort and minting invites into one. The
  invite already carries a cohort; the queue still approves into `default`.
