# Paid access

Commits: the `feat/entitlements` slice (three commits off `dev` at `40ac71ed`,
with the date-locale fix `73505fee`) and the student-side slice that follows it.

This area is new, and it is the first thing in the repository that has anything to
do with money. Before it, there was no order, price, subscription or entitlement
code anywhere: `rg` for the payment vocabulary returned only unrelated UI strings.
So this file describes something an operator can turn on, not something that
changed under an existing deployment.

Nothing here charges anyone. An instance that never configures it behaves exactly
as it did, and a student sees no new screen.

## What it does

An operator can sell two things: **a plan** (a daily AI allowance and a larger
storage budget) and **a pack** (one content pack, on its own). A student either
holds a grant or does not, and every decision is made in the Worker.

The one record the whole feature hangs on is `entitlements` (migration 0037): a
grant held by a user or by a cohort, naming a plan id or a pack id, with an
optional expiry and a revocation column. A cohort grant is what makes one row
cover a whole batch, because the cohort is already the tenant dimension here (see
[`07-cohorts-and-tenancy.md`](./07-cohorts-and-tenancy.md)).

## Server-side authority

- **A request names, it never prices.** The only inputs a client can send are a
  plan id and a pack id. The allowance, the storage size and the price label come
  from `worker.billing.plans`, which only an admin route can write. Nothing reads
  a term from a request body.
- **The resolution point is where the cohort already resolves.** `worker.billing`
  is parsed into the same cached config read the Worker makes once a minute per
  isolate, so the content gate knows which packs are sold without a second R2 read
  on the hot path. The grants themselves are one indexed D1 read, and it is
  skipped entirely when the instance sells nothing.
- **Refusals are codes.** `pack_requires_purchase`, `pack_needs_account`,
  `ai_allowance_reached`, `ai_cap_reached`. The client turns each into one
  sentence; none of them gates anything.

## The gate, and why it sits there

```
credential (session | guest | media token) → cohort match → entitlement → cache
```

`/v1/content/*` refuses a paid pack without a live grant, after the credential
and cohort check and **before any cache lookup**. A paid path also bypasses the
shared edge cache in both directions and answers `private, no-store`.

That is not a setting. The cache is keyed without the credential on purpose,
because the bytes are identical for every student; a paid pack breaks that
assumption, and one cached copy would be served to the next caller. It is the one
mistake in this feature that gives the product away, so it is a correctness rule
rather than a switch.

## The AI promise, in the buyer's unit

A plan's AI field is **answers a day**, because that is the sentence an admin can
say to a student. The Worker maps it to a token budget with one named constant
(`TOKENS_PER_ANSWER`, 1,800, sized from the tutor's 1,024-token output cap plus
the conversation that rides with it), and the dollars-per-day ledger underneath is
unchanged and still binds: an estimate that drifts cannot spend money nobody
approved.

Two consequences worth knowing before selling a plan:

- An instance-funded call uses the plan's allowance, and the per-student dollar
  cap stops applying to a subscriber, because their plan is their ceiling.
- The **instance-wide** caps still apply. A subscriber can still be refused
  because the whole instance spent the day's budget. If AI is sold, those caps
  have to be sized for the number of subscribers, which is an operator decision
  and not something this slice decides for them.

## Storage

The per-user sync budget (25,600,000 bytes) comes from the plan when one grants
more, and a plan can only raise it. The limit rides the existing sync responses
and the 413 now names the real ceiling.

Two limits on that promise are worth stating: the D1 pool underneath is a fixed
size (six shards, about 2.5 GB usable on the free tier), and on a free Cloudflare
account a database holds 500 MB and an account 5 GB. Selling more storage than the
pool holds is selling something the instance cannot deliver.

## What an operator can turn on

`worker.billing.protection` carries four switches: `blockCopy`, `blockPrint`,
`blockSelect`, `blockContextMenu`. They are on by default for a paid pack, an
explicit `false` is the only way to turn one off, and the enabled set travels on
the content response itself as `x-osler-protect`, so a paid page and its policy
always agree and a browser cannot ask for a different answer.

What this cannot do, and the code says so where it lives: **a screenshot cannot be
blocked on the web.** The DRM paths that black out capture cover protected video
and audio only, and iOS Safari exposes nothing equivalent for text or a PDF. There
is no watermark either, by the operator's decision. What is left is friction plus
the account being the unit of access.

## The manual grant is a money path

Because a gateway is not available to every instance, the operator's model is that
an admin takes payment outside the app and grants the plan by hand. That makes
`POST /v1/admin/entitlements` a payment endpoint in everything but name:

- admin only, on the same check the config route uses;
- every grant, extension and revoke written to the hash-chained `admin_audit` log
  with the actor, the item, the expiry and the note;
- bounded (expiry capped at 730 days, a plan id must exist in the config, a pack
  id must be a real path);
- reversible (revoking is a column, so the row stays in the trail while access
  stops immediately).

A replayed grant cannot multiply access: a partial unique index on live rows makes
a second grant extend the first, and a revoked row is history that is never
revived.

## The student side

`GET /v1/me/plan` answers what the student is on, in the unit it was sold in, plus
how much of today's allowance is gone and how much storage it includes. Every
number comes from the same server-side resolution the gate uses; nothing is
inferred in the browser.

Two honest cases: an instance with no plans answers `{ plan: null }` without
reading a row, and the card renders nothing at all rather than an empty box; and
the refusal at the limit is a sentence that names what the plan promised and what
would change it, instead of a raw 429 or a token budget the student never bought.

## What is not proven here

- **The app build.** The worker suite is green and `tsc --noEmit` is clean for
  both trees, but `next build` was not run in the environment that wrote this, so
  the compiled app is unproven.
- **The admin screen and the plan card have not been opened in a browser.** They
  are typechecked and audit-clean; no screenshot exists of either.
- **No payment provider is wired.** There is no order table, no webhook, no
  refund path and no reconciliation screen. The next slice is one gateway writing
  the same rows a hand grant writes.
- **Storage tiers above the pool.** No instance has sold one, and the pool size is
  the ceiling that has to be raised first.
- **Nothing has run against a real instance.** `osler-mu61` was not read or
  touched while this was built.
