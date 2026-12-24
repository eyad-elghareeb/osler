# Osler Gmail Email Worker

A standalone Cloudflare Worker that sends Osler's transactional email (password resets, address verification) through **Gmail's SMTP servers** using only a Gmail account and an App Password.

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

## 1. Create the Gmail App Password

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
npx wrangler secret put GMAIL_APP_PASSWORD    # the 16-char app password
npx wrangler secret put EMAIL_TOKEN           # generate: openssl rand -base64 32
npx wrangler deploy
```

`EMAIL_TOKEN` is a **shared secret you invent** — the main Osler Worker must present it as a Bearer token, otherwise anyone who finds this worker's URL could relay mail through your Gmail account. Do not skip it.

**Verify:**

```bash
curl https://osler-email.<account>.workers.dev/health
# → {"ok":true}   (503 {"ok":false} until GMAIL_USER, GMAIL_APP_PASSWORD and a 16+ char EMAIL_TOKEN are set)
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

**Abuse guards.** The relay enforces in-isolate rate limits — 30 sends/minute
globally for single sends, 3 sends/10-minutes per recipient (case-insensitive),
and a 600/hour ceiling on batch fan-out — so a leaked token cannot burn
through Gmail's ~500/day budget in one burst. `EMAIL_TOKEN` must be at least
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
| `GET /health` | none | Liveness + configured check (`{"ok":true}`, or 503 until Gmail credentials and a 16+ char token are set). Never returns the sender address. |
| `POST /send` | `Bearer EMAIL_TOKEN` | `{ to, subject, text, html? }` → `{ sent: true }` |
| `POST /batch` | `Bearer EMAIL_TOKEN` | `{ messages: [{to, subject, text, html?}] }` (max 50) → `{ sent, total, results: [{to, sent, error?}] }` — up to 50 messages over ONE SMTP session (one socket, one AUTH). Built for the main worker's exam-release fan-out: one batch call = one subrequest instead of 50. A message that fails mid-session is RSET; if the session is wedged it is transparently replaced before the next message. Per-recipient rate limits still apply; the per-minute global cap does not (a release is a legitimate burst — the per-recipient guard is what bounds a leaked token's blast radius). |

Implementation notes (`src/index.ts`): SMTP over `cloudflare:sockets` with STARTTLS to `smtp.gmail.com:587`; replies are read until a complete terminator line (handles multiline `250-…` EHLO responses and packet fragmentation); the reader/writer pair is re-bound to the socket returned by `startTls()`; message parts are base64-encoded per RFC 2045/2047 so Arabic subjects and bodies survive every relay (and base64 lines can never start with a bare `.`, which sidesteps SMTP dot-stuffing); `AUTH PLAIN` uses `\x00user\x00app-password`; every reply code is asserted and failures close the socket and surface as a `502`.

Gmail's own sending limits apply (≈ 500 recipients/day on a free account) — this worker only sends Osler's low-volume transactional mail.
