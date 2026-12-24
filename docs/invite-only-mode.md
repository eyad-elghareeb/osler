# Invite-only mode

Registration is open by default. Anyone who finds an instance can create an
account, and the Google path creates one too. Invite-only mode makes the door
open only for people who were given a key.

It is off unless the instance config says so, and it only ever gates *new*
accounts. Turning it on never touches the people already inside.

## Turning it on

In the instance config (`_osler.config.json`, the `worker` section):

```json
{
  "worker": {
    "access": { "mode": "invite" }
  }
}
```

Only the literal `"invite"` turns the gate on. A missing value, a misspelling
or a boolean someone typed by hand leaves the instance open, because that is
what it does today and a typo must not silently lock a running instance.

Three keys live inside `worker.access`:

| key | default | what it does |
| --- | --- | --- |
| `allowGuests` | `false` in invite mode, `true` in open mode | Guest credentials read content without an account, so they are refused in invite mode. Set `true` only if anonymous reading is intended. |
| `requestsOpen` | `true` in invite mode, `false` in open mode | Whether `POST /v1/access/request` accepts submissions, which is what the sign-in screen's "request access" form posts to. `false` means the instance does not advertise itself at all. |
| `requireEmail` | `false` | Refuses account creation with no email address. Independent of the mode: it works on an open instance too. See [Requiring an email](#requiring-an-email). |

The mode is read from the same cached config read the plan flag uses, so a
change reaches every isolate within a minute — no redeploy.

## Before you turn it on: the dry run

```
GET /v1/admin/access/preview
```

It changes nothing and answers what the mode would mean right now:

```json
{
  "mode": "invite",
  "warnings": ["No invite is usable right now: nobody new can register until one is minted."],
  "summary": "Invite-only. 0 usable invites, 2 pending requests. 41 existing accounts are unaffected: the gate applies to new registrations only."
}
```

That warning is the lockout the roadmap worried about, stated before it can
happen. Mint at least one invite first.

## Minting, listing, revoking

All admin-only, under the existing `/v1/admin` namespace.

| call | what it does |
| --- | --- |
| `POST /v1/admin/invites` | `{ cohortId?, semesterId?, note?, maxUses?, expiresInDays? }` → the code, **once** |
| `GET /v1/admin/invites` | the list, with the last four characters of each code and its use count |
| `POST /v1/admin/invites/revoke` | `{ id }` |

The code is stored as a SHA-256 of its normalized form and never in the clear.
An admin who loses the code mints a new one; the database cannot hand it back.
Codes are 16 characters from Crockford's base32 (no `I`, `L`, `O` or `U`),
grouped `XXXX-XXXX-XXXX-XXXX`, and retyping one in lower case, without the
dashes, or with `i`/`l`/`o` for `1`/`1`/`0` still works.

An invite carries a cohort and optionally a semester inside it, and the new
account is created in both — which is what `users.cohort_id` scopes exams by,
so an invited student lands in the right exam group and semester without an
admin setting either afterwards. A supplied code is enforced in open mode
too: it is validated, spent, and enrols into its batch/semester, and an
unusable code refuses rather than creating a default-batch account.

## The gates

| door | invite mode |
| --- | --- |
| `POST /v1/auth/register` | the code is required, checked after Turnstile and before any write |
| Google sign-in | the code rides the OAuth state; creation needs it, an existing account does not |
| `POST /v1/guest/token`, `/v1/guest/verify` | refused, unless `allowGuests` |
| an existing session | unaffected |

The refusal is always the same sentence and never says whether a code exists,
so the endpoint is not an oracle for guessing them.

Two details that matter in practice:

- A use is claimed **before** the account row is written, so two people racing
  for the last use of one code cannot both win. If the account then fails to
  write (a duplicate username, say), the use is given back.
- A guest device that already holds a credential keeps renewing it, rather than
  breaking mid-session on the day the mode is turned on — but a renewal chain is
  bounded: it stops 180 days after the FIRST credential in it, and an operator
  can shorten that with `worker.access.guestRenewalDays` (see below).

## How long a guest device lasts after the door closes

Closing the anonymous tier has to leave the devices already inside alone: a
student mid-term should not lose the library because the operator turned the
mode on. So a guest credential still renews on a closed instance — but a chain
of renewals is not infinite. Every credential carries the timestamp of the FIRST
credential in its chain, and a renewal past `worker.access.guestRenewalDays`
(default **180**) is refused with `403 {"code":"guest_chain_expired"}`.

Why a horizon rather than "renew until it lapses": a credential anyone can
renew is not a device, it is a key. One pasted URL would otherwise read the
library for ever, and the only way to take it back would be the kill switch.

Two levers, in order of how fast they act:

- **`POST /v1/admin/guest/revoke`** bumps `worker.guestEpoch` and every guest
  credential and media token dies at the next config refresh (a minute per
  isolate at most). Sessions are untouched. This is the emergency stop.
- **`worker.access.guestRenewalDays`** sets the horizon for new chains. Shorten
  it before an intake ends if the cohort should not keep guest access next term.

The horizon applies only to an instance whose anonymous tier is closed
(`mode: "invite"` with `allowGuests` off). An open instance renews exactly as it
always did.

## Requiring an email

Registration has always been username-only: `email` is an optional field, and an
account made without one can never receive a reset link or prove it owns an
address. An instance can require one:

```json
{
  "worker": {
    "access": { "requireEmail": true }
  }
}
```

Only the literal `true` turns it on, for the same reason as `mode`: a typo or a
string someone typed by hand must not change who can join. It is off by
default, so nothing changes on a running instance until an operator sets it.

What it refuses:

| door | with `requireEmail` on |
| --- | --- |
| `POST /v1/auth/register` with no address | `400 {"error":"An email address is required to create an account on this instance","code":"email_required"}`, before Turnstile and before any invite use is claimed |
| Google sign-in | unaffected: an ID token always carries a verified address, and a token that somehow has none is refused rather than crashing the callback |
| signing in, or any existing account | unaffected — the same one-way rule invite mode follows |
| `POST /v1/guest/token`, `/v1/guest/verify` | refused; a device already holding a credential keeps renewing it until its chain reaches the horizon (see below) |

Two paths cannot supply an address, and it is worth being plain about both:

- **Guests.** A guest credential is an identity with no address and no account
  by construction, so an instance that insists on an address for accounts
  cannot also hand out an address-less way in. Turning `requireEmail` on closes
  the anonymous tier wherever it is on, and the dry run says so before you do
  it: `GET /v1/admin/access/preview` reports the `guests_closed_email_required`
  warning, and a refused guest is told to sign in rather than told the instance
  is invite-only, which it may not be. If you want anonymous reading and
  mandatory addresses at the same time, that combination does not exist here;
  `allowGuests` cannot override `requireEmail`.
- **Invites.** A code is keyed on itself and carries no address (`invites` has
  no email column), so requiring an email cannot mean the invite carries one.
  It means the account created from the code must have one. Binding an invite
  to one person's address, so only that address can redeem it, is not built.

Requiring an address is not the same as proving one. The address is stored and
lowercased, and it is only verified when a mail relay is configured and
verification is required; on an instance with no relay, `requireEmail` collects
an address without proving it belongs to the person who typed it. If the point
is accountability rather than reachability, that distinction matters.

## The request queue

Someone who arrives without a code can ask:

```
POST /v1/access/request   { name, email, note?, turnstileToken? }
```

It writes a row and returns `202` whether or not that address is already known.
An admin works the queue:

| call | what it does |
| --- | --- |
| `GET /v1/admin/access/requests` | pending requests (`?status=all` for the history) |
| `POST /v1/admin/access/requests/decide` | `{ id, decision: "approve" \| "deny" }` |

Approving mints a single-use invite in the default cohort and returns the code
once, so the admin can paste it into the reply they are already writing.
Nothing is emailed: a private instance may have no mail relay, and a silent send
would be a worse surprise than a code an admin can see.

## Migrations

`0028_invites.sql` (invites, invite uses, access requests) and
`0029_oauth_state_invite.sql` (the invite id parked on the OAuth state row).
The deploy workflow refuses to deploy with migrations pending, so apply them
first: `npm run db:migrate --prefix cloudflare/worker`.

The OAuth column is written in a separate best-effort statement, so an instance
that has not migrated still signs people in — and then refuses to create an
account rather than creating one without a key.

## The screens

Admin → Access (`/admin/access`) is where an invite-only instance is run: the
mode and its dry run, minting, the invite list with revoke, and the request
queue with approve/deny. A minted code appears in a card with a copy button and
stays until it is dismissed, because nothing can read it back afterwards. If the
clipboard API is unavailable (a plain-http origin) the copy button selects the
text instead.

The sign-in screen shows the invite field only when the instance needs one: a
register attempt without a code comes back `403` with `code: "invite_required"`,
and the form switches to asking for it, with the refusal explained and a
"request access" form underneath. An open instance never shows a field nobody
has to fill. Google sign-in carries the code from the same field.

## Not built yet

- Emailing an invite. Deliberate for now: a private instance may have no mail
  relay, and a silent send would be a worse surprise than a code an admin can
  see and paste into the reply they are already writing.
