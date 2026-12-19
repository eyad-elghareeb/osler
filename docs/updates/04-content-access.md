# Content access: students-only, guest credentials, media tokens

`50bd56d0` (worker), `29b4eba3` (client), then `2f497f1f`, `71048b98`,
`2cfc3725`, `49c74d7e`, `ae785d44`, `ef841ea2`, `89616fa5`, `3212079b`,
`63c34b20`, `d56d5773`, `de0c3b24`, `f664bdf9`, `3832c40b`, `08b7a65b`,
`b16a87ce`

## What it does now that it did not

Course content is for students. Both kinds of student keep working: a signed-in
session, or a guest credential the Worker issues. No account, no D1 row, no
per-guest state.

Three credentials, three lifetimes, three places they may appear:

| Credential | Lifetime | Where | Proves |
| --- | --- | --- | --- |
| Session bearer | existing | `Authorization` header | a real account |
| Guest credential | 7 days, renewable | `x-osler-guest` header or `?g=` | a device that passed the gate |
| Media token | 15 minutes | `?m=` only | a valid session or guest credential, recently |

The content gate accepts any of the three, checks it before any cache lookup, and
compares the credential's cohort with the request's (see
[`07-cohorts-and-tenancy.md`](./07-cohorts-and-tenancy.md)).

## Why it exists

Before this, `/v1/content/*` answered anyone. The manifest listed every pack, the
files were readable, and the only thing standing between an unauthenticated
visitor and a school's paid content was that the URLs were not written down
anywhere public. Guest mode needed to keep working (students without accounts),
and it needed to stop being indistinguishable from "no gate at all".

The second reason is the URL. A media element cannot set a header, so the only
way to authenticate an `<img>`, a `<video>` or a pdf.js request is the URL, and a
URL leaks: Workers Logs records the request line, Referer hands it to outbound
links, it lands in browser history. A week-long bearer in a URL is a week of
exposure per leak. The 15-minute media token exists to shrink that window without
breaking media.

## How the pieces fit

- **Mint.** `POST /v1/guest/token` mints a guest credential (Turnstile when
  enabled). A valid session mints without Turnstile, because a session is proof
  enough. `POST /v1/media/token` mints a media token from either.
- **Renew.** A guest credential renews by presenting the previous one, before it
  expires. The renewal is on the cohort it was minted for and nowhere else
  (`12f6203e`).
- **Cache.** The Cache API key stays credential-free, because the bytes are
  identical for every student. The responses are `private` with
  `Vary: x-osler-guest`, so no edge or proxy answers them without the Worker. The
  service worker strips `g` and `m` from every content cache key, so a rotation
  does not re-download packs or lose the offline copy.
- **Client behaviour.** `media-token.ts` mints and refreshes silently at 12 of the
  15 minutes while the tab is visible, stops the timer when it is hidden, and
  refreshes on `visibilitychange`. Forced mints share one in-flight request with a
  5s cooldown, so a 200-image page costs one mint. A 401 on a fetch, or an error
  event on an `img`/`video`/`audio`, mints once and retries that request once, per
  token generation rather than per element, so a long lecture can still seek.
- **Kill switch.** `POST /v1/admin/guest/revoke` bumps the guest epoch. Every
  credential and media token minted under an older epoch is rejected; sessions are
  untouched.

## What it replaced

- An ungated content API and manifests.
- A client that carried no credential at all on library PDFs, EPUBs and PDF-shelf
  files. `f664bdf9` is the interesting one: `libraryBaseUrl()` deliberately
  carries no credential because it is a directory prefix, and everything that
  ended up in a `<PdfViewer url>`, the EPUB reader or an `<a href>` went through
  that concatenation. On any cloud instance, every library PDF and EPUB was a
  401. Both paths now add the credential after the path is built, through one
  helper.
- A guest identity that was whatever the client said it was. The qbank contributor
  id is the credential's, and the id stays stable across renewals (`ae785d44`).

## Where it is still thin

- A URL built before the first mint on a cold boot still carries `?g=`. Fixing it
  needs a mint before first paint, which the static export cannot do.
- The service worker strips the tokens, but a URL that leaves the app (a copied
  link, a shared image address) carries whatever was in it at the time. With the
  media token that is 15 minutes; with the guest credential it is a week, and the
  fallback path still emits it when no token exists yet.

## Tests

`test:media-token` (Node, real module), `test:content-url`, and worker tests for
the gate's blast radius (`4357439a`) and the media token's own end (`8dda80aa`).
The worker tests cannot catch a preflight, which is how `ef841ea2` shipped broken;
that class is pinned by a header-list test instead.
