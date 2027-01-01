# Environment & configuration reference

This is the complete reference for every environment variable, secret, config file, and hardcoded constant in the Osler stack — frontend (Next.js), Cloudflare Worker backend, the desktop app, the `osler.config.json` runtime config, and the `wrangler.toml` Worker manifest.

If you're looking for a quick start, see [`hosting.md`](./hosting.md). For the security model around these values, see [`security.md`](./security.md). This document is the source of truth for "what does this knob do, what's the default, and where do I set it".

> **Related guides:** [`hosting.md`](./hosting.md) · [`cloudflare-backend.md`](./cloudflare-backend.md) · [`security.md`](./security.md) · [`troubleshooting.md`](./troubleshooting.md)

---

## Table of Contents

1. [Frontend (Next.js) environment variables](#1-frontend-nextjs-environment-variables)
2. [Cloudflare Worker environment variables & secrets](#2-cloudflare-worker-environment-variables--secrets)
3. [Desktop app credentials](#3-desktop-app-credentials)
4. [`osler.config.json` schema reference](#4-oslerconfigjson-schema-reference)
5. [`wrangler.toml` configuration reference](#5-wranglertoml-configuration-reference)
6. [Hardcoded constants in the Worker](#6-hardcoded-constants-in-the-worker)
7. [How to set secrets](#7-how-to-set-secrets)
8. [Configuration precedence](#8-configuration-precedence)
9. [Validation rules](#9-validation-rules)
10. [Quick-reference cheat sheet](#10-quick-reference-cheat-sheet)

---

## 1. Frontend (Next.js) environment variables

The frontend is a Next.js static export (`output: "export"`). Variables prefixed `NEXT_PUBLIC_` are inlined into the client bundle at build time, so they're readable by anyone with the deployed JavaScript — never put a secret in a `NEXT_PUBLIC_` variable.

The canonical template lives at `docs/examples/.env.example`. Copy it to `.env.local` in the repo root for local overrides.

### 1.1 `NEXT_PUBLIC_INVIDIOUS_HOST`

| | |
| --- | --- |
| **Required** | No |
| **Default** | `invidious.tiekoetter.com` |
| **Description** | Hostname of an Invidious instance used as an alternative YouTube frontend for the "pipe via alternative host" button in the video player. Used when YouTube is slow or blocked in a region. |
| **Example** | `NEXT_PUBLIC_INVIDIOUS_HOST=invidious.snopyta.org` |
| **Where to set** | Root `.env.local` (local dev), or the Pages/Vercel/Dashboard environment variable (production). Bundled at build time via the `NEXT_PUBLIC_` prefix. |

> Public Invidious instances rotate frequently and may go offline. The default `invidious.tiekoetter.com` was selected for stability, but operators in restricted regions should run their own Invidious instance and point this variable at it.

### 1.2 `NEXT_PUBLIC_CLOUD_API_URL`

| | |
| --- | --- |
| **Required** | Only if `cloud.enabled = true` in `osler.config.json` and `cloud.apiUrl` is not set there |
| **Default** | _(empty)_ |
| **Description** | Absolute base URL of the deployed Cloudflare Worker backend, e.g. `https://osler-cloud.example.workers.dev`. The frontend uses this to call `/v1/auth/*`, `/v1/sync/*`, and `/v1/admin/*`. |
| **Example** | `NEXT_PUBLIC_CLOUD_API_URL=https://osler-cloud.example.workers.dev` |
| **Where to set** | Root `.env.local` (local dev), or hosting-provider environment variable (production). |

> **Precedence:** If both `NEXT_PUBLIC_CLOUD_API_URL` and `cloud.apiUrl` (in `osler.config.json`) are set, the value in `osler.config.json` wins (see [§8](#8-configuration-precedence)). The recommended approach is to use `osler.config.json` only — it's editable post-build in the desktop app without a rebuild.

### 1.3 `OSLER_SESSION_SECRET`

> **Removed in v0.3.** Osler is a static export (`output: "export"`) — there is no server runtime, so there is no `osler-session` cookie, no middleware, and no server-side session secret. Route gating is client-side (`RouteGuard`), and the security boundary is the Worker (bearer token in `sessionStorage`, sent as `Authorization` on every request). This variable is no longer read by the app; any existing value can be ignored/removed.

### 1.4 Other build-time knobs (not in `.env.example`)

These are not exposed as `.env.example` entries but are honoured by Next.js when set:

| Variable | Purpose | Default |
| --- | --- | --- |
| `NODE_ENV` | Standard Node env. `production` enables optimisations; `development` enables React devtools. | `development` |
| `NEXT_TELEMETRY_DISABLED` | Set to `1` to disable Next.js telemetry. | _(unset — telemetry on)_ |

---

## 2. Cloudflare Worker environment variables & secrets

The Worker reads configuration from three places, in order of precedence:

1. **Secrets** — set via `wrangler secret put` or the Cloudflare dashboard. Encrypted at rest, never appear in `wrangler.toml`. Used for anything sensitive.
2. **`[vars]` block in `wrangler.toml`** — non-sensitive runtime config. Committed to git. Used for `ALLOWED_ORIGIN`, `WORKER_URL`, `TURNSTILE_ENABLED`, `APP_ORIGIN`, `EMAIL_FROM`.
3. **Bindings (`[[d1_databases]]`, `[[r2_buckets]]`)** — declarative in `wrangler.toml`. Used for D1 and R2 access.

The canonical templates are `cloudflare/worker/.env.example` (documentation reference) and `cloudflare/worker/.dev.vars.example` (template for local dev). For local `wrangler dev`, copy the latter to `.dev.vars`.

> **Naming caveat:** Wrangler normalises secret/variable names to uppercase on the Worker side (`env.JWT_SECRET`, `env.ALLOWED_ORIGIN`). Names are case-sensitive in your code — always reference them as uppercase.

### 2.1 Required variables

#### 2.1.1 `JWT_SECRET`

| | |
| --- | --- |
| **Required** | **Yes** |
| **Default** | _(none — Worker returns 500 on every auth request without it)_ |
| **Description** | HMAC-SHA-256 signing key for session tokens. Must be a long, random, unguessable string. Used to sign and verify all session tokens; rotating it invalidates every active session. |
| **Example** | `JWT_SECRET=v3RYs3cret-and-long-base64-string-48-bytes-or-more` |
| **Where to set** | **Secret** (never in `wrangler.toml`): `npx wrangler secret put JWT_SECRET` (production), or `.dev.vars` (local dev). |

**Generate a secure value:**

```bash
openssl rand -base64 48
```

**Rotation:** If you must rotate `JWT_SECRET`, all active sessions become unverifiable and users will be signed out on their next request. They can simply sign in again. There is no recovery mechanism for "validating old tokens against the previous secret" — by design, secrets are stateless.

#### 2.1.2 `ALLOWED_ORIGIN`

| | |
| --- | --- |
| **Required** | **Yes** |
| **Default** | `http://localhost:3000` (in `wrangler.toml` — must change for production) |
| **Description** | Origin of the Osler web app, for CORS. Must be the scheme + host + port the browser uses. This is the deployment's **primary** origin and is always in the allowed set. Further hostnames are not added here: they go in `worker.origins` in the instance config document, and the comparison is exact string equality on a normalized origin (see [`cohort-tenancy.md`](./cohort-tenancy.md#subdomains)). A public origin must be `https`; loopback is exempt. An empty `Origin` header (server-to-server, curl) is treated as the primary origin so the Worker can be tested locally. |
| **Example** | `ALLOWED_ORIGIN = "https://your-app.pages.dev"` |
| **Where to set** | `[vars]` block in `wrangler.toml`. Requires redeploy. |

Common pitfalls:
- A default port is normalized away: `https://app.example.com:443` becomes `https://app.example.com`, so either spelling works. A non-default port is part of the origin and must match what the browser sends (`https://app.example.com:8443` is its own origin).
- A trailing slash is tolerated (`https://app.example.com/` normalizes to `https://app.example.com`), but a path or a query is not: `https://app.example.com/app` is dropped from the set rather than widened into `https://app.example.com`.
- `https://www.example.com` and `https://example.com` are different origins. Pick one and redirect the other to it, or list both in `worker.origins` if you serve both.
- A public origin over plain `http` is dropped, and if that was `ALLOWED_ORIGIN` the set is empty and every browser request gets `403 {"error":"Origin is not allowed"}`. Loopback (`localhost`, `127.0.0.1`, `[::1]`) is the only http exception, so `wrangler dev` works.

#### 2.1.3 `WORKER_URL`

| | |
| --- | --- |
| **Required** | **Yes** (for Google Sign-In; otherwise optional but recommended) |
| **Default** | `http://localhost:8787` (in `wrangler.toml` — must change for production) |
| **Description** | Public URL of the deployed Worker. Used to construct Google OAuth redirect URIs (`<WORKER_URL>/v1/auth/google/callback`) and other self-referencing links. |
| **Example** | `WORKER_URL = "https://osler-cloud.example.workers.dev"` |
| **Where to set** | `[vars]` block in `wrangler.toml`. |

#### 2.1.4 `GEMINI_ENCRYPTION_KEY`

| | |
| --- | --- |
| **Required** | **Yes** outside loopback local development |
| **Default** | _(none — deployed Worker returns HTTP 503 for every request without it, including `/v1/health` and login)_ |
| **Description** | 32 random bytes encoded as base64url. Encrypts users' saved Gemini API keys at rest. |
| **Example** | Secret value generated with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| **Where to set** | **Secret** (never in `wrangler.toml`): `npx wrangler secret put GEMINI_ENCRYPTION_KEY`; local loopback development may use `.dev.vars`. |

Every Worker deployment must pass the repository deploy gate, which runs
`wrangler secret list --name osler-cloud --format json` and refuses deployment
unless the `GEMINI_ENCRYPTION_KEY` name is present. The value is never printed.

`PLUGIN_FIELD_ENCRYPTION_KEY` (optional, recommended) is the dedicated
key for plugin setting secrets and plugin/admin webhook signing
secrets, which otherwise encrypt under `JWT_SECRET` — coupling secret
rotation to session invalidation. The migration is staged: set it
with `npx wrangler secret put PLUGIN_FIELD_ENCRYPTION_KEY` (32 random
bytes, base64url, same generator as above) and nothing else is
required. New writes use it immediately, reads accept rows under
either key, and legacy rows re-encrypt opportunistically on next use.
Pre-encryption plaintext admin webhook rows additionally migrate from
cron on the slow cadence (bounded, compare-and-swap) — the admin
webhook dispatcher itself remains unwired, so nothing is sent. A malformed
value fails the config gate instead of silently downgrading, and
reusing the `JWT_SECRET` or `GEMINI_ENCRYPTION_KEY` value is refused
the same way — a copied key is no split. If a malformed value ever
reaches a cron path (which has no config gate), plugin-field reads
fail closed and writes refuse rather than falling back. Once
set, never remove or rotate it without a re-encryption pass: rows
under it become undecryptable without it.

> This must match the URL Google Cloud Console has registered as an authorized redirect URI, character-for-character. A mismatch causes an `invalid_redirect_uri` error from Google.

### 2.2 Optional variables

#### 2.2.1 `TURNSTILE_ENABLED`

| | |
| --- | --- |
| **Required** | No |
| **Default** | `"false"` (string in `wrangler.toml`) |
| **Description** | Set to the string `"true"` to enable Cloudflare Turnstile verification on the register, login, and password-reset endpoints. When enabled, every auth request must include a `turnstileToken` field that the Worker validates against the Turnstile siteverify API. |
| **Example** | `TURNSTILE_ENABLED = "true"` |
| **Where to set** | `[vars]` block in `wrangler.toml`. |

> Wrangler `[vars]` are always strings. `TURNSTILE_ENABLED = "false"` (with quotes) is correct; `TURNSTILE_ENABLED = false` (no quotes) will be coerced to the string `"false"` and the Worker treats that as disabled.

#### 2.2.2 `TURNSTILE_SECRET_KEY`

| | |
| --- | --- |
| **Required** | Only if `TURNSTILE_ENABLED = "true"` |
| **Default** | _(none)_ |
| **Description** | Cloudflare Turnstile secret key (starts with `0x`). Used to verify captcha tokens server-side via the siteverify API. |
| **Example** | `TURNSTILE_SECRET_KEY=0xAAAAAAA...` |
| **Where to set** | **Secret**: `npx wrangler secret put TURNSTILE_SECRET_KEY`, or `.dev.vars` for local dev. |

You must **also** publish the corresponding site key in `osler.config.json` → `cloud.turnstileSiteKey` so the frontend can render the widget. See [§4.5](#45-cloud).

#### 2.2.2a Email delivery providers (overview)

Transactional email (password reset, address verification, exam results) is delivered through one of four interchangeable providers. All four send the same templates — the confirmation, reset and results emails are rendered once in `src/email.ts` and handed to whichever provider carries them.

| Provider | Required vars/secrets | Sender | Needs custom domain |
| --- | --- | --- | --- |
| **Cloudflare Email Sending** (beta) | `EMAIL_SEND` binding + `EMAIL_FROM` (2.2.3b) | your onboarded domain | Yes, on Cloudflare DNS |
| **Relay service binding** (same account) | `EMAIL` binding + `EMAIL_WORKER_TOKEN` (required — the relay checks it on every path) | your `@gmail.com` address | **No** |
| **Gmail SMTP relay worker** (`cloudflare/email-worker`) | `EMAIL_WORKER_URL` + `EMAIL_WORKER_TOKEN` (2.2.3a) | your `@gmail.com` address | **No** |
| **Resend** | `RESEND_API_KEY` + `EMAIL_FROM` (2.2.3, 2.2.4) | your verified domain | Yes (for your own domain) |

That is the order `sendEmail()` uses when nothing says otherwise: the first fully configured provider wins. An operator can pin one instead with `worker.email.provider` in the instance config (see 2.2.3b), which takes effect without a redeploy.

With **none** configured, the reset/verification endpoints still return `{ok:true}` (to prevent email enumeration) but no email is actually sent.

#### 2.2.3 `RESEND_API_KEY`

| | |
| --- | --- |
| **Required** | Only if using the Resend provider |
| **Default** | _(none)_ |
| **Description** | Resend.com API key (starts with `re_`). Used to send transactional password-reset emails via Resend's REST API. |
| **Example** | `RESEND_API_KEY=re_abc123...` |
| **Where to set** | **Secret**: `npx wrangler secret put RESEND_API_KEY`, or `.dev.vars` for local dev. |

> **Resend free tier:** 100 emails/day, 3000/month. Adequate for password resets at a small school.

#### 2.2.3a `EMAIL_WORKER_URL` / `EMAIL_WORKER_TOKEN` (Gmail relay)

| | |
| --- | --- |
| **Required** | Only if using the Gmail SMTP relay provider |
| **Default** | _(none)_ |
| **Description** | Points the Worker at the standalone Gmail relay worker in `cloudflare/email-worker/`, which sends via SMTP from a plain Gmail account using an App Password. `EMAIL_WORKER_URL` is the relay worker's base URL; `EMAIL_WORKER_TOKEN` is a shared secret that **must equal** the relay worker's own `EMAIL_TOKEN` secret — it is presented as a Bearer token on every `/send` call, so without it the relay would be an open relay for anyone who finds the URL. Takes precedence over Resend. |
| **Example** | `EMAIL_WORKER_URL=https://osler-email.<account>.workers.dev` + `EMAIL_WORKER_TOKEN=<random 32+ chars>` |
| **Where to set** | `EMAIL_WORKER_URL` as a `[vars]` entry in `wrangler.toml`; `EMAIL_WORKER_TOKEN` as a **Secret**: `npx wrangler secret put EMAIL_WORKER_TOKEN`. |

> **Gmail free tier:** ~500 recipients/day. Setup (App Password, deployment, end-to-end test): [`cloudflare/email-worker/README.md`](../cloudflare/email-worker/README.md).

> **Deliverability on the Gmail path.** Mail submitted through
> `smtp.gmail.com` is DKIM-signed and SPF/DMARC-aligned **as gmail.com**;
> no DNS record you publish can align a `@gmail.com` sender with your own
> brand, so there is no SPF/DKIM/DMARC step for this provider and no
> `List-Unsubscribe` to add (Osler's mail is transactional, not a list).
> The relay already removes the self-inflicted signals (encoding, hidden
> text, HTML/text mismatch, burst volume: 20/min single, 250/hour batch
> paced ~1s apart, 450/day ceiling). What remains is operator-side: warm
> a cold Gmail account up on real reset/verification traffic before any
> cohort-wide release, have early recipients mark "Not spam" / add the
> sender to contacts, and keep `APP_ORIGIN` on the domain students use
> rather than a bare `*.workers.dev` hostname. Brand-aligned mail needs
> the custom-domain providers: with Resend, add the domain in Resend and
> publish exactly the DKIM and SPF (MX + TXT on the bounce subdomain)
> records it shows you, wait for Resend to mark the domain verified,
> then publish a DMARC TXT record on `_dmarc.<domain>` (start
> `v=DMARC1; p=none; rua=mailto:<you>` and tighten to `p=quarantine` /
> `p=reject` once reports are clean) and set `EMAIL_FROM` on that same
> domain so From, DKIM `d=` and the link domain align. Cloudflare Email
> Sending does the equivalent onboarding for you (2.2.3b).

#### 2.2.3b `EMAIL_SEND` binding + `EMAIL_FROM` (Cloudflare Email Sending)

Cloudflare's own sending, in public beta. No API key and no relay: the Worker sends through a binding, so the message never leaves Cloudflare's network.

| | |
| --- | --- |
| **Required** | Only if using Cloudflare Email Sending |
| **Default** | _(none — the binding is commented out in `wrangler.toml`)_ |
| **Description** | A `send_email` binding named `EMAIL_SEND`, plus `EMAIL_FROM` set to an address on a domain onboarded to Email Sending. `EMAIL_FROM` is the sender for both this and Resend. |
| **Where to set** | `wrangler.toml`: uncomment the `[[send_email]]` block (`name = "EMAIL_SEND"`), set `EMAIL_FROM` as a `[vars]` entry or a secret, and redeploy. |

**Operator steps, in order:**

1. The domain must be on Cloudflare DNS. Email Sending has no other DNS mode.
2. Dashboard → Compute → Email Service → Email Sending → **Onboard Domain**, and pick the domain. Onboarding adds, on the sending domain:
   - an `MX` record on `cf-bounce.<domain>` (bounces come back to Cloudflare),
   - a `TXT` SPF record on `cf-bounce.<domain>`,
   - a `TXT` DKIM record on `cf-bounce._domainkey.<domain>`,
   - a `TXT` DMARC record on `_dmarc.<domain>` (`v=DMARC1; p=reject;`) — **only if the domain has no DMARC record already**; an existing one is left alone, and a policy of `p=reject` on a domain that sends other mail is worth checking before you onboard.
   DNS changes usually take 5–15 minutes and can take up to 24 hours.
3. Add the binding and `EMAIL_FROM`, then redeploy the Worker.
4. **Plan:** on the Workers **Free** plan a send is only allowed to destination addresses **verified in your Cloudflare account**; sending to anyone else needs the **Workers Paid** plan. Sends to verified destinations are free on both plans. So on Free, this provider can mail you and nobody else — which makes it a test path, not a production one.
5. Send a test from Admin → Settings → Email (it reports which provider is resolved and whether it is ready).

**Choosing the provider without a redeploy.** In the instance config (`_osler.config.json`, the `worker` section):

```json
{ "worker": { "email": { "provider": "cloudflare" } } }
```

Accepted values are `cloudflare`, `binding`, `relay` and `resend`. Unset — or a value that is not one of those — leaves the precedence in the table above, so an instance that never sets this key behaves exactly as it did before the key existed. A selection is honoured and only that provider is used: if the selected provider is not configured, sends fail with `503 email_provider_unconfigured` rather than quietly going out through a different provider and a different `From:` address. The choice is read through the same cached config as the plan flag, so it takes effect within a minute with no deploy.

**When a send fails**, the provider's own error code is in the response and in the `email_log` row (`provider` and `error` columns), and the most useful ones are:

| code | what it means | what to do |
| --- | --- | --- |
| `E_SENDER_DOMAIN_NOT_CONFIGURED` | the account or zone has no Email Sending configuration | onboard the domain |
| `E_SENDER_DOMAIN_NOT_AVAILABLE` | domain not onboarded, not active for sending, or owned by another account | finish onboarding, or check the zone |
| `E_EMAIL_SENDING_NOT_READY` | onboarding has not finished | wait and retry |
| `E_RECIPIENT_PLAN_RESTRICTED` | recipient is not a verified destination and the plan only allows verified ones | verify the address, or move to Workers Paid |
| `E_RECIPIENT_NOT_ALLOWED` | the binding restricts recipients and this one is outside them | check the binding's `destination_address` / `allowed_destination_addresses` |
| `E_RATE_LIMIT_EXCEEDED` / `E_DAILY_LIMIT_EXCEEDED` | sending limits | back off; check the quota for the plan |
| `E_ACCOUNT_SUSPENDED` | sending paused for the account (reputation) | resolve with Cloudflare support |

#### 2.2.4 `EMAIL_FROM`

| | |
| --- | --- |
| **Required** | If `RESEND_API_KEY` is set, or if the `EMAIL_SEND` binding is used |
| **Default** | `Osler <noreply@example.com>` (in `.env.example` — must change for production) |
| **Description** | `From:` header for transactional email, and the sender for both Resend and Cloudflare Email Sending. With Resend it must be an address on a domain you have verified with Resend, or `onboarding@resend.dev` (which can only send to your own account email). With Cloudflare it must be on the domain you onboarded to Email Sending (2.2.3b). The relay providers ignore it: they send from the Gmail account they were given. |
| **Example** | `EMAIL_FROM=Osler <noreply@your-domain.com>` |
| **Where to set** | `[vars]` block in `wrangler.toml`. |

#### 2.2.5 `APP_ORIGIN`

| | |
| --- | --- |
| **Required** | Only if `RESEND_API_KEY` is set |
| **Default** | `http://localhost:3000` (in `.env.example` — must change for production) |
| **Description** | Public URL of the Osler web app, used to construct password-reset links. The reset email contains a link of the form `<APP_ORIGIN>/reset?token=...`. Must be the URL users will actually visit (typically the same as `ALLOWED_ORIGIN`). |
| **Example** | `APP_ORIGIN = "https://your-app.pages.dev"` |
| **Where to set** | `[vars]` block in `wrangler.toml`. |

#### 2.2.6 `GOOGLE_CLIENT_ID`

| | |
| --- | --- |
| **Required** | Only to enable Google Sign-In |
| **Default** | _(none)_ |
| **Description** | Google OAuth 2.0 Client ID (Web Application type, from Google Cloud Console → APIs & Services → Credentials). Used to verify the ID token returned by Google after the OAuth callback. |
| **Example** | `GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com` |
| **Where to set** | **Secret**: `npx wrangler secret put GOOGLE_CLIENT_ID`, or `.dev.vars` for local dev. |

In Google Cloud Console, configure:
- Application type: **Web application**
- Authorized JavaScript origins: `ALLOWED_ORIGIN`
- Authorized redirect URIs: `<WORKER_URL>/v1/auth/google/callback`

#### 2.2.7 `GOOGLE_CLIENT_SECRET`

| | |
| --- | --- |
| **Required** | Only to enable Google Sign-In |
| **Default** | _(none)_ |
| **Description** | Google OAuth 2.0 Client Secret (paired with `GOOGLE_CLIENT_ID`). Used to exchange the OAuth code for tokens during the server-side callback. |
| **Example** | `GOOGLE_CLIENT_SECRET=GOCSPX-abc123...` |
| **Where to set** | **Secret**: `npx wrangler secret put GOOGLE_CLIENT_SECRET`, or `.dev.vars` for local dev. |

> **Security:** Never commit the secret to git. Never put it in `wrangler.toml`. Use `wrangler secret put` exclusively.

### 2.3 Quick reference — the Worker variables you must set

| Variable | Required | Set via | Default in `wrangler.toml` / `.env.example` |
| --- | --- | --- | --- |
| `JWT_SECRET` | Yes | Secret | _(none — must generate)_ |
| `ALLOWED_ORIGIN` | Yes | `[vars]` | `http://localhost:3000` |
| `WORKER_URL` | Yes (for Google OAuth) | `[vars]` | `http://localhost:8787` |
| `GEMINI_ENCRYPTION_KEY` | Yes outside loopback local development | Secret | _(none — Worker returns 503 to every request when absent)_ |
| `PLUGIN_FIELD_ENCRYPTION_KEY` | No (recommended) | Secret | _(none — plugin/admin webhook and plugin setting secrets encrypt under `JWT_SECRET` until set; see below)_ |
| `TURNSTILE_ENABLED` | No | `[vars]` | `"false"` |
| `TURNSTILE_SECRET_KEY` | If Turnstile on | Secret | _(none)_ |
| `RESEND_API_KEY` | For password reset (Resend provider) | Secret | _(none)_ |
| `EMAIL_WORKER_URL` | For password reset (Gmail relay provider) | Var | _(none)_ |
| `EMAIL_WORKER_TOKEN` | Bearer token for the Gmail relay | Secret | _(none)_ |
| `EMAIL_FROM` | For password reset | `[vars]` | `Osler <noreply@example.com>` |
| `APP_ORIGIN` | For password reset | `[vars]` | `http://localhost:3000` |
| `GOOGLE_CLIENT_ID` | For Google Sign-In | Secret | _(none)_ |
| `GOOGLE_CLIENT_SECRET` | For Google Sign-In | Secret | _(none)_ |

---

## 3. Desktop app credentials

The desktop app (`native-instance-manager/`) has no build-time environment file.
It is one Rust binary: nothing is compiled in from a `.env`, and there is no
`GH_OAUTH_CLIENT_ID` / `GH_OAUTH_CLIENT_SECRET` to set. Those belonged to the
Tauri app, which was removed in 0.6.0.

GitHub access is a token, stored as JSON, read at run time:

| Where | Path |
| --- | --- |
| The instance's own | `<instance>/.osler-admin/github.json` |
| The machine's | the app's config directory + `github.json` (`%APPDATA%\\com.osler.admin` on Windows, `$XDG_CONFIG_HOME/osler-admin` on Linux) |

The instance's file wins when both exist. The shape is
`{"token": "...", "login": "...", "name": "...", "avatar_url": "..."}`; the app
writes it when someone signs in, and a script can write it directly. See
`crates/osler-core/src/github.rs` for the reader.

---

## 4. `osler.config.json` schema reference

The runtime config at `public/osler.config.json` is the central knob for white-labelling Osler. It is the instance's admin document: the build projects it onto the public schema and bakes that into the bundle, and the client merges it over the hard-coded `DEFAULT_CONFIG` in `src/lib/osler/config.ts`. When the instance has a Worker, the live copy from `GET /v1/config` overlays the baked one.

> **Flag inventory:** [feature-flags.md](feature-flags.md) lists every switch (public and admin-only `worker.*`) with values, defaults and who controls it.
>
> **Source of truth:** `src/lib/osler/config.ts` (palettes: `src/lib/osler/themes.ts`). The TypeScript interfaces there (`OslerConfig`, `SiteConfig`, `CloudConfig`, etc.) are the schema. This document is a human-readable mirror.

### 4.0 It is not served, and it is projected

The config is no longer a document the site serves. Two things changed:

1. **The site serves no config file.** `next.config.ts` projects
   `public/osler.config.json` onto the public schema
   (`cloudflare/worker/src/public-config-fields.ts`) and bakes the result into
   the bundle as `NEXT_PUBLIC_OSLER_CONFIG`; `scripts/strip-public-config.mjs`
   then deletes the raw file from `out/` as the last build step. On a deployed
   instance `GET /osler.config.json` is a 404. The file stays in the repo
   because the native Instance Manager and every instance script writes it
   there (the Tauri admin app that also wrote it was removed in 0.6.0).
2. **The live copy is a projection too.** `GET /v1/config` answers from the
   admin document in R2 (`_osler.config.json`) through the same allowlist. The
   filter used to be a denylist, so a privileged key was public until somebody
   remembered to exclude it: the deployed instance published
   `worker.paidPlan`, and `worker.cohorts` / `worker.billing.paidPacks` were
   only excluded one by one. Now everything not named in
   `public-config-fields.ts` stays on the server, including any section added
   later.

Public by necessity, and still not secret: `cloud.apiUrl` (the browser needs it
to make every API call) and `cloud.turnstileSiteKey` (a public key; the matching
`TURNSTILE_SECRET_KEY` is the secret and lives in the Worker environment).
Those are values a student's browser must have, so hiding them is impossible in
principle. What is no longer public is everything else: the plan flag, the
cohort map, the billing catalogue, the cache switches, the guest epoch, the
first-run wizard state, and any future admin-only section.

**Rule of thumb:** anything in `public/osler.config.json` that the student app
renders may go in the allowlist; everything else belongs in `worker.*` (or a
new admin-only section) and never leaves the server. Genuine secrets - API
tokens, `JWT_SECRET`, `GEMINI_ENCRYPTION_KEY`, `AUDIT_HMAC_KEY`, OAuth client
secrets, Turnstile's secret key - belong in the Worker's environment via
`wrangler secret put`, and are listed in section 2 of this document.

`npm run test:config-exposure` holds this together: it asserts the projection
drops admin-only sections and fields, that the loader fetches no config
document, and (after a build) that `out/osler.config.json` is gone.

**Editing the live copy.** The baked copy is build-time identity; the
running instance reads the R2 document. An instance admin edits it live —
no rebuild, no redeploy — through the web panel (Admin → Settings →
Sections / Plan / AI providers, which send section patches to
`PATCH /v1/admin/config`), a whole-document `PUT /v1/admin/config`
(optionally guarded by the `ETag`/`If-Match` pair), or the MCP
`update_config` tool. All three doors share one validator
(`cloudflare/worker/src/config-validation.ts`): unknown sections,
wrong-typed toggles and secret-named keys anywhere in the document
refuse the write, so a secret cannot be stored here even by mistake.
Writes invalidate the Worker's config caches and audit the sections
that changed; the full flow, the cache bounds and the fallback when the
live document is missing or corrupt are in
[feature-flags.md](feature-flags.md) ("Build copy vs live copy").

### 4.1 `schemaVersion`

| | |
| --- | --- |
| **Type** | `number` |
| **Required** | No (defaults to `1`) |
| **Description** | Schema version of the config file itself. Used for forward migrations if the schema ever changes incompatibly. Currently always `1`. |

### 4.2 `site`

Site identity block. Drives `<title>`, OG/Twitter metadata, PWA manifest `name`, the in-app brand mark, the About section, the admin sidebar repo link, and the support email link.

```jsonc
"site": {
  "name": "Osler",
  "shortName": "Osler",
  "tagline": "Medical Study Platform",
  "githubRepo": "https://github.com/eyad-elghareeb/osler",
  "organisation": "Osler Team",
  "supportEmail": ""
}
```

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `name` | `string` | No | `"Osler"` | Full site name shown in the header and login screen. |
| `shortName` | `string` | No | `"Osler"` | Short name shown on mobile home screens / PWA install. |
| `tagline` | `string` | No | `"Medical Study Platform"` | Tagline shown under the brand mark. |
| `githubRepo` | `string` | No | `"https://github.com/eyad-elghareeb/osler"` | Canonical GitHub repo URL. Always surfaced in admin sidebar + About. |
| `organisation` | `string` | No | `"Osler Team"` | Organisation / author name. |
| `supportEmail` | `string` | No | `""` | Support / contact email. If empty, the support link is hidden. |

### 4.3 `engines`

Engine plugin block. Each of the 7 engine types (`quiz`, `bank`, `written`, `flashcard`, `osce`, `library`, `video`) can be enabled/disabled and have its label/singular/color/icon overridden for white-labelling.

```jsonc
"engines": {
  "quiz":      { "enabled": true, "label": "Quiz", "singular": "Quiz", "color": "oklch(0.62 0.16 250)", "icon": "clipboard" },
  "bank":      { "enabled": true, "label": "Question Bank", "singular": "Bank", "color": "oklch(0.58 0.14 245)", "icon": "book" },
  "written":   { "enabled": true, "label": "Written", "singular": "Set", "color": "oklch(0.78 0.16 80)", "icon": "pen-tool" },
  "flashcard": { "enabled": true, "label": "Flashcards", "singular": "Deck", "color": "oklch(0.7 0.18 145)", "icon": "layers" },
  "osce":      { "enabled": true, "label": "OSCE", "singular": "OSCE", "color": "oklch(0.7 0.2 16)", "icon": "activity" },
  "library":   { "enabled": true, "label": "Library", "singular": "Article", "color": "oklch(0.65 0.15 280)", "icon": "book-open" },
  "video":     { "enabled": true, "label": "Videos", "singular": "Video", "color": "oklch(0.68 0.18 195)", "icon": "video" }
}
```

| Field (per engine) | Type | Required | Description |
| --- | --- | --- | --- |
| `enabled` | `boolean` | No (default `true`) | If `false`, the engine is hidden from the UI and its content is never loaded. Content files on disk are preserved. |
| `label` | `string` | No | Display label (e.g. "Question Bank" instead of "Bank"). Falls back to `ENGINE_META[type].label`. |
| `singular` | `string` | No | Singular label (e.g. "Bank" → "Bank"). |
| `color` | `string` | No | oklch color string for the engine's accent color. |
| `icon` | `string` | No | lucide-react icon name (e.g. `"clipboard"`, `"book"`). Invalid names render as empty. |

> **Minimal form:** Each engine can be just `{ "enabled": true }` to use all defaults.

### 4.4 `themes`

Theme **selection** only. The palettes themselves are product code in
`src/lib/osler/themes.ts` (`BUILTIN_CUSTOM_THEMES`: 14 curated palettes plus
the built-in `dark` / `light`), not config — they used to be duplicated in
this file and buried every real setting. Full inventory:
[feature-flags.md](feature-flags.md) §1.2.

```jsonc
"themes": { "default": "dark" }
```

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `default` | `string` | No | `"dark"` | Theme id a student with no stored choice starts on: `"dark"`, `"light"`, or a palette id. The student's choice persists in `localStorage` (`osler-theme`) and wins afterwards. |
| `custom` | `CustomThemeConfig[]` | No | _(absent)_ | Palette **override**: a non-empty array replaces the built-in set wholesale. Absent or empty (`[]`) means the built-in set. An existing instance still carrying the old verbatim copy keeps rendering it unchanged; deleting the key switches to the identical built-in set. |

Palette entries are typed by `CustomThemeConfig` in `src/lib/osler/themes.ts`
(`id`, `name`, `variant`, optional oklch tokens). The theme provider injects
one CSS rule per palette, scoped to `.theme-<id>`, and derives the tokens a
palette does not name. After editing a palette run `npm run audit:colors`,
`npm run audit:themes` and `npm run audit:config-themes`.

### 4.5 `cloud`

Optional Cloudflare Worker account + progress-sync service.

```jsonc
"cloud": {
  "enabled": false,
  "apiUrl": "",
  "turnstileSiteKey": "",
  "syncQbank": true,
  "syncFlashcards": true
}
```

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `enabled` | `boolean` | No | `false` | If `false`, the app runs as a local-only guest session (IndexedDB only). No accounts, no sync, no admin. |
| `apiUrl` | `string` | No | `""` | Absolute Worker URL, e.g. `https://osler-cloud.example.workers.dev`. Required when `enabled = true`. |
| `turnstileSiteKey` | `string` | No | _(none)_ | Public Cloudflare Turnstile site key (starts with `0x`). Required only if `TURNSTILE_ENABLED = "true"` on the Worker. |
| `syncQbank` | `boolean` | No | `true` | Whether QBank progress is synced to the cloud. |
| `syncFlashcards` | `boolean` | No | `true` | Whether flashcard reviews are synced to the cloud. |

> **Precedence:** `cloud.apiUrl` overrides `NEXT_PUBLIC_CLOUD_API_URL` if both are set (see [§8](#8-configuration-precedence)). The recommended setup is to set only `cloud.apiUrl` and leave the env var unset.

### 4.6 `defaults`

Instance defaults for a student who has not chosen yet. Only fields the
client reads live here; the student's stored choice always wins afterwards.

```jsonc
"defaults": {
  "language": { "ui": "en", "content": "all" },
  "ai": { "model": "gemini-3.5-flash-lite", "gatewayUrl": "", "writtenGradeMode": "decisions" }
}
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `language.ui` | `"en" \| "ar"` | `"en"` | Starting UI language (also baked into the pre-paint script). |
| `language.content` | `"all" \| "en" \| "ar"` | `"all"` | Starting content-language filter. |
| `ai.model` | `string` | `"gemini-3.5-flash-lite"` | Gemini model for a student who has not picked one. |
| `ai.gatewayUrl` | `string` | `""` | AI Gateway base URL (with `/v1beta`) for browser-direct BYOK calls; empty calls Google directly. |
| `ai.writtenGradeMode` | `"decisions" \| "fast" \| "full"` | `"decisions"` | How AI first marks a written answer for a new student. |

Removed (no reader — flipping them did nothing): `defaults.view`,
`defaults.quiz.*`, `defaults.ai.enabled`, `defaults.ai.temperature`,
`defaults.sync.*`. A legacy document still carrying them is ignored safely.
See [feature-flags.md](feature-flags.md) §1.3.

### 4.7 `wizard`

First-time wizard state. Written by either the desktop app's setup wizard or the in-app first-run wizard.

```jsonc
"wizard": {
  "completed": false,
  "completedAt": "2024-01-15T10:30:00.000Z",  // optional
  "version": 1
}
```

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `completed` | `boolean` | No | `false` | Whether the wizard has been completed (in admin or in-app). When `false`, the wizard auto-launches on next boot. |
| `completedAt` | `string` | No | _(none)_ | ISO 8601 timestamp of completion. |
| `version` | `number` | No | `1` | Schema version for forward migrations. |

### 4.8 Loading & caching behavior

The client never fetches a config document. The build bakes the public
projection into the bundle (`NEXT_PUBLIC_OSLER_CONFIG`), so the first paint
already has the real site name, engine toggles and API URL. When cloud is on,
`loadConfig()` overlays the live projection from `GET /v1/config`; on any
failure it falls back to the last overlay the browser saw (so a failed fetch
can never re-enable an engine an admin turned off), and only a browser that
has never seen an overlay uses the baked copy alone. The merged config is
never fatal: a malformed document merges to `DEFAULT_CONFIG`.

## 5. `wrangler.toml` configuration reference

The Cloudflare Worker manifest lives at `cloudflare/worker/wrangler.toml`. It declares the Worker name, entry point, compatibility date, bindings (D1, R2), runtime variables (`[vars]`), and cron triggers.

The required core of the file, which is what a fresh instance needs:

```toml
name = "osler-cloud"
main = "src/index.ts"
compatibility_date = "2026-07-23"
compatibility_flags = ["nodejs_compat"]
workers_dev = false

[[d1_databases]]
binding = "DB"
database_name = "osler-cloud"
database_id = "REPLACE_WITH_D1_DATABASE_ID"

[[d1_databases]]
binding = "EXAMS_DB"
database_name = "osler-exams"
migrations_dir = "migrations-exams"   # its ID comes from `wrangler d1 create osler-exams`

[[r2_buckets]]
binding = "CONTENT"
bucket_name = "osler-content"

[durable_objects]
bindings = [{ name = "USER_SYNC_HUB", class_name = "UserSyncHub" }]

[triggers]
crons = ["0 * * * *", "5 * * * *", "17 3 * * *"]

[vars]
ALLOWED_ORIGIN = "http://localhost:3000"
TURNSTILE_ENABLED = "false"
WORKER_URL = "http://localhost:8787"
```

The tracked `cloudflare/worker/wrangler.toml` is the authority and is longer than
this: it also carries the commented-out optional bindings (sync shards, telemetry,
the config cache, the email queue, Analytics Engine, the AI and email service
bindings), each with the reason to turn it on. §5.5 lists them.

### 5.1 Top-level fields

| Field | Default | Description |
| --- | --- | --- |
| `name` | `"osler-cloud"` | Worker name. Determines the default URL (`https://osler-cloud.<your-subdomain>.workers.dev`). |
| `main` | `"src/index.ts"` | Entry point. Must export `default { fetch, scheduled }`. |
| `compatibility_date` | `"2026-07-23"` | Workers runtime compatibility date. Pin to the date the Worker was last tested against — newer dates enable newer APIs but may change behavior. |
| `workers_dev` | `false` | Whether the `*.workers.dev` subdomain URL is enabled. It ships `false`: that hostname is a second public surface which bypasses any domain-scoped WAF, rate-limit or Access rule, and it is the hostname that ends up in logs. `wrangler dev` works locally without it. |

### 5.2 `[[d1_databases]]` — D1 binding

```toml
[[d1_databases]]
binding = "DB"
database_name = "osler-cloud"
database_id = "REPLACE_WITH_D1_DATABASE_ID"
```

| Field | Description |
| --- | --- |
| `binding` | The name exposed on `env` inside the Worker. Osler's Worker code reads `env.DB`. **Don't change this** without forking the Worker. |
| `database_name` | Human-readable name. Must match the name you used in `wrangler d1 create`. |
| `database_id` | UUID returned by `wrangler d1 create osler-cloud`. Replace `REPLACE_WITH_D1_DATABASE_ID` with the real value. |

To create a D1 database and get the ID:

```bash
npx wrangler d1 create osler-cloud
# Output includes: database_id = "abcd-1234-..."
```

### 5.3 `[[r2_buckets]]` — R2 binding

```toml
[[r2_buckets]]
binding = "CONTENT"
bucket_name = "osler-content"
```

| Field | Description |
| --- | --- |
| `binding` | The name exposed on `env` inside the Worker. Osler's Worker code reads `env.CONTENT`. **Don't change this** without forking. |
| `bucket_name` | R2 bucket name. Create with `npx wrangler r2 bucket create osler-content`. |

> **Optional but recommended:** Without R2, the admin content-management routes (`/v1/admin/content/*`) return 503 `Content storage not configured`. Comment out this block only if you intentionally disable the admin content workflow.

### 5.4 `[triggers]` — Cron triggers

```toml
[triggers]
crons = ["0 * * * *", "5 * * * *", "17 3 * * *"]
```

A list of standard cron expressions. The Worker's `scheduled` handler runs on each trigger and branches on the expression. The free tier allows up to 5 crons per account.

`"0 * * * *"` is the hourly maintenance run. It cleans up, and it also does the work that has to converge:

1. Deletes expired `oauth_states`, `auth_handoffs`, `password_reset_tokens`.
2. Deletes expired or revoked `sessions`.
3. Deletes `admin_audit` entries older than 1 year (`AUDIT_RETENTION_MS`).
4. Rebuilds every search category a publish marked dirty, once per cohort, bounded by the bulk-op ledger so a run that hits the subrequest cap leaves the category dirty for the next hour instead of dying.
5. Applies scheduled publishes and runs the exam sweeps.

`"17 3 * * *"` is the daily rollup and does none of the above: it refreshes the
question-stats cache and takes one page of stored sessions through the
question-quality backfill, so an instance that upgraded mid-year fills its item
history without a one-shot scan of every user.

To verify cron is firing, check Cloudflare Dashboard → Workers → your Worker → Triggers → Cron Triggers.

### 5.5 `[vars]` — Runtime variables

Non-secret runtime config. Always strings (Wrangler coerces non-string values). Committed to git.

```toml
[vars]
ALLOWED_ORIGIN = "http://localhost:3000"
TURNSTILE_ENABLED = "false"
WORKER_URL = "http://localhost:8787"
```

The Worker reads these as `env.ALLOWED_ORIGIN`, `env.TURNSTILE_ENABLED`, `env.WORKER_URL`. See [§2](#2-cloudflare-worker-environment-variables--secrets) for what each one does.

> **`APP_ORIGIN` and `EMAIL_FROM`:** These can be set as `[vars]` too (for password-reset email). They're not in the default `wrangler.toml` because they're only relevant when `RESEND_API_KEY` is configured. Add them when you enable email.

### 5.5b Optional bindings and runtime variables

Every binding below is read by the Worker and is optional except the first three.
The commented blocks in `cloudflare/worker/wrangler.toml` say how to turn each one
on.

| Binding | Type | What it does | Without it |
| --- | --- | --- | --- |
| `DB` | D1 | The core database | Nothing works |
| `EXAMS_DB` | D1 | The dedicated exams database | Every exam route answers 503 and the exam hubs show a "not configured" state; there is deliberately no core-DB fallback |
| `CONTENT` | R2 | Content storage | The admin content routes answer 503 |
| `CONTENT_BACKUP` | R2 | A second copy for content backups | `/v1/admin/instance/content-backup` reports the binding missing, and there is no second copy |
| `CONFIG_CACHE` | KV | Caches the parsed config document for 60 s; writes delete the key | The Worker reads R2 on every request, exactly as before |
| `DB_SYNC_1` … `DB_SYNC_6` | D1 | User-sync shards | Everything stays in `DB` |
| `DB_TELEMETRY` | D1 | Telemetry and analytics tables | Those panels read the core database |
| `USER_SYNC_HUB` | Durable Object | The realtime sync hub, and exam notifications | No live pokes; pulls still work |
| `EMAIL_QUEUE` | Queue | Enqueues a batch instead of sending inline (needs `worker.async.emailQueue`) | Email is sent inline, one message at a time |
| `TELEMETRY_AE`, `LEARNING_AE` | Analytics Engine | Telemetry and question-quality datasets | Those writes are skipped; the panels fall back to D1 |
| `AI_SERVICE` | Service binding | The only path to the AI worker, which has no route of its own | Every `/v1/ai` route answers 503 and the app hides the AI features |
| `EMAIL` | Service binding | The same-account email relay | Use the relay's URL, Resend, or Cloudflare Email Sending |
| `ASSETS` | Static assets | The static export, when the Worker hosts the app | Set by the deploy script for worker-only hosting (see [`worker-only-hosting.md`](./worker-only-hosting.md)) |

Runtime variables in the same class, read from `env`:

| Variable | What it does |
| --- | --- |
| `COHORT` | The cohort of the host this invocation is serving |
| `COHORT_DEFAULT` | The instance's default cohort (`default` when unset) |
| `CONTENT_ONLY_MANAGED` | Managed-only mode: direct R2 operations are refused |
| `EMAIL_PROVIDER` | Which provider to use, ahead of the automatic precedence |
| `EMAIL_QUEUE_BYPASS` | Send inline even when `EMAIL_QUEUE` is bound |
| `BUILD_VERSION` | Build identity, read back by the health endpoint |
| `CF_ACCOUNT_ID`, `CF_ANALYTICS_TOKEN`, `CF_R2_BUCKET` | Live Cloudflare quota data for the admin analytics panel (see [`cloudflare-analytics.md`](./cloudflare-analytics.md)) |
| `AI_WORKER_TOKEN` | The shared secret with the AI worker |
| `QBANK_ANALYSIS_TOKENS_PER_MINUTE`, `QBANK_STATS_MIN_SAMPLE` | Pacing and sample-size knobs for the question-bank analysis |

### 5.6 `[env.production]` / `[env.staging]` — Environment overrides

Wrangler supports per-environment overrides. A common pattern:

```toml
[env.production.vars]
ALLOWED_ORIGIN = "https://app.example.com"
WORKER_URL = "https://api.example.com"

[env.staging.vars]
ALLOWED_ORIGIN = "https://staging.example.com"
WORKER_URL = "https://osler-cloud-staging.example.workers.dev"
```

Deploy with `--env production` or `--env staging`. Note that **secrets are not environment-scoped** — they apply to the Worker across all environments. For separate secrets per environment, deploy two separate Workers (e.g. `osler-cloud` and `osler-cloud-staging`).

---

## 6. Hardcoded constants in the Worker

These constants live in `cloudflare/worker/src/index.ts` and are **not** configurable via env vars or `wrangler.toml`. To change them, fork the Worker and redeploy.

### 6.1 Password hashing

| Constant | Value | Description |
| --- | --- | --- |
| `PASSWORD_ITERATIONS` | `100_000` | PBKDF2-SHA-256 iteration count. Limited to 100,000 by Cloudflare Workers Web Crypto API. |
| Salt size | 16 bytes | Random per-user salt, base64url-encoded in `password_salt`. |

> **Changing `PASSWORD_ITERATIONS`:** Existing hashes are stored with the iteration count they were hashed at — the verify path uses `PASSWORD_ITERATIONS` as the iteration count, so changing it would break verification of all existing passwords. To migrate, you'd need to store the iteration count alongside each hash and fork the verify function.

### 6.2 Session & token lifetimes

| Constant | Value | Description |
| --- | --- | --- |
| `SESSION_TTL_MS` | `7 * 24 * 60 * 60 * 1000` (7 days) | How long a session token is valid. Sessions are pruned by the hourly cron after they expire. |
| `RESET_TTL_MS` | `30 * 60 * 1000` (30 minutes) | Password-reset token validity window. Tokens are single-use. |
| `OAUTH_TTL_MS` | `10 * 60 * 1000` (10 minutes) | OAuth state token validity (Google Sign-In round-trip window). |
| `HANDOFF_TTL_MS` | `5 * 60 * 1000` (5 minutes) | Single-use handoff ticket validity (the `/v1/auth/google/consume` step). |

### 6.3 Document size & session caps

| Constant | Value | Description |
| --- | --- | --- |
| `MAX_DOCUMENT_BYTES` | `900_000` (~900 KB) | Per-user, per-document UTF-8 byte size cap on progress sync documents (`qbank` and `flashcards`). Computed via `new TextEncoder().encode(doc).length` — not string character count, so non-ASCII content counts correctly. |
| `MAX_SESSIONS_PER_USER` | `12` | Max concurrent active sessions per user. When the 13th session is issued, the oldest is auto-revoked. |

### 6.4 Audit log retention

| Constant | Value | Description |
| --- | --- | --- |
| `AUDIT_RETENTION_MS` | `365 * 24 * 60 * 60 * 1000` (365 days) | How long `admin_audit` entries are kept. The hourly cron prunes entries older than this. |

> **Compliance note:** If your jurisdiction requires a longer retention window (e.g. HIPAA-style 6-year retention for access logs), increase this value and ensure your D1 storage can hold the additional rows (estimate ~200 bytes/row × actions/year).

### 6.5 Rate limit values

The Worker uses per-isolate in-memory LRU buckets for rate limiting. **Per-isolate means these are best-effort** — Cloudflare may recycle isolates, resetting the buckets. For hard guarantees, front the Worker with Cloudflare's Rate Limiting Rules in the dashboard.

| Constant | Value | Description |
| --- | --- | --- |
| `RATE_LIMIT_WINDOW_MS` | `60_000` (1 minute) | Sliding window size for all rate-limited buckets. |
| `RATE_LIMIT_MAX["auth:login"]` | `12` | Max login attempts per IP per window. |
| `RATE_LIMIT_MAX["auth:register"]` | `6` | Max registration attempts per IP per window. |
| `RATE_LIMIT_MAX["auth:reset"]` | `6` | Max password-reset requests per IP per window. |
| `RATE_LIMIT_MAX["auth:google:consume"]` | `12` | Max Google handoff-consume attempts per IP per window. |
| `RATE_LIMIT_MAX["admin"]` | `600` | Max admin content-management requests per IP per window (admin-role endpoints only). |
| `RATE_LIMIT_MAX["ip:global"]` | `600` | Hard cap per IP across **all** rate-limited routes per window. |
| LRU eviction threshold | `2000` entries | When the bucket map exceeds 2000 entries, the 100 oldest are evicted. |

When any limit is exceeded, the Worker returns `429 Too Many Requests` with `Cache-Control: no-store`.

### 6.6 Security headers

The Worker sets the following security headers on every JSON response (see `SECURITY_HEADERS` in `src/index.ts`):

| Header | Value |
| --- | --- |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), interest-cohort=()` |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains; preload` |
| `Cache-Control` | `no-store` (on authenticated responses) |

> **HSTS preload note:** The default `max-age=31536000` (1 year) is below the 2-year minimum required by <https://hstspreload.org/>. If you want to submit your domain for preload, override the header at the edge (Cloudflare Transform Rules, Caddy, etc.) to `max-age=63072000`. See [`troubleshooting.md` §10.4](./troubleshooting.md#104-hsts-preload-submission-rejected).

### 6.7 CORS behavior

- Browser requests must carry an `Origin` that is in the allowed set — `ALLOWED_ORIGIN` plus any `worker.origins` — matched by exact string equality on a normalized origin. An origin outside the set is refused with `403 {"error":"Origin is not allowed"}` before any logic runs.
- Empty `Origin` (server-to-server, curl) is **allowed** and treated as the primary origin, so the Worker can be tested locally.
- Successful responses include `Access-Control-Allow-Origin: <request-origin>`, `Access-Control-Allow-Credentials: true`, and `Vary: Origin`.
- Preflight `OPTIONS` requests are answered with `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS` and `Access-Control-Allow-Headers: Authorization, Content-Type`.

---

## 7. How to set secrets

Secrets are encrypted at rest by Cloudflare and never appear in `wrangler.toml`, source code, or git. There are three ways to set them, depending on environment.

### 7.1 Production — `wrangler secret put`

```bash
cd cloudflare/worker
npx wrangler secret put JWT_SECRET
# → prompts for the value; paste it and press Enter
```

To verify a secret is set:

```bash
npx wrangler secret list
# Should list: JWT_SECRET, GOOGLE_CLIENT_ID, etc.
```

To delete a secret:

```bash
npx wrangler secret delete JWT_SECRET
```

Secrets take effect immediately for the next request — no redeploy needed.

> **Multiple Workers:** If you use `[env.production]` and `[env.staging]`, secrets are **not** environment-scoped. They apply to all environments of the same Worker name. To have separate secrets per environment, deploy two separate Workers (e.g. `osler-cloud` and `osler-cloud-staging`).

### 7.2 Production — Cloudflare dashboard

For operators who prefer a UI:

1. Cloudflare Dashboard → Workers & Pages → your Worker (`osler-cloud`) → Settings → Variables and Secrets.
2. Click **Add variable** under **Secrets**.
3. Enter the variable name (e.g. `JWT_SECRET`) and paste the value.
4. Click **Deploy**. The secret is encrypted and applied immediately.

This is equivalent to `wrangler secret put` — the same secret store.

### 7.3 Local development — `.dev.vars`

For `wrangler dev` only, Wrangler auto-loads secrets from a `.dev.vars` file in the Worker directory. This file is **gitignored** and never deployed.

```bash
cd cloudflare/worker
cp .dev.vars.example .dev.vars
# Edit .dev.vars and fill in real values (any long random string works for JWT_SECRET locally)
```

`.dev.vars` format (one `KEY=value` per line):

```ini
JWT_SECRET=local-dev-secret-not-for-production
ALLOWED_ORIGIN=http://localhost:3000
WORKER_URL=http://localhost:8787
TURNSTILE_SECRET_KEY=
RESEND_API_KEY=
EMAIL_FROM=Osler <noreply@example.com>
APP_ORIGIN=http://localhost:3000
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
```

Restart `wrangler dev` after editing `.dev.vars`.

> **Why both `.env.example` and `.dev.vars.example`?** `.env.example` is a documentation reference (it's just a flat list of variables with comments). `.dev.vars.example` is the actual template for local development. Copy `.dev.vars.example` → `.dev.vars` for `wrangler dev`; never commit `.dev.vars`.

### 7.4 Desktop app secrets

The desktop app has no build-time secrets and no `.env`: see [§3](#3-desktop-app-credentials). The GitHub token it uses is a run-time file, not a compiled-in value, so there is nothing here to build with:

```bash
# Nothing to build with. To give the app a token without signing in, write it:
printf '{"token":"ghp_...","login":"you"}' > "$XDG_CONFIG_HOME/osler-admin/github.json"
```

Rebuild every time you change `.env`.

### 7.5 Rotating secrets

To rotate `JWT_SECRET` (e.g. after a suspected leak):

1. Generate a new value: `openssl rand -base64 48`.
2. `npx wrangler secret put JWT_SECRET` → paste the new value.
3. All active sessions become unverifiable — users will be signed out on their next request and need to log in again.

For `GOOGLE_CLIENT_SECRET`:
1. In Google Cloud Console → Credentials → your OAuth Client → reset the secret.
2. `npx wrangler secret put GOOGLE_CLIENT_SECRET` → paste the new secret.
3. No user impact for already-issued session tokens (only the OAuth flow uses the secret).

For `RESEND_API_KEY`:
1. Resend dashboard → API Keys → revoke the old key, create a new one.
2. `npx wrangler secret put RESEND_API_KEY` → paste the new key.
3. Password-reset emails continue working immediately.

---

## 8. Configuration precedence

When the same logical setting is configured in multiple places, Osler has a deterministic precedence. From highest to lowest:

### 8.1 Cloud API URL

The Worker URL can be set in two places:

1. **`osler.config.json` → `cloud.apiUrl`** ← **wins** (if non-empty)
2. **`NEXT_PUBLIC_CLOUD_API_URL`** env var (build-time)
3. **`DEFAULT_CONFIG.cloud.apiUrl`** = `""` (empty)

> Recommendation: set only `cloud.apiUrl` in `osler.config.json`. It can be changed post-build in the desktop app without a rebuild, and is the only knob the app surfaces.

### 8.2 Theme

1. **`localStorage["osler-theme"]`** (user's runtime choice) ← **wins** after first load
2. **`osler.config.json` → `themes.default`**
3. **`DEFAULT_CONFIG.themes.default`** = `"dark"`

On first-ever boot (no `localStorage`), `themes.default` is used and immediately persisted.

### 8.3 Engine enabled state

1. **`osler.config.json` → `engines.<id>.enabled`** ← **wins** if present
2. **`DEFAULT_CONFIG.engines.<id>.enabled`** = `true`

Per-engine: missing engines default to enabled. The merge is per-engine, not all-or-nothing — you can disable `osce` while leaving `quiz` enabled.

### 8.4 Default language and AI defaults

1. **User's runtime choice in `localStorage`** (set after first launch) ← **wins**
2. **`osler.config.json` → `defaults.*`** (merged field-by-field over defaults)
3. **`DEFAULT_CONFIG.defaults.*`**

### 8.5 Custom themes

1. **`osler.config.json` → `themes.custom`** ← a **non-empty** array **replaces** the built-in set
2. **`BUILTIN_CUSTOM_THEMES`** in `src/lib/osler/themes.ts` (14 curated palettes)

Absent or empty (`[]`) means the built-in set. There is no spelling for "no
custom themes"; name a subset instead.

### 8.6 Cloud sync toggles (`syncQbank`, `syncFlashcards`)

1. **`osler.config.json` → `cloud.syncQbank` / `cloud.syncFlashcards`** ← **wins**
2. **`DEFAULT_CONFIG.cloud.syncQbank`** = `true` / **`syncFlashcards`** = `true`

### 8.7 Worker `ALLOWED_ORIGIN` vs. `osler.config.json`

These are **independent** — `ALLOWED_ORIGIN` is the Worker-side CORS check (what the Worker accepts), and `osler.config.json` → `cloud.apiUrl` is the client-side target (what the frontend calls). They must point at each other:

- Frontend origin must match Worker's `ALLOWED_ORIGIN`.
- `cloud.apiUrl` must point at the Worker.

A mismatch produces CORS errors (see [`troubleshooting.md` §2.4](./troubleshooting.md#24-frontend-gets-cors-error-access-to-fetch-at--from-origin--has-been-blocked-by-cors-policy)).

### 8.8 Precedence summary table

| Setting | Highest precedence | → | Lowest precedence |
| --- | --- | --- | --- |
| Cloud API URL | `osler.config.json` → `cloud.apiUrl` | → | `NEXT_PUBLIC_CLOUD_API_URL` env → default `""` |
| Theme (after first load) | `localStorage["osler-theme"]` | → | `osler.config.json` → `themes.default` → default `"dark"` |
| Engine enabled | `osler.config.json` → `engines.<id>.enabled` | → | default `true` |
| Custom themes | `osler.config.json` → `themes.custom` (non-empty replaces) | → | 14 built-in palettes (`themes.ts`) |
| UI language | User's `localStorage` choice | → | `osler.config.json` → `defaults.language.ui` → default `"en"` |
| Cloud sync toggles | `osler.config.json` → `cloud.syncQbank` / `syncFlashcards` | → | default `true` |

---

## 9. Validation rules

The Worker enforces several validation rules on user input. These are hardcoded in `src/index.ts` and apply to **every** code path that touches the relevant field (registration, login, password change, password reset, admin reset).

### 9.1 Username

```js
function validUsername(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{3,32}$/.test(value);
}
```

| Rule | Value |
| --- | --- |
| Allowed characters | `a-z`, `A-Z`, `0-9`, `_`, `.`, `-` |
| Length | 3–32 characters |
| Case sensitivity | Stored as-is; **lookups are case-insensitive** (`COLLATE NOCASE` in SQLite) — `John` and `john` collide |

Examples:
- ✅ `john`, `jane_doe`, `student.2024`, `med-student`
- ❌ `jo` (too short), `a-very-long-username-that-exceeds-32-chars` (too long), `john!` (invalid char), `john doe` (space not allowed)

### 9.2 Email

```js
function validEmail(value) {
  return !value || (typeof value === "string"
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
    && value.length <= 254);
}
```

| Rule | Value |
| --- | --- |
| Regex | `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` (must contain `@`, no spaces, at least one `.` in the domain part) |
| Max length | 254 characters (RFC 5321) |
| Case sensitivity | Stored lowercased; lookups are case-insensitive |

> This is a **permissive** regex — it accepts some technically-invalid emails and rejects some technically-valid ones. The trade-off is intentional: strict RFC 5322 validation is complex and error-prone, and email verification (via password-reset email) is the real validation step.

### 9.3 Password

```js
function validPassword(value) {
  if (typeof value !== "string" || value.length < 10 || value.length > 200) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/]
    .filter((re) => re.test(value)).length;
  return classes >= 2;
}
```

| Rule | Value |
| --- | --- |
| Min length | 10 characters |
| Max length | 200 characters |
| Character classes required | **At least 2** of: lowercase (`a-z`), uppercase (`A-Z`), digit (`0-9`), symbol (anything else) |
| Applied to | Registration, password change, password reset, admin-initiated reset |

> **Note:** The inline comment in `src/index.ts` mentions "3 character classes" but the actual code enforces `>= 2`. The public docs (and this guide) describe the actual behavior: **2 of 4 classes**.

Examples:
- ✅ `correctHorse9` (lowercase + uppercase + digit = 3 classes)
- ✅ `password!A` (lowercase + uppercase + symbol = 3 classes)
- ✅ `Abcdefghij` (lowercase + uppercase = 2 classes — minimum)
- ❌ `password` (1 class — lowercase only)
- ❌ `1234567890` (1 class — digit only)
- ❌ `abcdefghi` (1 class, also too short at 9 chars)

### 9.4 Display name

| Rule | Value |
| --- | --- |
| Max length | 80 characters (enforced via `.slice(0, 80)` — silently truncated, not rejected) |
| Allowed characters | Any (UTF-8) |

### 9.5 Content body (admin content management)

| Rule | Value |
| --- | --- |
| Draft body max size | 1 MB (`1_000_000` bytes) — enforced on `PUT /v1/admin/content/:id/draft` |
| Content type | Must be one of: `quiz`, `bank`, `written`, `mixed`, `flashcard`, `osce`, `library`, `video` |

### 9.6 Sync document size

| Rule | Value |
| --- | --- |
| Per-document max | `MAX_DOCUMENT_BYTES` = 900,000 UTF-8 bytes (~900 KB) |
| Computed via | `new TextEncoder().encode(JSON.stringify(doc)).length` (not string character count) |

> Non-ASCII content (Arabic, emoji, etc.) takes 2–4 bytes per character in UTF-8. A 900 KB document of pure Arabic text is roughly 300,000 characters; the same size in pure ASCII is 900,000 characters.

### 9.7 Username search (admin)

The admin user-search endpoint (`GET /v1/admin/users?q=...`) escapes SQL LIKE wildcards:

```js
function escapeLike(value) {
  return String(value)
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}
```

This means `%` and `_` in the search query are matched **literally**, not as glob characters. Searching for `100%` matches the literal string `100%`, not `100` followed by anything.

### 9.8 Google ID token verification

When a user signs in via Google, the Worker verifies the returned ID token with these checks:

| Check | Required value |
| --- | --- |
| Signature | Valid against Google's published JWKS |
| Audience (`aud`) | Must include `env.GOOGLE_CLIENT_ID` |
| Issuer (`iss`) | `accounts.google.com` or `https://accounts.google.com` |
| Expiry (`exp`) | Must be in the future |
| Nonce (`nonce`) | Must match the nonce stored in `oauth_states` for the matching state token |
| `email_verified` | Must be `true` |
| `sub` | Must be present (non-empty) |
| `email` | Must pass `validEmail()` |

Any check failing returns `400 invalid_token` and consumes the single-use state token.

---

## 10. Quick-reference cheat sheet

### 10.1 All environment variables at a glance

| Variable | Scope | Required | Set via | Default |
| --- | --- | --- | --- | --- |
| `NEXT_PUBLIC_INVIDIOUS_HOST` | Frontend | No | `.env.local` / Pages env | `invidious.tiekoetter.com` |
| `NEXT_PUBLIC_CLOUD_API_URL` | Frontend | If cloud on | `.env.local` / Pages env | _(empty — overridden by `osler.config.json`)_ |
| `JWT_SECRET` | Worker | **Yes** | `wrangler secret put` | _(none)_ |
| `ALLOWED_ORIGIN` | Worker | **Yes** | `[vars]` in `wrangler.toml` | `http://localhost:3000` |
| `WORKER_URL` | Worker | Yes (for OAuth) | `[vars]` in `wrangler.toml` | `http://localhost:8787` |
| `TURNSTILE_ENABLED` | Worker | No | `[vars]` in `wrangler.toml` | `"false"` |
| `TURNSTILE_SECRET_KEY` | Worker | If Turnstile on | `wrangler secret put` | _(none)_ |
| `RESEND_API_KEY` | Worker | For pw reset | `wrangler secret put` | _(none)_ |
| `EMAIL_FROM` | Worker | For pw reset | `[vars]` in `wrangler.toml` | `Osler <noreply@example.com>` |
| `APP_ORIGIN` | Worker | For pw reset | `[vars]` in `wrangler.toml` | `http://localhost:3000` |
| `GOOGLE_CLIENT_ID` | Worker | For Google SSO | `wrangler secret put` | _(none)_ |
| `GOOGLE_CLIENT_SECRET` | Worker | For Google SSO | `wrangler secret put` | _(none)_ |

### 10.2 All hardcoded Worker constants at a glance

| Constant | Value | Purpose |
| --- | --- | --- |
| `PASSWORD_ITERATIONS` | 100,000 | PBKDF2 iterations |
| `SESSION_TTL_MS` | 7 days | Session token lifetime |
| `RESET_TTL_MS` | 30 minutes | Password-reset token lifetime |
| `OAUTH_TTL_MS` | 10 minutes | OAuth state token lifetime |
| `HANDOFF_TTL_MS` | 5 minutes | Single-use handoff ticket lifetime |
| `MAX_DOCUMENT_BYTES` | 900,000 | Sync document byte cap |
| `MAX_SESSIONS_PER_USER` | 12 | Concurrent session cap |
| `AUDIT_RETENTION_MS` | 365 days | Audit-log retention |
| `RATE_LIMIT_WINDOW_MS` | 60,000 ms (1 min) | Rate-limit sliding window |
| `RATE_LIMIT_MAX["auth:login"]` | 12 | Logins per IP per window |
| `RATE_LIMIT_MAX["auth:register"]` | 6 | Registrations per IP per window |
| `RATE_LIMIT_MAX["auth:reset"]` | 6 | Resets per IP per window |
| `RATE_LIMIT_MAX["auth:google:consume"]` | 12 | Google consume per IP per window |
| `RATE_LIMIT_MAX["admin"]` | 600 | Admin content-management requests per IP per window |
| `RATE_LIMIT_MAX["ip:global"]` | 600 | Hard per-IP cap across all limited routes |

### 10.3 All `osler.config.json` sections at a glance

| Section | Fields | Purpose |
| --- | --- | --- |
| `schemaVersion` | `number` | Config schema version (currently `1`) |
| `site` | `name`, `shortName`, `tagline`, `githubRepo`, `organisation`, `supportEmail` | Brand identity |
| `engines` | per-engine `{ enabled, label?, singular?, color?, icon? }` | Engine plugin toggles |
| `themes.default` | `string` | Default theme id (palettes are code: `src/lib/osler/themes.ts`) |
| `themes.custom` | array of theme palettes | Optional palette override; absent/empty = built-in set |
| `defaults.language` | `{ ui, content }` | Default UI + content languages |
| `defaults.ai` | `{ model, gatewayUrl?, writtenGradeMode? }` | Default AI options |
| `cloud` | `{ enabled, apiUrl, turnstileSiteKey?, syncQbank, syncFlashcards, syncContent }` | Cloud backend config |
| `email` | `{ enabled }` | Transactional email switch |
| `curriculum` / `contentOrder` | teaching plan / path→rank map | Tracker import plan, folder order |
| `wizard` | `{ completed, completedAt?, version }` | First-run wizard state (admin-only) |
| `worker` | plan/access/cohorts/billing/cache/analytics/… | Admin-only Worker switches — see [feature-flags.md](feature-flags.md) §2 |

### 10.4 All `wrangler.toml` sections at a glance

| Section | Purpose |
| --- | --- |
| `name`, `main`, `compatibility_date`, `workers_dev` | Worker identity |
| `[[d1_databases]]` | D1 binding (`env.DB`) |
| `[[r2_buckets]]` | R2 binding (`env.CONTENT`) |
| `[triggers] crons` | Cron schedule for `scheduled` handler |
| `[vars]` | Non-secret runtime variables (strings) |
| `[env.<name>.vars]` | Per-environment variable overrides |

### 10.5 Where to set each kind of value

| Kind of value | Where to set |
| --- | --- |
| Public, build-time, frontend-only | Root `.env.local` (local) or Pages/Vercel env vars (prod) — `NEXT_PUBLIC_*` prefix |
| Public, runtime, frontend-only | `public/osler.config.json` |
| Non-secret Worker config | `[vars]` block in `cloudflare/worker/wrangler.toml` |
| Secret Worker config | `wrangler secret put` (prod) or `.dev.vars` (local `wrangler dev`) |
| Desktop app GitHub token | `<instance>/.osler-admin/github.json`, then the app config dir + `github.json` |

---

> **Found an omission?** This document is hand-maintained against `cloudflare/worker/src/index.ts`, `src/lib/osler/config.ts`, `cloudflare/worker/wrangler.toml`, and the various `.env.example` files. If you add a new env var or config field, update both the code and this doc. Open a PR at <https://github.com/eyad-elghareeb/osler>.
