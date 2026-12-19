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
