# Osler Cloud Worker — API Reference

This is the complete HTTP API reference for the Osler Cloud Worker backend (`cloudflare/worker/src/index.ts`). Osler is a local-first medical study platform (QBank, flashcards, OSCE practice, written-question practice, library, videos) with an optional Cloudflare Worker account backend supporting email/password and Google Sign-In, cross-device progress sync, role-based admin, and an R2-backed content workflow.

> **Source:** `cloudflare/worker/src/index.ts`
> **Staying accurate:** `node scripts/extract-admin-routes.js` prints the live admin route table (method, path, auth tier) straight from the Worker source. Run it after touching a route and reconcile this document against it.
> **Related guides:** [`cloudflare-backend.md`](./cloudflare-backend.md) · [`hosting.md`](./hosting.md) · [`security.md`](./security.md) · [`environment.md`](./environment.md)

---

## Table of Contents

1. [Conventions](#1-conventions)
   - [Base URL & routing](#base-url--routing)
   - [Authentication](#authentication)
   - [Request & response format](#request--response-format)
   - [Security headers](#security-headers)
   - [CORS](#cors)
   - [Rate limiting](#rate-limiting)
   - [Errors](#errors)
2. [Session token lifecycle](#2-session-token-lifecycle)
3. [Public endpoints](#3-public-endpoints)
   - [GET /v1/health](#get-v1health)
   - [GET /v1/content/\<category\>/\<path\>](#get-v1contentcategorypath)
   - [GET /v1/content-manifests/\<category\>/manifest.json](#get-v1content-manifestscategorymanifestjson)
   - [POST /v1/auth/register](#post-v1authregister)
   - [POST /v1/auth/login](#post-v1authlogin)
   - [GET /v1/auth/username-available](#get-v1authusername-available)
   - [GET /v1/auth/google/start](#get-v1authgooglestart)
   - [GET /v1/auth/google/callback](#get-v1authgooglecallback)
   - [POST /v1/auth/google/consume](#post-v1authgoogleconsume)
   - [POST /v1/auth/reset/request](#post-v1authresetrequest)
   - [POST /v1/auth/reset/confirm](#post-v1authresetconfirm)
4. [Authenticated user endpoints](#4-authenticated-user-endpoints)
   - [POST /v1/auth/logout](#post-v1authlogout)
   - [POST /v1/auth/refresh](#post-v1authrefresh)
   - [GET /v1/auth/me](#get-v1authme)
   - [PATCH /v1/account](#patch-v1account)
   - [POST /v1/account/password](#post-v1accountpassword)
   - [GET /v1/account/export](#get-v1accountexport)
   - [DELETE /v1/account](#delete-v1account)
5. [Sync endpoints](#5-sync-endpoints)
   - [GET /v1/sync](#get-v1sync)
   - [PUT /v1/sync](#put-v1sync)
6. [Admin endpoints](#6-admin-endpoints)
   - [Roles & capabilities](#roles--capabilities)
   - [GET /v1/admin/me](#get-v1adminme)
   - [GET /v1/admin/stats](#get-v1adminstats)
   - [GET /v1/admin/audit](#get-v1adminaudit)
   - [GET /v1/admin/users](#get-v1adminusers)
   - [GET /v1/admin/users/:id](#get-v1adminusersid)
   - [PATCH /v1/admin/users/:id](#patch-v1adminusersid)
   - [DELETE /v1/admin/users/:id](#delete-v1adminusersid)
   - [POST /v1/admin/users/:id/reset-password](#post-v1adminusersidreset-password)
   - [PATCH /v1/admin/users/:id/email-verification](#patch-v1adminusersidemail-verification)
   - [GET /v1/admin/users/:id/sessions](#get-v1adminusersidsessions)
   - [DELETE /v1/admin/users/:id/sessions](#delete-v1adminusersidsessions)
   - [GET /v1/admin/content](#get-v1admincontent)
   - [GET /v1/admin/content/pending](#get-v1admincontentpending)
   - [POST /v1/admin/content](#post-v1admincontent)
   - [GET /v1/admin/content/:id](#get-v1admincontentid)
   - [PUT /v1/admin/content/:id/draft](#put-v1admincontentiddraft)
   - [POST /v1/admin/content/:id/submit](#post-v1admincontentidsubmit)
   - [POST /v1/admin/content/:id/approve](#post-v1admincontentidapprove)
   - [POST /v1/admin/content/:id/reject](#post-v1admincontentidreject)
   - [POST /v1/admin/content/:id/publish](#post-v1admincontentidpublish)
   - [POST /v1/admin/content/:id/unpublish](#post-v1admincontentidunpublish)
   - [GET /v1/admin/content/:id/diff](#get-v1admincontentiddiff)
   - [DELETE /v1/admin/content/:id](#delete-v1admincontentid)
   - [Content Studio & R2 endpoints](#content-studio--r2-endpoints)
   - [Support ticket endpoints](#support-ticket-endpoints)
   - [Email endpoints](#email-endpoints)
   - [Analytics endpoints](#analytics-endpoints)
   - [Instance endpoints](#instance-endpoints)
   - [Additional admin endpoints](#additional-admin-endpoints)
   - [Curriculum endpoints](#curriculum-endpoints)
6.1. [Plugin & Anki endpoints](#61-plugin--anki-endpoints)
7. [Common error patterns & how to handle them](#7-common-error-patterns--how-to-handle-them)
8. [Revision history](#8-revision-history)

---

## 1. Conventions

### Base URL & routing

All API routes are prefixed with `/v1`. The version prefix is fixed; there is no unversioned alias. Any path that does not match a known route returns `404 {"error":"Not found"}`.

```
https://<your-worker-domain>.workers.dev/v1/...
```

Where `<your-worker-domain>` is the domain you deployed the Worker to (set as `WORKER_URL` in `wrangler.toml`). For local development with `wrangler dev`, use `http://127.0.0.1:8787`.

### Authentication

Authenticated requests carry a single header:

```
Authorization: Bearer <token>
```

The token is the `token` field from any session-issuing response (`/v1/auth/register`, `/v1/auth/login`, `/v1/auth/google/consume`, `/v1/account/password`). Tokens are HMAC-SHA-256 signed and validated server-side against the `sessions` table on every authenticated request — see [Session token lifecycle](#2-session-token-lifecycle).

Public endpoints (`/v1/health`, `/v1/content/*`, `/v1/content-manifests/*`, the `/v1/auth/*` family except `logout`, and the Google OAuth `start`/`callback` redirects) do not require a token.

### Request & response format

- **Request body** for `POST`/`PUT`/`PATCH`/`DELETE` routes is JSON (`Content-Type: application/json`), with **one exception**: `PUT /v1/admin/content/:id/draft` accepts a raw text body (see that endpoint for details).
- **Request body size cap**: 1,000,000 bytes per request for JSON parsers. Draft bodies may be up to 1,000,000 bytes (1 MB). Sync documents are capped at 900,000 UTF-8 bytes each.
- **Response body**: always JSON, with `Content-Type: application/json; charset=utf-8`. Even errors. Empty bodies are never returned.
- **Encoding**: UTF-8 throughout. Multi-byte characters in sync documents are measured by byte length (`new TextEncoder().encode(...).length`), not character count, to enforce the 900 KB cap correctly.
- **Dates & timestamps**: all timestamps are integers representing Unix epoch milliseconds (`Date.now()`-style). Example: `1735000000000`.

### Security headers

Every JSON response includes the following security headers:

| Header | Value |
| --- | --- |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains; preload` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), interest-cohort=()` |
| `Cache-Control` | `no-store` for authenticated responses (see below) |
| `Access-Control-Allow-Origin` | Echoed request `Origin` (or `ALLOWED_ORIGIN` for server-to-server) |
| `Access-Control-Allow-Methods` | `GET, POST, PUT, PATCH, DELETE, OPTIONS` |
| `Access-Control-Allow-Headers` | `authorization, content-type` |
| `Access-Control-Max-Age` | `86400` |
| `Vary` | `Origin` |

`Cache-Control` is set to:

- `no-store` — for all authenticated responses, `/v1/auth/username-available`, and all error responses.
- `public, max-age=60` — for `GET /v1/health`, `GET /v1/cohorts`, `GET /v1/config`, `GET /v1/curriculum` and the public content endpoints' JSON/Markdown responses. The health/cohorts/config/curriculum/content-version responses also carry a weak `ETag`, so a revalidation with `If-None-Match` answers `304` instead of re-sending the document, and the first four are held in the Worker's edge cache (Cache API, canonical cohort-scoped keys, misses coalesced) so a boot herd costs one origin read per PoP per minute. `HEAD` mirrors `GET` headers with no body on health/cohorts/config/curriculum/content-version.
- `public, max-age=86400, immutable` — for the public content endpoints' non-JSON/Markdown assets (images, PDFs, video, CSS/JS).

**CORP exception:** the public content endpoints (`/v1/content/*`, `/v1/content-manifests/*`) override `Cross-Origin-Resource-Policy` to `cross-origin` (the default is `same-origin`) so the Pages site — a different origin — can read R2-backed content. All other endpoints keep `CORP: same-origin`.

OAuth redirect responses (302s from `/v1/auth/google/start` and `/v1/auth/google/callback`) do not carry the JSON security headers because they are not JSON; they rely on the browser to follow the redirect.

### CORS

The Worker answers on any origin in its allowed set. `ALLOWED_ORIGIN` (set in `wrangler.toml`) is the deployment's primary origin and is always in the set; a deployment serving more than one hostname adds the rest under `worker.origins` in the instance config document (see [cohort-tenancy.md](cohort-tenancy.md#subdomains)). Requests carrying an `Origin` header outside that set are rejected with `403 {"error":"Origin is not allowed"}` before any logic runs.

The comparison is exact string equality on a normalized origin, never a prefix or suffix match, and an entry that is not a bare origin — a path, a query, plain http on a public host, or a host with no scheme — is dropped rather than widened into something that matches more than the operator meant. A dropped `ALLOWED_ORIGIN` leaves the set empty, which admits nothing: browser requests get the `403` above, and requests with no `Origin` header get `503 {"error":"ALLOWED_ORIGIN must use https for a public host"}`. Loopback (`localhost`, `127.0.0.1`, `[::1]`) is exempt from the https rule so `wrangler dev` works.

**Empty Origin** (server-to-server calls, curl without `Origin`) is treated as the primary origin so you can exercise the API from scripts. Browsers always send `Origin` on cross-origin requests.

`OPTIONS` preflight requests get an empty `204 No Content` response with the CORS headers and never reach route logic.

### Rate limiting

Auth-sensitive routes are rate-limited per IP using an in-memory LRU. Cloudflare Workers recycle isolates so this is **best-effort**; for hard guarantees, front the Worker with Cloudflare Rate Limiting Rules in the dashboard.

| Bucket | Limit | Window | Routes |
| --- | --- | --- | --- |
| `auth:login` | 12 | 60s | `POST /v1/auth/login` |
| `auth:register` | 6 | 60s | `POST /v1/auth/register`, `GET /v1/auth/username-available` |
| `auth:reset` | 6 | 60s | `POST /v1/auth/reset/request`, `POST /v1/auth/reset/confirm` |
| `auth:google:consume` | 12 | 60s | `POST /v1/auth/google/consume` |
| `auth:refresh` | 30 | 60s | `POST /v1/auth/refresh` |
| `admin` | 600 | 60s | `POST /v1/admin/*` content management |
| `ip:global` | 600 | 60s | All rate-limited routes combined |

When any bucket is exceeded, the response is `429 Too Many Requests`:

```json
{ "error": "Too many attempts. Please try again in a minute." }
```

The exact wording varies slightly per route (`"Too many login attempts..."`, `"Too many registration attempts..."`, `"Too many reset attempts..."`, `"Too many attempts"`). Clients should treat any `429` from these routes as a rate-limit hit and back off for at least 60 seconds.

The LRU drops its ~100 oldest entries when the map grows past 2,000 entries, so per-IP tracking does not unboundedly grow memory.

### Errors

All errors return JSON of the form:

```json
{ "error": "Human-readable message" }
```

Common status codes:

| Status | Meaning | Example trigger |
| --- | --- | --- |
| `400` | Invalid input (validation error) | Malformed JSON, invalid username, weak password, missing `confirm: "DELETE"` |
| `401` | Authentication required or invalid credentials | Missing/expired/revoked bearer token, wrong password on login |
| `403` | Authenticated but forbidden | Wrong role (e.g. `student` calling `/v1/admin/*`), `content_admin` reading another user's draft, disallowed `Origin` |
| `404` | Resource not found | Unknown route, unknown user/content ID, content object not in DB |
| `409` | Conflict | Duplicate username or email on register / account update |
| `429` | Rate limited | Per-IP or per-bucket limit exceeded |
| `500` | Internal server error | Unexpected exception (logged via `console.error` to Worker logs) |
| `503` | Service unavailable | `DB`/`JWT_SECRET` not configured, Google Sign-In not configured, R2 (`CONTENT`) not bound |

The 500 path inspects the exception message and returns `400` with the raw message if it looks like a user error (contains "Invalid", "too large", "required", or "already in use"); otherwise it logs the error and returns `{"error":"Internal server error"}`.

---

## 2. Session token lifecycle

Sessions are HMAC-SHA-256 signed tokens stored server-side in the D1 `sessions` table. The format is:

```
<base64url(payload)>.<base64url(hmac-sha256(payload, JWT_SECRET))>
```

where `payload` is a JSON object:

```json
{
  "sub": "user-uuid",
  "sid": "session-uuid",
  "role": "student",
  "exp": 1735000000
}
```

- `sub` — user ID (matches `users.id`)
- `sid` — session ID (matches `sessions.id`, used for revocation lookups)
- `role` — `student` / `content_admin` / `admin` (snapshot at issuance; role changes do not retro-actively change existing tokens)
- `exp` — Unix epoch **seconds** (not ms) at which the token expires

**Validation on every authenticated request** (`requireUser`):

1. Split token on `.`. Reject if either half is missing.
2. Recompute HMAC-SHA-256 of the payload using `JWT_SECRET` and constant-time compare with the signature. Reject on mismatch.
3. Decode payload, ensure `sub` and `sid` are present and `exp * 1000 > Date.now()`.
4. Look up the session row by `sid` and SHA-256 of the full token (so a leaked `sessions` table cannot be replayed without also knowing `JWT_SECRET`).
5. Ensure `revoked_at IS NULL` and `expires_at > now()`.
6. Return the joined `users` row.

### Lifespan & limits

| Property | Value |
| --- | --- |
| Session TTL | 7 days (`SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000`) |
| Max sessions per user | 12 (`MAX_SESSIONS_PER_USER`) |
| Cleanup | Hourly cron prunes sessions where `expires_at < now()` OR `revoked_at IS NOT NULL` |

When a user issues a 13th session, the oldest currently-active session is revoked to make room — users stay signed in on their newest devices.

### Revocation

Sessions are revoked in the following scenarios:

| Trigger | Effect |
| --- | --- |
| `POST /v1/auth/logout` | Current session revoked |
| `POST /v1/auth/refresh` | Presented session revoked, fresh session issued (rotation) |
| `POST /v1/account/password` | All OTHER sessions for the user revoked (the current one is preserved and a new one is issued); MCP/api tokens revoked and pending codes/links deleted |
| `POST /v1/auth/reset/confirm` | ALL sessions for the user revoked; MCP/api tokens revoked and pending codes/links deleted |
| `POST /v1/admin/users/:id/reset-password` | ALL sessions for the target user revoked; MCP/api tokens revoked and pending codes/links deleted |
| `DELETE /v1/admin/users/:id/sessions` | ALL active sessions, refresh tokens and MCP/api tokens for the target user revoked |
| `DELETE /v1/admin/users/:id` | Sessions deleted along with the user (cascade) |
| `DELETE /v1/account` | Sessions deleted along with the user (cascade) |
| Session cap exceeded on new login | Oldest N sessions revoked to maintain cap of 12 |

Revoked sessions are not deleted immediately — they are kept until the next cron run so admins can audit the revocation event via `GET /v1/admin/users/:id/sessions` (which returns revoked and expired sessions too).

### Token storage on the client

The frontend stores access session tokens only in per-tab `sessionStorage`. An opaque refresh token in `localStorage` lets a new tab or browser restart obtain its own access token; the refresh token expires after 30 days without use and successful access-token refreshes extend that idle window. See [`security.md`](./security.md#session-storage-client) for the storage model and trade-offs.

Separately, route gating is enforced client-side by `RouteGuard` (see [`security.md`](./security.md#route-gating-client-side-no-middleware)) — there is no httpOnly cookie and no `/api/auth/session` route, since the frontend is a static export with no server runtime.

---

## 3. Public endpoints

Public endpoints do not require a bearer token. Several (register, login, reset) accept an optional `turnstileToken` field that is verified against Cloudflare Turnstile when `TURNSTILE_ENABLED=true`.

### GET /v1/health

Liveness probe and feature-capability advertisement. Used by the frontend at boot to decide which sign-in options to show.

- **Auth**: none
- **Cache**: `Cache-Control: public, max-age=60` with a weak `ETag`; held in the Worker's edge cache for 60 seconds (the handler still runs on a hit, so it still proves the Worker is up — only the config read behind `emailCodeEnabled` is skipped) and a matching `If-None-Match` answers `304`.
- **Rate limit**: none

#### Query parameters

None.

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/health
```

#### Example success response (200)

```json
{
  "ok": true,
  "googleEnabled": true,
  "turnstileEnabled": false
}
```

`googleEnabled` is `true` only when `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `WORKER_URL` are all set. `turnstileEnabled` mirrors the `TURNSTILE_ENABLED` env var (string `"true"`).

#### Errors

This endpoint has no expected error responses in normal operation. If `DB` or `JWT_SECRET` are not configured (the Worker is misconfigured), the global pre-check returns `503 {"error":"Worker is not configured"}`.

---

### GET /v1/content/<category>/<path>

Serves a single R2-backed content file to the frontend cross-origin. Used when the app is configured to read content from the cloud backend (via `cloud.apiUrl`) instead of the static `public/osler-content/` folder.

- **Auth**: none
- **Cache**: `Cache-Control: public, max-age=86400, immutable` for non-JSON/Markdown assets (images, PDFs, video, CSS/JS); `Cache-Control: public, max-age=60` for `.json` and `.md` files.
- **Rate limit**: `content` bucket — 240 req/min per IP (shared global cap; see [Rate limiting](#rate-limiting)).
- **CORP**: `Cross-Origin-Resource-Policy: cross-origin` — overrides the `same-origin` default so the Pages site can read the body.

#### Path parameters

| Parameter | Description |
| --- | --- |
| `category` | Content category — one of `qbank`, `flashcard`, `osce`, `library`, `videos`. |
| `path` | Path of the file within the category, e.g. `Cardiology/questions.json` or `Heart/images/diagram.png`. Double slashes are collapsed. |

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/content/qbank/Cardiology/questions.json
```

#### Example success response (200)

Raw file bytes with the correct `Content-Type` (inferred from the extension, e.g. `application/json`, `image/png`, `application/pdf`) plus the CORS and security headers above.

#### Errors

- `404 {"error":"Not found"}` — the key does not exist in the `content-files/` R2 bucket.
- `503 {"error":"Content storage not configured"}` — the `CONTENT` R2 binding is missing.
- `429 {"error":"Too many requests"}` — rate limit exceeded.

---

### GET /v1/content-manifests/<category>/manifest.json

Serves a single generated manifest file from R2. Manifests map a category's folder tree and are produced by the content-publishing workflow; the frontend fetches them to build the content tree.

- **Auth**: none
- **Cache**: `Cache-Control: public, max-age=60`.
- **Rate limit**: `content` bucket — 240 req/min per IP (see [Rate limiting](#rate-limiting)).
- **CORP**: `Cross-Origin-Resource-Policy: cross-origin`.

#### Path parameters

| Parameter | Description |
| --- | --- |
| `category` | Content category — one of `qbank`, `flashcard`, `osce`, `library`, `videos`. |

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/content-manifests/qbank/manifest.json
```

#### Example success response (200)

The category's `manifest.json` (the same shape `npm run generate-manifests` produces for the static folder). Double slashes in the path are collapsed.

#### Errors

- `404 {"error":"Not found"}` — the manifest does not exist in the `content-manifests/` R2 bucket.
- `503 {"error":"Content storage not configured"}` — the `CONTENT` R2 binding is missing.

---

### GET /v1/curriculum

The instance's **curriculum sheet**: the admin-defined folder → lecture
tree (Study Tracker's import source), served from its dedicated R2 file
(`_osler.curriculum.json`). When the instance has never written one, the
section embedded in `osler.config.json` (if any) is served instead, so
legacy instances keep working; an instance with neither returns empty
arrays.

- **Auth**: none
- **Cache**: `Cache-Control: public, max-age=60` with a weak `ETag`; a matching `If-None-Match` answers `304` with no body, on an edge-cache hit and on a miss. `HEAD` answers the same headers with no body (as do `HEAD /v1/health`, `HEAD /v1/config` and `HEAD /v1/content-version`).
- **Rate limit**: `public:metadata` bucket, charged on an edge-cache miss only.
- **Errors**: `503 {"error":"Content storage not configured"}` when the `CONTENT` R2 binding is missing.

```bash
curl -s https://osler-cloud.example.workers.dev/v1/curriculum
```

```json
{
  "tracks": [],
  "tree": [ { "type": "folder", "id": "cf-1", "name": "Cardiology", "children": [ { "type": "lecture", "id": "cl-1", "name": "Heart Failure", "links": [], "todos": [] } ] } ],
  "updatedAt": 1794150000000,
  "updatedBy": null
}
```

---

### POST /v1/auth/register

Create a new student-tier account with username + password (and optionally email). On success, immediately issues a session token so the client does not need a separate login step.

- **Auth**: none
- **Body**: JSON
- **Rate limit**: `auth:register` (6/min/IP) + global cap (600/min/IP)
- **Turnstile**: optional `turnstileToken` field, verified only when `TURNSTILE_ENABLED=true`

#### Request body schema

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `username` | string | yes | Matches `/^[a-zA-Z0-9_.-]{3,32}$/` (3–32 chars; letters, digits, `.`, `_`, `-`) |
| `password` | string | yes | 10–200 chars; must contain at least **2** of: lowercase, uppercase, digit, symbol |
| `email` | string | no | Must match `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` and be ≤254 chars; stored lowercased. Required when the instance sets `worker.access.requireEmail` (see [invite-only-mode.md](./invite-only-mode.md#requiring-an-email)) |
| `displayName` | string | no | Trimmed and truncated to 80 chars; defaults to `username` |
| `turnstileToken` | string | no | Required only when Turnstile is enabled |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/auth/register \
  -H "content-type: application/json" \
  -d '{
    "username": "medstudent2025",
    "email": "alice@medschool.edu",
    "displayName": "Alice (MS2)",
    "password": "Cardiology#2025"
  }'
```

#### Example success response (201 Created)

```json
{
  "token": "eyJhbGciOiJIUzI1NiJ9.aeyJzdWIiOi...",
  "expiresAt": 1735606400000,
  "user": {
    "id": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
    "username": "medstudent2025",
    "displayName": "Alice (MS2)",
    "role": "student",
    "email": "alice@medschool.edu"
  }
}
```

#### Example error responses

Invalid input — `400`:

```json
{ "error": "Invalid registration details" }
```

No email address, on an instance that requires one — `400`. The refusal comes before Turnstile and before any invite is claimed, so it spends neither:

```json
{ "error": "An email address is required to create an account on this instance", "code": "email_required" }
```

Turnstile failed — `400`:

```json
{ "error": "Verification failed" }
```

Duplicate username or email — `409`:

```json
{ "error": "That username or email is already in use" }
```

Rate limited — `429`:

```json
{ "error": "Too many registration attempts. Please try again in a minute." }
```

---

### POST /v1/auth/login

Authenticate with username **or** email plus password.

- **Auth**: none
- **Body**: JSON
- **Rate limit**: `auth:login` (12/min/IP) + global cap
- **Turnstile**: optional

#### Request body schema

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `identifier` | string | yes | Username or email; case-insensitive match against both columns |
| `password` | string | yes | Must pass the standard password shape check (10+ chars, 2+ classes) — used here only as a quick-reject; the actual check is the PBKDF2 hash compare |
| `turnstileToken` | string | no | Required only when Turnstile is enabled |

> **Enumeration protection**: the response is identical whether the username is unknown or the password is wrong. Both return `401 {"error":"Invalid username or password"}`. Do not change the client UX based on which field failed.

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/auth/login \
  -H "content-type: application/json" \
  -d '{
    "identifier": "alice@medschool.edu",
    "password": "Cardiology#2025"
  }'
```

#### Example success response (200 OK)

```json
{
  "token": "eyJhbGciOiJIUzI1NiJ9.aeyJzdWIiOi...",
  "expiresAt": 1735606400000,
  "user": {
    "id": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
    "username": "medstudent2025",
    "displayName": "Alice (MS2)",
    "role": "student",
    "email": "alice@medschool.edu"
  }
}
```

#### Example error responses

Bad credentials (or unknown user) — `401`:

```json
{ "error": "Invalid username or password" }
```

Turnstile failed — `400`:

```json
{ "error": "Verification failed" }
```

Rate limited — `429`:

```json
{ "error": "Too many login attempts. Please try again in a minute." }
```

---

### GET /v1/auth/username-available

Live check whether a username is available for registration. Used by the signup form to give instant feedback as the user types.

- **Auth**: none
- **Rate limit**: `auth:register` (shares bucket with registration) + global cap
- **Cache**: `no-store` — always returns fresh data

#### Query parameters

| Name | Type | Required | Constraints |
| --- | --- | --- | --- |
| `username` | string | yes | Validated against `/^[a-zA-Z0-9_.-]{3,32}$/`; invalid usernames always return `{available:false}` |

#### Example request

```bash
curl -s "https://osler-cloud.example.workers.dev/v1/auth/username-available?username=medstudent2025"
```

#### Example success response (200 OK)

Available:

```json
{ "available": true }
```

Taken:

```json
{ "available": false }
```

Invalid format (also 200, not 400 — so the client can use the same code path):

```json
{ "available": false }
```

#### Example error responses

Rate limited — `429`:

```json
{ "error": "Too many attempts" }
```

---

### GET /v1/auth/google/start

Initiate the Google OAuth 2.0 redirect flow. Generates a state + nonce, persists them to the `oauth_states` table with a 10-minute TTL, and redirects the browser to Google's consent screen.

- **Auth**: none
- **Rate limit**: none
- **Response**: `302 Found` with `Location` header pointing at Google (or an error JSON if Google Sign-In is not configured)

#### Query parameters

| Name | Type | Required | Constraints |
| --- | --- | --- | --- |
| `returnTo` | string | yes | Must be a parseable URL whose `origin` is in the Worker's allowed set — `ALLOWED_ORIGIN` or one of `worker.origins` — matched by exact string equality after normalization. Used to redirect the user back to the app after the OAuth round-trip, so a student who started on a cohort's hostname lands back on that hostname. |

#### Example request

```bash
curl -s -o /dev/null -w "%{http_code} %{redirect_url}\n" -G \
  "https://osler-cloud.example.workers.dev/v1/auth/google/start" \
  --data-urlencode "returnTo=https://osler.example.pages.dev/settings"
```

#### Example success response (302)

```
HTTP/2 302
location: https://accounts.google.com/o/oauth2/v2/auth?client_id=...&redirect_uri=...&response_type=code&scope=openid+email+profile&state=...&nonce=...&prompt=select_account
```

The OAuth scope is `openid email profile` and `prompt=select_account` is sent so users with multiple Google accounts get a chooser.

#### Example error responses

Google Sign-In not configured — `503`:

```json
{ "error": "Google sign-in is not configured" }
```

Missing or invalid `returnTo` — `400`:

```json
{ "error": "Invalid return URL" }
```

The same `400` is returned if `returnTo`'s origin is not in the allowed set (`ALLOWED_ORIGIN` or one of `worker.origins`).

---

### GET /v1/auth/google/callback

OAuth 2.0 redirect endpoint. Google sends the user back here with `?state=&code=` after they consent. The Worker verifies the state, exchanges the code for an ID token, verifies the ID token (RS256 signature, audience, issuer, expiry, nonce, `email_verified`), creates or links the user, generates a single-use handoff ticket, and redirects the browser back to the original `returnTo` URL with `?cloudAuth=<ticket>` appended.

- **Auth**: none
- **Rate limit**: none (state is single-use so brute-force is infeasible)
- **Response**: `302 Found`

This endpoint is **never called directly by clients**. It is the OAuth redirect URI registered with Google. Set Google Cloud Console's Authorized Redirect URI to:

```
https://<your-worker-domain>.workers.dev/v1/auth/google/callback
```

#### Query parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `state` | string | yes | The opaque state token issued by `/v1/auth/google/start`. Single-use. |
| `code` | string | yes | The authorization code from Google. |

#### Example success response (302)

On success:

```
HTTP/2 302
location: https://osler.example.pages.dev/?cloudAuth=<handoff-ticket>
```

The handoff ticket is a single-use, 5-minute-TTL opaque string. The frontend extracts it from the URL and submits it to `POST /v1/auth/google/consume` to obtain a real session token.

#### Example error responses

There are no JSON error responses — on any failure (missing state, expired state, bad code, ID-token verification failure), the Worker redirects to:

```
<request origin>/?cloudAuthError=google
```

(that is the `Origin` the request carried, so a student on a cohort's hostname stays on it; without an `Origin` header it is the primary `ALLOWED_ORIGIN`). Or `<returnTo>/?cloudAuthError=google` if state was valid but the token exchange failed. The frontend shows a generic "Google sign-in failed" message and lets the user retry.

---

### POST /v1/auth/google/consume

Exchange the single-use handoff ticket (obtained from the OAuth callback redirect) for a real session token.

- **Auth**: none
- **Body**: JSON
- **Rate limit**: `auth:google:consume` (12/min/IP) + global cap

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `ticket` | string | yes | The opaque ticket from the `?cloudAuth=` query param |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/auth/google/consume \
  -H "content-type: application/json" \
  -d '{"ticket":"a3f8c1d2...e9b4f6a7"}'
```

#### Example success response (200 OK)

```json
{
  "token": "eyJhbGciOiJIUzI1NiJ9.aeyJzdWIiOi...",
  "expiresAt": 1735606400000,
  "user": {
    "id": "b2c1d0e9-...",
    "username": "alice-smith",
    "displayName": "Alice Smith",
    "role": "student",
    "email": "alice@gmail.com"
  }
}
```

#### Example error responses

Invalid, expired, or already-used ticket — `400`:

```json
{ "error": "This sign-in link is invalid or expired" }
```

Rate limited — `429`:

```json
{ "error": "Too many attempts. Please try again in a minute." }
```

---

### POST /v1/auth/reset/request

Request a password reset email. **Always returns `200 {"ok":true}` regardless of whether the email exists in the system**, to prevent email enumeration. The actual email is sent only if (a) the email matches a user, (b) Resend is configured, and (c) Turnstile passes (when enabled).

- **Auth**: none
- **Body**: JSON
- **Rate limit**: `auth:reset` (shares bucket with `/v1/auth/reset/confirm`) + global cap

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `email` | string | yes | Validated with the standard email regex |
| `turnstileToken` | string | no | Required only when Turnstile is enabled |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/auth/reset/request \
  -H "content-type: application/json" \
  -d '{"email":"alice@medschool.edu"}'
```

#### Example success response (200 OK)

```json
{ "ok": true }
```

(Identical whether or not the email exists, and whether or not Resend is configured.)

#### Email contents

If the email matches a user and Resend is configured, the Worker sends an HTML email from `EMAIL_FROM` with subject "Reset your Osler password" containing a link of the form:

```
<APP_ORIGIN>/?reset=<token>
```

The token is a single-use, 30-minute-TTL opaque string (sha256-hashed in the `password_reset_tokens` table). The user clicks the link, the frontend extracts `?reset=`, and the user is prompted for a new password which is submitted to `POST /v1/auth/reset/confirm`.

**Security contract:**

- Requesting a new reset **revokes all prior outstanding reset links** for that account — a compromised old link dies the moment a new one is requested.
- A **send failure is swallowed** (logged server-side). The endpoint still returns `{ ok: true }` so a Resend outage can't turn the always-identical response into an account-existence oracle.
- The frontend **strips the `?reset=` token from the URL** once consumed, so the bearer credential doesn't linger in history, bookmarks, or referrers.
- Confirm additionally requires a fresh Turnstile challenge and revokes every active session for the account.

#### Example error responses

Rate limited — `429`:

```json
{ "error": "Too many reset attempts. Please try again in a minute." }
```

---

### POST /v1/auth/reset/confirm

Confirm a password reset by submitting the token (from the email link) and a new password.

- **Auth**: none
- **Body**: JSON
- **Rate limit**: `auth:reset` (shares bucket with `/v1/auth/reset/request`) + global cap

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `token` | string | yes | The opaque token from the email link |
| `password` | string | yes | Must pass standard password policy (10–200 chars, 2+ character classes) |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/auth/reset/confirm \
  -H "content-type: application/json" \
  -d '{
    "token": "a3f8c1d2e9b4f6a7...",
    "password": "NewCardiology#2025"
  }'
```

#### Example success response (200 OK)

```json
{ "ok": true }
```

Side effects:

1. The user's password hash is updated.
2. The reset token is marked used (cannot be replayed).
3. **All** of the user's existing sessions are revoked (including any that may have been active on a compromised device).

The user must log in fresh with the new password.

#### Example error responses

Invalid or expired token, weak password — `400`:

```json
{ "error": "This reset link is invalid or expired" }
```

or

```json
{ "error": "Invalid reset request" }
```

Rate limited — `429`:

```json
{ "error": "Too many reset attempts. Please try again in a minute." }
```

---

## 4. Authenticated user endpoints

All routes in this section require a valid `Authorization: Bearer <token>` header. Tokens with the wrong signature, expired tokens, revoked tokens, or sessions whose user has been deleted all return `401 {"error":"Authentication required"}`.

### POST /v1/auth/logout

Revoke the current session. Idempotent: calling logout with no token, an invalid token, or an already-revoked token still returns `200 {"ok":true}`.

- **Auth**: optional (the route does not 401 if the token is missing — it just no-ops)
- **Body**: none

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/auth/logout \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{ "ok": true }
```

#### Errors

No expected error responses. Even unauthenticated calls succeed.

### POST /v1/auth/refresh

Rotate the current session without a password (sliding expiry). Unlike every other authenticated route, this route does **not** enforce the token's JWT `exp` claim — it accepts a token whose HMAC signature is still valid as long as the D1 session row is unrevoked and within 30 days of its DB expiry (`SESSION_REFRESH_GRACE_MS`). On success the presented session is revoked and a brand-new 7-day session is issued, so a rotated token can never be replayed. The frontend uses this to keep active accounts signed in across the 7-day token TTL.

- **Auth**: the expiring/expired bearer token (via the `Authorization` header)
- **Body**: none (`{}`)

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/auth/refresh \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{}'
```

#### Example success response (200 OK)

```json
{
  "token": "eyJhbGciOiJIUzI1NiJ9....",
  "expiresAt": 1754856000000,
  "user": { "id": "u_123", "username": "jane", "displayName": "Jane", "role": "student", "email": "jane@example.com" }
}
```

#### Errors

| Status | Body `error` |
| --- | --- |
| `401` | `Session is no longer valid — please sign in again` (revoked, expired beyond grace, bad signature, or unknown user) |
| `429` | `Too many attempts` (rate limit) |

---

### GET /v1/auth/me

Get the current user's profile and linked auth providers.

- **Auth**: required
- **Body**: none

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/auth/me \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "user": {
    "id": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
    "username": "medstudent2025",
    "displayName": "Alice (MS2)",
    "role": "student",
    "email": "alice@medschool.edu",
    "hasPassword": true
  },
  "providers": ["google"]
}
```

`hasPassword` is `false` for accounts created via Google Sign-In that have never had a password set. The frontend uses this to decide whether to show the "Set password" or "Change password" UI.

`providers` is the list of linked identity providers, currently always `["google"]` (or `[]` if the user is email/password-only).

#### Example error responses

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### PATCH /v1/account

Update the current user's display name and/or email.

- **Auth**: required
- **Body**: JSON

#### Request body schema

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `displayName` | string | no | Trimmed and truncated to 80 chars; must be non-empty if present |
| `email` | string \| null | no | Must pass email regex if non-null; pass `null` or `""` to clear the email; stored lowercased |
| `currentPassword` | string | conditional | Required if and only if this request changes the stored email address and the account has a password (`has_password = 1`). Verified against the stored PBKDF2 hash. Ignored for accounts with no password, whose sign-in is the provider session. |

Both fields are optional. Omitting a field leaves it unchanged.

Changing the email address is the one edit that needs the account's own password: a
stolen session could otherwise move the account onto an address the attacker
controls and then take it over through the reset flow. A request that leaves the
address alone never needs `currentPassword`.

#### Example request

```bash
curl -s -X PATCH https://osler-cloud.example.workers.dev/v1/account \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{
    "displayName": "Alice Smith (MS3)",
    "email": "alice.smith@medschool.edu"
  }'
```

#### Example success response (200 OK)

```json
{
  "user": {
    "id": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
    "username": "medstudent2025",
    "displayName": "Alice Smith (MS3)",
    "role": "student",
    "email": "alice.smith@medschool.edu",
    "hasPassword": true
  },
  "providers": ["google"]
}
```

#### Example error responses

Invalid input — `400`:

```json
{ "error": "Invalid account details" }
```

Email already in use by another account — `409`:

```json
{ "error": "That email is already in use" }
```

Wrong current password, or an address change on a password account with
`currentPassword` missing (`401`):

```json
{ "error": "Current password is incorrect" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### POST /v1/account/password

Set or change the current user's password.

- **Auth**: required
- **Body**: JSON

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `password` | string | yes | New password; must pass standard policy (10–200 chars, 2+ character classes) |
| `currentPassword` | string | conditional | Required if and only if the user's `has_password` flag is `true`. Verified against the stored PBKDF2 hash. |

For Google-only accounts (`hasPassword: false`), `currentPassword` is not required and is ignored if provided — this endpoint is used to set an initial password.

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/account/password \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{
    "currentPassword": "Cardiology#2025",
    "password": "Cardiology#2026"
  }'
```

#### Example success response (200 OK)

```json
{
  "token": "eyJhbGciOiJIUzI1NiJ9.aeyJzdWIiOi...",
  "expiresAt": 1735606400000,
  "user": {
    "id": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
    "username": "medstudent2025",
    "displayName": "Alice (MS2)",
    "role": "student",
    "email": "alice@medschool.edu"
  }
}
```

A **fresh session token** is returned and the old one is preserved (not revoked). All OTHER sessions for the user are revoked — the user stays logged in only on the device that changed the password (and any sessions issued before this call on other devices are killed).

#### Example error responses

Weak new password — `400`:

```json
{ "error": "Password must be at least 10 characters with 2 character classes" }
```

Wrong current password (or `has_password=true` and `currentPassword` missing) — `401`:

```json
{ "error": "Current password is incorrect" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### GET /v1/account/export

Export the user's full account profile and all synced progress as a single JSON document. Used by the "Download my data" UI in account settings (GDPR-friendly data portability).

- **Auth**: required
- **Body**: none

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/account/export \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -o account-export.json
```

#### Example success response (200 OK)

```json
{
  "account": {
    "user": {
      "id": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
      "username": "medstudent2025",
      "displayName": "Alice (MS2)",
      "role": "student",
      "email": "alice@medschool.edu",
      "hasPassword": true
    },
    "providers": ["google"]
  },
  "progress": {
    "qbank": {
      "records": {
        "cardio-mi-001": {
          "timestamp": 1735000000000,
          "correct": 7,
          "total": 10,
          "lastAnswered": 1734999999000
        },
        "resp-asthma-004": {
          "timestamp": 1735000100000,
          "correct": 9,
          "total": 10
        }
      },
      "updatedAt": 1735000100000
    },
    "flashcards": {
      "records": {
        "pharm-beta-blockers": {
          "lastReviewed": 1735000050000,
          "interval": 86400000,
          "ease": 2.5,
          "due": 1735086450000
        }
      },
      "updatedAt": 1735000050000
    }
  },
  "exportedAt": 1735000200000
}
```

The structure of `records` inside `qbank` and `flashcards` is opaque to the server — the server only merges by timestamp. See [PUT /v1/sync](#put-v1sync) for the merge rules.

#### Example error responses

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### DELETE /v1/account

Permanently delete the current user's account and **all** associated data. This is irreversible.

- **Auth**: required
- **Body**: JSON (with confirmation)

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `confirm` | string | yes | Must be exactly `"DELETE"` (case-sensitive) |
| `password` | string | conditional | Required if `has_password=true`; verified against stored PBKDF2 hash |

#### Cascade behavior

Unlike admin-driven deletes (which reassign content objects to the acting admin), self-service account delete **cascade-deletes** the user's content objects. This is intentional: if a user is deleting their own account, they presumably want all their stuff gone.

The cascade deletes:

- `progress_documents` (their sync data)
- `sessions` (their active and revoked sessions)
- `password_reset_tokens` (any outstanding reset tokens)
- `auth_identities` (Google links)
- `auth_handoffs` (outstanding handoff tickets)
- `content_objects` rows they own (R2 artifacts are not auto-deleted — admins should clean those up)
- The `users` row itself

#### Example request

```bash
curl -s -X DELETE https://osler-cloud.example.workers.dev/v1/account \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{
    "confirm": "DELETE",
    "password": "Cardiology#2025"
  }'
```

#### Example success response (200 OK)

```json
{ "ok": true }
```

#### Example error responses

Missing or wrong `confirm` value — `400`:

```json
{ "error": "Type DELETE to confirm account deletion" }
```

Wrong password (when `has_password=true`) — `401`:

```json
{ "error": "Current password is incorrect" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### MCP study tokens (self-service)

Self-service endpoints for the MCP server's **API-token** half: any
signed-in user can list, mint, and revoke tokens bound to **their own**
account (`docs/mcp.md` covers the agent side). A mint through these routes
**always receives scope `student`** — the server hard-forces it, so a
study token can never become an authoring token here; staff mint authoring
tokens from the admin panel (`/v1/mcp/token`) instead. Minting is
user-rate-limited.

- **Auth**: required (session `Bearer`)

#### GET /v1/account/mcp-tokens

Lists the current user's tokens without their secrets.

```bash
curl -s https://osler-cloud.example.workers.dev/v1/account/mcp-tokens \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

```json
{ "items": [ { "id": "…", "name": "My study agent", "scope": "student", "createdAt": "2026-11-08T…", "lastUsedAt": null, "expiresAt": null } ] }
```

#### POST /v1/account/mcp-tokens

Mints a token. The plaintext token is returned **once** — only its SHA-256
hash is stored.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | string ≤80 | yes | Display name shown in Settings → AI agents |
| `expiresInDays` | number 1–3650 | no | Omitted/`null` = no expiry |

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/account/mcp-tokens \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{ "name": "My study agent", "expiresInDays": 90 }'
```

Response — `201`:

```json
{ "token": "osler_mcp_…", "id": "…", "name": "My study agent", "scope": "student", "expiresAt": "…" }
```

Errors: missing/long name `400`; mint burst `429`; missing token `401`.

#### DELETE /v1/account/mcp-tokens/:id

Revokes one of the current user's own tokens (id from the list). `404`
when the id belongs to someone else or no longer exists. Success: `{ "ok": true }`.

---

## 5. Sync endpoints

Sync is the mechanism by which Osler keeps a user's QBank and flashcard progress consistent across devices. Local IndexedDB remains the primary store; sync is best-effort background replication.

Each user has exactly two sync documents: `qbank` and `flashcards`. Each document is a JSON object whose keys are arbitrary record IDs (chosen by the client — typically question IDs or flashcard IDs) and whose values are record objects. The server does not understand the internal shape of a record; it only merges by timestamp.

### GET /v1/sync

Fetch both sync documents for the current user.

- **Auth**: required
- **Body**: none

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/sync \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "qbank": {
    "records": {
      "cardio-mi-001": {
        "timestamp": 1735000000000,
        "correct": 7,
        "total": 10
      },
      "resp-asthma-004": {
        "timestamp": 1735000100000,
        "correct": 9,
        "total": 10
      }
    },
    "updatedAt": 1735000100000
  },
  "flashcards": {
    "records": {
      "pharm-beta-blockers": {
        "lastReviewed": 1735000050000,
        "interval": 86400000,
        "ease": 2.5
      }
    },
    "updatedAt": 1735000050000
  }
}
```

If the user has never synced, both documents return `{records:{}, updatedAt:0}`.

#### Head mode (`?head=true`)

A cheap per-kind summary without returning the documents. `timestamps` holds
each kind's latest `updatedAt` (0 when never synced), `counts` holds the
number of live records per kind, and `quota` reports the storage budget. Used
by the push cycle's optimistic-concurrency check and by the client's
account-conflict detection.

```bash
curl -s "https://osler-cloud.example.workers.dev/v1/sync?head=true" \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

```json
{
  "timestamps": { "qbank": 1735000100000, "flashcards": 1735000050000 },
  "counts": { "qbank": 2, "flashcards": 1 },
  "quota": { "usedBytes": 1234, "limitBytes": 26214400 }
}
```

All eight sync kinds are present in both maps; kinds never synced read `0`.

#### Example error responses

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### PUT /v1/sync

Upload local changes and have them merged with the server-side documents. Returns only each pushed kind's new `updatedAt` snapshot token (plus the `quota` envelope, and an `errors` map when a kind was refused) — the merged records are not echoed back; clients converge through `GET /v1/sync`.

- **Auth**: required
- **Body**: JSON

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `qbank` | object | no | `{records: {...}}` — see below |
| `flashcards` | object | no | `{records: {...}}` — see below |

Both fields are optional. Omitting one leaves that document unchanged on the server. The body must be valid JSON; passing `{}` is a valid no-op.

The `records` field inside each document must be a plain object (not an array, not a primitive). Keys are record IDs; values are record objects (shape is opaque to the server).

#### Merge rules

**QBank**: for each record ID in the local payload, replace the server-side record only if `local.timestamp >= server.timestamp`. The server's record is preserved otherwise.

**Flashcards**: same as QBank, but the comparison key is `lastReviewed` instead of `timestamp`.

Both comparisons use `Number(value) >= Number(other)` with `0` as the default if a timestamp is missing. Ties go to the local (incoming) value, which means re-submitting the same record is idempotent.

#### Snapshot concurrency

Clients send the last server `updatedAt` snapshot for each pushed kind in `x-sync-since-<kind>` (for example, `x-sync-since-tracker: 1735000100000`). The legacy `If-Unmodified-Since` header is used for kinds without a per-kind header. The Worker claims each changed kind's snapshot in the same D1 batch as its document writes. If another device claimed that snapshot first, the losing write is skipped and the Worker returns `409 Conflict` with `{ "error": "Conflict: data has been modified since last fetch", "conflict": true, "serverUpdatedAt": 1735000200000, "kind": "tracker" }`. Re-fetch the server snapshot, merge it with the still-local records, and retry. The client does this automatically.

#### Size limits

Each document (`qbank.records` and `flashcards.records` independently) is capped at **900,000 UTF-8 bytes** when serialized to JSON. This is enforced via `new TextEncoder().encode(JSON.stringify(records)).length`, so multi-byte characters (e.g. CJK content) count correctly toward the limit.

The 900 KB cap leaves headroom below D1's 1 MB per-row limit, accounting for JSON-stringify overhead and column metadata.

#### Example request

```bash
curl -s -X PUT https://osler-cloud.example.workers.dev/v1/sync \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{
    "qbank": {
      "records": {
        "cardio-mi-001": {
          "timestamp": 1735000200000,
          "correct": 8,
          "total": 10
        }
      }
    },
    "flashcards": {
      "records": {
        "pharm-ace-inhibitors": {
          "lastReviewed": 1735000250000,
          "interval": 172800000,
          "ease": 2.6
        }
      }
    }
  }'
```

#### Example success response (200 OK)

Returns the new snapshot token per pushed kind — no records. A kind whose
merge changed nothing answers with its existing `updatedAt`. The `quota`
envelope reports the account's storage usage after the push; a kind refused
for a structural reason (e.g. a non-object `records` container) is named in
an `errors` map alongside the kinds that applied, still under `200`.

```json
{
  "qbank": { "updatedAt": 1735000300000 },
  "flashcards": { "updatedAt": 1735000300000 },
  "quota": { "usedBytes": 123456, "limitBytes": 25600000 }
}
```

Note: only the kinds that were actually present (and valid) in the request body appear in the response. If you only sent `qbank`, the response will only contain `qbank` (plus `quota`).

#### Example error responses

Invalid document shape (e.g. `records` is an array or missing) — `400`:

```json
{ "error": "Invalid progress document" }
```

Document too large (>900 KB UTF-8) — `400`:

```json
{ "error": "Progress document is too large" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

## 6. Admin endpoints

All `/v1/admin/*` routes require:

1. A valid bearer session token (otherwise `401`).
2. The session's user role to be `admin` or `content_admin` (otherwise `403 {"error":"Forbidden"}`).
3. Some routes additionally require role `admin` only (also `403` for `content_admin`).

### Roles & capabilities

There are three roles in the system:

| Role | Description |
| --- | --- |
| `student` | Default. Cannot access `/v1/admin/*` at all. |
| `content_admin` | Can inspect all managed content (read-only); create drafts; edit, submit, and delete own non-published content. Cannot approve/reject/publish/unpublish, cannot edit or delete others' content, cannot manage users, cannot view audit log or stats. |
| `admin` | Full access: all of the above plus user management, content review, direct publish, audit log, stats, session revocation. |

The capabilities bitmask returned by `GET /v1/admin/me` is computed from the role:

| Capability | `admin` | `content_admin` |
| --- | --- | --- |
| `manageUsers` | ✓ |  |
| `manageContent` | ✓ | ✓ |
| `approveContent` | ✓ |  |
| `publishDirect` | ✓ |  |
| `viewStats` | ✓ |  |
| `viewAudit` | ✓ |  |
| `manageSessions` | ✓ |  |

Admin role is **not** granted at registration time. To promote a user, run:

```bash
npx wrangler d1 execute osler-cloud --remote --command \
  "UPDATE users SET role = 'admin' WHERE username = '<your-username>';"
```

Every administrative action is recorded in the `admin_audit` table with the actor ID, action name, target ID, optional detail JSON, and timestamp. The audit log is retained for 1 year (365 days) and pruned by the hourly cron trigger.

### GET /v1/admin/me

Get the current admin's profile and computed capabilities bitmask.

- **Auth**: `admin` or `content_admin`
- **Body**: none

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/admin/me \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

For an `admin`:

```json
{
  "user": {
    "id": "8d5c2b1a-...",
    "username": "admin",
    "displayName": "Site Administrator",
    "role": "admin",
    "email": "admin@medschool.edu",
    "createdAt": 1734000000000
  },
  "capabilities": {
    "manageUsers": true,
    "manageContent": true,
    "approveContent": true,
    "publishDirect": true,
    "viewStats": true,
    "viewAudit": true,
    "manageSessions": true
  }
}
```

For a `content_admin`, only `manageContent` is `true`.

#### Example error responses

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

Authenticated but not an admin — `403`:

```json
{ "error": "Forbidden" }
```

---

### GET /v1/admin/stats

Aggregate platform counts. Used by the admin dashboard.

- **Auth**: `admin` only (`content_admin` gets `403`)
- **Body**: none

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/admin/stats \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "userCount": 348,
  "sessionCount": 72,
  "contentCount": 1245,
  "pendingCount": 8,
  "publishedCount": 1187,
  "draftCount": 32,
  "guestCount": 41
}
```

| Field | Meaning |
| --- | --- |
| `userCount` | Total registered users |
| `sessionCount` | Active (non-revoked, non-expired) sessions |
| `contentCount` | Total content objects (all statuses) |
| `pendingCount` | Content objects in `pending` review state |
| `publishedCount` | Content objects in `published` state |
| `draftCount` | Content objects in `draft` state (does not include `rejected`) |
| `guestCount` | Local-only guests reporting via `POST /v1/guest/presence` (migration `0005`; `0` when the table is absent) |

#### Example error responses

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### GET /v1/admin/audit

Paginated audit log of all admin actions.

- **Auth**: `admin` only
- **Body**: none

#### Query parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `page` | integer | no | 1-indexed; defaults to 1; values <1 are clamped to 1 |
| `limit` | integer | no | Rows per page; defaults to 50, clamped to 1–100. Non-numeric and <1 fall back to the default |
| `action` | string | no | Filter to a specific action type (e.g. `change_role`, `delete_user`); empty string means "all" |

#### Action types

The following actions are written to the audit log:

| Action | Written by |
| --- | --- |
| `change_role` | `PATCH /v1/admin/users/:id` (when role changes) |
| `delete_user` | `DELETE /v1/admin/users/:id` |
| `reset_password` | `POST /v1/admin/users/:id/reset-password` |
| `verify_email` | `PATCH /v1/admin/users/:id/email-verification { verified: true }` |
| `unverify_email` | `PATCH /v1/admin/users/:id/email-verification { verified: false }` |
| `revoke_sessions` | `DELETE /v1/admin/users/:id/sessions` |
| `create_content` | `POST /v1/admin/content` |
| `submit_content` | `POST /v1/admin/content/:id/submit` |
| `approve` | `POST /v1/admin/content/:id/approve` |
| `reject` | `POST /v1/admin/content/:id/reject` |
| `publish_direct` | `POST /v1/admin/content/:id/publish` |
| `unpublish` | `POST /v1/admin/content/:id/unpublish` |
| `delete_content` | `DELETE /v1/admin/content/:id` |

#### Example request

```bash
curl -s "https://osler-cloud.example.workers.dev/v1/admin/audit?page=2&action=change_role" \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "items": [
    {
      "id": "audit-uuid-1",
      "actorId": "8d5c2b1a-...",
      "actorUsername": "admin",
      "actorDisplayName": "Site Administrator",
      "action": "change_role",
      "targetId": "9c7e2f1a-...",
      "detail": {
        "from": "student",
        "to": "content_admin",
        "displayName": "Bob (Content Editor)"
      },
      "createdAt": 1735000100000
    },
    {
      "id": "audit-uuid-2",
      "actorId": "8d5c2b1a-...",
      "actorUsername": "admin",
      "actorDisplayName": "Site Administrator",
      "action": "change_role",
      "targetId": "b2c1d0e9-...",
      "detail": {
        "from": "content_admin",
        "to": "admin",
        "displayName": "Carol (Now Admin)"
      },
      "createdAt": 1734999000000
    }
  ],
  "total": 47,
  "page": 2,
  "limit": 50
}
```

#### Example error responses

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### GET /v1/admin/users

List users with optional search. Local-only guests (reported via
`POST /v1/guest/presence`) ride along as `guests` so the admin sees every
learner by name; each guest carries its answered-question count (joined
from choice respondents on `aid`).

- **Auth**: `admin` only
- **Body**: none

#### Query parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `page` | integer | no | 1-indexed; defaults to 1 |
| `limit` | integer | no | Rows per page; defaults to 25, clamped to 1–100. Non-numeric and <1 fall back to the default |
| `q` | string | no | Search term; matched against `username`, `display_name`, and `email` using LIKE with `%q%` wildcards. LIKE wildcards (`%` and `_`) in the search term are escaped literally. |

Page size is fixed at **25**.

#### Example request

```bash
curl -s "https://osler-cloud.example.workers.dev/v1/admin/users?page=1&q=alice" \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "users": [
    {
      "id": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
      "username": "medstudent2025",
      "displayName": "Alice (MS2)",
      "role": "student",
      "email": "alice@medschool.edu",
      "createdAt": 1734000000000
    }
  ],
  "total": 1,
  "page": 1,
  "limit": 25,
  "guests": [
    {
      "aid": "7f3a…",
      "displayName": "Omar (guest)",
      "firstSeenAt": 1734000000000,
      "lastSeenAt": 1734100000000,
      "answers": 37
    }
  ],
  "guestTotal": 1
}
```

Results are ordered by `created_at DESC` (newest users first); guests are
ordered by `last_seen_at DESC` (up to 100) and `guestTotal` counts all
matches. The `q` term also filters guests by display name. `guests` /
`guestTotal` are absent-equivalent (`[]` / `0`) when migration `0005`
hasn't been applied.

#### Example error responses

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### GET /v1/admin/users/:id

Get a single user's profile, active session count, and recent content.

- **Auth**: `admin` only
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The user's `users.id` |

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/admin/users/9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "id": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
  "username": "medstudent2025",
  "displayName": "Alice (MS2)",
  "role": "student",
  "email": "alice@medschool.edu",
  "createdAt": 1734000000000,
  "activeSessionCount": 2,
  "content": [
    {
      "id": "content-uuid-1",
      "title": "Cardiology: MI Quick Review",
      "status": "published",
      "contentType": "library",
      "updatedAt": 1734500000000
    },
    {
      "id": "content-uuid-2",
      "title": "Pharm: Beta-blockers Quiz",
      "status": "draft",
      "contentType": "quiz",
      "updatedAt": 1734600000000
    }
  ]
}
```

`activeSessionCount` counts sessions where `revoked_at IS NULL AND expires_at > now()`. `content` is up to 25 most-recently-updated content objects owned by the user (regardless of status).

#### Example error responses

User not found — `404`:

```json
{ "error": "User not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### PATCH /v1/admin/users/:id

Update a user's role or display name.

- **Auth**: `admin` only
- **Body**: JSON

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The target user's `users.id` |

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `role` | string | no | One of `student`, `content_admin`, `admin`. Invalid values are silently ignored (the existing role is kept). |
| `displayName` | string | no | Trimmed and truncated to 80 chars; empty string after trimming falls back to the existing value |
| `cohortId` | string or null | no | Trimmed cohort identifier (1–80 characters). `null` assigns the shared `default` cohort. |

**Cannot demote self**: if the acting admin tries to set their own role to anything other than `admin`, the response is `400`. This prevents accidental self-lockout — ask another admin to demote you.

#### Example request

```bash
curl -s -X PATCH https://osler-cloud.example.workers.dev/v1/admin/users/9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{
    "role": "content_admin",
    "displayName": "Alice (Content Editor)",
    "cohortId": "cardiology-2027"
  }'
```

#### Example success response (200 OK)

```json
{
  "id": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
  "username": "medstudent2025",
  "displayName": "Alice (Content Editor)",
  "role": "content_admin",
  "cohortId": "cardiology-2027",
  "email": "alice@medschool.edu",
  "createdAt": 1734000000000
}
```

An audit log entry of action `change_role` is written with the old and new role, display name, and cohort assignment.

### Exam cohort access

Scheduled exams are assigned with the `cohortId` field on `POST /v1/admin/exams` and `PATCH /v1/admin/exams/:id`. The operator flow is: choose a stable cohort ID (for example `cardiology-2027`), call `PATCH /v1/admin/users/:id` with `{"cohortId":"cardiology-2027"}` for each student, then create or update each exam with the same `cohortId`. These REST endpoints are sufficient for current cohort management; no admin UI is required. Sending `null` assigns the shared `default` cohort. Core migration `0021_default_cohort_backfill.sql` and exams migration `0004_default_cohort_backfill.sql` backfill legacy NULL/blank values to `default`. Therefore, **every legacy exam with a NULL/blank cohort becomes a default-cohort exam; a student assigned to any named cohort will stop seeing that exam unless an operator assigns the exam to the student's named cohort.** NULL does not mean visible to all cohorts. The Worker also treats NULL/blank values written by an older Worker during rollout as `default`. `GET /v1/exams`, exam starts, attempt saves, submissions, and results remain available to a legacy/unassigned student in `default`. Named cohorts remain isolated from `default` and from other named cohorts. The fields are added by core migration `0019_user_cohort_id.sql` and exams migration `0003_exam_cohort_id.sql`.

> **Note on existing sessions**: the user's currently-issued session tokens still carry their old role in the JWT payload. Role changes take effect on the next `requireUser` call because the role is looked up from the `users` table at validation time, not from the token. So role changes are effective immediately for authorization, but the `role` field in `/v1/auth/me` responses reflects the current DB state.

#### Example error responses

Self-demotion attempt — `400`:

```json
{ "error": "You cannot demote yourself. Ask another admin to demote you." }
```

User not found — `404`:

```json
{ "error": "User not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### DELETE /v1/admin/users/:id

Delete a user account. **Cannot delete self** — the acting admin must use `DELETE /v1/account` for that.

- **Auth**: `admin` only
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The target user's `users.id` |

#### Cascade behavior (different from self-service delete)

Unlike `DELETE /v1/account` which cascade-deletes the user's content, the admin delete route **reassigns** the user's content objects to the acting admin. This keeps published content live and lets the admin decide whether to delete the reassigned drafts/pending items individually.

The cascade:

1. `UPDATE content_objects SET created_by = <acting admin> WHERE created_by = <target>`
2. `DELETE FROM progress_documents WHERE user_id = <target>`
3. `DELETE FROM sessions WHERE user_id = <target>`
4. `DELETE FROM password_reset_tokens WHERE user_id = <target>`
5. `DELETE FROM auth_identities WHERE user_id = <target>`
6. `DELETE FROM auth_handoffs WHERE user_id = <target>`
7. `DELETE FROM users WHERE id = <target>`

#### Example request

```bash
curl -s -X DELETE https://osler-cloud.example.workers.dev/v1/admin/users/9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{ "ok": true }
```

An audit log entry of action `delete_user` is written with the deleted user's username and the acting admin's ID (as `contentReassignedTo`).

#### Example error responses

Cannot delete self — `400`:

```json
{ "error": "Cannot delete your own account" }
```

User not found — `404`:

```json
{ "error": "User not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### POST /v1/admin/users/:id/reset-password

Admin-initiated password reset. Sets a new password on the user's account (the admin communicates it to the user out-of-band) and revokes all the user's sessions.

- **Auth**: `admin` only
- **Body**: JSON

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The target user's `users.id` |

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `password` | string | yes | New password; must pass standard policy (10–200 chars, 2+ character classes) |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/admin/users/9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b/reset-password \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{"password":"TemporaryAccess#2025"}'
```

#### Example success response (200 OK)

```json
{ "ok": true }
```

Side effects:

1. User's `password_hash`, `password_salt`, and `has_password` (set to `1`) are updated.
2. **All** the user's sessions are revoked — they must log in again with the new password.

An audit log entry of action `reset_password` is written with the target's username.

#### Example error responses

Weak password — `400`:

```json
{ "error": "Password must be at least 10 characters with 2 character classes" }
```

User not found — `404`:

```json
{ "error": "User not found" }
```

Not an admin - `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token - `401`:

```json
{ "error": "Authentication required" }
```

---

### PATCH /v1/admin/users/:id/email-verification

Manually set the user's email verification status. Intended for instances **without** a transactional email provider: an unverified email blocks Google sign-in linking (anti-account-jacking guard), and without email delivery there is no self-serve way to verify. The admin vouches for the address instead.

- **Auth**: `admin` only
- **Body**: JSON

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The target user's `users.id` |

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `verified` | boolean | yes | `true` marks the address verified (sets `email_verified_at`), `false` clears it |

#### Example request

```bash
curl -s -X PATCH https://osler-cloud.example.workers.dev/v1/admin/users/9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b/email-verification \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{"verified":true}'
```

#### Example success response (200 OK)

```json
{ "ok": true, "emailVerifiedAt": 1755000000000 }
```

`emailVerifiedAt` is `null` when marking unverified.

#### Side effects & audit

An audit log entry with action `verify_email` or `unverify_email` is written, including the target's username and email. Verifying an address allows Google sign-in to link onto that password account; un-verifying blocks it again.

#### Example error responses

Missing field / non-boolean - `400`; user without an email address (cannot verify) - `400`; user not found - `404`; non-admin - `403`.

---

### GET /v1/admin/users/:id/sessions

List up to 100 of the user's most recent sessions, **including revoked and expired ones** for audit purposes.

- **Auth**: `admin` only
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The target user's `users.id` |

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/admin/users/9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b/sessions \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "sessions": [
    {
      "id": "session-uuid-1",
      "expires_at": 1735606400000,
      "created_at": 1735000200000,
      "revoked_at": null
    },
    {
      "id": "session-uuid-2",
      "expires_at": 1735590000000,
      "created_at": 1734990000000,
      "revoked_at": 1734995000000
    }
  ]
}
```

Sessions are ordered by `created_at DESC` (newest first). Note that token hashes are **not** returned — only metadata. The cap of 100 is a hard limit.

#### Example error responses

User not found — `404`:

```json
{ "error": "User not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### DELETE /v1/admin/users/:id/sessions

Revoke all active sessions for a user. The user is immediately signed out on all their devices.

- **Auth**: `admin` only
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The target user's `users.id` |

#### Example request

```bash
curl -s -X DELETE https://osler-cloud.example.workers.dev/v1/admin/users/9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b/sessions \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{ "ok": true }
```

Side effects: every session for the user with `revoked_at IS NULL` gets `revoked_at = now()`. Already-revoked or expired sessions are not touched.

An audit log entry of action `revoke_sessions` is written with the target's username.

#### Example error responses

User not found — `404`:

```json
{ "error": "User not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### GET /v1/admin/content

List content objects with optional status filter and title search.

- **Auth**: `admin` or `content_admin`
- **Body**: none

#### Query parameters

| Name | Type | Required | Default | Notes |
| --- | --- | --- | --- | --- |
| `status` | string | no | `published` | One of `draft`, `pending`, `published`, `rejected`, `all`. Invalid values fall back to `published`. |
| `q` | string | no | (none) | Title substring search; LIKE wildcards (`%`, `_`) are escaped |

#### Visibility rules

Both `admin` and `content_admin` can list all content matching the status filter (or all statuses if `status=all`). Mutations on listed objects remain ownership-scoped: a `content_admin` can only edit, submit, or delete their own objects.

The result set is capped at **100 items** (a safety cap to avoid unbounded scans). Results are ordered by `updated_at DESC`.

#### Example request

```bash
curl -s "https://osler-cloud.example.workers.dev/v1/admin/content?status=pending&q=cardiology" \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "items": [
    {
      "id": "content-uuid-1",
      "r2_key_base": "content/library/content-uuid-1",
      "content_type": "library",
      "title": "Cardiology: MI Quick Review",
      "language": "en",
      "status": "pending",
      "created_by": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
      "created_at": 1734000000000,
      "updated_at": 1734500000000,
      "submitted_at": 1734490000000,
      "reviewed_by": null,
      "reviewed_at": null,
      "rejection_reason": null,
      "creator_username": "medstudent2025"
    }
  ],
  "total": 1
}
```

Note: the response does not include pagination metadata — the cap of 100 is meant to fit on a single admin page. If you have more than 100 items in a status, narrow with `q`.

#### Example error responses

Not an admin/content_admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### GET /v1/admin/content/pending

Convenience endpoint: list all content objects in `pending` status, ordered by submission time ascending (oldest first, so the longest-waiting items surface to the top).

- **Auth**: `admin` only (`content_admin` gets `403`)
- **Body**: none

#### Query parameters

None.

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/admin/content/pending \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "items": [
    {
      "id": "content-uuid-1",
      "r2_key_base": "content/library/content-uuid-1",
      "content_type": "library",
      "title": "Cardiology: MI Quick Review",
      "language": "en",
      "status": "pending",
      "created_by": "9c7e2f1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
      "created_at": 1734000000000,
      "updated_at": 1734500000000,
      "submitted_at": 1734490000000,
      "reviewed_by": null,
      "reviewed_at": null,
      "rejection_reason": null,
      "creator_username": "medstudent2025",
      "creator_display_name": "Alice (MS2)"
    }
  ]
}
```

Unlike `GET /v1/admin/content`, this endpoint includes both `creator_username` and `creator_display_name` (because the join is already there).

#### Example error responses

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### POST /v1/admin/content

Create a new content object. The object starts in `draft` status with an initial body written to R2.

- **Auth**: `admin` or `content_admin`
- **Body**: JSON

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `contentType` | string | yes | One of `quiz`, `bank`, `flashcard`, `written`, `mixed`, `osce`, `library`, `video` |
| `title` | string | no | Trimmed and truncated to 200 chars; stored as the initial DB title |
| `language` | string | no | Defaults to `"en"` if omitted |
| `content` | string | no | Initial draft body written to R2. If omitted, defaults to `JSON.stringify({title: <title or "Untitled">}, null, 2)`. |

The R2 key base is `content/<contentType>/<uuid>`, and the initial draft is written to `content/<contentType>/<uuid>/draft.json`.

#### Content types

| Type | Use case |
| --- | --- |
| `quiz` | Self-assessment quiz with multiple-choice questions |
| `bank` | QBank-style question bank (exam-style MCQs) |
| `flashcard` | Flashcard deck |
| `written` | Written-answer practice questions |
| `mixed` | Mixed pack: MCQ (`questions`/`passages`) + written (`prompts`) with optional `chapters` |
| `osce` | OSCE scenario/case |
| `library` | Library article / reference material |
| `video` | Video tutorial (metadata + transcript) |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/admin/content \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{
    "contentType": "library",
    "title": "Cardiology: MI Quick Review",
    "language": "en",
    "content": "{\"title\":\"Cardiology: MI Quick Review\",\"body\":\"Myocardial infarction...\"}"
  }'
```

#### Example success response (201 Created)

```json
{
  "id": "f4e5d6c7-...",
  "r2KeyBase": "content/library/f4e5d6c7-...",
  "status": "draft"
}
```

An audit log entry of action `create_content` is written with the title and content type.

#### Example error responses

R2 not configured — `503`:

```json
{ "error": "Content storage not configured" }
```

Invalid content type — `400`:

```json
{ "error": "Invalid content type" }
```

Not an admin/content_admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### GET /v1/admin/content/:id

Get a single content object's metadata and body.

- **Auth**: `admin` or `content_admin`
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The content object's `id` |

#### Visibility rules

- `admin` can read any content object regardless of status.
- `content_admin` can read any content object regardless of status (read-only — mutations on others' objects return `403`).

The `body` field is the raw text from R2: for `published` objects it comes from `content/<type>/<id>/published.json`; for `pending` objects from `content/<type>/<id>/pending.json`; for all other statuses from `content/<type>/<id>/draft.json`. Returns `null` if the R2 object is missing (e.g. draft was never saved).

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/admin/content/f4e5d6c7-... \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "id": "f4e5d6c7-...",
  "r2_key_base": "content/library/f4e5d6c7-...",
  "content_type": "library",
  "title": "Cardiology: MI Quick Review",
  "language": "en",
  "status": "draft",
  "created_by": "8d5c2b1a-...",
  "created_at": 1734000000000,
  "updated_at": 1734500000000,
  "submitted_at": null,
  "reviewed_by": null,
  "reviewed_at": null,
  "rejection_reason": null,
  "body": "{\"title\":\"Cardiology: MI Quick Review\",\"body\":\"Myocardial infarction...\"}"
}
```

Note: `body` is a **string** (raw R2 contents), not a parsed JSON object. The client is responsible for parsing.

#### Example error responses

Content not found — `404`:

```json
{ "error": "Content not found" }
```

`content_admin` reading another user's non-published content — `403`:

```json
{ "error": "Forbidden" }
```

Not an admin/content_admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### PUT /v1/admin/content/:id/draft

Save the draft body to R2. **This endpoint accepts a raw text body, not JSON.**

- **Auth**: `admin` or `content_admin`
- **Body**: raw text (Content-Type typically `text/plain` or `application/json` — but the server reads `request.text()` and does not parse)
- **Size limit**: 1,000,000 bytes

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The content object's `id` |

#### Visibility rules

- `admin` can write to any content object's draft.
- `content_admin` can only write to their own content objects (any status). `403` otherwise.

#### Title auto-extraction

If the body parses as JSON and contains a `title` field that is a string, the content object's `title` column is updated to that value (trimmed, max 200 chars). Otherwise the title is left unchanged. This lets the editor update the title by editing the JSON body's `title` field, without a separate API call.

#### Example request

```bash
curl -s -X PUT https://osler-cloud.example.workers.dev/v1/admin/content/f4e5d6c7-.../draft \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: text/plain" \
  --data-binary '{
    "title": "Cardiology: MI Quick Review (rev 2)",
    "body": "Myocardial infarction is defined as..."
  }'
```

#### Example success response (200 OK)

```json
{ "ok": true }
```

Side effects:

1. The raw text is written to `content/<type>/<id>/draft.json` in R2.
2. The content object's `updated_at` is set to `now()`.
3. If the body parses as JSON with a string `title`, the `title` column is updated.

No audit log entry is written for draft saves (it would be too noisy — drafts are saved continuously as the user types).

#### Example error responses

Empty body or body >1MB — `400`:

```json
{ "error": "Invalid body" }
```

R2 not configured — `503`:

```json
{ "error": "Content storage not configured" }
```

Content not found — `404`:

```json
{ "error": "Content not found" }
```

`content_admin` writing to another user's content — `403`:

```json
{ "error": "Forbidden" }
```

Not an admin/content_admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### POST /v1/admin/content/:id/submit

Snapshot the current draft to the pending slot and set status to `pending`. Clears any prior review metadata (reviewer, review time, rejection reason) so the object starts a fresh review cycle.

- **Auth**: `admin` or `content_admin`
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The content object's `id` |

#### Visibility rules

- `admin` can submit any content object.
- `content_admin` can only submit their own. `403` otherwise.
- Published objects cannot be submitted — unpublish to draft first (`400`).

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/admin/content/f4e5d6c7-.../submit \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{ "ok": true, "status": "pending" }
```

Side effects:

1. The current draft body is copied to `content/<type>/<id>/pending.json` in R2 (a snapshot).
2. The content object's `status` is set to `pending`, `submitted_at` to `now()`, and `reviewed_by`/`reviewed_at`/`rejection_reason` are cleared.

An audit log entry of action `submit_content` is written with the title.

#### Example error responses

Draft is empty (no draft body in R2) — `400`:

```json
{ "error": "Draft is empty" }
```

R2 not configured — `503`:

```json
{ "error": "Content storage not configured" }
```

Content not found — `404`:

```json
{ "error": "Content not found" }
```

`content_admin` submitting another user's content — `403`:

```json
{ "error": "Forbidden" }
```

Not an admin/content_admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### POST /v1/admin/content/:id/approve

Promote a pending content object to published. Copies the pending snapshot to the published slot.

- **Auth**: `admin` only
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The content object's `id` |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/admin/content/f4e5d6c7-.../approve \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{ "ok": true, "status": "published" }
```

Side effects:

1. The pending snapshot is copied to `content/<type>/<id>/published.json` in R2.
2. The content object's `status` is set to `published`, `reviewed_by` to the acting admin, `reviewed_at` to `now()`, and `rejection_reason` is cleared.

An audit log entry of action `approve` is written with the title.

#### Example error responses

No pending snapshot in R2 (i.e. the content was never submitted) — `400`:

```json
{ "error": "No pending snapshot found" }
```

R2 not configured — `503`:

```json
{ "error": "Content storage not configured" }
```

Content not found — `404`:

```json
{ "error": "Content not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### POST /v1/admin/content/:id/reject

Reject a pending content object with a reason. Sets status to `rejected`.

- **Auth**: `admin` only
- **Body**: JSON

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The content object's `id` |

#### Request body schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `reason` | string | no | Free-text rejection reason; trimmed and truncated to 1000 chars; stored as `rejection_reason` |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/admin/content/f4e5d6c7-.../reject \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...." \
  -H "content-type: application/json" \
  -d '{"reason":"Section 3 (ECG interpretation) has factual errors. Please review leads II/III pattern for inferior MI."}'
```

#### Example success response (200 OK)

```json
{ "ok": true, "status": "rejected" }
```

Side effects:

1. The content object's `status` is set to `rejected`, `reviewed_by` to the acting admin, `reviewed_at` to `now()`, and `rejection_reason` to the supplied reason (or `null` if empty).

Note: the pending R2 object is **not** deleted — the author can revise the draft, re-submit, and the new pending snapshot will overwrite the old one.

An audit log entry of action `reject` is written with the title and reason.

#### Example error responses

Content not found — `404`:

```json
{ "error": "Content not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### POST /v1/admin/content/:id/publish

Direct publish: copy the current draft to the published slot, bypassing the review queue entirely. Useful for trusted admins making small fixes to already-published content or pushing urgent corrections.

- **Auth**: `admin` only
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The content object's `id` |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/admin/content/f4e5d6c7-.../publish \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{ "ok": true, "status": "published" }
```

Side effects:

1. The **draft** body (not pending) is copied to `content/<type>/<id>/published.json` in R2.
2. The content object's `status` is set to `published`, `reviewed_by` to the acting admin, `reviewed_at` to `now()`, and `rejection_reason` is cleared.

An audit log entry of action `publish_direct` is written with the title (note the different action name vs. `approve` so audit consumers can distinguish them).

#### Example error responses

Draft is empty — `400`:

```json
{ "error": "Draft is empty" }
```

R2 not configured — `503`:

```json
{ "error": "Content storage not configured" }
```

Content not found — `404`:

```json
{ "error": "Content not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### POST /v1/admin/content/:id/unpublish

Revert a published content object back to draft status. The published R2 copy is **retained** so the action is reversible (re-publishing will work without needing to re-approve).

- **Auth**: `admin` only
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The content object's `id` |

#### Example request

```bash
curl -s -X POST https://osler-cloud.example.workers.dev/v1/admin/content/f4e5d6c7-.../unpublish \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{ "ok": true, "status": "draft" }
```

Side effects:

1. The content object's `status` is set to `draft` and `updated_at` to `now()`.
2. Review metadata is **not** cleared (so you can see who originally approved it).
3. The R2 `published.json` object is left in place.

An audit log entry of action `unpublish` is written with the title.

#### Example error responses

Content not found — `404`:

```json
{ "error": "Content not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### GET /v1/admin/content/:id/diff

Get the pending and published snapshots side-by-side for review. Returns raw R2 strings (or `null` if the snapshot doesn't exist).

- **Auth**: `admin` only
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The content object's `id` |

#### Example request

```bash
curl -s https://osler-cloud.example.workers.dev/v1/admin/content/f4e5d6c7-.../diff \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{
  "pending": "{\"title\":\"Cardiology: MI Quick Review (rev 2)\",\"body\":\"...\"}",
  "published": "{\"title\":\"Cardiology: MI Quick Review\",\"body\":\"...\"}"
}
```

If there is no pending snapshot (content was never submitted, or was already approved/rejected), `pending` is `null`. If there is no published snapshot (content was never published), `published` is `null`. The client can render a JSON diff between the two.

#### Example error responses

Content not found — `404`:

```json
{ "error": "Content not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### DELETE /v1/admin/content/:id

Permanently delete a content object and all of its R2 artifacts.

- **Auth**: `admin`, or `content_admin` owning a non-published object
- **Body**: none

#### Path parameters

| Name | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string (UUID) | yes | The content object's `id` |

#### Example request

```bash
curl -s -X DELETE https://osler-cloud.example.workers.dev/v1/admin/content/f4e5d6c7-... \
  -H "authorization: Bearer eyJhbGciOiJIUzI1NiJ9...."
```

#### Example success response (200 OK)

```json
{ "ok": true }
```

Side effects:

1. R2 objects `content/<type>/<id>/draft.json`, `pending.json`, and `published.json` are all deleted (best-effort — missing objects are silently skipped).
2. The `content_objects` row is deleted.

This is irreversible — once deleted, the content cannot be recovered.

An audit log entry of action `delete_content` is written with the title.

#### Example error responses

Content not found — `404`:

```json
{ "error": "Content not found" }
```

Not an admin — `403`:

```json
{ "error": "Forbidden" }
```

Missing or invalid token — `401`:

```json
{ "error": "Authentication required" }
```

---

### Content Studio & R2 endpoints

The three-column Content Studio at `/admin/content` browses the R2 buckets
directly rather than going through `content_objects`. These endpoints back that
browser — and the offline content scripts.

Unless noted, all are `admin` only and return `{ "error": "Forbidden" }` with
`403` for a `content_admin`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/admin/content/upload-file` | Upload one file into the content R2 bucket (assets, images, media, whole packs). |
| `GET` | `/v1/admin/content/r2-keys` | List keys under a folder, optionally filtered by prefix. Backs the explorer's lazy tree. |
| `DELETE` | `/v1/admin/content/r2-key` | Delete a single R2 object. |
| `GET` | `/v1/admin/content/r2-content` | Fetch one R2 object as text (JSON source) or as binary bytes. Used by the raw-file editor. |
| `POST` | `/v1/admin/content/r2-folder` | Create a folder (an empty key with a trailing slash). |
| `POST` | `/v1/admin/content/r2-rename` | Rename or move one object. |
| `POST` | `/v1/admin/content/r2-rename-prefix` | Rename a whole folder subtree in one call. |
| `POST` | `/v1/admin/content/r2-delete-prefix` | Delete a whole folder subtree. |
| `GET` | `/v1/admin/content/by-r2-key` | Find the `content_objects` row that owns a given published R2 key. Powers the support-ticket "open this file" shortcut. |
| `POST` | `/v1/admin/content/adopt` | Turn a raw R2 file that has no `content_objects` row into a managed draft. The raw-file editor deliberately does *not* auto-adopt. |
| `POST` | `/v1/admin/content/publish-staged` | Publish a file that was staged straight into R2 without a managed object. |
| `POST` | `/v1/admin/content/discard-staged` | Delete a staged, not-yet-published file. |
| `POST` | `/v1/admin/content/backfill` | Walk the content R2 bucket and create `content_objects` rows for files that predate the managed-content system. |
| `POST` | `/v1/admin/content/gc-orphans` | Delete managed rows whose R2 artifacts have vanished. |
| `POST` | `/v1/admin/content/regenerate-manifest` | Rebuild one category's `content-manifests/<category>/manifest.json` and advance the content version stamp. |
| `POST` | `/v1/admin/content/validate` | Validate a body against an engine's JSON schema without saving it. |
| `GET` | `/v1/admin/audit/verify` | Re-derive a content object's manifest summary and report whether it still matches. Read-only. |

`backfill`, `gc-orphans`, and `regenerate-manifest` are bulk operations that
walk the whole bucket. On a large instance they are slow and, on the free tier,
D1-expensive — run them from the desktop admin app rather than a loop of
`curl`s, and never on a schedule.

### Support ticket endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/v1/admin/tickets?page=&status=&limit=` | `admin` | List support tickets. `status` accepts `all`, `active` (open + in progress), `open`, `in_progress`, `resolved`; `limit` is clamped to 1–100 (default 25). The response also carries `openCount` for the nav badge. |
| `GET` | `/v1/admin/tickets/:id/thread` | `admin` | The ticket plus its message thread. Follow-ups carry `threadId`; the table groups them under the root. |
| `PATCH` | `/v1/admin/tickets/:id` | `admin` | Update `status`, post a `reply`, or both. Send `expectedVersion` for an optimistic lock — a stale value is rejected rather than clobbering a concurrent reply. |
| `DELETE` | `/v1/admin/tickets/:id` | `admin` | Soft-delete a ticket. `openCount` excludes deleted rows. |

### Email endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/v1/admin/email` | admin roles | Delivery overview: provider, configured senders, recent send counts and failures. |
| `POST` | `/v1/admin/email` | admin roles | Update sender configuration. |
| `POST` | `/v1/admin/email/test` | admin roles | Send a test message. Accepts an optional `to` so an admin can reproduce a user's mail problem against a real inbox. |

These back Admin → Email, which is reachable by **both** admin roles — a
`content_admin` needs it to debug delivery for the content they own.

### Analytics endpoints

All are `admin` only, all accept a `range` query parameter, and all read the D1
telemetry and sync shards. Every branch bootstraps the shard schema on first
hit per isolate, so the first request against a cold instance is slower than
the rest.

| Path (all `GET`) | Returns |
| --- | --- |
| `/v1/admin/analytics/overview` | Headline counters for the range. |
| `/v1/admin/analytics/timeseries` | Bucketed request/error series. |
| `/v1/admin/analytics/visitors-live` | Concurrent visitors, polled by the dashboard. |
| `/v1/admin/analytics/web-vitals` | Core Web Vitals distribution. |
| `/v1/admin/analytics/top-pages` | Most-visited routes. |
| `/v1/admin/analytics/errors` | Grouped client-side JS errors. |
| `/v1/admin/analytics/api-performance` | Per-endpoint latency. |
| `/v1/admin/analytics/ai` | Gemini usage by model and user. |
| `/v1/admin/analytics/content` | Per-pack attempt and accuracy rollups. |
| `/v1/admin/analytics/question-stats` | Per-question difficulty and flag rates. |
| `/v1/admin/analytics/cloudflare-limits` | Live Workers/R2/D1 quota usage when `CF_ACCOUNT_ID` + `CF_ANALYTICS_TOKEN` are set; D1-derived estimates otherwise. |

> **Budget note.** Each of these is a D1 read. The dashboard's analytics
> section is collapsed and lazy by default precisely so that visiting
> `/admin/dashboard` costs nothing — "Load analytics" is an explicit opt-in.

### Instance endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/v1/admin/me` | admin roles | The caller's identity, role, and capability set. Drives every client-side guard. |
| `GET` | `/v1/admin/access` | any authenticated | Echoes the `CF-Access-Authenticated-User-Email` header when Cloudflare Access is in front. Informational only — never an authorization signal. |
| `GET` | `/v1/admin/config` | instance admin | The full live admin document from R2 (`_osler.config.json`), `no-store`, with its `ETag`. A student, `content_admin` or cohort-bound `batch_admin` gets `403` — the document is instance-wide. |
| `PATCH` | `/v1/admin/config` | instance admin | Section patch: `{ "patch": { "<section>": { … } } }` deep-merged onto the current document through a conditional put (`null` deletes a key). What the web panel writes. Validates the merged document whole; invalid refuses `400` and writes nothing. Answers `{ ok, changedKeys }`, audits `update_config`. |
| `PUT` | `/v1/admin/config` | instance admin | Whole-document replace (native manager / external tooling), same validator as PATCH and MCP `update_config` — unknown sections, wrong-typed toggles and secret-named keys refuse `400`. Optional `If-Match: <ETag from GET>` guard refuses `409` instead of overwriting a newer document. |
| `GET` | `/v1/admin/tokens` | admin roles | Issued API tokens (metadata only, never the secret). |
| `GET` | `/v1/admin/webhooks` | admin roles | Registered webhook endpoints and recent delivery status. |

### Curriculum endpoints

The curriculum doc lives in its own R2 file (`_osler.curriculum.json`) —
never inside `osler.config.json` — with one write path
(`curriculum.ts` → envelope validation → audit `update_curriculum`).
`PUT /v1/admin/config` **forwards** any embedded `curriculum` section into
that file (so legacy config writers keep landing data in the right
place), and `GET /v1/config` overlays the file when present.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/v1/admin/curriculum` | admin + `content_admin` | Full stamped curriculum doc (`tracks`, `tree`, `updatedAt`, `updatedBy`). |
| `PUT` | `/v1/admin/curriculum` | admin + `content_admin` | Replace the doc. Body is the curriculum object (`{ "tree": [...] }`); invalid shapes are refused with the validator's message (`400`). Success: `{ ok: true, updatedAt, lectures }`. |

### Additional admin endpoints

Everything below is served by `cloudflare/worker/src/index.ts` (and the two
modules it mounts, `question-banks.ts` and `qbank-analysis.ts`) and was missing
from the prose above. Each entry was read from its handler: the fields are the
ones the handler reads, the responses are the objects it returns, and the errors
are the statuses it can answer. `node scripts/extract-admin-routes.js` prints the
live route table, which is how this list was found.

All of them require an admin session (`role: "admin"`); a `content_admin` token
gets `403 {"error":"Forbidden"}` unless an entry says otherwise. The generic
`401`, `403` and `429` cases in [§7](#7-common-error-patterns--how-to-handle-them)
apply on top of the per-route errors listed here.

#### GET /v1/admin/health

What the instance says about itself right now. Never cached, and nothing here
throws: each probe catches its own error and reports `ok: false`, because a health
check that fails as a whole says nothing about which dependency went down.

| Field | Meaning |
| --- | --- |
| `version` | Worker build id when the platform supplies one (`CF_VERSION_METADATA`), else `null` |
| `database` | `{ ok, users, invites }` — D1 reachable, plus the two counts that say whether it holds a real instance (`null` when a count could not be read) |
| `storage` | `{ ok, bound }` — the `CONTENT` bucket answered a one-object list |
| `examsSchema` | `{ ok, checked, divergences }` — the exams database against `migrations-exams`; `checked: false` when no exams database is bound, each divergence naming the missing table or column and its migration |
| `now` | The server clock, so a client with a wrong clock can compare |

```bash
curl -H "Authorization: Bearer $TOKEN" https://api.example.com/v1/admin/health
```

```json
{
  "version": "3fce7ebb",
  "database": { "ok": true, "users": 412, "invites": 3 },
  "storage": { "ok": true, "bound": true },
  "examsSchema": { "ok": true, "checked": true, "divergences": [] },
  "now": 1766156400000
}
```

This is not `/v1/health`: that one is public, unauthenticated, and answers only
"is this instance reachable, and are Google and Turnstile on".

The two instance routes below (`version` and `content-backup`) also accept an
admin-scope API token (`Authorization: Bearer osler_mcp_…`, minted in the admin
panel) in place of a browser session — that is how the native Instance
Manager's upgrade runner copies and verifies the content bucket and records
the version, with the token kept in the operator machine's OS credential
vault. The token opens these two routes and nothing else in `/v1/admin`, a
`content_admin` or revoked token is refused, and a token may not run a
content `restore` action: restoring stays a signed-in admin's act.

#### GET /v1/admin/instance/version

Three numbers, because they answer three questions: the recorded version is the
release tag that was deployed, `codeVersion` is what the running bundle was built
from, and the schema version is the last migration Wrangler applied.

```json
{
  "instanceVersion": "0.6.0",
  "recordedAt": 1766156400000,
  "codeVersion": "3fce7ebb",
  "schemaVersion": "0036",
  "schemaMigrations": 36,
  "upgrades": [{ "fromVersion": "0.5.0", "toVersion": "0.6.0", "recordedAt": 1766000000000, "actor": "admin", "status": "ok", "detail": null }]
}
```

`upgrades` is the last ten rows of `instance_upgrades` (append-only).

#### PUT /v1/admin/instance/version

Records the version this instance is on, and appends an upgrade row when it
changed. Audited as `instance_version_recorded` with the previous version.

| Field | Type | Notes |
| --- | --- | --- |
| `version` | string | Required. A release tag or a commit id — anything else is a `400` |
| `note` | string | Optional, truncated to 500 characters |

```json
{ "version": "0.6.0", "note": "cut from fe8b6ec5" }
```

`200` answers `{ "ok": true, "changed": true, "version": "0.6.0", "previous": "0.5.0" }`.
Re-recording the same version answers `changed: false` and appends no row.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"version must be a release tag or a commit id"}` | `version` missing or not a version string |
| `405` | `{"error":"Method not allowed"}` | Any method other than `GET` or `PUT` |

#### GET /v1/admin/instance/content-backup

Whether the second copy exists, and what runs are recorded. The content bucket has
no Time Travel and no export, so this is the only undo for R2.

With the `CONTENT_BACKUP` binding absent, this answers `200` with a setup block
rather than an error — the bucket is the operator's to create:

```json
{
  "ok": true,
  "binding": false,
  "runs": [],
  "setup": {
    "command": "npx wrangler r2 bucket create osler-content-backup",
    "config": "[[r2_buckets]]\nbinding = \"CONTENT_BACKUP\"\nbucket_name = \"osler-content-backup\"",
    "note": "Create the bucket, add that block to cloudflare/worker/wrangler.toml, and redeploy. Until then content has no second copy."
  }
}
```

Bound, it answers `{ "ok": true, "binding": true, "runs": [ ... ] }`. A `409`
with `{ error, reason }` means the backup bucket could not be listed.

#### POST /v1/admin/instance/content-backup

A backup runs in chunks: one request cannot walk a bucket. Every action is audited
(`content_backup_started`, `content_backup_finished`, `content_backup_verified`, `content_backup_verify_page`,
`content_restored`), except the dry run.

| Field | Type | Notes |
| --- | --- | --- |
| `action` | string | `start` (default), `chunk`, `verify`, `restore`, `restore-dry-run` |
| `runId` | string | Required for every action except `start` |
| `cursor` | string | `chunk`, `verify` and `restore`: continue where the last call stopped; pass `null` explicitly to start paged verification |
| `limit` | number | `chunk`, `verify` and `restore`: objects this call may process (verification max 128) |

- `start` → `{ "ok": true, "runId": "…", "cohort": "…", "cursor": null, "done": false, "objects": 0, "bytes": 0 }`, plus a `warning` (`code: "unknown_cohort_run"`) when the cohort in the path is not one this instance knows — a mistyped name is warned about, not refused, and its run completes with only the instance config copied
- `chunk` → `{ "ok": true, "runId", "processed", "bytes", "cursor", "done", "objects", "totalBytes" }`
- `verify` → `ok`, `checked`, `missing`, `mismatched`, `complete` (whether the backup finished), `done` (whether this is the last verification page), and `nextCursor`. Request each page until `done`; do not report success unless `complete` is true and all pages match. Older clients omitting `cursor` are refused rather than given a partial answer if the manifest exceeds 128 objects.
- `restore` / `restore-dry-run` → `{ "runId", ...restored }`: what was restored, what was corrupt, what was skipped. The dry run writes nothing and is not audited as a change.

A run holds one cohort's content tree plus the instance config document
(`_osler.config.json`, copied explicitly from the bucket root, outside the
cohort prefix); a manifest taken on another cohort is refused on chunk,
verify and restore (`409`, `reason: "cohort_mismatch"`). An instance with
several cohorts needs a run per cohort — there is no all-cohorts action, so
the operator enumerates the cohorts (the shared instance-wide tree, if the
instance uses one, is a run of its own). Name the cohort in the path
(`/c/<cohort>/v1/admin/instance/content-backup`) rather than relying on the
admin session's own cohort. The `GET` listing returns `warnings` beside
`runs`: `cohort_without_complete_run` for every known cohort (the registry
unioned with the config host map and the cohorts the content registry
names; the shared tree only when that registry says it holds content) with
no complete run, and `unknown_cohort_run` for a run naming a cohort the
instance does not know. A warning says nothing about freshness.

Each run's objects sit in the backup bucket under
`content-backup-objects/<runId>/` (recorded as `objectsPrefix` in the
manifest at `content-backup/<runId>/manifest.json`), never at their content
keys: every cohort has a qbank manifest and a qid index at the same
unprefixed key, so runs copied to the bucket root overwrote each other and
the overwritten run could no longer verify or restore. A manifest without
`objectsPrefix` predates the separation and its objects are read at the
bucket root, where they were written. The price is explicit: every run is a
full copy — no deduplication between runs, and no retention pruning, so old
runs accumulate until the operator deletes them. The config in a run is the
config as of that run, so restoring cohorts from runs taken at different
times lands the config of the last run restored. A restore writes the
manifest's objects and deletes nothing: objects the manifest does not name
stay in the content bucket.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"runId is required"}` | `chunk`, `verify` or a restore without a run id |
| `400` | `{"error":"action must be start, chunk, verify, restore or restore-dry-run"}` | Unknown action |
| `409` | `{ "error": "...", "reason": "..." }` | The backup bucket refused: missing binding, unreadable manifest, or a restore the backup cannot prove |

#### GET /v1/admin/search/status

Per category: when it was indexed, how many documents, whether it is dirty, the
last error, and how many packs were too big to index whole. Plus the index's
footprint against the database ceiling — search is the one part of the Worker that
grows with what the owner publishes rather than with how many students use it.

```json
{
  "categories": [
    { "category": "qbank", "indexedAt": 1766156000000, "docCount": 4210, "dirty": false, "lastError": null, "cappedPacks": 1 }
  ],
  "documents": 4210,
  "documentBytes": 1094600,
  "databaseBytes": 41230336,
  "ceilingBytes": 524288000,
  "usagePercent": 7.9,
  "warning": "ok"
}
```

`ceilingBytes` is the free plan's 500 MB unless `D1_SIZE_CEILING_MB` is set.
`warning` is `ok`, `approaching` (70%) or `critical` (90%) — and `null`, with
`databaseBytes` and `usagePercent` also `null`, when the size could not be read.
`documentBytes` counts the text the index itself stores for the cohort.

#### POST /v1/admin/search/reindex

Rebuilds one category, or every searchable one, and answers with what actually
landed. This is the "now" button: the index otherwise rebuilds itself on the
hourly cron from the dirty flag a publish sets. Audited as `search_reindex`.

| Field | Type | Notes |
| --- | --- | --- |
| `category` | string | Optional. `qbank`, `flashcard` or `osce`; anything else comes back in the results as `not_searchable`. Omit for all three |

```json
{
  "ok": true,
  "results": [{ "category": "qbank", "documents": 4210, "deletedPacks": 0, "cappedPacks": 1 }],
  "documents": 4210
}
```

`ok` is `false` when any category in the run reported an `error`. A run is bounded
by the invocation's subrequest ledger; a category that did not finish stays dirty
for the next run, and its entry says so.

#### Question banks — `/v1/admin/question-banks`

The D1 question-bank registry. A bank is a table (or a small set of tables) inside a
database the Worker already has a binding for; nothing hardcodes a table name at
compile time, and a row naming a binding this instance does not have is refused
rather than falling back to the core database. Admin only.

| Method | Path | Does |
| --- | --- | --- |
| `GET` | `/v1/admin/question-banks` | Every bank with its question count, plus `availableBindings` |
| `POST` | `/v1/admin/question-banks` | Create a bank |
| `PATCH` | `/v1/admin/question-banks/:id` | Change its `status` or `name` |
| `GET` | `/v1/admin/question-banks/:id/questions` | Paginated questions (`?page=`, `?limit=`) |
| `POST` | `/v1/admin/question-banks/:id/questions` | Add one question |
| `PATCH` | `/v1/admin/question-banks/:id/questions/:questionId` | Edit one question |
| `POST` | `/v1/admin/question-banks/:id/backfill/preview` | What a backfill would insert, with the signature an apply must send |
| `POST` | `/v1/admin/question-banks/:id/backfill/apply` | Apply that plan |

A bank row is
`{ id, slug, name, dbBinding, tableName, mediaPrefix, status, createdAt, updatedAt }`.

Create takes:

| Field | Type | Notes |
| --- | --- | --- |
| `slug` | string | Required, 2–41 characters, lowercase letters, digits and dashes |
| `name` | string | Required, 2–120 characters |
| `dbBinding` | string | Optional, defaults to `DB`. Must name a binding this instance actually has |
| `tableName` | string | Required, `bank_` followed by lowercase letters, digits and underscores |
| `mediaPrefix` | string | Optional |

`201` answers `{ "bank": { ...row, "questionCount": 0 } }`. Errors carry a `code`:
`invalid_slug`, `invalid_name`, `invalid_table`, `unknown_binding`,
`unusable_binding`, `slug_taken` (`409`), `no_binding` (`500`).

A question body is
`{ stem, options[], correct[], explanation?, tags?, difficulty?, chapter?, parentQId?, questionType?, itemIndex?, status? }`;
`201`/`200` answer `{ "question": { ...candidate, "id": "…" } }`, and a question that
cannot be saved as it stands answers `400` with a `code`.

A backfill body names its source:
`{ "source": { "kind": "pack", "key": "content-files/qbank/…" } }` or
`{ "source": { "kind": "questions", "questions": [ … ] } }`. The preview answers the
plan's summary and a `signature`; the apply must send that signature back
(`{"signature": "…"}`) or it is refused with `signature_required`, and a bank that
changed since the preview is refused with `plan_changed` and a fresh preview. A
successful apply answers
`{ "applied": { "inserted", "skipped", "failed", "signature" } }`.

Students sit banks from the QBank **Custom** tab (topic selector, then the
normal quiz view). The student routes are session-or-guest, cohort- and
semester-scoped, and paid-gated exactly like packs; the answer key is never
in a list payload.

| Method | Path | Does |
| --- | --- | --- |
| `GET` | `/v1/question-banks` | Open banks this student may sit, with published counts |
| `GET` | `/v1/question-banks/:id/topics` | Topic tree for the selector: chapter topics, tag subtopics, difficulty counts (published only, cached five minutes per isolate) |
| `GET` | `/v1/question-banks/:id/questions` | Published questions; `?page=`, `?limit=` (max 50), repeated `?chapter=` (empty = uncategorized), repeated `?tag=`, `?difficulty=`, `?order=random`, `?mode=tutor\|exam`. Answer isolation is an exam rule only: `mode=tutor` carries each question's `correctAnswers` and `explanation` for instant feedback, while `mode=exam` and a missing mode return no answer fields at all; any other or duplicated `mode` is `400 invalid_mode`. Cohort, semester and paid gates apply identically in both modes, and `POST …/answer` still grades and records every answer server-side |
| `POST` | `/v1/question-banks/:id/answer` | Grade `{ questionId, chosen[] }` server-side; returns the verdict, explanation, the source bank's labelled pass rate, and this student's per-bank tally |

#### QBank analysis — `/v1/admin/qbank-analysis`

Runs the decision model over a bank. Reads a bank and the model, nothing else: no
content writes, no publishing. The model call uses the admin's own Gemini key
through the same decrypt path the proxy uses, so the instance keeps its logs and
its limits. Admin only.

| Method | Path | Does |
| --- | --- | --- |
| `GET` | `/v1/admin/qbank-analysis/banks` | Banks that can be analysed, each with what a full run would cost: `{ banks: [{ id, slug, name, status, questions, estimate }], model, tokensPerItem }` |
| `POST` | `/v1/admin/qbank-analysis/runs` | Start a run |
| `GET` | `/v1/admin/qbank-analysis/runs/:id` | The run and its counts: `{ run, counts }` |
| `POST` | `/v1/admin/qbank-analysis/runs/:id/step` | Analyse one bounded batch and answer `{ run, remaining, added }` |
| `GET` | `/v1/admin/qbank-analysis/runs/:id/flags` | `{ flags, nextCursor }`, filterable by `?class=`, `?status=` (`open`, `agreed`, `ignored`), `?limit=` (max 200) and `?cursor=` |
| `PATCH` | `/v1/admin/qbank-analysis/runs/:id/flags/:questionId/:code` | Set one flag's status. Body: `{ "status": "open" }`, `"agreed"` or `"ignored"` |
| `POST` | `/v1/admin/qbank-analysis/runs/:id/pause` | Park the run (`paused`) |
| `POST` | `/v1/admin/qbank-analysis/runs/:id/resume` | Set it back to `running` |

Starting a run is two steps on purpose, because it spends money: without
`confirm: true` the answer is `200 { "needsConfirm": true, "estimate": { … }, "bank": { "id", "name" } }`,
and with it the answer is `201 { "run": { … }, "estimate": { … } }`. A run view is
`{ id, bankId, bankSlug, bankName, status, model, classes, thresholds, itemTotal, itemDone, tokensUsed, estTokens, estUsd, lastError, createdAt, updatedAt, finishedAt }`.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"bankId is required"}` | No bank id |
| `400` | `{"error":"Bank not found"}` / `404` | Unknown bank |
| `400` | `{"error":"This Worker has no binding named …"}` | The bank's binding is missing |
| `400` | `{"error":"The bank's table could not be read"}` | The table is unusable |
| `400` | `{"error":"This bank has no questions"}` | Nothing to analyse |
| `400` | `{"error":"No Gemini API key saved on this account"}` | A step with no key on the calling admin's account |
| `409` | `{"error":"Run is paused","run":{…}}` | Stepping a paused run |

A step that finds no more questions marks the run `done` and answers
`{ run, remaining: 0, added: 0 }`.

#### GET /v1/admin/analytics/question-quality

Per-item difficulty, discrimination and distractor behaviour, read from
`question_item_stats`, which the sync path maintains from finished sessions. The
problem rule is applied server-side, so the panel never recomputes a threshold.

Without `?pack=` it lists the packs that have data:

```json
{ "packs": [{ "uid": "qbank/cardiology/questions", "items": 42, "attempts": 380, "correct": 271, "skipped": 9, "updatedAt": 1766156000000 }] }
```

With `?pack=<uid>&limit=<1-500, default 200>` it returns one row per item:

```json
{
  "pack": "qbank/cardiology/questions",
  "timingSource": "d1",
  "items": [
    { "itemId": "q-12", "attempts": 40, "correct": 22, "difficulty": 0.55, "discrimination": 0.31,
      "p50Ms": 41000, "p90Ms": 88000, "timingSource": "d1", "answers24h": null,
      "difficultyBand": "moderate", "discriminationBand": "good" }
  ]
}
```

`p50Ms`/`p90Ms` come from Analytics Engine when it is configured (`timingSource: "ae"`)
and from the stored histogram otherwise. `answers24h` is `null` when that path is
off. The endpoint is cached at the edge for the analytics TTL, like the other
`/v1/admin/analytics/*` routes.

#### Suspicious-question flags — `/v1/admin/question-flags`

Auto-flagged questions with a very low correct rate (possible wrong key),
from tutor and exam aggregates evaluated separately. Staff-scoped: a scoped
admin reads and acts only inside their cohort/semester pairs; settings are
instance-admin only. The rule, defaults (10% / 30 answered) and workflow
are documented in the admin guide (*Question flags*).

| Route | Who | What |
| --- | --- | --- |
| `GET /v1/admin/question-flags?status=active\|open\|confirmed\|fixed\|false_positive\|all&cohort=` | staff | `{ settings, canConfigure, counts, flags }` — flags carry the stats snapshot (rate, Wilson interval, discrimination, top-band rate, option distribution, reasons, severity, still-suspicious) |
| `PATCH /v1/admin/question-flags/status` | staff in scope | `{ source, cohortId, semesterId, packUid, itemId, status, note? }` — `open`, `confirmed`, `fixed` or `false_positive` (permanent until manually reopened) |
| `PUT /v1/admin/question-flags/settings` | instance admin | `{ enabled?, threshold?, minAttempts? }` — threshold is a fraction; applies immediately, no redeploy |
| `POST /v1/admin/question-flags/recompute` | staff | Bounded re-check of historical aggregates inside the actor's scope; `{ disabled, scanned, created, reopened, updated, suppressedFalsePositive }` |

Writes are audited as `question_flag_status`, `question_flag_settings` and
`question_flag_recompute`. New flags notify through the `questionFlagged`
admin push event (aggregated per scope, 15-minute rate window).

#### POST /v1/admin/content/pipeline/dry-run

What a batch publish would change and what it would refuse, writing nothing.
Audited as `content_dry_run`.

| Field | Type | Notes |
| --- | --- | --- |
| `keys` | string[] | Staged keys to check. Omit to check what is staged under `content-staging/` (the answer says `discovered: true`) |

```json
{
  "ok": true,
  "checked": 12,
  "discovered": false,
  "partial": false,
  "verdict": "ready",
  "counts": { "total": 12, "publishable": 11, "blocked": 1, "new": 4, "changed": 6, "unchanged": 1 },
  "items": [{ "key": "content-staging/qbank/cardio/questions.json", "dstKey": "content-files/qbank/cardio/questions.json", "category": "qbank", "kind": "changed", "block": null, "errors": [] }],
  "blocks": ["invalid_content"],
  "categories": ["qbank"],
  "truncated": false
}
```

`verdict` is `ready`, `nothing_to_publish` or `blocked_only`. A block code is one of
`invalid_key`, `unknown_category`, `missing_object`, `invalid_content`. `partial` is
true when the invocation's ledger stopped the run short — the screen says so rather
than implying the tree was checked whole. `truncated` is about the item list, not
the run.

| Status | Body | When |
| --- | --- | --- |
| `403` | `{"error":"Direct R2 operations disabled in managed-only mode"}` | `CONTENT_ONLY_MANAGED` is on |
| `503` | `{"error":"Content storage not configured"}` | No `CONTENT` binding |

#### POST /v1/admin/content/publish-batch

Publishes a set of staged files and records what was there before each one, so the
batch can be undone. Every file that already had bytes is copied to
`content-batch-backup/<batch>/` **before** it is overwritten — an etag cannot be
turned back into an object. Audited as `publish_batch` with the batch id.

| Field | Type | Notes |
| --- | --- | --- |
| `keys` | string[] | Required. Staged keys (`content-staging/…`); non-staged keys are dropped, and duplicates are collapsed |

```json
{
  "ok": true,
  "batchId": "batch_01J…",
  "published": ["content-files/qbank/cardio/questions.json"],
  "failed": 0,
  "failedKeys": [],
  "skippedKeys": [],
  "remaining": 0,
  "complete": true,
  "categories": ["qbank"]
}
```

`remaining` counts keys the ledger did not reach plus whatever the copy itself left;
`complete` is true only when both are zero. The category manifests are rebuilt
afterwards, and the search index is marked dirty from them.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"keys required"}` | No usable staged key |
| `403` | managed-only mode | `CONTENT_ONLY_MANAGED` |
| `503` | `{"error":"Content storage not configured"}` | No `CONTENT` binding |

#### GET /v1/admin/content/batches

The last twenty publish batches, newest first:
`{ "batches": [{ "id", "actor_id", "created_at", "files", "published", "failed", "status", "undone_at" }] }`.
`status` is `open` until every item is handled, then `undone` after a complete undo.

#### POST /v1/admin/content/batches/:batchId/undo

Puts a batch back. For each item it restores the parked bytes, or deletes the file
the batch created, and it refuses to touch a file another admin has published since
— that is reported as a conflict, never reverted. Audited as `undo_publish_batch`.

```json
{
  "ok": true,
  "batchId": "batch_01J…",
  "verdict": "complete",
  "restored": ["content-files/qbank/cardio/questions.json"],
  "deleted": [],
  "conflicts": [{ "dstKey": "content-files/…", "reason": "changed since the batch" }],
  "skipped": [],
  "categories": ["qbank"],
  "manifestStale": false,
  "remaining": 0,
  "complete": true
}
```

`manifestStale` is the "the files are back, the tree needs a retry" signal: the
categories whose manifest rebuild failed. `remaining` is non-zero when the ledger
stopped the undo short; re-call to continue.

| Status | Body | When |
| --- | --- | --- |
| `404` | `{"error":"No such batch"}` | Unknown batch id |
| `409` | `{"error":"That batch is already undone"}` | Second undo of a finished batch |

#### POST /v1/admin/content/upload-multipart

The single-request upload cannot carry a large file: the body is base64 (about 33%
inflation), it is capped by the JSON reader, and Cloudflare caps the request body at
100 MB — so the practical limit was ~22 MB. This path sends raw binary parts and the
ceiling becomes R2's 5 GB object size. Six actions:

| Action | Request | Answer |
| --- | --- | --- |
| `POST /upload-multipart` | `{ "key": "content-files/…", "size": 123456 }` | `{ ok, key, uploadId, partBytes, minPartBytes, maxParts }` |
| `PUT /upload-multipart/part?key=&uploadId=&partNumber=` | Raw bytes in the body | `{ ok, partNumber, etag }` |
| `GET /upload-multipart/status?key=&uploadId=` | — | `{ ok, key, uploadId, declaredSize, partBytes, minPartBytes, maxParts, parts: [{ partNumber, size }] }` |
| `POST /upload-multipart/complete` | `{ "key", "uploadId", "parts": [{ "partNumber", "etag" }] }` | `{ ok: true, key }` |
| `POST /upload-multipart/abort` | `{ "key", "uploadId" }` | `{ ok: true }` |
| other paths under the prefix | — | `404` |

`uploadId` may travel in an `x-upload-id` header on the part upload instead of the
query string, so it stays out of access logs. The upload is tracked per admin, which
is what makes the rest work: an upload this server is not tracking is a `404
"unknown upload"`, a part staged under a different key than the upload's is a `400`,
and the per-admin in-flight cap is enforced inside the insert, so two racing inits
cannot both take the last slot (`429 "too many in-flight uploads"`, with
`retryAfterSec`).

Parts are validated against **server-observed** sizes, not the client's claims:
`413` when a part or the running total passes the upload ceiling, `400` for a part
number out of range, an empty part or an invalid parts payload. A completed upload
goes through `propagateContentWrite` like any other content write, and is audited as
`content_upload_file` with `multipart: true`.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"<key problem>"}` | The key is not a writable content key |
| `400` | `{"error":"Invalid JSON body"}` | Unparseable body on init, complete or abort |
| `404` | `{"error":"unknown upload"}` | The id is not one this admin started |
| `500` | `{"error":"could not complete upload"}` | R2 refused the completion; the staged parts are aborted and the tracking dropped so a retry starts clean |
| `503` | `{"error":"upload tracking unavailable"}` | The D1 tracking write failed — fails closed rather than staging untracked parts |

#### POST /v1/admin/content/verify-prefix

Read-only preflight for the rclone-first workflow: what actually landed under a
folder before anything is adopted. It walks the prefix within the invocation's
ledger, so it can never be the call that exhausts a run.

| Field | Type | Notes |
| --- | --- | --- |
| `prefix` | string | Required, a category folder such as `content-files/qbank/cardio/` |

```json
{
  "ok": true,
  "scope": "content-files/qbank/cardio/",
  "category": "qbank",
  "keys": 128,
  "dataFiles": 96,
  "imageFiles": 31,
  "adopted": 0,
  "truncated": false,
  "sample": ["content-files/qbank/cardio/questions.json"]
}
```

`adopted` is `null` when the count could not be read — a preflight that reports "0
adopted" over a failed query would invite a duplicate backfill. `truncated` is true
only when the walk stopped with R2 pages unseen, not merely because it took several
pages.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"prefix required, e.g. content-files/qbank/cardio/"}` | No prefix |
| `400` | `{"error":"<parser message>"}` | A prefix outside the content tree |
| `503` | `{"error":"Content storage not configured"}` | No `CONTENT` binding |

#### POST /v1/admin/content/adopt-folder

The one-shot import: verify the folder, adopt the packs the registry does not have,
then rebuild just that folder's manifest branch. Re-call with the same prefix until
`complete: true` — every run is bounded by the subrequest ledger, so a free instance
adopts a few files at a time and converges instead of failing mid-way. Audited as
`adopt_folder`.

| Field | Type | Notes |
| --- | --- | --- |
| `prefix` | string | Required |
| `limit` | number | Files adopted in this run, 1–40, default 20 |
| `cursor` | string | Resume a listing that stopped early (the answer's `nextCursor`) |

```json
{
  "ok": true,
  "scope": "content-files/qbank/cardio/",
  "category": "qbank",
  "nextCursor": null,
  "verified": { "keys": 128, "dataFiles": 96, "imageFiles": 31, "truncated": false },
  "backfilled": 96,
  "errors": [],
  "manifest": "ok",
  "manifestPartial": false,
  "complete": true,
  "remaining": 0
}
```

`manifest` is `ok`, `empty`, `partial`, `skipped` or `error: <message>`. `complete`
is true only when the listing exhausted, every candidate was adopted and the
manifest is not partial; `remaining` is then 0.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"prefix required, e.g. content-files/qbank/cardio/"}` | No prefix |
| `500` | `{"error":"DB write failed for <scope>: …", "backfilled": n}` | The registry batch write failed; the run is reported rather than half-silent |

#### POST /v1/admin/content/copy-prefix

Server-side `rclone copy`: duplicate every key under one folder to another path
without the bytes passing through the client. A pure file operation — D1 rows are
**not** repointed, so run the adopt/backfill path on the destination to adopt the
copies. Both touched categories' manifests are regenerated.

| Field | Type | Notes |
| --- | --- | --- |
| `from` | string | Required, a `content-files/` prefix |
| `to` | string | Required, a `content-files/` prefix |

```json
{ "ok": true, "from": "content-files/qbank/cardio/", "to": "content-files/qbank/cardio-2027/", "copied": 128, "skippedLongKeys": 0, "complete": true, "remaining": 0, "cursor": null, "manifestStale": false }
```

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"<parser message>"}` | A prefix that does not start with `content-files/`, is not under a content category, is too long, or nests with the other (`from and to must not nest`) |
| `403` | managed-only mode | `CONTENT_ONLY_MANAGED` |
| `503` | `{"error":"Content storage not configured"}` | No `CONTENT` binding |

#### POST /v1/admin/content/import

Imports packs from a bundle payload — the HTTP half of the MCP round-trip. It
updates packs matched by id (preferred) or published key, and creates the rest.
Drafts only: publishing stays an explicit step. One bad item fails inline without
aborting the rest.

| Field | Type | Notes |
| --- | --- | --- |
| `packs` | object[] | Required, 1–10 entries: `{ id? , publishedKey?, body, contentType?, title?, language?, targetPath?, assets?[], expectedUpdatedAt? }` |
| `validateFirst` | boolean | Default `true`; validates each body before writing |
| `dryRun` | boolean | Preview the match and the validation without writing |

```json
{
  "total": 2,
  "succeeded": 1,
  "failed": 1,
  "results": [
    { "ok": true, "id": "obj_01J…", "action": "updated", "title": "Cardiology", "updatedAt": 1766156400000, "assetsUploaded": 2 },
    { "ok": false, "id": "obj_01K…", "error": "expectedUpdatedAt is stale" }
  ]
}
```

A stale `expectedUpdatedAt` refuses that item instead of reverting it. Created packs
answer `action: "created"` and carry `failedAssets` when an asset did not land.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"packs must be an array of 1-10 bundle entries"}` | Wrong shape or count |
| `413` | `{"error":"Request body exceeds the 12MB limit — import in smaller batches"}` | Body too large |
| `503` | `{"error":"Content storage not configured"}` | No `CONTENT` binding |

This route accepts a `content_admin` session as well as `admin`.

#### GET /v1/admin/access/preview

What invite-only mode would mean for this instance, before it is switched on. The
mode itself lives in the instance config (`worker.access.mode`), so turning it on is
a config write; this is the dry run around it.

```json
{
  "settings": { "mode": "open", "guestsAllowed": true, "requestsOpen": true, "emailRequired": false },
  "mode": "open",
  "counts": { "activeInvites": 3, "pendingRequests": 1, "registeredUsers": 412 },
  "warnings": ["guests_closed_email_required"]
}
```

Warnings are `no_usable_invites`, `guests_closed` (both only in invite mode) and
`guests_closed_email_required` (independent of the mode: an email requirement closes
the anonymous tier wherever it is on).

#### GET /v1/admin/invites · POST /v1/admin/invites

`GET` lists the newest 200 invites:
`{ "invites": [{ "id", "code_hint", "cohort_id", "note", "max_uses", "uses", "expires_at", "revoked_at", "created_by", "created_at" }] }`.
The code itself is never stored — `code_hint` is its last four characters.

`POST` mints one. The plaintext code is returned **once**, in this response; nothing
can read it back later, which is the point. Audited as `create_invite`.

| Field | Type | Notes |
| --- | --- | --- |
| `cohortId` | string | Optional, defaults to `default`; 1–80 characters |
| `note` | string | Optional, truncated to 200 characters |
| `maxUses` | number | Optional, 1–500, default 1 |
| `expiresInDays` | number | Optional, 1–365; omit for no expiry |

`201` answers `{ "ok": true, "id", "code", "cohortId", "maxUses", "expiresAt" }`.
Validation failures are `400 { "error": "<field> must be …" }`. An invite cannot
carry a role.

#### POST /v1/admin/invites/revoke

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | Required |

`200 { "ok": true }`. Audited as `revoke_invite`.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"id is required"}` | No id |
| `404` | `{"error":"No such invite, or it is already revoked"}` | Nothing to revoke |

#### GET /v1/admin/access/requests

The join-request queue, newest first, capped at 200. `?status=all` includes decided
rows; anything else shows only pending ones.

```json
{ "requests": [{ "id": "req_01J…", "name": "…", "email": "…", "note": null, "status": "pending", "created_at": 1766156400000 }] }
```

#### POST /v1/admin/access/requests/decide

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | Required. The request row |
| `decision` | string | Required. `approve` or `deny` |

Approving mints a single-use invite in the default cohort and returns its code once,
so the admin can paste it into the reply they are already writing — nothing is
emailed from here, because a private instance may have no relay at all. Audited as
`approve_access_request` or `deny_access_request`.

```json
{ "ok": true, "decision": "approve", "inviteId": "inv_01J…", "code": "OSLER-7F2K-9QX4" }
```

A deny answers `{ "ok": true, "decision": "deny" }`.

| Status | Body | When |
| --- | --- | --- |
| `400` | `{"error":"id and decision (approve or deny) are required"}` | Missing field or an unknown decision |
| `404` | `{"error":"No pending request with that id"}` | Not a pending request |

#### Semester requests — `GET /v1/me/cohorts`, `POST /v1/me/semester-request`, `GET|POST /v1/admin/access/semester-requests`

A student may ask for a semester of a cohort they already belong to that is not
open to them yet. Approval opens that semester's **content only** (the
`user_semesters` history row the scope seam reads); it never moves the
student's home cohort/semester pointers. Schema: migration
`0061_semester_requests.sql` (fresh chain `0009`); the Worker also self-heals
the table on a database that has not applied it.

`GET /v1/me/cohorts` (signed-in) answers the student's live memberships,
primary first, each with its semester choices for the cohort→semester menu,
plus the active and home pointers:

```json
{ "memberships": [{ "cohortId": "61", "label": "Batch 61", "kind": "batch",
    "role": "student", "isPrimary": true, "semesterId": "61-s8", "status": "active",
    "semesters": [
      { "id": "61-s8", "slug": "s8", "label": "Semester 8", "status": "active",
        "sortOrder": 8, "access": "open", "isHome": true, "request": null },
      { "id": "61-s10", "slug": "s10", "label": "Semester 10", "status": "active",
        "sortOrder": 10, "access": "requestable", "isHome": false,
        "request": { "id": "…", "status": "pending", "createdAt": 1766156400000, "decidedAt": null } }
    ] }],
  "activeCohortId": "61", "activeSemesterId": "61-s8",
  "homeCohortId": "61", "homeSemesterId": "61-s8" }
```

`access: "open"` means the seam already lets them read it; `"requestable"`
means active + listed in an active cohort they belong to. Semesters that are
neither (unlisted, archived and never opened) are omitted. `request` carries
their latest pending/rejected ask, else `null`.

`POST /v1/me/semester-request` with `{ "cohortId", "semesterId" }` files the
ask. It is idempotent while pending and rate-limited like the other
self-service mutations; a student may hold at most 10 pending asks.

| Status | Body | When |
| --- | --- | --- |
| `201` | `{ "ok": true, "status": "pending", "requestId", "cohortId", "semesterId", "createdAt" }` | Filed |
| `200` | same with `"alreadyPending": true` | A pending ask already stands |
| `200` | `{ "ok": true, "status": "open", "alreadyOpen": true, … }` | Already readable; nothing filed |
| `400` | `code: "cohort_unknown"` / `"semester_unknown"` | Malformed id |
| `403` | `code: "not_a_member"` / `"cohort_archived"` | Not a live member / cohort archived |
| `404` | `code: "semester_unknown"` | No such active, listed semester in that cohort |
| `429` | `code: "too_many_pending_requests"` | 10 pending asks already held |

`GET /v1/admin/access/semester-requests` is the Access-panel queue, oldest
first, capped at 200: `{ "requests": [{ "id", "userId", "username",
"displayName", "email", "cohortId", "cohortLabel", "semesterId", "semesterSlug",
"semesterLabel", "status", "createdAt", "decidedAt", "decidedBy" }],
"pendingCount", "scope": { "global", "batches", "instance" } }`.
`?status=all` includes decided rows; `?cohort=<id>` narrows. A `batch_admin`
sees only their batches, an instance admin all, a `content_admin` none
(holding people is the gate, as with moving a student's semester).

`POST /v1/admin/access/semester-requests/decide` with
`{ "id", "decision": "approve" | "reject" }` (`"deny"` is accepted as
`"reject"`). Approving a student who has left the cohort answers
`409 code: "not_a_member"` and leaves the ask pending; deciding twice answers
`409 code: "semester_request_decided"` with the standing `status`. Success
answers `{ "ok": true, "decision", "request": { … } }` and audits as
`approve_semester_request` / `reject_semester_request`. After a rejection the
student may ask again. `GET /v1/admin/badges` also carries
`semesterRequestCount` (also spelled `semesterRequests`), scoped the same
way as the queue. The bare spellings `GET /v1/admin/semester-requests` and
`POST /v1/admin/semester-requests/<id>/approve|reject` are the same queue
and decision.

#### POST /v1/admin/guest/revoke

The kill switch for guest credentials. Every guest credential and media token
carries the epoch it was minted under; this bumps `worker.guestEpoch` in the
instance config, and all of them are invalid at the next config refresh (a minute
per isolate at most) with no per-request lookup and no D1 row per guest. **Sessions
are untouched** — this revokes the anonymous tier only. Audited as
`revoke_guest_credentials`.

```json
{ "ok": true, "guestEpoch": 4 }
```

| Status | Body | When |
| --- | --- | --- |
| `500` | `{"error":"Corrupt config"}` | The stored config is not a JSON object; nothing is bumped |
| `503` | `{"error":"Content storage not configured"}` | No `CONTENT` binding — the config lives in R2 |

---

## 6.1 Plugin & Anki endpoints

Student plugins are declarative manifests + signed webhooks; no plugin
code runs in Osler. The full contract (capability matrix live vs
declared-only, manifest/index schemas, publishing, consent/update
semantics, webhook verification) is [`plugins.md`](plugins.md); Anki
details are in [`plugins/anki/ANKI.md`](../plugins/anki/ANKI.md). All routes below are
**session-only** — API/MCP tokens cannot reach them. Authorization uses
the stored consented permissions. Errors are `{error, code?}`.

| Route | Notes |
| --- | --- |
| `GET /v1/plugins` | Governance, sources, installs (incl. `pendingUpdate{version,hash,addedPermissions,reasons,manifest}`), actions/pages registry |
| `POST /v1/plugins/sources` | `{url, name?}` GitHub-raw index only → `201 {source, plugins, catalogErrors}`; `400 invalid_source_url`/`source_unreadable`, `403 plugins_disabled` |
| `DELETE /v1/plugins/sources/:id` | Removes source and **disables** its installs → `{ok, disabledInstalls}` |
| `GET /v1/plugins/catalog?sourceId=` | `{plugins, catalogErrors}` (per-entry isolation, 60 s isolate cache); `404 source_not_found` |
| `POST /v1/plugins/preview` | `{sourceId, pluginId}` → entry + `trustAllowed`, `revoked`, `existingInstall` |
| `POST /v1/plugins/install` | `{sourceId, pluginId, manifestHash, acceptedPermissions, confirmCarryover?}`; `409 manifest_changed`/`carryover_confirmation_required`, `400 permissions_not_accepted`, `403 plugin_revoked`/`trust_not_allowed` |
| `PATCH /v1/plugins/:id` | `{enabled}` enable/disable (disable keeps data) |
| `DELETE /v1/plugins/:id` | `{confirmDeleteData:true}` uninstall, deletes data/settings/secrets/webhooks |
| `POST /v1/plugins/:id/check-update` | Auto-applies only non-security diffs; else parks → `{updateAvailable, applied, addedPermissions, reasons}` |
| `POST /v1/plugins/:id/apply-update` | `{acceptedPermissions, confirmUpdate:true}`; `409 no_pending_update` |
| `POST /v1/plugins/:id/reject-update` | Keeps current version, clears pending |
| `PUT /v1/plugins/:id/settings` | `{values}` type-checked; secrets encrypted/write-only, audit records keys only |
| `GET/PUT/DELETE /v1/plugins/:id/data/:key` | KV: value ≤64 KiB, total ≤ manifest quota (`413 plugin_quota_exceeded`) |
| `GET /v1/plugins/:id/pages/:pageId` | Declarative page (effective-enabled only) |
| `POST /v1/plugins/:id/actions/:actionId` | `{context?, confirm?}` → `{kind, target}` / `{kind:"webhook", queued}`; `400 confirm_required` |
| `GET/POST /v1/plugins/:id/webhooks` | List / create `{url, events}` → `201 {webhook, secret}` (secret once, ≤10/plugin) |
| `DELETE /v1/plugins/:id/webhooks/:wid` | Deletes webhook + deliveries |
| `POST /v1/plugins/:id/webhooks/:wid/test` | Sends first subscribed event with `{test:true}` |
| `POST /v1/plugins/:id/deliveries/:did/replay` | Resets attempts; delivery-time checks still apply |
| `POST /v1/plugins/:id/content` | Bounded content read: 1–10 refs, 256 KiB cap, `content.read` (+`content.readPaid` for paid), shares Anki daily/batch limits; `403 anki_disabled`, `409 anki_limit`, `413 too_large` |
| `GET /v1/anki/status` | `{pluginsEnabled, enabled, installed, limits, usage, models, reservationTtlMs}` |
| `POST /v1/anki/preview` · `POST /v1/anki/reserve` | `{refs, …}` → counts/batches/usage; reserve claims quota and returns notes + `reservationId` |
| `POST /v1/anki/reservations/:rid/complete` | `{outcomes, final}` → summary; emits `anki.exported` |
| `POST /v1/anki/reservations/:rid/apkg` | `{deckMode, deckName?}` → `.apkg` download |
| `GET /v1/anki/reservations/:rid/media/:file` | Reservation media bytes |

Webhook deliveries carry `x-osler-event`, `x-osler-delivery`,
`x-osler-timestamp` and `x-osler-signature: sha256=<base64url
HMAC-SHA256(secret, "<timestamp>.<rawBody>")>`; max 5 attempts, then
dead; auto-disable after 10 failures. See `plugins.md` §Webhooks.

---

## 7. Common error patterns & how to handle them

### Authentication errors (`401`)

Any `401` from an authenticated route means the bearer token is missing, malformed, expired, revoked, or belongs to a deleted user. The correct client behavior is:

1. Clear the locally-stored session token.
2. Redirect to the login screen (or show a "session expired" modal).
3. Do **not** automatically retry the request with the same token.

```javascript
if (response.status === 401) {
  sessionStorage.removeItem("osler.session");
  location.href = "/?session=expired";
  return;
}
```

The single `401` message is `{"error":"Authentication required"}` for authenticated routes, and `{"error":"Invalid username or password"}` for `POST /v1/auth/login`. Do not try to differentiate "missing token" from "expired token" — the server does not expose this.

### Authorization errors (`403`)

A `403` means you are authenticated but not allowed to do the thing. Common causes:

| Cause | Example | Client behavior |
| --- | --- | --- |
| Wrong role | `student` calling `/v1/admin/*` | Hide the admin UI; show "you do not have access" |
| `content_admin` accessing another user's draft | `GET /v1/admin/content/<someone-else's-id>` when status≠`published` | Hide the link; show ownership error |
| Wrong Origin | Cross-origin request from a site outside the allowed set (`ALLOWED_ORIGIN` plus `worker.origins`) | This is a deployment misconfiguration; fix `ALLOWED_ORIGIN` in `wrangler.toml` or add the origin to `worker.origins` in the instance config |
| Token role is `student` but route requires `admin` | Promote the user via D1 | Show "insufficient privileges" |

### Validation errors (`400`)

Validation errors are returned as a single human-readable message in `error`. The server does not return structured field-level errors — the client should display the message verbatim or parse the common patterns:

| Message fragment | Meaning |
| --- | --- |
| `"Invalid"` | Generic input validation failure |
| `"Password must be at least 10 characters with 2 character classes"` | Weak password |
| `"Type DELETE to confirm account deletion"` | Missing/wrong `confirm` field |
| `"Cannot delete your own account"` / `"You cannot demote yourself..."` | Self-protection guard |
| `"Draft is empty"` | Tried to submit/publish a content object with no draft body |
| `"No pending snapshot found"` | Tried to approve without a pending snapshot |
| `"Invalid content type"` | Unknown `contentType` on `POST /v1/admin/content` |
| `"Invalid body"` | Empty or >1MB draft body |
| `"Invalid progress document"` | Malformed sync payload |
| `"Progress document is too large"` | Sync document >900 KB UTF-8 |
| `"Invalid reset request"` / `"This reset link is invalid or expired"` | Reset token invalid/used/expired |
| `"This sign-in link is invalid or expired"` | Google handoff ticket invalid/used/expired |

### Conflict errors (`409`)

`409` is returned when a uniqueness constraint is violated:

- `POST /v1/auth/register` with a duplicate `username` or `email` → `{"error":"That username or email is already in use"}`
- `PATCH /v1/account` with an `email` already used by another account → `{"error":"That email is already in use"}`

The client should treat these as user-facing errors and prompt for a different value.

### Rate-limit errors (`429`)

When you receive `429`:

1. Stop sending requests immediately.
2. Wait at least 60 seconds (the bucket window).
3. Retry once. If still `429`, exponential backoff.

The server uses an in-memory LRU per Worker isolate, so the effective rate limit may be slightly higher than the table suggests when traffic is spread across multiple isolates. Do not try to "find" the limit — design the client to back off on the first `429`.

For harder guarantees, front the Worker with Cloudflare Rate Limiting Rules configured in the dashboard.

### Service-unavailable errors (`503`)

`503` indicates a configuration problem, not a transient outage:

| Message | Cause |
| --- | --- |
| `"Worker is not configured"` | `DB` or `JWT_SECRET` env var is missing on the Worker |
| `"Google sign-in is not configured"` | Missing `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, or `WORKER_URL` |
| `"Content storage not configured"` | R2 bucket `CONTENT` is not bound in `wrangler.toml` |

These are deployment issues — the client should show a "service unavailable" message and not retry automatically. Operators should check `wrangler.toml` and redeploy.

### Internal server errors (`500`)

`500` means an unexpected exception was thrown. The error is logged via `console.error` and visible in `wrangler tail` or the Cloudflare dashboard logs. The response body is the generic `{"error":"Internal server error"}` — no internal details are leaked.

If you encounter repeated `500`s:

1. Check `wrangler tail` for the exception stack.
2. Verify D1 schema is up to date (`npm run db:list`).
3. Verify R2 bucket is bound (`env.CONTENT`).
4. Open an issue with the log timestamp.

### Network errors & retries

The Worker does not implement request idempotency. For mutating endpoints (`POST`, `PUT`, `PATCH`, `DELETE`), a network timeout does **not** mean the request failed — it may have succeeded on the server but the response was lost. The client should:

- For idempotent operations (`GET`, `PUT /v1/sync` with merged timestamps): retry with exponential backoff.
- For non-idempotent operations (`POST /v1/auth/register`, `DELETE /v1/account`): do **not** auto-retry. Show an error and let the user decide.
- For `POST /v1/admin/content/:id/approve` and similar state transitions: re-fetch the object with `GET /v1/admin/content/:id` to see the current status before retrying.

### Empty / null handling

Several endpoints return `null` for missing optional fields:

- `GET /v1/admin/content/:id` returns `body: null` if R2 has no draft/published object.
- `GET /v1/admin/content/:id/diff` returns `pending: null` and/or `published: null` if those snapshots don't exist.
- `GET /v1/auth/me` returns `providers: []` (empty array, not null) for password-only accounts.
- User objects return `email: null` (not omitted) if no email is set.

Clients should explicitly handle `null` rather than relying on field presence.

### Pagination

Only two endpoints paginate:

| Endpoint | Page size |
| --- | --- |
| `GET /v1/admin/audit` | 50 |
| `GET /v1/admin/users` | 25 |

Both use 1-indexed `page` query param. The response includes `total`, `page`, and `limit` so the client can render "Page X of Y". `GET /v1/admin/content` does **not** paginate — it has a hard cap of 100 items, narrowed by the `q` query param if the result set is too large.

### CORS preflight

Browsers send an `OPTIONS` preflight before any non-simple cross-origin request. The Worker handles `OPTIONS` with `204 No Content` and the full CORS header set — no application logic runs. Preflight responses are cacheable for 86,400 seconds (`Access-Control-Max-Age: 86400`).

If your client sees CORS errors:

1. Confirm the request `Origin` is in the allowed set exactly — `ALLOWED_ORIGIN` plus any `worker.origins`, scheme and port included. A near miss (a trailing slash on the config entry is fine, a subdomain or a port is not) is refused.
2. Check that the request includes `Origin` header (browsers do; curl does not unless you add `-H "Origin: ..."`).
3. Verify the Worker is deployed and `/v1/health` returns 200.

### Timezone & timestamp handling

All timestamps are integer Unix epoch milliseconds (UTC). The server never interprets or stores local time. Clients should format timestamps in the user's locale for display but always transmit and store as integers.

| Field | Example value | Meaning |
| --- | --- | --- |
| `expiresAt` | `1735606400000` | Session expiry (ms since epoch) |
| `createdAt` | `1734000000000` | User/account creation time |
| `updatedAt` | `1735000100000` | Last sync document update |
| `submittedAt` | `1734490000000` | Content submission time |
| `reviewedAt` | `1734500000000` | Content review time (approve/reject) |
| `exp` (in JWT payload) | `1735606400` | Unix epoch **seconds** (not ms!) |

The `exp` field inside the JWT payload is in seconds — this is the OAuth/JWT standard. The server multiplies by 1000 before comparing to `Date.now()`. Clients should not need to read this field directly.

### Conflict resolution in sync

Sync uses per-kind server snapshots to reject concurrent stale writes, then merges records by their timestamps:

- **QBank**: newer `timestamp` wins (ties go to local).
- **Flashcards**: newer `lastReviewed` wins (ties go to local).

If two devices edit different records offline, the client re-pulls and retries so both records converge. If both edit the same QBank question, the record with the newer timestamp wins; there is no three-way field-level diff. For Osler's use case (per-question answer history) each question's record is an atomic snapshot, not a partial update.

If a user reports "my progress was lost", check whether the same record was edited on multiple devices and compare its record timestamp. A 409 keeps the losing device's local changes available for re-pull and retry; same-record edits still resolve by the merge rules above.

---

## 8. Revision history

| Date | Change |
| --- | --- |
| Initial | API reference extracted from `cloudflare/worker/src/index.ts`. Covers all 39 public, authenticated, sync, and admin endpoints. |
| 2026-07-31 | Added the public R2 content endpoints (`GET /v1/content/<category>/<path>` and `GET /v1/content-manifests/<category>/manifest.json`), their `CORP: cross-origin` override, and the httpOnly route-gating cookie note. Covers 41 endpoints. |
| 2026-12-19 | Added [Additional admin endpoints](#additional-admin-endpoints): request fields, responses and error cases for the 24 admin routes the prose sections did not cover, read from each handler and checked against `node scripts/extract-admin-routes.js`. Includes the sub-routes of the two mounted namespaces (question banks, qbank analysis) and `PUT /v1/admin/instance/version` and `POST /v1/admin/content/batches/:id/undo`, which the earlier table missed. |
| 2026-11-08 | Added the curriculum endpoints (`GET /v1/curriculum` public sheet, `GET/PUT /v1/admin/curriculum` on the dedicated R2 file) and the self-service MCP study-token routes (`GET/POST/DELETE /v1/account/mcp-tokens`, forced `student` scope). Documented the `/v1/config` curriculum overlay + config-PUT forwarding. |

For the changelog of the Worker itself, see [`CHANGELOG.md`](CHANGELOG.md). For deployment-related changes (env vars, migrations, R2 binding), see [`cloudflare-backend.md`](./cloudflare-backend.md).
