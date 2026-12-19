# Access and invites

Commits: `f24984bd` (worker), `b1d3c174` (Google), `5e2fcd78` (Access screen),
`67eaddb9` (sign-in surfaces), `57b50f3a` (verified), `4525ed8e` (requireEmail),
`6460d8c0` (docs), migrations `0028`, `0029`

## Invite-only mode

An instance can be closed to everyone who was not given a key. The mode is one
config value, `worker.access.mode`, and only the literal `"invite"` turns it on: a
missing value, a misspelling or a boolean someone typed by hand leaves the instance
open, because a typo must not silently lock a running instance.

- **Codes** are Crockford base32, so a code read off a screen still works. The
  database stores `code_hash` (SHA-256 of the normalised code) and `code_hint` (the
  last four characters), never the code.
- **Registration** in invite mode requires a code after Turnstile and before any
  write. The use is claimed first and released if the account insert fails, so a
  duplicate username never costs an invite a use. The invite's cohort becomes the
  new account's cohort.
- **Google** needs a key too (`b1d3c174`). `/v1/auth/google/start` validates the
  code before any round trip to Google and parks the invite id on the OAuth state
  row; the callback gates creation only, so an existing account signs in unchanged.
  A sign-in that would create one claims the parked invite before the insert and
  gives the use back if the account is not created. The refusal has two reasons
  (no code at all, versus a code that expired or was revoked while the person was
  at Google) and both come back as `cloudAuthError=invite`.
- **Guests** are refused in invite mode, because a guest reads content with no
  account and that is the door being closed. Renewals are exempt, so a device
  already inside keeps working until its credential lapses.
- **The request queue.** `POST /v1/access/request` takes a name, an email and a
  note, with its own rate-limit bucket and bounded input. `requestsOpen` decides
  whether the instance advertises itself at all.
- **The dry run** (`GET /v1/admin/access/preview`) says what the mode would mean
  here before it is switched on, including "no invite is usable, so nobody new can
  join".

## The Access screen

`5e2fcd78`, `67eaddb9`, `57b50f3a`

Admin only, under Workspace: mint, list and revoke codes, and the people asking for
one with approve and deny. Approving mints a single-use invite and returns the code
once. A minted code is shown once in a card with a copy button, because the server
keeps only the hash; the copy path falls back to selecting the text when there is
no clipboard API, which is exactly where a self-hosted instance starts.

The first render showed two things the commit did not fix and the next one did: the
dry-run summary arrived from the Worker as English prose painted inside the Arabic
UI, and dates used the browser locale instead of the app's. Both are fixed; the
panel's dates now go through `dateLocale(lang)`, per `docs/numerals.md`.

The sign-in screens: a 403 with `code invite_required` switches the register form
into invite mode, with the code field, the refusal explained and a request link. An
open instance never shows a field nobody has to fill. The code rides the Google
start URL as `?invite=`. All three screens were rendered and inspected in English
light, English dark and Arabic, after the render harness was fixed: an
auto-opening guide owned `/login` until dismissed, which is why the first attempt
produced no screenshots.

Still not built, deliberately: emailing an invite.

## Requiring an email address

`4525ed8e`

`worker.access.requireEmail`, literal `true` only, independent of the mode. It
exists because an account with no address can never receive a reset link or prove
it owns one.

What it reaches, and why:

- `POST /v1/auth/register` refuses with a code (`email_required`), placed before
  Turnstile and before an invite use is claimed, because a refusal must not spend a
  siteverify call or burn a single-use code.
- The anonymous guest tier closes. A guest credential is an identity with no
  address by construction, so an instance that insists on an address for accounts
  cannot hand out an address-less way in. `allowGuests` cannot override it, and the
  guest is told to sign in rather than told the instance is invite-only, which it
  may not be. Renewals are unaffected.
- The dry run reports `guests_closed_email_required` and the panel shows it as a
  warning with an "Email required" badge.

Note the limit: verification is not implied. On an instance with no relay,
`requireEmail` collects an address; it does not prove the address works.

## Tests

24 tests in the invite suite at the time it landed, `googleSignInGate` as a pure
function covering five cases without an OAuth round trip, `test:email-required`,
and the worker suite as a whole.
