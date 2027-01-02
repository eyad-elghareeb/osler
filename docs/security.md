# Security model & hardening guide

This document describes Osler's security model end-to-end: the threat model, the controls in place, the responsibilities of operators vs. the upstream maintainers, and recommended hardening steps for production deployments.

> **Reporting a vulnerability:** see [`../.github/SECURITY.md`](../.github/SECURITY.md) for the responsible disclosure process. **Do not open a public GitHub issue for security vulnerabilities.**
>
> **Related guides:** [`hosting.md`](./hosting.md) · [`cloudflare-backend.md`](./cloudflare-backend.md) · [`environment.md`](./environment.md)

---

## Table of Contents

1. [Threat model](#1-threat-model)
2. [Authentication & sessions](#2-authentication--sessions)
3. [Password security](#3-password-security)
4. [Role-based access control](#4-role-based-access-control)
5. [Admin panel security](#5-admin-panel-security)
6. [Cross-origin & transport security](#6-cross-origin--transport-security)
7. [Rate limiting & abuse prevention](#7-rate-limiting--abuse-prevention)
8. [Data protection & privacy](#8-data-protection--privacy)
9. [Audit logging](#9-audit-logging)
10. [Dependency & supply chain security](#10-dependency--supply-chain-security)
11. [Operator hardening checklist](#11-operator-hardening-checklist)
12. [Known limitations](#12-known-limitations)

---

## 1. Threat model

Osler is a medical education platform. The assets we protect:

| Asset | Sensitivity | Stored where |
| --- | --- | --- |
| Student progress (QBank answers, flashcard schedules) | Low–medium | IndexedDB (local) + D1 (cloud sync, optional) |
| Account credentials (password hash, OAuth tokens) | High | D1 (never plaintext) |
| Session tokens | High | D1 (hash) + per-tab sessionStorage; an opaque refresh token is stored in localStorage |
| Content (quizzes, articles) | Low | Public folder (static) + R2 (admin-managed) |
| Admin audit log | Medium | D1 (`admin_audit` table) |
| Email addresses | Medium | D1 (`users.email`) |

### Threats we defend against

- **Credential theft** via phishing, MITM, or DB leak → mitigated by PBKDF2 hashing, HSTS, server-side session revocation
- **Brute-force login** → mitigated by rate limiting + optional Turnstile + PBKDF2 100k iterations
- **Privilege escalation** (student → admin) → mitigated by role checks on every admin endpoint
- **CSRF** on state-changing endpoints → mitigated by bearer-token auth in sessionStorage (not cookies) + strict CORS. Osler sets no cookies from the app itself — auth uses the `Authorization: Bearer` header on every Worker request, so cross-site requests cannot forge state changes.
- **XSS in admin content** → mitigated by JSON-only content storage (no HTML rendering on admin side); app-side rendering uses React's default escaping
- **Username enumeration** → mitigated by uniform error messages on login/reset, but `/v1/auth/username-available` is intentionally public (live validation UX tradeoff)
- **Email enumeration** via password reset → mitigated by uniform `{ok:true}` response regardless of whether the email exists
- **OAuth state fixation** → mitigated by PKCE nonce stored server-side in `oauth_states`, deleted on use
- **Session fixation** → mitigated by server-side session ID lookup, HMAC signature verification, automatic revocation on password change/reset

### Threats we don't fully defend against

- **Physical device compromise** — if an attacker has the user's unlocked device, they have the session token. Mitigation: biometric unlock (WebAuthn) is supported but optional.
- **Server-side compromise** — if an attacker gains Worker secret access (e.g., `JWT_SECRET`), all sessions are forgeable. Mitigation: rotate `JWT_SECRET` immediately on suspicion; this revokes all sessions. Note the coupling: plugin webhook/setting secrets and admin webhook secrets are field-encrypted under context-separated keys derived from `JWT_SECRET`, so rotation also makes them undecryptable (deliveries fail closed; students/admins re-create webhooks and re-enter secret settings). Gemini keys use the separate `GEMINI_ENCRYPTION_KEY`. Setting the dedicated `PLUGIN_FIELD_ENCRYPTION_KEY` secret splits plugin/admin webhook and plugin setting secrets onto their own key: new writes use it, reads accept either key, and legacy rows (including plaintext admin webhook rows) re-encrypt opportunistically, after which `JWT_SECRET` rotation no longer orphans them. Until it is set, the coupling above applies.
- **D1 leak** — password hashes are salted PBKDF2 (100k iterations — see §3 for why not more), but email addresses and progress data would be exposed. Mitigation: encrypt sensitive D1 columns at the application layer if your jurisdiction requires it (not built-in).
- **Malicious content_admin**: a `content_admin` can submit arbitrary JSON to R2, and the app does render authored bodies as HTML, so a render path that skips sanitizing would turn a hostile pack into stored XSS for every student. Mitigation: all authored HTML goes through one of two sanitizing paths. Full markdown (`src/lib/osler/markdown-render.ts`) runs remark, then `rehype-raw`, then `rehype-sanitize` with the default schema, and only its output reaches `dangerouslySetInnerHTML`. The fast first-paint renderer (`src/lib/osler/richtext.ts`) escapes `<`, `>` and the quote characters first and only then re-inserts its own `<img>` and `<a>` markup, with attribute-escaped, scheme-checked URLs. KaTeX runs after sanitization on the code leaves it produced and is never called with `trust: true`. `dangerouslySetInnerHTML` is used in roughly two dozen components, so the control is the pipeline, not the absence of the API: a new surface that injects authored HTML without one of those two paths is the thing to catch in review.

---

## 2. Authentication & sessions

### Desktop GitHub OAuth

The desktop app (`native-instance-manager/`) carries no build-time OAuth client at all: it is one Rust binary with no `.env` compiled in and no `GH_OAUTH_CLIENT_SECRET`. GitHub access is a token, stored as JSON and read at run time from the instance's `.osler-admin/github.json` or the app's own config directory (`%APPDATA%\com.osler.admin` on Windows), the instance's file winning when both exist (`crates/osler-core/src/github.rs`). That file is readable by the local account and by any script running as it, which is the same trust boundary as any credential on a single-user machine. The old Tauri app did use the authorization-code flow with PKCE and a public client ID, and its builds did not inject a client secret; any previously distributed Tauri build that contained one must be treated as exposed, and the project owner rotates that credential in GitHub by hand.

### Session token format

A session token is `<base64url(payload)>.<base64url(hmac-sha256(payload, JWT_SECRET))>` where payload is:

```json
{
  "sub": "<user uuid>",
  "sid": "<session uuid>",
  "role": "student" | "content_admin" | "admin",
  "exp": <unix seconds>
}
```

- **HMAC-SHA-256** with `JWT_SECRET` ensures tokens cannot be forged without the secret.
- The `role` in the JWT is informational; the actual role check reads from D1 on every request, so role changes take effect immediately.
- The `exp` claim sets a 7-day TTL. Expired tokens are rejected.
- The session is also looked up in D1 by `sid` + `token_hash`, so revoking the session server-side immediately invalidates the token even before `exp`.

### Session storage (client)

Access session bearers are stored in per-tab `sessionStorage` and are not mirrored to `localStorage`. A separate opaque refresh token is stored in `localStorage` so a new tab or browser restart can obtain a fresh per-tab access session. It expires after 30 days without use; a successful session refresh extends that idle window. Rationale:

- ✅ Not sent automatically with every request (no CSRF risk from cookies).
- ✅ Access bearers remain isolated per tab; sibling tabs obtain their own access session through the shared refresh token.
- ✅ The refresh token survives tab close + browser restart, with a 30-day idle expiry and server-side revocation.
- ⚠️ Same-origin JavaScript can read the refresh token in localStorage. Sign out on shared machines; moving it to an httpOnly cookie remains future work.

Token lifetime is sliding — see [`POST /v1/auth/refresh`](#session-lifecycle) below.

### Route gating (client-side, no middleware)

Osler is a **static export** (`output: "export"`) — there is no server runtime, so there is no Next.js middleware and no `osler-session` cookie. Route gating is enforced client-side by `RouteGuard` (`src/components/osler/route-guard.tsx`):

- It uses the current tab's bearer token from `OslerSessionProvider` (`sessionStorage`) to decide whether a route is protected.
- Unauthenticated requests on protected routes are redirected to `/login?next=<path>`; the `next` param is validated with `isSafeLocalPath()` (`src/lib/osler/safe-local-path.ts`, shared by the login page and the route guard) to prevent open redirect, including the control-character spellings (`?next=/%09/evil.example`) the URL parser would strip into a protocol-relative host. The PDF reader's `?from=` return path is held to the same rule by `safeReturnPath()` in the same module.
- A user navigating directly to a protected URL may briefly see the page chrome render before the redirect fires, but **no actual content is exposed** — every Worker API call requires the bearer `Authorization` header, so unauthenticated requests get 401 from the Worker.
- Cross-tab logins/logouts sync via `BroadcastChannel` so a logout on one tab clears the UI on all tabs.
- There is deliberately **no "logged in by name only" half-state**: a user is either fully authenticated (cloud or local guest) or on the login screen. If a stored cloud session is expired/revoked it is rotated via `/v1/auth/refresh`; only a genuinely dead session sends the user back to `/login`.

The security boundary is the Worker, not the page shell: the browser holds no server-side secret, and the token only ever leaves the browser as the `Authorization` header on Worker requests.

### Session revocation

Sessions are revoked by:

1. **User-initiated**: `POST /v1/auth/logout` revokes the current session, the refresh token bound to it (and the one presented, whose bound session and push row die even when the bearer has already expired into its refresh grace), and this device's push subscription. "Sign out all other devices" and single-device revocation likewise kill the other devices' refresh tokens; sign-out-others also deletes their push rows when the calling device names its own endpoint to keep.
2. **Token rotation**: `POST /v1/auth/refresh` revokes the presented session and issues a fresh one — a refreshed token can never be replayed. Refresh-token rotation (`POST /v1/auth/refresh-token`) likewise revokes the predecessor access session alongside the spent token, so no bearer outlives the pair it was minted with.
3. **Password change/reset**: All other sessions for the user are revoked. On password change the calling device receives a fresh pair and its predecessor session and old refresh token are revoked with the rest; on reset every session is revoked. Moving the email address signs the other devices out the same way. Each of these also revokes the account's MCP/api tokens and deletes pending credential-minting artifacts (unexchanged OAuth codes, Google handoff tickets, login/address codes, other reset links): a stolen session can mint a long-lived api token, so recovery that left it live would not be recovery. The user mints fresh tokens afterwards. A reset also deletes every push subscription, and a password/address change deletes the other devices' — a signed-out device must stop receiving the account's notification titles, not just its session.
4. **Admin-initiated**: `DELETE /v1/admin/users/:id/sessions` (and the MCP `revoke_user_sessions` tool) revokes all sessions, refresh tokens and MCP/api tokens for a user, deletes pending credential-minting artifacts and push subscriptions, and closes live sockets — sign-out-everywhere includes the long-lived tokens, or an offboarded account keeps answering through MCP.

Revoked sessions are deleted by the hourly cron trigger.

### Session refresh (sliding expiry)

`POST /v1/auth/refresh` rotates the current token without a password. Unlike normal authenticated routes, the refresh route does **not** enforce the JWT `exp` claim — it accepts a token whose HMAC signature is still valid as long as the D1 session row is unrevoked and within 48 hours of its DB expiry (`SESSION_REFRESH_GRACE_MS`). On success it revokes the old session and issues a brand-new 7-day session. The client calls this:

- on restore, when the persisted session is expired (before falling back to login), and
- in the cloud sync loop, pre-emptively when the token is within 6 hours of expiry and on a 401.

The result: an active user is never forced to re-enter a password, while an abandoned access session dies out ~48 hours after its last refresh. The separate opaque refresh token (30-day idle expiry) is what silently re-authenticates a returning device beyond that.

### Per-user session cap

A user may have at most **12 concurrent active sessions** and 12 live refresh tokens. When the 13th is issued, the oldest is automatically revoked together with its bound counterpart (a session eviction kills the device's refresh token; a refresh-token eviction kills its access session), so an evicted device cannot silently re-authenticate behind the cap. This prevents session accumulation from many device logins.

### Refresh-token families and reuse detection

Refresh tokens rotate single-use: `POST /v1/auth/refresh-token` spends the presented token and returns its descendant in the same **rotation family** (migration 0081, `refresh_tokens.family_id`; a fresh sign-in starts a family). Replaying a spent ancestor more than 60 seconds after it was spent — past the two-tab race, where the loser simply retries with the winner's token — is treated as reuse of a copied token: the whole family and every session minted along it are revoked, so a thief who rotated first loses the live descendant when the victim's copy resurfaces. Spent ancestors are retained as reuse evidence for as long as any member of their family is live — the descendant's 30-day idle window slides on every rotation, so a fixed retention would erase the evidence while the family it incriminates still works. The cron prune deletes an ancestor only once no family member is live (and it is expired or a week past revocation). The one residual window is deliberate: a replay inside the 60-second grace only 401s.

### Identity names cannot carry spoofing marks

Names a human reads to decide who or what they are looking at — a student's display name, a guest's presence name, an access-request name, a cohort/semester label, an MCP OAuth `client_name` (shown on the consent screen), and API-token names (shown in revoke dialogs) — are judged by one rule (`validDisplayName` in `request-helpers.ts`): 1–80 characters, and no C0/C1 controls, bidi overrides/isolates (U+202A–202E, U+2066–2069), or zero-width/format marks. A right-to-left override can make a stored name render as a different word, so every write door refuses it rather than storing it verbatim. ZWNJ/ZWJ (U+200C/U+200D) remain allowed: they are real Arabic/Persian orthography and emoji sequencing. Names the server derives instead of accepting (a Google profile name, a legacy OAuth client row read back for consent or a token name) are cleaned of the same marks rather than refused.

### Analytics ingest and push subscriptions

`POST /v1/analytics/events` requires a session or a worker-issued guest credential. Daily write caps (events, `js_error`, presence — `plan-limits.ts`) are decided inside the inserting statements, so a batch straddling a cap stores only the remainder and concurrent batches cannot each spend the same headroom. Stored fields are scrubbed before persistence: emails (including percent-encoded spellings), JWTs and Osler two-segment session token, bearer <redacted> secret assignments, known key prefixes, long base64/base64url runs, UUIDs, IPv4/IPv6 addresses, phone numbers (international and local Egyptian mobile spellings) and 14-16 digit identity/card numbers are redacted from `detail`, `path` and the `api_call` metric label, and a `sessionId` that is not an opaque client-minted id is replaced with a random one rather than stored. No user id, IP or full user-agent is stored.

A Web Push endpoint moves to another account only with proof of possession: the subscription's own `p256dh`/`auth` keys, which only the browser that created it can present (the shared-device second-account case). Knowing the endpoint URL alone answers 409 and leaves the row untouched; the owning account may still rotate its keys. Endpoints and keys are canonicalised before the proof is decided (fragment dropped, host lower-cased, default port removed, percent-encoded unreserved characters decoded, keys normalised to unpadded base64url), so respelling the same subscription cannot register it as a second row under another account.

---

## 3. Password security

### Hashing

Passwords are hashed using **PBKDF2-SHA-256** with:

- 16-byte cryptographically random salt (per-user)
- 100,000 iterations (`PASSWORD_ITERATIONS` in `cloudflare/worker/src/core.ts`). This is below OWASP's 600,000 recommendation for PBKDF2-HMAC-SHA256: the Worker CPU budget is the binding constraint, and the rate limits, lockout and optional Turnstile carry the rest. Raising it is a deliberate trade against login latency on the free plan, not an oversight to silently "fix" in docs.
- 256-bit output

The hash and salt are stored in separate columns (`password_hash`, `password_salt`) in the `users` table. The plaintext password is never logged or stored.

### Password verification

Verification uses a constant-time comparison to prevent timing attacks:

```js
let mismatch = 0;
for (let i = 0; i < actual.length; i += 1) {
  mismatch |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
}
return mismatch === 0;
```

### Password policy

- Minimum 10 characters
- Maximum 200 characters (prevents DoS via huge inputs)
- Must contain at least 2 of: lowercase, uppercase, digit, symbol
- Enforced on registration, password change, password reset, and admin-initiated reset

### Password reset

1. User requests reset via `POST /v1/auth/reset/request` with their email.
2. If the email exists and Resend is configured, an email is sent with a single-use token (valid for 30 minutes).
3. The endpoint always returns `{ok: true}` regardless of whether the email exists, to prevent email enumeration.
4. User visits the reset link and submits a new password via `POST /v1/auth/reset/confirm`.
5. The token is marked used, the password is updated, and all existing sessions, refresh tokens and MCP/api tokens for the user are revoked (pending OAuth codes, handoff tickets, login codes and other reset links are deleted too).

Tokens are stored in D1 as `sha256(token)` (not plaintext), so a D1 leak doesn't reveal valid reset links.

### One-time sign-in codes

`POST /v1/auth/code/request` mails a six-digit code (10-minute TTL, 60-second resend cooldown, one live code per account and purpose); `POST /v1/auth/code/verify` spends it. The same mechanism proves the address on a passwordless account before the address moves or a first password is set. At most **five guesses are ever compared** against one code: each guess first claims an attempt with a single atomic increment guarded by the cap (`attempts = attempts + 1 … AND attempts < 5`), so parallel guesses from rotating addresses cannot each read the same count and slip past the bound — a guess that cannot claim is refused without a comparison. A correct guess on the fifth claimed attempt still signs in; a wrong one kills the code. Codes are stored as SHA-256 of a domain-separated `purpose:user:code` string, never in plaintext.

---

## 4. Role-based access control

### Roles

| Role | Capabilities |
| --- | --- |
| `student` (default) | All user-facing features. Cannot access `/admin` or any `/v1/admin/*` endpoint. |
| `content_admin` | Can create and edit their own content objects (drafts, submit for review). Cannot approve/reject/publish other users' content. Cannot manage users. Sees only their own drafts/pending/rejected + all published content in the admin panel. |
| `admin` | Full access: manage users (list/view/update/delete/reset password/revoke sessions), manage all content (including others' drafts), approve/reject/publish, view audit log, view stats. |

### Enforcement points

Every `/v1/admin/*` endpoint enforces role checks at the Worker level:

1. **Authentication**: `requireUser` verifies the bearer token and looks up the session.
2. **Role gate**: `isAdminOrContent(session)` or `isAdmin(session)` returns 403 if the role doesn't match.
3. **Object ownership**: For `content_admin` accessing content, the Worker checks `obj.created_by === session.user.id` for non-published items.
4. **Self-action protection**: `DELETE /v1/admin/users/:id` returns 400 if `targetId === session.user.id`. `PATCH /v1/admin/users/:id` returns 400 if demoting self.

### Frontend guards

The admin shell uses `AdminRouteGuard` with `requireSuperAdmin` for dashboard/users/review/audit pages. **This is defence in depth** — the real enforcement is at the Worker. A user who bypasses the frontend guard (e.g., by editing React state in DevTools) still cannot make API calls because the Worker rejects them.

### Promoting the first admin

There is no way to register as `admin` via the API. The first admin must be promoted via D1 SQL:

```bash
npx wrangler d1 execute osler-cloud --remote --command \
  "UPDATE users SET role = 'admin' WHERE username = '<your-username>';"
```

This is intentional — it requires server-side access to grant admin, preventing trivial privilege escalation via the API.

---

## 5. Admin panel security

### Cloudflare Access integration

The admin shell reads the `cf-access-authenticated-user-email` header set by Cloudflare Zero Trust Access. In production, if this header is missing, the shell refuses to render and shows a "Protected by Cloudflare Access" message.

**This is an additional layer of defence**, not the primary auth. The Worker still requires a valid admin session token regardless.

To enable Cloudflare Access:

1. Cloudflare Dashboard → Zero Trust → Access → Applications → Add Application → Self-hosted
2. Application domain: `your-domain.com` (or path `/admin*`)
3. Configure an identity provider (Email OTP, Google Workspace, Okta, etc.)
4. Save. Subsequent visits to `/admin` will require Cloudflare Access auth.

### Audit log

Every administrative action is recorded in the `admin_audit` table. The table
below is the set an operator is most likely to go looking for. The worker writes
many more action names than that, so read the table as the common ones rather than
the complete list. The rest, by area:

- **Accounts and access:** `verify_email`, `unverify_email`, `create_api_token`,
  `revoke_api_token`, `create_invite`, `revoke_invite`, `redeem_invite`,
  `approve_access_request`, `deny_access_request`, `revoke_guest_credentials`.
- **AI keys:** `ai_key_set`, `ai_key_cleared`, `ai_instance_key_set`,
  `ai_instance_key_cleared`, `ai_assistant_tool`, `clear_gemini_key`.
- **Content pipeline:** `publish_staged`, `publish_batch`, `undo_publish_batch`,
  `discard_staged`, `content_upload_file`, `content_dry_run`, `content_restored`,
  `gc_orphans`, `regenerate_manifest`, `regenerate_manifest_prefix`,
  `backfill_content`, `adopt_content`, `adopt_folder`, `copy_prefix`,
  `import_content`, `sync_draft_from_live`, `upload_asset`, `schedule_content`,
  `scheduled_publish`, `scheduled_unpublish`, `update_curriculum`, `update_config`.
- **Exams:** `exam_create`, `exam_update`, `exam_delete`, `exam_close`,
  `exam_release`, `exam_convert`, `exam_folder_create`, `exam_folder_update`,
  `exam_folder_delete`, `exam_attempt_grade`, `exam_grading_import`.
- **Instance:** `instance_version_recorded`, `search_reindex`,
  `qbank_analysis_start`, `content_backup_started`, `content_backup_finished`,
  `content_backup_verified`, `create_webhook`, `delete_webhook`.

| Action | Logged when |
| --- | --- |
| `change_role` | Admin changes a user's role |
| `delete_user` | Admin deletes a user |
| `reset_password` | Admin resets a user's password |
| `revoke_sessions` | Admin revokes all sessions for a user |
| `create_content` | Any user creates a content object |
| `submit_content` | content_admin submits for review |
| `approve` | Admin approves pending content |
| `reject` | Admin rejects pending content |
| `publish_direct` | Admin publishes directly (skipping review) |
| `unpublish` | Admin reverts published → draft |
| `delete_content` | Admin deletes a content object |

The audit log is viewable at `/admin/audit` (admin only), with optional action filter and pagination (50 entries/page). Retention is 1 year (365 days), pruned by the hourly cron trigger.

### Audit log integrity

The audit log is append-only by application convention (no `UPDATE` or `DELETE` queries on `admin_audit` except the cron-driven retention prune). There is no cryptographic integrity guarantee — a malicious database admin could edit rows. If you need tamper-evident logging, consider streaming audit events to an external append-only store (e.g., AWS CloudTrail, GCP Audit Logs, or a separate D1 database with restricted access).

---

## 6. Cross-origin & transport security

### CORS

The Worker's CORS admits only the deployment's allowed set — `ALLOWED_ORIGIN` in `wrangler.toml` plus any `worker.origins` in the instance config — matched by exact string equality on a normalized origin, never a prefix or suffix. Requests carrying an `Origin` outside the set are rejected with HTTP 403 before any logic runs. A config entry that is not a bare https origin is dropped rather than widened, so a dropped `ALLOWED_ORIGIN` refuses every browser until it is fixed. Empty Origin (server-to-server / curl) is treated as the primary origin so the worker can be tested locally.

Multiple origins are supported through that allowed set (`ALLOWED_ORIGIN` plus `worker.origins`); every entry must be a bare https origin and is matched exactly.

### Security headers

Every JSON response includes:

| Header | Value | Purpose |
| --- | --- | --- |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains; preload` | Force HTTPS for 1 year, opt into HSTS preload list |
| `X-Content-Type-Options` | `nosniff` | Prevent MIME-type sniffing |
| `X-Frame-Options` | `DENY` | Prevent clickjacking via iframe |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Limit referrer leakage |
| `Cross-Origin-Opener-Policy` | `same-origin` | Isolate browsing context |
| `Cross-Origin-Resource-Policy` | `same-origin` | Prevent cross-origin reads |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), interest-cohort=()` | Disable unused browser APIs |
| `Cache-Control` | `no-store` (auth endpoints) | Prevent caching of sensitive responses |

**Exception — public content endpoints:** `GET /v1/content/<category>/<path>` and `GET /v1/content-manifests/<category>/manifest.json` override `Cross-Origin-Resource-Policy` to `cross-origin` so the Pages site (a different origin) can read R2-backed content cross-origin. They also set `Cache-Control: public` (`max-age=86400, immutable` for non-JSON/Markdown assets, `max-age=60` for JSON/Markdown) and are rate-limited like auth routes. See [`api-reference.md`](./api-reference.md) for details.

### TLS

Cloudflare and Vercel both terminate TLS at their edge with modern cipher suites and HTTP/3 support. Self-hosted deployments should use Caddy (which auto-provisions Let's Encrypt) or nginx with a strong config (Mozilla SSL Configuration Generator, "Intermediate" preset).

---

## 7. Rate limiting & abuse prevention

### In-Worker rate limiting

Auth endpoints are rate-limited per IP using an in-memory LRU bucket:

| Route pattern | Bucket | Limit | Window |
| --- | --- | --- | --- |
| `POST /v1/auth/login` | `auth:login` | 12 requests | 60s |
| `POST /v1/auth/register` | `auth:register` | 6 requests | 60s |
| `POST /v1/auth/reset/request` | `auth:reset` | 6 requests | 60s |
| `POST /v1/auth/reset/confirm` | `auth:reset` | 6 requests | 60s |
| `POST /v1/auth/google/consume` | `auth:google:consume` | 12 requests | 60s |
| `GET /v1/auth/username-available` | `auth:register` | 6 requests | 60s |
| `POST /v1/auth/refresh`, `POST /v1/auth/refresh-token` | `auth:refresh` | 30 requests | 60s |
| `POST /v1/analytics/events` | `analytics` / `analytics_user` | 12 requests | 60s |
| (all of the above combined) | `ip:global` | 600 requests | 60s |

Returns HTTP 429 with `{error: "Too many attempts. Please try again in a minute."}` when exceeded.

> **Caveat**: Cloudflare Workers recycle isolates, so in-memory rate limits are best-effort. For hard guarantees, front the Worker with Cloudflare Rate Limiting Rules in the dashboard (set up via `Rules → WAF → Rate limiting rules`).

### Turnstile (anti-bot)

Cloudflare Turnstile is optional but recommended for public deployments. Enable by:

1. Create a Turnstile widget at <https://dash.cloudflare.com/?to=/:account/turnstile>
2. Set `TURNSTILE_ENABLED="true"` in `wrangler.toml`
3. `npx wrangler secret put TURNSTILE_SECRET_KEY`
4. Set `turnstileSiteKey` in `public/osler.config.json`

When enabled, the registration / login / reset forms show the Turnstile widget and the Worker verifies the token before proceeding.

### PBKDF2 cost

The 100,000-iteration PBKDF2 is the per-guess cost the Worker CPU budget allows (see §3); the rate limit caps login at 12/min/IP and the per-account lockout bounds distributed guessing.

---

## 8. Data protection & privacy

### What's stored where

| Data | Local (IndexedDB) | Cloud (D1) | Cloud (R2) |
| --- | --- | --- | --- |
| QBank answers & sessions | ✅ | ✅ (sync) | — |
| Flashcard review records | ✅ | ✅ (sync) | — |
| Article highlights & notes | ✅ | — | — |
| User profile (username, email, display name) | — | ✅ | — |
| Password hash + salt | — | ✅ | — |
| OAuth identity links | — | ✅ | — |
| Access session | Per-tab sessionStorage (no cookie) | ✅ (hash only) | — |
| Refresh token | localStorage (30-day idle expiry) | ✅ (hash only) | — |
| Content objects (quiz/article/flashcard JSON) | ✅ (cached) | — | ✅ (admin-managed) |
| Admin audit log | — | ✅ | — |
| Exam attempts | — | ✅ (dedicated exams database) | — |

### Data export

Users can export their data via `GET /v1/account/export`. Returns:

```json
{
  "account": { "user": {...}, "providers": [...] },
  "progress": { "qbank": {...}, "flashcards": {...} },
  "exportedAt": 1234567890
}
```

This is the GDPR "right to data portability" — users can take their data with them.

### Data deletion

Users can self-delete via `DELETE /v1/account` (requires `confirm: "DELETE"` and password verification). Admins can delete a user's data via `DELETE /v1/admin/users/:id`; this action is recorded in `admin_audit`. Both paths delete the user's exam attempts from the dedicated exams database, along with sessions, progress, OAuth links, password reset tokens, and (for self-delete) content objects. Admin-driven deletes **reassign** content objects to the acting admin so published content stays live. The admin audit record is retained for the normal 365-day audit period after the target account is removed.

### Data retention

- Sessions: deleted after expiry (7 days) or revocation, pruned by hourly cron.
- Password reset tokens: 30 minutes.
- OAuth states & handoffs: 10 minutes.
- Admin audit log: 1 year.
- D1 database: retained until you delete it.
- R2 objects: retained until you delete them via the admin panel or `wrangler r2 object delete`.

### Backup & disaster recovery

- **D1**: the Instance Generator's table-by-table backup (`--no-schema` per table, leaving out `content_fts`, which the schema's triggers rebuild). A whole-database `wrangler d1 export` refuses this schema: it contains an FTS5 virtual table. See `docs/instance-backup-and-restore.md`.
- **R2**: Use `r2 object get` per object or write a script that walks the prefix tree
- **Self-hosted frontend**: retain source/configuration and a previous static build for rollback. Study progress is stored in each browser; back up D1/R2 when using the Cloudflare backend. Any separately built backend needs its own database backup plan.

Restore into the instance itself, after its migrations are applied; the procedure and its scratch rehearsal are in `docs/instance-backup-and-restore.md`. Do not rehearse a restore by exporting a production table into a second database: that copies real user rows, password hashes included, outside the instance.

---

## 9. Audit logging

See [§5 Admin panel security → Audit log](#5-admin-panel-security). The audit log is the primary forensic record for admin actions. Recommended review cadence:

- **Weekly**: scan the audit log for unexpected role changes or bulk user deletions.
- **Monthly**: confirm audit log entries match your change management records.
- **On suspicion**: filter by `actor_id` to see what a specific admin did.

The audit log is **not** a substitute for Cloudflare's own logs (Workers → Logs), which capture every request including rejected ones.

---

## 10. Dependency & supply chain security

### Frontend dependencies

Osler uses ~150 npm packages. All are pinned in `package-lock.json`. To audit for known vulnerabilities:

```bash
npm audit
npm audit --audit-level=high
```

To automatically merge Dependabot PRs, enable Dependabot security updates in your fork's GitHub settings.

### Worker dependencies

The Worker has two runtime dependencies (`range-parser`, `unpdf`); everything else is the Web Crypto API and the standard `fetch`. They are pinned in `cloudflare/worker/package-lock.json` like the frontend's. Dev dependencies (`wrangler`, `vitest`, TypeScript) run on your machine, not in the Worker.

### Subresource integrity

All scripts loaded from external CDNs (none currently, by design) would need SRI hashes. Osler bundles everything via Next.js's built-in webpack/turbopack, so there are no external script tags to worry about.

### Content Security Policy

The Cloudflare Pages deployment ships a static CSP in [`public/_headers`](../public/_headers) (generated by `scripts/build-csp-headers.mjs`): `default-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, and a `connect-src` allowlist for the Worker and the third-party APIs the app calls. It is static, not nonce-based — see the known limitation in §12. Self-hosted deployments that do not serve `public/_headers` (the Caddyfile does not) should mirror that policy in their own server config, adjusting `connect-src` for their Worker URL.

---

## 11. Operator hardening checklist

For production deployments, run through this checklist:

### Authentication & access

- [ ] `JWT_SECRET` is a 48+ byte random string (not a memorable password)
- [ ] The frontend is a static export — no server-side secrets; route gating is client-side (`RouteGuard`) and the security boundary is the Worker (bearer token required on every API call)
- [ ] `TURNSTILE_ENABLED=true` and `TURNSTILE_SECRET_KEY` configured
- [ ] First admin user promoted via D1 SQL (not via the API)
- [ ] Admin panel protected by Cloudflare Access (Zero Trust)
- [ ] At least 2 admin users (so you're not locked out if one leaves)
- [ ] Admin role changes are reviewed monthly via the audit log

### Network & transport

- [ ] `ALLOWED_ORIGIN` is the exact production origin (no wildcards)
- [ ] HTTPS enforced everywhere (Cloudflare/Vercel/Caddy handles this)
- [ ] HSTS preload list submitted at <https://hstspreload.org> (after confirming you won't drop HTTPS)
- [ ] Worker URL only reachable over HTTPS (Cloudflare enforces this by default)

### Data protection

- [ ] D1 backups scheduled (at least weekly) — the Instance Generator's table-by-table backup, not `wrangler d1 export`, which refuses this schema
- [ ] R2 backups scheduled if using admin content management
- [ ] Data retention policy documented (audit log: 1 year; sessions: 7 days; etc.)
- [ ] GDPR / FERPA / local data protection compliance reviewed by legal

### Monitoring

- [ ] `npm run tail` configured to ship Worker logs to a log aggregator (Logflare, Datadog, etc.)
- [ ] Alerts on HTTP 5xx rate spikes
- [ ] Alerts on rate-limit (429) spikes — may indicate brute-force attack
- [ ] Alerts on audit-log `delete_user` or `change_role` actions

### Incident response

- [ ] Documented runbook for "suspected JWT_SECRET leak" → rotate secret, all sessions invalidated
- [ ] Documented runbook for "suspected admin compromise" → audit log review, demote suspect admin, reset passwords of recently-changed users
- [ ] Documented runbook for "D1 leak" → mandatory password reset for all users, rotate `JWT_SECRET`
- [ ] Contact email for security reports published in [`SECURITY.md`](../.github/SECURITY.md)

---

## 12. Known limitations

These are conscious trade-offs or items on the roadmap:

- **No IP-based geo-blocking**: Workers don't expose geo data without a paid plan. Use Cloudflare's IP Access Rules in the dashboard if you need to block specific regions.
- **No 2FA / TOTP**: The admin role relies on a single password. To add a second factor, put the admin panel behind Cloudflare Access (which supports TOTP, WebAuthn, etc.).
- **Email verification gate**: signup takes an optional email address (for password recovery) — accounts can be created without one, but an account that sets one must verify it: emailed signups get no session until they click the link, and password sign-in stays blocked while unverified (a fresh link goes out with the rejection). Mass-registered bot accounts stay inert with no session. Username-only accounts have nothing to verify and are unaffected; Google-provisioned accounts are stamped at link time. Unverified addresses also still block Google sign-in linking (anti-account-jacking guard).
- **An admin cannot move a student's address**: there is no route that changes another account's email. An account with no password (created through Google) proves its address with a code before the address moves, and an instance with no email provider therefore cannot move it at all — the app refuses and says so rather than promising a code it cannot send. The supported workaround is to set a password; the shape a route would need is in [`admin-guide.md`](./admin-guide.md#a-students-email-address-there-is-no-button-and-why).
- **No per-content ACLs**: All `content_admin` users see all published content. For per-content ACLs, you'd need to extend the schema with a `content_acl` table.
- **In-memory rate limiting**: Best-effort, not durable across isolate restarts. Front with Cloudflare Rate Limiting Rules for hard guarantees.
- **Login lockout is per identifier+IP, and its rows do not decay**: eight consecutive failures lock that pair for 15 minutes, so a distributed attacker rotating addresses gets eight guesses per address against one account (the per-IP bucket and optional Turnstile are the other bounds; an account-wide lock would let anyone lock a victim out). Failure rows that never reach the lock are not pruned — pruning them would set a failure-decay window, which is an operator/product decision, not a cleanup. Identifiers longer than any account can have (254 chars) are never stored.
- **No field-level encryption**: D1 columns are stored in plaintext (except password hashes). For sensitive data (e.g., student PII beyond email), encrypt at the application layer.
- **CSP is static, not nonce-based**: the Cloudflare Pages deployment does ship a Content-Security-Policy, as a static header in [`public/_headers`](../public/_headers), so this is not an unprotected surface. It cannot carry a per-request nonce because the frontend is a static export with no runtime to generate one, and `script-src` therefore allows `'self' 'unsafe-inline' 'unsafe-eval'` alongside the Turnstile and YouTube hosts. Tightening that means serving pages from something that can mint a nonce per request. The self-hosted Caddyfile does not send a CSP at all, so an operator running the frontend behind Caddy should mirror the `public/_headers` policy in their own server config.
- **Audit log is not tamper-evident**: A malicious DB admin could edit rows. Stream to an external append-only store if you need tamper evidence.

If any of these limitations are deal-breakers for your deployment, open an issue to discuss — most are within reach of a focused PR.
