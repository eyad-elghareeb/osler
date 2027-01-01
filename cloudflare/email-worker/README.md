# Osler Gmail Email Worker

A standalone Cloudflare Worker that sends Osler's transactional email (password resets, address verification) from a Gmail account. Two connection methods:

1. **Gmail API over OAuth (preferred)** — scope `gmail.send` only. Google submits the message itself; there is no SMTP session, no EHLO identity to invent, no `BODY=` declaration to mismatch, and no App Password. This is the connection shape Gmail's abuse systems expect from an application.
2. **SMTP + App Password (fallback)** — the worker impersonates a mail client to `smtp.gmail.com:587`. Kept for operators who cannot create a Google Cloud OAuth client. EHLO presents `EHLO_HOSTNAME` if set, else this relay's real deployed hostname (never a loopback literal), and `MAIL FROM` declares `BODY=7BIT`/`8BITMIME` + `SIZE` from the actual message bytes.

If the three OAuth secrets are set, the API path is used. A *partial* OAuth set fails loudly (health `mode:"partial"`, sends 500) instead of silently falling back to SMTP.

No custom domain needed at all. The Gmail SMTP approach works with just a Gmail account — no DNS records, no domain registration, nothing.

| What you need | What you DON'T need |
|---|---|
| A Gmail account | A custom domain |
| 2FA turned on in Google | SPF/DKIM/DMARC records |
| A Gmail App Password | Any DNS configuration |
| A Cloudflare Worker | To pay for an email service |

The trade-off: emails will be sent from `yourname@gmail.com`. Recipients will see it came from Gmail. You cannot make it look like it came from `@yourbrand.com` without owning that domain — that is what the Resend path is for.

> **Desktop app:** the native Instance Manager
> (`native-instance-manager/`; it replaced the old Tauri admin app in 0.6.0)
> does not deploy this relay. Its **Cloud services → Email** section only
> runs a local check — it validates the public app origin and that both
> Worker config files (`cloudflare/email-worker/wrangler.toml` and
> `cloudflare/worker/wrangler.toml`) are present, and changes nothing
> ("Local check only", in the app's own words). Publishing or removing the
> relay is manual: follow the steps below.

---

## 1a. Preferred: Gmail API over OAuth (`gmail.send`)

1. In [Google Cloud Console](https://console.cloud.google.com/), create/select a project and **enable the Gmail API**.
2. **OAuth consent screen**: External, app name e.g. `Osler Email`, add the sending Gmail account as a **test user** (or publish the app; `gmail.send` is a sensitive scope, so a published app may need Google verification — test-user mode works immediately for your own account, but refresh tokens for test users expire after 7 days unless the app is published/verified, so plan for that).
3. **Credentials → Create OAuth client ID → Web application**. Add redirect URI `https://developers.google.com/oauthplayground` if you will mint the refresh token with OAuth Playground.
4. Mint a refresh token with scope exactly `https://www.googleapis.com/auth/gmail.send` and offline access. With OAuth Playground: gear icon → use your own OAuth credentials → authorize the Gmail API v1 `gmail.send` scope as the sending account → exchange for tokens → copy the **refresh token**. (Any equivalent flow with `access_type=offline&prompt=consent` works.)
5. Store the secrets (step 2 below): `GMAIL_USER`, `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`, `GMAIL_OAUTH_REFRESH_TOKEN`, `EMAIL_TOKEN`. No App Password is needed.

The scope is send-only: this relay cannot read, search, or modify the mailbox. Revoke any time at <https://myaccount.google.com/permissions>.

## 1b. Fallback: create the Gmail App Password

1. Enable **2-Step Verification** on the Google account: <https://myaccount.google.com/security>
2. Create an **App password**: <https://myaccount.google.com/apppasswords> → name it `osler` → copy the 16-character password.

Keep both values:

| Value | Example |
|---|---|
| Gmail address | `you@gmail.com` |
| App password | `abcd efgh ijkl mnop` (spaces are fine to keep) |

---

## 2. Deploy this worker

```bash
cd cloudflare/email-worker
npm install

npx wrangler secret put GMAIL_USER            # you@gmail.com
# Preferred (OAuth / Gmail API):
npx wrangler secret put GMAIL_OAUTH_CLIENT_ID
npx wrangler secret put GMAIL_OAUTH_CLIENT_SECRET
npx wrangler secret put GMAIL_OAUTH_REFRESH_TOKEN
# …or fallback (SMTP): npx wrangler secret put GMAIL_APP_PASSWORD
npx wrangler secret put EMAIL_TOKEN           # generate: openssl rand -base64 32
npx wrangler deploy
```

`EMAIL_TOKEN` is a **shared secret you invent** — the main Osler Worker must present it as a Bearer token, otherwise anyone who finds this worker's URL could relay mail through your Gmail account. Do not skip it.

**Verify:**

```bash
curl https://osler-email.<account>.workers.dev/health
# → {"ok":true,"mode":"oauth"}   (mode "smtp" for the App Password path;
#    503 {"ok":false,"mode":…} until GMAIL_USER, one full connection method,
#    and a 16+ char EMAIL_TOKEN are set)
```

---

## 3. Wire the main Osler Worker to it

**Preferred — service binding (same account).** When both workers deploy on the
same Cloudflare account, bind them privately instead of exposing this worker
over HTTPS: add to the main worker's `wrangler.toml`

```toml
[[services]]
binding = "EMAIL"
service = "osler-email"
```

plus the shared-token secret (`npx wrangler secret put EMAIL_WORKER_TOKEN`,
same value as `EMAIL_TOKEN` below), and redeploy. Requests then ride
Cloudflare's private network — the relay needs no public URL, and a Worker on
another account cannot even address it. This is the strongest isolation
available: bearer token (authenticates the caller) + binding (only your
account *can* call) + the in-isolate rate limits below (bound the blast
radius if the token ever leaks).

**Alternative — worker URL (cross-account).** On the **main** `osler-cloud`
Worker, set the two matching values (the URL of this worker and the same
`EMAIL_TOKEN`):

```bash
cd cloudflare/worker
npx wrangler secret put EMAIL_WORKER_URL     # https://osler-email.<account>.workers.dev
npx wrangler secret put EMAIL_WORKER_TOKEN   # same value as EMAIL_TOKEN above
npx wrangler deploy
```

Precedence in the main Worker: native Cloudflare Email Sending (`EMAIL_SEND` + `EMAIL_FROM`) → `EMAIL` service binding + `EMAIL_WORKER_TOKEN` → `EMAIL_WORKER_URL` + `EMAIL_WORKER_TOKEN` (Gmail relay over HTTPS) → `RESEND_API_KEY` + `EMAIL_FROM` (Resend) → email disabled. The binding needs the shared token too — this relay checks it on every path, so a binding without one is not a configured provider. With no provider explicitly selected in the instance config (`worker.email.provider`), configuring two providers is real redundancy: a transient failure (timeout, 429, 5xx, rejected credential) falls through to the next one. An explicit selection is honoured alone. Osler's own `EMAIL_FROM` is not used on the Gmail path — mail is sent from the Gmail address (optionally with a display name via this worker's `FROM_NAME` secret).

**Abuse guards.** The relay enforces in-isolate rate limits — 20 sends/minute
globally for single sends, 3 sends/10-minutes per recipient (case-insensitive),
a 250/hour ceiling on batch fan-out, and a 450/day ceiling across both routes —
so neither a leaked token nor a legitimate release can burn through Gmail's
~500/day free budget (exceeding it locks sending for up to 24h, password
resets included) or fire it off as one identical burst. Batch messages are
also paced about a second apart instead of back-to-back. A cohort that
legitimately needs more than ~450 messages/day has outgrown a free Gmail
account: use Google Workspace or a custom-domain provider. `EMAIL_TOKEN` must be at least
16 characters; the relay refuses to send with a shorter one. Sends carry an
idempotency key from the main Worker: a retry of a message that already
delivered is answered from a 10-minute in-isolate cache instead of mailing
twice. Every send attempt is also
recorded by the main Worker in its `email_log` D1 table (recipient, subject,
provider, outcome — never bodies or links) and visible in the admin panel at
**Admin → Email**, alongside provider status, relay health, delivery stats,
and a "Send test email" action.

Optional — give the mail a friendly sender name:

```bash
npx wrangler secret put FROM_NAME            # e.g. "Osler — Your School"
```

### Deliverability: what this relay can and cannot fix

Mail submitted through `smtp.gmail.com` is authenticated **as gmail.com**:
Google DKIM-signs it with `d=gmail.com`, and the envelope aligns with
gmail.com's SPF and DMARC. That is real, passing authentication — for the
Gmail identity. No DNS record you add can make a `@gmail.com` sender align
with your own brand domain, because you do not control gmail.com's DNS.
Brand-aligned SPF/DKIM/DMARC (mail that authenticates as
`@yourschool.example`) requires sending from a domain you control: a
custom-domain provider (Resend, Cloudflare Email Sending) or Google
Workspace on that domain. That is the real fix if Gmail-folder placement
stays poor; everything below only removes self-inflicted spam signals.

What the relay does so its mail looks like ordinary transactional mail
instead of forged bulk mail (`src/mail.ts`, unit-tested in
`src/mail.test.ts`): bodies go out 7bit for clean ASCII,
quoted-printable for mostly-ASCII UTF-8, and base64 only for densely
non-ASCII content; text-only mail is a single part, not a one-part
multipart; display names are quoted/encoded properly; long Arabic
subjects fold across legal RFC 2047 encoded-words; no `Message-ID` is
minted in gmail.com's name (Gmail's submission server assigns its own);
no `Reply-To` duplicating `From`; and no `List-Unsubscribe` — this is
transactional mail (password resets, verification, grade releases), not
a mailing list, and faking a bulk header on a password reset is itself a
spam signal. `Auto-Submitted: auto-generated` is kept: it is the honest
signal for machine-generated mail. EHLO presents the RFC 5321 address
literal by default; if you control a domain you may present a real
hostname from it (never gmail.com):

```bash
npx wrangler secret put EHLO_HOSTNAME        # e.g. "mail.yourschool.example"
```

**Volume and warmup (operator side, no code can do this).** A Gmail account
that has never sent this mail is a cold sender: start with real
password-reset/verification traffic only, keep daily volume well under the
relay caps above for the first days, and do not open with a whole-cohort
exam-results release. Ask the first recipients to mark the mail "Not spam"
and add the sending Gmail address to their contacts — that trains their
own filters, which is the only reputation a `@gmail.com` sender has. Keep
`APP_ORIGIN` on the main Worker pointing at the address students actually
use; links on an unrelated `*.workers.dev` hostname inside mail from a
Gmail address are a remaining mismatch only a custom app domain removes.
If placement stays poor after that, the fix is the custom-domain path
above (Resend, Cloudflare Email Sending, or Workspace), where you publish
the provider's SPF and DKIM records and a DMARC record for your own
domain — see `docs/environment.md` §2.2.2a. There is no equivalent DNS
step for the Gmail relay itself, and no `List-Unsubscribe` to add:
Osler's mail is transactional, so an unsubscribe header would be a fake
bulk signal (and a reset link must never be unsubscribable).

---

## 4. Test it end to end

```bash
curl -X POST https://osler-email.<account>.workers.dev/send \
  -H "Authorization: Bearer <EMAIL_TOKEN>" \
  -H "content-type: application/json" \
  -d '{"to":"you@gmail.com","subject":"Osler test","text":"It works."}'
# → {"sent":true}
```

Then in the app: request a password reset for an existing account — the branded Osler email should arrive from your Gmail address.

---

## Endpoint reference

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | Liveness + configured check (`{"ok":true,"mode":"oauth"|"smtp"}`, or 503 until Gmail credentials and a 16+ char token are set). Never returns the sender address. |
| `POST /send` | `Bearer EMAIL_TOKEN` | `{ to, subject, text, html? }` → `{ sent: true }` |
| `POST /batch` | `Bearer EMAIL_TOKEN` | `{ messages: [{to, subject, text, html?}] }` (max 50) → `{ sent, total, results: [{to, sent, error?}] }` — up to 50 messages over ONE SMTP session (one socket, one AUTH). Built for the main worker's exam-release fan-out: one batch call = one subrequest instead of 50. A message that fails mid-session is RSET; if the session is wedged it is transparently replaced before the next message. Messages are paced ~1s apart; per-recipient, hourly-batch and daily rate limits still apply, the per-minute global cap does not (a release is a legitimate fan-out, spread out rather than burst). |

Implementation notes (`src/index.ts`, message shape in `src/mail.ts`): SMTP over `cloudflare:sockets` with STARTTLS to `smtp.gmail.com:587`; replies are read until a complete terminator line (handles multiline `250-…` EHLO responses and packet fragmentation); the reader/writer pair is re-bound to the socket returned by `startTls()`; bodies are encoded 7bit / quoted-printable / base64 as an ordinary mail client would choose, so Arabic subjects and bodies survive every relay, and SMTP dot-stuffing handles body lines starting with a bare `.`; `AUTH PLAIN` uses `\x00user\x00app-password`; every reply code is asserted and failures close the socket and surface as a `502`.

Gmail's own sending limits apply (≈ 500 recipients/day on a free account) — this worker only sends Osler's low-volume transactional mail.
