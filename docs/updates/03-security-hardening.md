# Security hardening

Most of this range's first week was one pass over the pre-auth and admin
surfaces. Each item below is a hole that existed, not a feature that was added.

## Pre-auth write surface

The hardening pass introduced a shared daily write counter for the anonymous
tier, and then found that it had created a denial of service of its own.

- **Per-credential budgets.** `89616fa5`: one guest credential at 12 requests a
  minute exhausted the shared counter in about 35 minutes, after which every
  guest's presence and stats stopped and signed-in students got a 429 on qstats.
  The primary budget is now per credential (3,000 rows/day, keyed by the
  credential's contributor id). The shared counter stays as a backstop sized by
  the plan: 25,000 rows/day free, 250,000 paid, because a free account's whole D1
  budget is 100,000 rows/day and a cap above that protects nothing. The cap cache
  is bounded, since its key count is caller-driven.
- **A reserve for signed-in callers.** `b16a87ce`: guests now meet the ceiling
  7,000 rows early, so one anonymous caller cannot spend the last row and hand a
  signed-in student a 429 on their own stats. The total is unchanged; the reserve
  decides who hits it first.
- **Analytics off the shared counter.** It has its own event, `js_error` and
  presence counters, so the cheapest surface to flood no longer decides whether
  presence and qstats keep working.
- **Presence rows are keyed by the server.** `eecb2671`: the row key came from
  the caller, so one account could write a presence row per made-up id and put
  any name it liked on the admin panel's guest list. A guest now uses the id its
  credential carries; a signed-in caller gets the same server-derived hash qstats
  uses.

## Credentials

- **Guest credential** (`50bd56d0`): HMAC-SHA-256 under a key derived from
  `JWT_SECRET`, with its own `typ`, so a guest token can never validate as a
  session or the reverse. 7-day TTL, renewal by presenting the previous token,
  verification with no I/O. No account, no D1 row, no per-guest state.
- **Media token** (`3212079b`): 15 minutes, its own derived key label and `typ`,
  stateless (signs `exp` and `aid`), minted from a valid session or a valid guest
  credential at `POST /v1/media/token`. It exists because media elements cannot
  send a header and a URL is the leakiest place a bearer can sit.
- **Kill switch** (`3832c40b`): every credential and media token carries the guest
  epoch it was minted under, and verification rejects anything older than the
  instance's current epoch. The epoch rides the config read the plan flag already
  does (cached a minute per isolate, no D1 read, no KV read per request); a read
  failure keeps the last known epoch so a revocation cannot lapse.
- **The CORS preflight header.** `ef841ea2`: `x-osler-guest` was not in the
  allow-list built by `cors()`, so the browser refused the real request before it
  left. Announcements and notification settings were dead for everyone and guest
  telemetry never arrived. Worker tests could not catch it, because nothing in
  vitest runs a preflight; the list is now pinned against the headers the app
  sends.
- **A signed-in session can mint without Turnstile.** `2f497f1f`: a signed-in
  student opening the site in a fresh browser got 401 on every pack and every
  image, because the mint demanded a Turnstile token unless the caller already
  held a credential. A valid session is proof enough.

## Tokens and sessions

- **OAuth tokens expire** (`8300c60c`, `d89e1089`): 60 days for OAuth-issued
  tokens, and migration 0024 gives older rows 180 days. Before this, one consent
  click created a permanent bearer.
- **The consent page tells the truth** (`f66c0c51`): it claimed "first time" on
  almost every screen, because the rows it checked are deleted as soon as a code
  is exchanged. It now asks `api_tokens`, the durable record that this client was
  authorised here.
- **Admin scope to a foreign host needs a typed confirmation** (`8300c60c`),
  enforced in the POST handler.
- **"Sign out all other devices" no longer signs this one out** (`b5307971`): with
  no raw token in hand it fell through to a blanket update and revoked every
  refresh row for the user, including the one backing the device making the
  request. The caller's row is now kept by session id as well as by hash.
- **Exam asset tickets are bound to their attempt** (`ba703dbd`): a ticket used to
  name "the latest attempt for that exam and user", so it kept reading a pack's
  images after the attempt was deleted, and the 60s per-isolate memo had no
  invalidation. The ticket now names its attempt and the handler checks that
  exact one; the memo is keyed by attempt id and cleared where attempts go away.

## Ownership and access checks

- **Content metadata scoped to the caller** (`e1713e36`), in MCP as well as HTTP.
- **Write helpers cannot reach another author's published pack** (`4f66a104`):
  `published_is_readable` was right for remix reads and wrong for writes.
- **Validation is owner-or-admin** (`42f1b460`): a content admin could make the
  Worker parse another author's draft and report what was wrong with it.
- **The content edit feed is gated** (`3b562aec`): it returned pack titles,
  categories and change counts, a map of what the instance publishes and when, to
  the open internet.
- **Unpublished titles are hidden from non-admins in search** (`50bd56d0`).
- **Search re-checks publication on every query** (`115807af`): a withdrawn pack
  stayed searchable for up to an hour. Withdrawal is not a new publish; an hour
  before new content is discoverable is deliberate, an hour of withdrawn content
  is a leak. If the manifests cannot be read the search fails rather than serving
  unverified results.

## Secrets at rest

- **Standing credentials sealed on Windows** (`db772202`): `github.json` holds a
  GitHub token with `repo user` scope, `deploy.json` a Cloudflare token that
  deploys the Worker, runs migrations and touches R2. Both were plaintext JSON
  with a `0o600` tightening that only compiles on Unix. They now live in the
  Credential Manager (DPAPI, per user) with a `sealed` marker in the file; a
  pre-existing plaintext file still reads and is sealed on its next write. The
  Credential Manager caps a blob at 2,560 bytes, so a document past 2,000 is
  refused rather than written in the clear.
- **No live secret beside a stale plaintext copy** (`d9d4b0cb`): if the marker
  write failed, the old plaintext file stayed on disk next to a live secret. The
  order is unchanged; the failure now rolls the secret back, removes the
  plaintext file and says to sign in again.
- **Diagnostics redact by value, not only by key name** (`a5ca703e`): a token
  pasted into a field called `repository`, a bearer header or a URL with a
  password in its userinfo went into the file verbatim.
- **A field called `path` is not a credential** (`21b58ad3`): the provider-strip
  logic redacted it to bullets on read and skipped it on write, so clearing a path
  silently kept the old value.
- **The sealed store is now shared** (`2b87e3b1`): one implementation in
  `osler-core`, used by both windows, plus a guard test that fails if the GitHub
  API constant is named anywhere except its own definition and `api_base()`.

## Injection and escaping

- **The admin renderer's `innerHTML`** (`0b099d28`): 58 of its 66 assignments only
  clear a container, but six loading placeholders interpolated translated strings
  unescaped. `scripts/audit-admin-innerhtml.mjs` went into `prebuild`: any
  interpolation that did not pass through `escapeHtml` failed the build. It was
  deleted with the frontend it guarded; see the last section.
- **The OAuth redirect URI** (`df68e290`): it was interpolated raw into
  `innerHTML` from the project's saved OAuth config, so a cloned repository could
  carry `"><img src=x onerror=...>` into an admin window with the app's
  privileges. The audit now covers the `html:` sink as well as `innerHTML`.
- **The instance generator's error banner** (`e22ba6ca`) and the OAuth helper
  page's `error` parameter and token-exchange failure (`db772202`) were
  interpolated as markup.
- **Role changes refuse every character the instance refuses** (`e9e3a8b6`): on
  Windows `npx` is a `.cmd` shim, so the wrangler call goes through `cmd /C`,
  where `& | < > ^ %` and `"` are metacharacters even inside quotes. A username
  like `bob&calc` passed validation and reached the command line. It now uses the
  same rule the Worker enforces at registration, and the SQL quote is doubled.
- **The email relay refused to relay** (`9a2a0f9b`): with `EMAIL_TOKEN` unset the
  check compared the caller's header to the literal `"Bearer undefined"`, an open
  relay. An empty secret now answers 500 before any comparison, on both `/send`
  and `/batch`.
- **Uploads are audited** (`6be5c42b`): the single `PUT` and multipart paths did
  not record who changed what, and a single PUT can overwrite a published asset.

## Rate limits

`f1dd4d63`: the plan multiplier widened every bucket on a paid instance,
including login, register, reset, Google start and consume, refresh, guest mint,
media mint and the per-user exam ceiling. Those are not capacity numbers: they
exist to resist guessing, gate bot-checked mints, and keep one student's exam
traffic bounded. They now stay fixed on any plan (`PLAN_FIXED_BUCKETS`), and a
test fails if a bucket starting with `auth:` is ever left out of that list.

## What survived the desktop app's removal

Several fixes above landed in `tauri-admin/`, and that app was then deleted
(`7496925e`). It is worth being precise about what is still in the tree:

- **Survives**: the sealed secret store (`crates/osler-core/src/secret_store.rs`,
  with `deploy.rs` as its index) and the username and role rule
  (`crates/osler-core/src/roles.rs`), because both moved into the shared crate
  before the app went.
- **Went with the app**: the three escaping fixes in its HTML frontend
  (`0b099d28`, `df68e290`, `e22ba6ca`), the diagnostics redaction by value
  (`a5ca703e`; no `redact` remains anywhere in the tree), and
  `scripts/audit-admin-innerhtml.mjs`, which existed to keep that frontend honest
  and was deleted with it. The web admin panel never built DOM the way the Tauri
  frontend did, so it never had that shape to fix.

## What an operator gets from this

- `GET /v1/admin/health` (`1b50243c`): each dependency probes itself, so a check
  that fails does not hide which one is down. Build id when the platform supplies
  one, D1 reachability with user and invite counts, and whether the content
  bucket answers a one-object list. Read-only, and refused to a `content_admin`.
- An admin page for it (`ccd140da`) showing the same rows, plus the gap between
  the server clock and the device.
- The pipeline and access panels now log a failed action's reason as well as
  toasting it, so it survives the toast and reaches the `js_error` series.
