# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **Safari ≤ 17.x: blank hub content ("content does not show") on every folder-driven surface** — a third, independent WebKit-only failure mode, in the CSS layout rather than the cache or the parser. The app shell sized its content column with a `height: 100%` chain: `.osler-vt-content` (`h-full`) → each studio root (`h-full`) → `NavigationStack` (`h-full`). Older WebKit treats a flex item's *flexed* height as indefinite when resolving a percentage child, so that three-deep chain collapsed to 0 and every `absolute inset-0` layer beneath it — the folder surfaces of Videos, Flashcards, QBank Content, OSCE, Library (mobile) and Settings — rendered at zero height under a live shell. Pure flex sizing is immune, so the chain is now `flex-1 min-h-0` end to end: `.osler-vt-content`, the studio roots, `NavigationStack` (which now carries `flex flex-col` itself), and the QBank tab panes. The mobile Library wrapper had to become a flex column too — `flex-1` only computes a height inside a flex container, so leaving it a plain `h-full` block dropped the stack to `auto` and reproduced the same blank hub the change set out to remove.

The defect is **CSS Flexbox §9.9.4**: a flex item with `overflow: visible` is *indefinite* for resolving a child's percentage height. `.osler-vt-content` is `overflow: visible`, so the same collapse reached one level further — every view root that mounts **directly** in it and sized itself with `h-full` (Dashboard, Learn, Profile, QBank history, QBank results, the QBank / Settings / OSCE error branches, the QBank hub root, Settings desktop, OSCE's studio root, and Library's desktop sidebar). Those now carry `flex-1 min-h-0` as well; `flex-basis: 0%` takes precedence over `height: 100%` for a flex item, so the two can never disagree. A `h-full` *deeper* in the tree is fine where its parent is definite — an `absolute inset-0` NavigationStack layer, or a box that clips — so the deliberately content-sized ones (the OSCE deck cards' grid-row fill, the flashcard progress bars) are untouched. Grepping `h-full` cannot tell these apart; `osler-pct-height-scan.mjs` classifies each one by its parent's overflow and flex-basis, and reports 0 at-risk elements across all ten routes. Verified by measuring the rendered chain on every touched surface at desktop and mobile in both Chromium and WebKit — every height is byte-identical before and after.
- **Safari / iPadOS / iOS: hubs stuck on their skeleton forever** — WebKit can wedge a connection so that a `fetch` hangs indefinitely with no error event and no rejection, which left the manifest/pack fetch pending and the hub skeleton up with no way out. `fetchWithLocalFallback` now bounds every attempt at 15s (clearing the timer as soon as response headers arrive, so large pack bodies are never cut short mid-download), which turns a wedged connection into a catchable error the hub's existing retry state can surface, and the unversioned content strategy in the service worker gained a 10s `networkTimeoutSeconds` so it falls back to cache instead of waiting. Version-stamped URLs keep their cache-first path and the explicit-download path keeps its separate 30s bound, so pack downloads are unaffected.

- **Safari 15.4–16.3: blank article readers / AI markdown after the Videos fix (other surfaces)** — a follow-up audit of every surface beyond the Videos hub found a second, independent WebKit-only failure mode. Safari ≤ 16.3 cannot even *parse* a script containing a regex literal with a lookbehind (`(?<=` / `(?<!`) — the whole chunk fails to evaluate with a `SyntaxError`, so the surface that loads it renders nothing (the same "content does not show" symptom). Three runtime dependencies shipped lookbehind literals into the bundle: `@milkdown/preset-commonmark` (strong input rule) and `@milkdown/preset-gfm` (strikethrough input rule) — both load with the milkdown article-reader/editor chunks used by the Learn + Library article surfaces, notes, and the admin content studio — plus `mdast-util-gfm-autolink-literal` (email autolink regex, loads with the remark-gfm chunk used by the student article pipeline and AI markdown). A new `scripts/fix-safari-lookbehind.mjs` postinstall codemod (idempotent, self-verifying, runs automatically from `npm install` and `npm run build`) rewrites those three literals to lookbehind-free equivalents with identical semantics: the two input rules get a tiny `{ exec }` matcher that enforces the original negative-lookbehind boundary with an explicit char-code check between candidate start positions (prosemirror-inputrules only ever calls `.exec()`), and the email lookbehind is simply dropped because `findEmail`'s existing `previous()` gate already enforces the identical left-boundary in plain JS (exactly how `findUrl` has always worked). Equivalence is proven by a differential test (`npm run test:safari-compat`, 4,788 cases) that runs the original lookbehind regexes and the patched matchers side by side on an adversarial corpus — identical nullness, match index, full match, and capture groups. After the rewrite the production build contains **zero** lookbehind regex literals; the only remaining lookbehind text is marked's own feature-detected string constant with its non-lookbehind fallback, which is safe by construction. Also verified while auditing: Radix's `SortedMap` `toSorted` is a custom class method (not `Array.prototype.toSorted`), Vue-reactivity's `toSorted` delegation has no callers in milkdown/crepe, the CSS floor stays at Safari 15.4 for structural features (`:has()`, `dvh`/`svh`), and the WebKit cache-encoding fix from the Videos patch sanitises every cache read/write path globally, so it already covers all other surfaces' chunks.
- **Safari / iPadOS / iOS: blank Videos page ("page content does not show")** — the Cache API always stores response bodies decoded, but WebKit (unlike Chromium, which strips them on write) stores and serves the `content-encoding` / `content-length` headers verbatim. Every brotli-compressed `/_next/static/` chunk this worker cached therefore read back with `content-encoding: br` over an already-decoded body, and WebKit's resource loader tried to decode it a second time — corrupting, failing, or hanging the load with no error event. The Videos hub is the only student route whose studio *and* stylesheet (plyr) arrive as on-demand chunks through that cache (warmed seconds after boot), so its loads were the ones served from a poisoned cache: the route committed (nav + search bar switched to "Search videos…") while the segment never finished loading, leaving a permanently blank content area under a live shell. Reproduced on MacBook and iPad Safari; invisible in Chromium, which re-encodes CacheStorage bodies internally and decodes transparently on read. The worker now rebuilds every cached response without the stale wire-encoding headers — on write (Serwist `cacheWillUpdate` for static/image/content strategies, plus every manual `cache.put` site) and on read (`cachedResponseWillBeUsed`, the manual `cache.match` serves, and `cleanResponse` for navigations) — streaming bodies through untouched so multi-MB pack downloads are not buffered. The automatically populated caches rotate a generation (static v4, images v4, content-runtime v3) so poisoned entries are dropped on update; the explicit-downloads cache keeps its generation and is healed by read-side sanitising instead of being deleted. Additionally, the Videos route gains a `loading.tsx` skeleton so a slow or stalled chunk load paints a structural placeholder instead of a blank void.
- **Safari / iPadOS / iOS: "Response served by service worker has redirections" and blank routes** — WebKit refuses navigations answered with a `redirected` response. The service worker now rebuilds any redirected response (network, navigation preload, cache hit, previous page generation) into a clean one before serving it, fetches navigations with an explicit `redirect: "follow"`, and never writes redirect/error responses into the page cache. Previously cached `redirected` shells are sanitised on read, so affected devices recover on the next service-worker update without clearing site data.
- **Safari: navigations no longer redirect at all** — the service worker requests the canonical trailing-slash URL (`/login` → `/login/`) directly, so there is no 308 to reject.
- **Safari: audio/video playback through the service worker** — `Range` requests bypass the caches (WebKit requires genuine `206` responses).
- **Safari: downloads** — exports (backups, notes, audit CSV, SVG, account data, flashcards, admin files) go through a shared `downloadBlob()` that revokes the object URL after a delay; revoking in the same tick made Safari save empty/failed files.
- **Safari: IndexedDB** — the connection is dropped and reopened after WebKit closes it (backgrounding/sleep), idempotent operations retry once on `InvalidStateError`/`UnknownError`, and aborted transactions (iOS `QuotaExceededError`) now reject instead of hanging forever.
- **Safari: blocked storage** — the service-worker provider no longer throws when `localStorage` is blocked (Lockdown Mode / "Block All Cookies"), which previously prevented worker registration.
- **Safari: storage eviction** — the app asks for persistent storage so ITP's 7-day purge and iOS pressure eviction are less likely to delete progress and downloaded packs.
- **Safari: OSCE voice** — the microphone `AudioContext` falls back when a forced 16 kHz rate is rejected and is resumed if created suspended.
- **Safari 16–17: frosted surfaces** — the `backdrop-filter` `@supports` guard now also accepts the `-webkit-` spelling.

### Added

- **Gmail SMTP relay worker** (`cloudflare/email-worker`) — a standalone Worker that sends transactional email through Gmail's SMTP servers from a plain Gmail account + App Password: no custom domain, no DNS records, no email service to pay for. Hardened beyond a textbook SMTP client (multiline/chunked reply reads, TLS socket re-bind after STARTTLS, RFC 2045/2047 encoding for Arabic subjects, dot-stuffing) and bearer-protected by a shared `EMAIL_TOKEN` so it cannot be used as an open relay. The main Worker's `sendEmail` now dispatches: `EMAIL_WORKER_URL` + `EMAIL_WORKER_TOKEN` (Gmail relay, takes precedence) → `RESEND_API_KEY` + `EMAIL_FROM` (Resend). Setup guide: `cloudflare/email-worker/README.md`.
- **Segmented quiz sync, permanent telemetry aggregates, per-database panel** — the `qbank` kind is packed into sequential segment rows (`qbank:1`, `qbank:2`, …) by a new sync orchestrator, starting a new segment at 85% occupancy, so quiz progress outgrows D1's 2MB per-row limit (up to the 15MB per-user budget) with zero client changes and exactly one realtime poke per push. Telemetry gains a permanent `analytics_daily` rollup (recomputed by the cron before the 30-day raw-event prune) that keeps all-time aggregate statistics alive — shown as a new "All-Time Events" tile — while question-choice aggregates were already permanent. The quota panel's D1 card gains a measured per-database table (core / sync pool / telemetry with usage bars) when the analytics token carries D1 Read.
- **Optional D1 sharding (core / sync pool / telemetry)** — `npm run db:shard` splits `progress_documents` across a pool of up to six sync databases, partitioned USER-BY-USER: every kind of a user's sync data lives in exactly one shard, recorded on the user row (`users.sync_shard`, added by core migration 0003 and assigned by hash of the id at signup), so per-user sync stays a single-database operation while the pool yields ~2.5 GB of free-tier sync storage. Telemetry (`analytics_events` + choice stats + daily counters) keeps its own database; row read/write quotas stay account-wide. Queries route per shard with graceful single-database fallback, shard schemas self-bootstrap (idempotent `CREATE IF NOT EXISTS` once per isolate — an empty shard heals instead of 500ing), and `GET /v1/admin/analytics/cloudflare-limits` now returns `d1Shards`, `d1MeasuredBytes` (real summed file size), and a per-table `shard` label rendered in the quota panel.
- **Audit log viewer** — new `/admin/audit` page (admin only) with paginated audit log (50 entries/page), action-type filter, and actor display. Backed by new `GET /v1/admin/audit?page=&action=` endpoint.
- **Session management** — admins can now view active sessions per user (`GET /v1/admin/users/:id/sessions`) and revoke all sessions for a user (`DELETE /v1/admin/users/:id/sessions`). User detail endpoint now returns `activeSessionCount` and recent content (up to 25 items).
- **Content title search** — `GET /v1/admin/content?status=&q=` now supports an optional title search parameter. LIKE wildcards (`%`, `_`) are escaped in user-supplied search terms.
- **Unpublish endpoint** — `POST /v1/admin/content/:id/unpublish` reverts published content back to draft, retaining the R2 published copy for re-publishing. Audited as `unpublish`.
- **Stats breakdown** — `GET /v1/admin/stats` now returns `publishedCount` and `draftCount` in addition to existing counts.
- **In-memory rate limiting** — auth endpoints (login, register, reset, google/consume, username-available) are now rate-limited per IP. Returns HTTP 429 when exceeded. Global per-IP cap of 240 requests/min across all rate-limited routes.
- **Per-user session cap** — 12 concurrent sessions per user. The oldest is automatically revoked when a 13th is issued.
- **Security headers** — every JSON response now includes `Strict-Transport-Security`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Permissions-Policy`, and `Cache-Control: no-store` (for authenticated responses).
- **Hourly cron trigger** — `[triggers] crons = ["0 * * * *"]` in `wrangler.toml` runs the `scheduled` handler hourly to prune expired sessions, OAuth states, handoffs, reset tokens, and audit-log entries older than 1 year.
- **Audit log retention** — entries are pruned after 1 year (365 days) by the cron handler.
- **D1 migration `0004_security_indexes.sql`** — adds indexes for session enumeration, audit-log reads by actor, and per-user content listing.
- **Comprehensive docs** — new files in `docs/`: `hosting.md`, `forking.md`, `security.md`, `admin-guide.md`, `api-reference.md`, `troubleshooting.md`, `environment.md`, `deployment.md`, `contributing.md`, `tauri-admin.md`. Updated `cloudflare-backend.md` to reference the new docs.
- **Root-level `SECURITY.md`** — responsible disclosure policy.
- **Root-level `CHANGELOG.md`** — this file.
- **i18n strings** — English and Arabic translations added for the audit log page (nav, table headers, action filter labels).

### Changed

- **Tauri admin is now purely an instance generator & manager** — the Content Studio (CMS) was removed (views, entrypoint, EasyMDE/Mermaid editors, manifest/validate Rust modules). The 5-step Instance Generator is now a full A-to-Z assisted setup: the Cloudflare pipeline provisions D1/R2/Worker/Pages with `JWT_SECRET` and patches `cloud.apiUrl`, optional **Google Sign-In** credentials are collected in the wizard and written to the Worker as secrets (the exact Authorized redirect URI is shown for the Google Cloud Console), the Ready step adds a backend **health check** and **first-admin promotion** (new `setup_*` Tauri commands). The desktop app no longer edits content.
- **D1 storage limit corrected to 500 MB/database** — the quota panel and docs claimed a 5 GB ceiling; the D1 free tier allows 500 MB per database and, unlike the read/write row quotas, the storage ceiling does not pool across databases. With `D1 Read` added to the analytics token, the storage gauge shows real measured file size (REST `file_size` sum); otherwise it keeps the per-table estimates.
- **Analytics daily write cap tightened to 10k rows/day** (was 25k) — sized for ~200 DAU with hours of headroom, reserving most of the account-wide 100k/day write budget for auth, sync, and content. Retention stays at 30 days (the admin overview derives "this month" metrics from `analytics_events`), and the safety-throttles panel rows render cap figures from the constants instead of hardcoded strings.
- **Password policy** — now requires at least 2 character classes (lowercase / uppercase / digit / symbol) in addition to the existing minimum 10 characters. Enforced on registration, password change, password reset, and admin-initiated reset.
- **Admin user deletion reassigns content** — `DELETE /v1/admin/users/:id` no longer cascade-deletes the user's `content_objects`. Instead, ownership is reassigned to the acting admin so published content stays live. Self-service `DELETE /v1/account` still cascades.
- **Admin self-demotion blocked** — `PATCH /v1/admin/users/:id` now returns 400 if you attempt to demote yourself. Ask another admin to demote you.
- **Sync document size check** — uses `new TextEncoder().encode(...).length` (UTF-8 byte count) instead of string character count to correctly enforce the 900 KB cap on non-ASCII content.
- **Audit log error handling** — `auditLog()` now logs failures via `console.error` instead of silently swallowing them.
- **`PUT /v1/admin/content/:id/draft`** — now extracts and updates the title from the draft body's `title` field (if the body is JSON), keeping the `content_objects.title` column in sync.
- **`POST /v1/admin/content/:id/submit`** — clears prior review metadata (`reviewed_by`, `reviewed_at`, `rejection_reason`) so resubmissions start fresh.
- **`POST /v1/account/password`** — preserves the current session when changing password (only revokes OTHER sessions for the user).
- **`b64url`** — no longer uses `String.fromCharCode(...spread)` which could stack-overflow on large inputs; uses chunked `String.fromCharCode.apply` instead.
- **Worker no longer runs `cleanupStale` on every request** — moved exclusively to the hourly cron trigger for performance.
- **`adminPublicUser` in user detail endpoint** — returns `activeSessionCount` and recent `content` array in addition to base user fields.
- **`AdminCapabilities` bitmask** — extended with `viewAudit` and `manageSessions` flags.
- **`AdminStats` shape** — extended with `publishedCount` and `draftCount` fields.
- **`AdminApi` client** — extended with `auditLog`, `getUser`, `userSessions`, `revokeUserSessions`, `unpublish` methods. `listContent` now accepts an optional `q` parameter.
- **`CloudUser.role`** — type updated from `"student" | "admin"` to `"student" | "admin" | "content_admin"`.
- **`wrangler.toml`** — added `[triggers] crons = ["0 * * * *"]` for hourly cleanup.
- **Worker `package.json`** — added `db:list` and `tail` and `secret:list` scripts.

### Fixed

- **LIKE wildcard injection** — admin user search (`?q=`) and content title search now escape `%` and `_` characters with `ESCAPE '\\'` so user input is matched literally.
- **Self-service account delete cascade** — content objects created by the user are now correctly cascade-deleted (was already correct in the previous version, but now documented explicitly).
- **Sync document byte-size check** — UTF-8 multi-byte content (Arabic, emoji) is now correctly measured against the 900 KB cap using `TextEncoder().encode().length` instead of string `.length`.
- **`b64url` stack overflow** — for large byte arrays, the spread-based `String.fromCharCode` could throw `Maximum call stack size exceeded`. Now uses chunked encoding.
- **Audit log silent failures** — `auditLog()` previously swallowed all errors; failures are now logged to Worker logs via `console.error`.
- **Admin content list missing `total`** — `GET /v1/admin/content` now returns `{items, total}` instead of just `{items}`.

### Deprecated

- `AdminApi.users(page, q)` — still works, but new `AdminApi.getUser(id)` is preferred for fetching a single user with full detail (sessions + content).

### Security

- See "Added" section above for the full list of security hardening in this release: rate limiting, security headers, session cap, audit log retention, content reassignment, self-demotion protection, LIKE wildcard escaping.

## [1.0.0] — Initial public release

- Email/password & Google OAuth authentication
- PBKDF2-SHA-256 password hashing (310k iterations, 16-byte salt)
- HMAC-SHA-256 signed session tokens with server-side revocation
- Roles: `student`, `content_admin`, `admin`
- Account management: profile update, password change, data export, account deletion
- Password reset via Resend transactional email
- Two-document (QBank + flashcards) progress sync with timestamp-based merge
- R2-backed content management with draft/pending/published/rejected workflow
- Admin panel: dashboard, users, content browser, review queue
- Cloudflare Access integration via `cf-access-authenticated-user-email` header
- Optional Turnstile anti-bot on auth endpoints
- PWA install with offline content cache
- 7 engine plugins: quiz, bank, written, flashcard, osce, library, video
- Custom themes with full oklch color token overrides
- Full Arabic (RTL) UI with per-content language filter
- Gemini-powered AI assistant
- PDF export engine with embedded fonts (Poppins, Lora, Cairo)
- Native app feel: View Transitions API, WebAuthn biometric unlock, Vibration haptics, Screen Wake Lock, Network Information API
- Tauri admin desktop app: setup wizard, instance generator, config editor, content editor, build/start runner, git ops, multi-host deployment

[Unreleased]: https://github.com/eyad-elghareeb/osler/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/eyad-elghareeb/osler/releases/tag/v1.0.0
