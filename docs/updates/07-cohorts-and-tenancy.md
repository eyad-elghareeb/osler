# Cohorts and tenancy

Commits: `24029f24` (the wall), `91822bb2` (search slice), `a9f5ea89` (hostnames),
`12f6203e` (minting), `956a328c` (titles), `1cfc609b` (docs), migration `0033`,
`0034`

## The decision

A deployment stays one school: one Worker, one core database, one exams database,
one content bucket. A **cohort** is one batch inside it (2026, 2027), and it is the
unit everything a batch owns hangs off: its content tree, its search slice, its
question banks, its invites, its guest credentials.

The alternative, a deployment per year, would cost two D1 databases per batch out
of ten on the free tier. Cohort x category is the same shape for a fraction of
that.

## The default cohort is the instance

`tenantPrefix()` returns an empty string for the default cohort, so every storage
key, cache key and credential minted on today's instance is byte-for-byte what it
was. A cohort only ever adds a prefix. An unmapped host resolves to the default
cohort, which is the behaviour the instance has always had.

The instance config itself (`_osler.config.json`) is the one document that is
never prefixed: it is the file that says which cohorts exist, and a cohort host
reading its own prefix would find nothing and fall back to defaults, which is how
invite-only would silently switch itself off on a subdomain.

## What the wall is made of

- **Host resolution.** The cohort comes from the `Host` header, out of the same
  cached config read as the plan flag, so a new cohort is a config row and not a
  deploy. Cohort ids are constrained to lowercase, digits and dashes, because they
  become part of storage and cache keys.
- **Storage.** The bucket binding is wrapped (`scopedBucket`), so every existing
  key builder writes under `tenants/<cohort>/` without being touched. Nothing else
  may build a tenant-scoped key by hand.
- **Credentials.** Guest and media credentials carry the cohort they were minted
  for. A credential with no claim predates cohorts and means the default cohort, so
  nobody is logged out by the upgrade; a 2027 credential opens 2027 and stops at
  2026's door. The content gate compares the credential's cohort with the request's.
- **Minting** (`12f6203e`). Both mints stamped the cohort of the host that served
  the request, which was the one place a credential for one cohort could be turned
  into a credential for another: a 2026 guest credential could be renewed on 2027's
  host, and a 2026 student could ask 2027 for a media token. The rule is
  `mayMintForCohort`: staff mint anywhere, a guest credential is renewable only on
  the cohort it was minted for, a student mints on their own cohort's host and on
  the default host. A refusal is one sentence for both kinds of caller, so it is
  not an oracle for which cohorts exist.
- **Origins** (`a9f5ea89`). The origin rule was five separate comparisons against
  one exact string: CORS, the OAuth return URL, the Google error redirect, the
  Turnstile hostname and the static OG image redirect. They now read one allowed
  set: `ALLOWED_ORIGIN` plus `worker.origins`, exact string equality on a
  normalised origin, and the set is closed. An entry that is not a bare origin (a
  path, a query, plain http on a public host, a host with no scheme) is dropped
  rather than normalised into something wider. Before the cached config lands in an
  isolate, the set is the primary origin alone, so no request takes a different
  branch while the config is still loading.
- **The OAuth return.** Google still redirects to the Worker's own callback, and
  the cohort a student came from rides the OAuth state as the return URL, validated
  against the same set. A callback returns a student to the host they started on
  and cannot bounce them to a host the instance does not serve.
- **Search.** See [`06-search.md`](./06-search.md).

## Config

```json
{
  "worker": {
    "cohorts": { "default": "default", "hosts": { "d2027.example.com": "2027" } },
    "origins": ["https://d2027.example.com"]
  }
}
```

`docs/cohort-tenancy.md` is the operator page and describes the rule the code
uses; `1cfc609b` rewrote every statement about the origin rule in the docs to
match, because several had drifted.

## What is not proven

Multi-cohort has not been deployed anywhere. The tests drive the real resolvers
and the real clause builders, and the single-cohort path is byte-for-byte the old
one, but no instance has served two cohorts from two hostnames with two content
trees. The first real deployment is the proof.
