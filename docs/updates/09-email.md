# Email

Commits: `9a2a0f9b` (the relay hole), `feaaa844` (provider choice), `d22eeb92`
(the relay's deployment), `77bfb914`, `test:email-provider`

## The open relay

`9a2a0f9b`. The relay worker built its expected header as
`"Bearer " + EMAIL_TOKEN`, so an instance with no secret compared the caller's
header to the literal `"Bearer undefined"`. That is an open relay for anyone who
guessed it. An empty secret now answers 500 before any comparison, on both `/send`
and `/batch`.

## Choosing the provider

`feaaa844`. Which provider sent was decided only by which secrets happened to
exist, so moving between them meant editing `wrangler.toml` and redeploying, the
opposite of every other option in the Worker.

`worker.email.provider` now takes `cloudflare`, `binding`, `relay` or `resend`,
read through the same cached config as the plan flag, the cohort map, the origin
set and the invite mode, so it takes effect within a minute with no deploy.

- **Unset**, or a value that is not one of those four, leaves the precedence this
  module has always used: the first fully configured provider wins. An instance
  that never sets the key takes exactly the path it took before the key existed. A
  typo is "unset", the rule invite mode and the cohort map already follow.
- **A selection is honoured, and only that provider is used.** Selecting Cloudflare
  with only Resend configured fails with `503 email_provider_unconfigured` rather
  than quietly sending through another provider, because a fallback would put mail
  out from a different `From:` address than the operator chose.
- The confirmation template is rendered once and handed to whichever provider
  carries it, so "reuse the template" was already true before the choice existed.
- Cloudflare's `send_email` binding is `EMAIL_SEND` with `EMAIL_FROM`; the binding
  block is in `wrangler.toml`, commented out, because a binding that names a
  service the account does not have fails the deploy.

## Deployment

`d22eeb92` made the Instance Generator deploy and bind the relay worker the way it
does the AI worker: a unique worker name per instance (`<instance>-relay`), the
binding written by the same shared writer, and the relay's source shipped to
existing instances by `core_sync` while the per-instance `wrangler.toml` stays out
of updates.

## What is not proven

No mail has been sent through a real domain from this code. The provider selection,
the precedence and the refusal paths are tested (`test:email-provider`); the
Cloudflare `send_email` binding has never carried a real message, and Resend has not
been exercised in this range.

## Provider optimisation pass

Timeouts, retry, fallback and honest readiness, across all four providers:

- **Every provider fetch has a timeout** (10s single, 30s Resend batch, 120s
  relay batch — 50 sequential SMTP transactions), and every SMTP reply read
  in the relay is bounded at 20s. A hung provider no longer hangs the auth
  request that triggered the mail.
- **One idempotent retry** on transient failures: Resend via its
  `Idempotency-Key`, the relay via a 10-minute in-isolate dedupe cache keyed
  by the caller's `Idempotency-Key` (per message in `/batch`, so queue
  retries dedupe too). Relay 429 is not retried — it is the relay's own
  limiter. The native Cloudflare binding is not retried (no idempotency).
- **Fallback in auto mode only.** With no `worker.email.provider` selection,
  every fully configured provider is a candidate in precedence order; a
  transient failure tries the next, and batch sends retry only the failed
  messages through it. An explicit selection is still honoured alone, and a
  definitive rejection (400/422) never falls through.
- **Readiness means sendable.** The service binding now requires
  `EMAIL_WORKER_TOKEN` (the relay always checked it, so a tokenless binding
  counted as ready and failed every send, shadowing working providers).
  `EMAIL_FROM` must parse (display-name form accepted, bare address used for
  the native binding), the relay URL must be a clean https origin (loopback
  http allowed for local dev; no userinfo/query/fragment, redirects never
  followed with the bearer token), and whitespace-only secrets are unset.
  Nothing configured reports mode `none`, not `resend`.
- **Selection is honoured everywhere**: exam-release mail and the queue
  consumer resolve `worker.email.provider` (the consumer refreshes the
  cached config first), admin/index readiness is selection-aware, and the
  config PUT rejects an unknown provider value instead of silently reading
  a typo as "unset".
- **Queue**: enqueueing chunks at the 100-message `sendBatch` limit and
  reports a partial count (only the remainder goes inline, nobody is mailed
  twice); the consumer retries exactly the failed jobs and acks the rest,
  instead of acking everything. A batch with no usable provider logs every
  message as failed instead of dropping it silently. Identical copies in
  one batch are sent once.
- **Per-account resend cooldown** (60s) on password-reset and verification
  mail, enforced in the token INSERT like login codes: a mail-bomb no longer
  invalidates the link already in the inbox or spends provider quota. The
  previous reset link is revoked only after the new one is delivered.
- **Relay hardening**: `/health` no longer returns the Gmail address and
  reports `ok:false`/503 until actually configured; `EMAIL_TOKEN` under 16
  characters refuses to send; batch fan-out has a 250/hour ceiling and a 450/day ceiling across both routes (superseding the original 600/hour — see below);
  per-recipient limits key on the lowercased address; provider error bodies
  (secret-scrubbed, truncated) land in `email_log` instead of a bare status.

## Deliverability pass (PR #1067)

Gmail-relay mail was being flagged as spam despite passing gmail.com
SPF/DKIM/DMARC — authentication was never the failure, and no operator DNS
record can brand-align a `@gmail.com` sender. The signals were
self-inflicted and are fixed in code: bodies encode 7bit /
quoted-printable / base64 as an ordinary client chooses (was all-base64),
text-only mail is single-part, no self-minted `Message-ID: <uuid@gmail.com>`,
no duplicate `Reply-To`, no fake `List-Unsubscribe` on transactional mail,
display names quoted/RFC 2047 encoded, long Arabic subjects chunked into
legal encoded-words, EHLO presents `EHLO_HOSTNAME` (a domain the operator
controls, never gmail.com) or the RFC 5321 address literal, hidden
preheaders removed, HTML and text parts rendered from the same strings,
and sending paced/capped inside Gmail's ~500/day budget (20/min single,
250/hour batch ~1s apart, 450/day). Still manual/operator-side: deploying
the relay + main Worker, setting `FROM_NAME` / `EHLO_HOSTNAME` if wanted,
warming a cold Gmail account up before cohort-wide releases, keeping
`APP_ORIGIN` on the students' real domain, and — for brand-aligned
SPF/DKIM/DMARC — moving to a custom domain (Resend / Cloudflare Email
Sending / Workspace) and publishing that provider's records. Operator
steps: `cloudflare/email-worker/README.md` (Deliverability) and
`docs/environment.md` §2.2.2a.
